// SPDX-License-Identifier: MPL-2.0
import type { IncomingMessage, ServerResponse } from 'node:http';
import { interactionKey } from '@lolly-tools/core/canvas-interaction-v1';
import {
  COMMENT_BODY_LIMIT,
  COMMENT_MESSAGE_LIMIT,
  COMMENT_THREAD_BYTES,
  commentId,
  type CommentMention,
  type CommentMessage,
  type CommentThread,
} from '@lolly-tools/core/canvas-review-v1';
import { buildActivity } from '../activity/feed.ts';
import { accountAgentStanding, agentStanding, principalOf, projectAgentStanding } from '../agents/access.ts';
import { agentActor, agentAttribution } from '../agents/attribution.ts';
import { recordAgentThreadWakeups, type AgentEventsHub } from '../agents/events-hub.ts';
import {
  fenceWorkspacePeersForRecipient,
  peerColor,
  type WorkspacePresenceRegistry,
} from '../agents/presence-bridge.ts';
import { COMMENT_BODY_BYTES, JSON_BODY_CONTROL_BYTES } from '../api/body-limits.ts';
import { createRouter, readJson, sendError, sendJson } from '../api/router.ts';
import { activityAvailable } from '../policy/activity.ts';
import { deriveAuditMacKey, type AuditEvent } from '../audit/chain.ts';
import { privateAuditBody } from '../audit/privacy.ts';
import type { SessionPresenceSnapshot } from '../collab/rooms.ts';
import { sessionKeys, type InstanceConfig, type Secrets } from '../config/instance.ts';
import { resolveMember } from '../iam/member.ts';
import { randomId } from '../lib/crypto.ts';
import { VIEW_AS_HEADER } from '../programmes/view-as.ts';
import { createWindowQuota, nameWithoutEmail } from '../projects/sharing.ts';
import { evaluate, type Grant } from '../rbac/evaluate.ts';
import { accessAtLeast, effectiveProjectAccess, mayCommentOn, type ProjectAccess } from '../rbac/project-access.ts';
import type {
  AccountAgentRecord,
  DocumentAgentRecord,
  ProjectAgentRecord,
  ProjectRecord,
  Store,
  UserRecord,
} from '../store/types.ts';
import { mentionName, mentionsStillInBody, readMentionRequest } from './mentions.ts';
import {
  COMMENT_READS_MAX_IDS,
  COMMENT_READS_PER_MINUTE,
  COMMENT_WRITES_PER_HOUR,
  COMMENT_WRITES_PER_MINUTE,
   type CommentEventFrame,
} from './routes.ts';
import {
  readSocialThread,
  readUnifiedCommentAnchor,
  readUnifiedSessionThread,
  readWorkRefs,
  sessionThreadToSocialThread,
  SOCIAL_SUBJECT_KINDS,
  type SocialCommentMessage,
  type SocialSubjectKind,
  type SocialThread,
  type UnifiedCommentAnchor,
} from './social-types.ts';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

const isBodyText = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= COMMENT_BODY_LIMIT;

const isIsoTime = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 32 && Number.isFinite(Date.parse(v));

const PROJECT_ACTIVITY_PREFIXES = [
  'project.',
  'session.',
  'sessions.',
  'collab.',
  'comment.',
  'social.',
  'agent.',
  'version.',
  'render.',
  'approval.',
];

export interface SocialDependencies {
  config: InstanceConfig;
  store: Store;
  secrets: Secrets;
  presence: WorkspacePresenceRegistry;
  eventsHub: AgentEventsHub;
  liveCollab?: boolean;
  projectPresence?: (projectId: string) => SessionPresenceSnapshot[];
  roomEvents?: (sessionId: string, frame: CommentEventFrame) => void;
  memberOf(req: IncomingMessage): Promise<UserRecord | null>;
  audit(actor: string, action: string, subject: string, payload: Record<string, unknown>): Promise<unknown>;
}

export interface ThreadPermissions {
  userId: string;
  create: boolean;
  editOwn: boolean;
  resolveAny: boolean;
  deleteAny: boolean;
}

export function dmUsersKey(userA: string, userB: string): { dmKey: string; participants: [string, string] } {
  const sorted = [userA, userB].sort() as [string, string];
  return {
    dmKey: `dm:users:${sorted[0]}:${sorted[1]}`,
    participants: [`user:${sorted[0]}`, `user:${sorted[1]}`],
  };
}

export function dmAgentKey(userId: string, agentId: string): { dmKey: string; participants: [string, string] } {
  const cleanAgent = agentId.startsWith('agent:') ? agentId.slice(6) : agentId;
  return {
    dmKey: `dm:agent:${userId}:${cleanAgent}`,
    participants: [`user:${userId}`, `agent:${cleanAgent}`],
  };
}

export function createSocialService(d: SocialDependencies) {
  const mentionsOn = () => d.config.policy.comments?.mentions !== false;

  const emitThread = (thread: SocialThread, auditEvent?: { id: string; action: string; at: string }) => {
    if (thread.subjectKind === 'session' && thread.sessionId) {
      try {
        d.roomEvents?.(thread.sessionId, { t: 'comment', threadId: thread.id, revision: thread.revision });
      } catch {
        /* room broadcast is best effort */
      }
    }
    try {
      d.presence.gateway()?.emitThreadEvent({
        t: 'thread-event',
        projectId: thread.projectId,
        subjectKind: thread.subjectKind,
        subjectId: thread.subjectId,
        threadId: thread.id,
        revision: thread.revision,
        ...(thread.participants ? { participants: thread.participants } : {}),
      });
    } catch {
      /* gateway broadcast is best effort */
    }
    if (thread.projectId && auditEvent) {
      try {
        d.presence.gateway()?.emitActivityEvent({
          t: 'activity-event',
          projectId: thread.projectId,
          eventId: auditEvent.id,
          action: auditEvent.action,
          at: auditEvent.at,
        });
      } catch {
        /* activity push is best effort */
      }
    }
    if (thread.participants) {
      for (const part of thread.participants) {
        if (part.startsWith('user:')) {
          d.presence.gateway()?.refreshInboxBadge(part.slice(5));
        }
      }
    }
  };

  async function resolveProjectMentions(
    project: ProjectRecord,
    grants: Grant[],
    actorId: string,
    requested: readonly string[],
  ): Promise<CommentMention[]> {
    if (!mentionsOn() || !requested.length) return [];
    const unique = [...new Set(requested)].slice(0, 10);
    const out: CommentMention[] = [];
    for (const rawId of unique) {
      if (rawId === actorId || rawId.startsWith('svc_')) continue;
      const agentId = rawId.startsWith('agent:') ? rawId.slice(6) : rawId;
      if (agentId.startsWith('aag_') || agentId.startsWith('pag_') || agentId.startsWith('agt_')) {
        const rec = agentId.startsWith('aag_')
          ? await d.store.getAccountAgent(agentId)
          : agentId.startsWith('pag_')
            ? await d.store.getProjectAgent(agentId)
            : await d.store.getDocumentAgent(agentId);
        if (rec && !rec.revokedAt && Date.parse(rec.expiresAt) > Date.now()) {
          out.push({ id: `agent:${rec.id}`, name: rec.label.slice(0, 256) });
        }
        continue;
      }
      const user = await d.store.getUser(rawId);
      if (!user || user.disabledAt || user.id.startsWith('svc_')) continue;
      const membership = await d.store.getProjectMember(project.id, user.id);
      if (effectiveProjectAccess(user, project, membership, grants) === 'none') continue;
      if (!evaluate(principalOf(user), 'comment.view', ['*', `project:${project.id}`], grants)) continue;
      out.push({ id: user.id, name: mentionName(user) });
    }
    return out;
  }

  async function listProjectThreadsForUser(
    user: UserRecord,
    project: ProjectRecord,
    grants: Grant[],
    filter?: { subjectKind?: SocialSubjectKind; subjectId?: string; includeSessions?: boolean },
  ): Promise<{ threads: SocialThread[]; reads: Record<string, string> }> {
    const socialThreads = await d.store.listProjectSocialThreads(project.id, {
      ...(filter?.subjectKind ? { subjectKind: filter.subjectKind } : {}),
      ...(filter?.subjectId ? { subjectId: filter.subjectId } : {}),
    });
    const byId = new Map<string, SocialThread>();
    for (const t of socialThreads) byId.set(t.id, t);

    const reads = await d.store.readSocialThreadReads(user.id, project.id);
    const includeSessions =
      filter?.includeSessions !== false && (!filter?.subjectKind || filter.subjectKind === 'session');
    if (includeSessions) {
      const summaries = await d.store.listSessionSummaries(project.id);
      const principal = principalOf(user);
      const visibleSessions = summaries.filter(
        (s) =>
          !s.deletedAt &&
          (!filter?.subjectId || s.id === filter.subjectId) &&
          evaluate(principal, 'session.view', [`session:${s.id}`, `project:${project.id}`, '*'], grants),
      );
      for (const s of visibleSessions) {
        const [sessionThreads, sessionState] = await Promise.all([
          d.store.listCommentThreads(s.id),
          d.store.readCommentState(user.id, s.id),
        ]);
        for (const ct of sessionThreads) {
          if (!byId.has(ct.id)) {
            byId.set(ct.id, sessionThreadToSocialThread(ct, project.id));
          }
        }
        for (const [tid, rat] of Object.entries(sessionState.reads)) {
          if (!reads[tid] || Date.parse(rat) > Date.parse(reads[tid]!)) {
            reads[tid] = rat;
          }
        }
      }
    }

    const threads = [...byId.values()].sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    );
    return { threads, reads };
  }

  async function findUnifiedThread(
    threadId: string,
  ): Promise<
    | { storage: 'social'; thread: SocialThread }
    | { storage: 'canvas'; thread: SocialThread; canvas: CommentThread }
    | null
  > {
    if (!commentId(threadId)) return null;
    const social = await d.store.getSocialThread(threadId);
    if (social) return { storage: 'social', thread: social };
    const canvas = await d.store.getCommentThread(threadId);
    if (!canvas) return null;
    const session = await d.store.getSession(canvas.sessionId);
    if (!session || session.deletedAt) return null;
    return {
      storage: 'canvas',
      thread: sessionThreadToSocialThread(canvas, session.projectId),
      canvas,
    };
  }

  async function resolveOwnInvitedAgent(
    userId: string,
    rawAgentId: string,
  ): Promise<AccountAgentRecord | ProjectAgentRecord | DocumentAgentRecord | null> {
    const id = rawAgentId.startsWith('agent:') ? rawAgentId.slice(6) : rawAgentId;
    if (id.startsWith('aag_')) {
      const rec = await d.store.getAccountAgent(id);
      if (!rec || rec.createdBy !== userId) return null;
      return (await accountAgentStanding(d.store, rec)) ? rec : null;
    }
    if (id.startsWith('pag_')) {
      const rec = await d.store.getProjectAgent(id);
      if (!rec || rec.createdBy !== userId) return null;
      return (await projectAgentStanding(d.store, rec)) ? rec : null;
    }
    if (id.startsWith('agt_')) {
      const rec = await d.store.getDocumentAgent(id);
      if (!rec || rec.createdBy !== userId) return null;
      return (await agentStanding(d.store, rec)) ? rec : null;
    }
    return null;
  }

  async function usersShareProject(userA: UserRecord, userB: UserRecord): Promise<boolean> {
    const [projects, grants, memA, memB] = await Promise.all([
      d.store.listProjects(),
      d.store.listGrants(),
      d.store.listUserProjectMemberships(userA.id),
      d.store.listUserProjectMemberships(userB.id),
    ]);
    const mapA = new Map(memA.map((m) => [m.projectId, m]));
    const mapB = new Map(memB.map((m) => [m.projectId, m]));
    for (const p of projects) {
      if (
        effectiveProjectAccess(userA, p, mapA.get(p.id) ?? null, grants) !== 'none' &&
        effectiveProjectAccess(userB, p, mapB.get(p.id) ?? null, grants) !== 'none'
      ) {
        return true;
      }
    }
    return false;
  }

  /** Agent MCP helper: post a reply or create a thread with strict role and scope enforcement. */
  async function agentPostThreadMessage(opts: {
    agent: AccountAgentRecord | ProjectAgentRecord | DocumentAgentRecord;
    scope: 'account' | 'project' | 'document';
    creator: UserRecord;
    grants: Grant[];
    args: Record<string, unknown>;
  }): Promise<SocialThread> {
    const { agent, scope, creator, grants, args } = opts;
    const rawBody = args.body;
    if (!isBodyText(rawBody)) throw Object.assign(new Error('INVALID_INPUT'), { status: 400, detail: 'A non-empty message body is required.' });
    const messageId = args.messageId !== undefined ? String(args.messageId) : `msg_${randomId(10)}`;
    if (!commentId(messageId)) throw Object.assign(new Error('INVALID_INPUT'), { status: 400, detail: 'Invalid messageId.' });
    const workRefs = readWorkRefs(args.workRefs);
    if (workRefs === null) throw Object.assign(new Error('INVALID_INPUT'), { status: 400, detail: 'workRefs must hold at most 8 references.' });
    const requestedMentions = args.mentions === undefined ? [] : readMentionRequest(args.mentions);
    if (requestedMentions === null) throw Object.assign(new Error('INVALID_INPUT'), { status: 400, detail: 'Invalid mentions list.' });

    const authorId = `agent:${agent.id}`;
    const authorName = agent.label.slice(0, 256);
    const now = new Date().toISOString();

    if (args.threadId !== undefined) {
      if (!commentId(args.threadId)) throw Object.assign(new Error('INVALID_INPUT'), { status: 400 });
      const found = await findUnifiedThread(args.threadId);
      if (!found) throw Object.assign(new Error('NOT_FOUND'), { status: 404, detail: 'Thread not found.' });
      const current = found.thread;

      if (current.subjectKind === 'dm') {
        const expected = dmAgentKey(creator.id, agent.id);
        if (current.dmKey !== expected.dmKey && !current.participants?.includes(`agent:${agent.id}`)) {
          throw Object.assign(new Error('FORBIDDEN'), { status: 403, detail: 'This direct message thread belongs to another participant.' });
        }
        if (!current.participants?.includes(`user:${creator.id}`)) {
          throw Object.assign(new Error('FORBIDDEN'), { status: 403 });
        }
        // Viewers MAY reply in their own inviter DM!
        const existingMsg = current.messages.find((m) => m.id === messageId);
        if (existingMsg) {
          if (existingMsg.authorId === authorId && existingMsg.body === rawBody.trim()) return current;
          throw Object.assign(new Error('CONFLICT'), { status: 409 });
        }
        if (current.messages.length >= COMMENT_MESSAGE_LIMIT) {
          throw Object.assign(new Error('COMMENT_LIMIT'), { status: 409 });
        }
        const msg: SocialCommentMessage = {
          id: messageId,
          authorId,
          authorName,
          authorKind: 'agent',
          body: rawBody.trim(),
          createdAt: now,
          ...(workRefs.length ? { workRefs } : {}),
        };
        const next: SocialThread = {
          ...structuredClone(current),
          revision: current.revision + 1,
          updatedAt: now,
          messages: [...structuredClone(current.messages), msg],
        };
        if (!readSocialThread(next) || !(await d.store.casSocialThread(next, current.revision))) {
          throw Object.assign(new Error('COMMENT_CHANGED'), { status: 409 });
        }
        await d.audit(agentActor(agent), 'social.dm.reply', `user:${creator.id}`, {
          ...agentAttribution(agent),
          threadId: next.id,
          revision: next.revision,
        });
        emitThread(next);
        return next;
      }

      // Project/session thread: requires editor agent AND inviter comment permission.
      if (agent.role !== 'editor') {
        throw Object.assign(new Error('READ_ONLY'), { status: 403, detail: 'A viewer invitation can only reply in its inviter direct message thread.' });
      }
      if (!current.projectId) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
      if (scope === 'project' && 'projectId' in agent && agent.projectId !== current.projectId) {
        throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
      }
      if (scope === 'document' && 'sessionId' in agent && current.subjectId !== agent.sessionId) {
        throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
      }
      const [project, membership] = await Promise.all([
        d.store.getProject(current.projectId),
        d.store.getProjectMember(current.projectId, creator.id),
      ]);
      if (!project || project.archivedAt) throw Object.assign(new Error('FORBIDDEN'), { status: 403 });
      const access = effectiveProjectAccess(creator, project, membership, grants);
      if (access === 'none' || !mayCommentOn(project, access)) {
        throw Object.assign(new Error('READ_ONLY'), { status: 403 });
      }
      const selectors = ['*', `project:${project.id}`, ...(current.sessionId ? [`session:${current.sessionId}`] : [])];
      if (!evaluate(principalOf(creator), 'comment.create', selectors, grants) || d.config.policy.comments?.enabled === false) {
        throw Object.assign(new Error('FORBIDDEN'), { status: 403 });
      }
      if (current.sessionId && !evaluate(principalOf(creator), 'session.view', selectors, grants)) {
        throw Object.assign(new Error('FORBIDDEN'), { status: 403 });
      }

      const existingMsg = current.messages.find((m) => m.id === messageId);
      if (existingMsg) {
        if (existingMsg.authorId === authorId && existingMsg.body === rawBody.trim()) return current;
        throw Object.assign(new Error('CONFLICT'), { status: 409 });
      }
      if (current.messages.length >= COMMENT_MESSAGE_LIMIT) {
        throw Object.assign(new Error('COMMENT_LIMIT'), { status: 409 });
      }
      const mentions = await resolveProjectMentions(project, grants, authorId, requestedMentions);
      const msg: SocialCommentMessage = {
        id: messageId,
        authorId,
        authorName,
        authorKind: 'agent',
        body: rawBody.trim(),
        createdAt: now,
        ...(mentions.length ? { mentions } : {}),
        ...(workRefs.length ? { workRefs } : {}),
      };
      if (found.storage === 'canvas') {
        const nextCanvas = structuredClone(found.canvas);
        nextCanvas.messages.push(msg as unknown as CommentMessage);
        nextCanvas.revision += 1;
        nextCanvas.updatedAt = now;
        if (!readUnifiedSessionThread(nextCanvas) || !(await d.store.casCommentThread(nextCanvas, found.canvas.revision))) {
          throw Object.assign(new Error('COMMENT_CHANGED'), { status: 409 });
        }
        const unified = sessionThreadToSocialThread(nextCanvas, project.id);
        await d.audit(agentActor(agent), 'social.thread.reply', `project:${project.id}`, {
          ...agentAttribution(agent),
          projectId: project.id,
          threadId: unified.id,
          revision: unified.revision,
        });
        emitThread(unified, { id: `act_${randomId(8)}`, action: 'social.thread.reply', at: now });
        await recordAgentThreadWakeups({
          store: d.store,
          eventsHub: d.eventsHub,
          thread: unified,
          message: msg,
          senderActorId: authorId,
          requestedMentions,
        }).catch(() => {});
        return unified;
      }
      const next: SocialThread = {
        ...structuredClone(current),
        revision: current.revision + 1,
        updatedAt: now,
        messages: [...structuredClone(current.messages), msg],
      };
      if (!readSocialThread(next) || !(await d.store.casSocialThread(next, current.revision))) {
        throw Object.assign(new Error('COMMENT_CHANGED'), { status: 409 });
      }
      await d.audit(agentActor(agent), 'social.thread.reply', `project:${project.id}`, {
        ...agentAttribution(agent),
        projectId: project.id,
        threadId: next.id,
        revision: next.revision,
      });
      emitThread(next, { id: `act_${randomId(8)}`, action: 'social.thread.reply', at: now });
      await recordAgentThreadWakeups({
        store: d.store,
        eventsHub: d.eventsHub,
        thread: next,
        message: msg,
        senderActorId: authorId,
        requestedMentions,
      }).catch(() => {});
      return next;
    }

    // Creating a new thread (either own inviter DM or project/session thread)
    const subjectKind = (args.subjectKind as SocialSubjectKind | undefined) ??
      (scope === 'document' ? 'session' : args.projectId || scope === 'project' ? 'project' : 'dm');

    if (subjectKind === 'dm') {
      const { dmKey, participants } = dmAgentKey(creator.id, agent.id);
      const existingDm = await d.store.getSocialThreadByDmKey(dmKey);
      if (existingDm) {
        return agentPostThreadMessage({
          ...opts,
          args: { ...args, threadId: existingDm.id },
        });
      }
      const threadId = args.id !== undefined ? String(args.id) : `thr_${randomId(10)}`;
      if (!commentId(threadId)) throw Object.assign(new Error('INVALID_INPUT'), { status: 400 });
      const msg: SocialCommentMessage = {
        id: messageId,
        authorId,
        authorName,
        authorKind: 'agent',
        body: rawBody.trim(),
        createdAt: now,
        ...(workRefs.length ? { workRefs } : {}),
      };
      const thread: SocialThread = {
        id: threadId,
        subjectKind: 'dm',
        subjectId: dmKey,
        projectId: null,
        dmKey,
        participants,
        anchor: { kind: 'general', channel: 'dm', targetAgentId: agent.id },
        authorId,
        authorName,
        authorKind: 'agent',
        revision: 1,
        createdAt: now,
        updatedAt: now,
        messages: [msg],
      };
      if ((await d.store.createSocialThread(thread)) !== 'created') {
        throw Object.assign(new Error('CONFLICT'), { status: 409 });
      }
      await d.audit(agentActor(agent), 'social.dm.create', `user:${creator.id}`, {
        ...agentAttribution(agent),
        threadId: thread.id,
      });
      emitThread(thread);
      return thread;
    }

    if (agent.role !== 'editor') {
      throw Object.assign(new Error('READ_ONLY'), { status: 403, detail: 'A viewer invitation cannot start project threads.' });
    }
    const projectId =
      scope === 'project' && 'projectId' in agent
        ? agent.projectId
        : scope === 'document' && 'projectId' in agent
          ? agent.projectId
          : typeof args.projectId === 'string'
            ? args.projectId
            : null;
    if (!projectId || !interactionKey(projectId)) {
      throw Object.assign(new Error('INVALID_INPUT'), { status: 400, detail: 'projectId is required.' });
    }
    const [project, membership] = await Promise.all([
      d.store.getProject(projectId),
      d.store.getProjectMember(projectId, creator.id),
    ]);
    if (!project || project.archivedAt) throw Object.assign(new Error('FORBIDDEN'), { status: 403 });
    const access = effectiveProjectAccess(creator, project, membership, grants);
    if (access === 'none' || !mayCommentOn(project, access)) {
      throw Object.assign(new Error('READ_ONLY'), { status: 403 });
    }
    if (!evaluate(principalOf(creator), 'comment.create', ['*', `project:${project.id}`], grants) || d.config.policy.comments?.enabled === false) {
      throw Object.assign(new Error('FORBIDDEN'), { status: 403 });
    }
    const subjectId =
      scope === 'document' && 'sessionId' in agent
        ? agent.sessionId
        : typeof args.subjectId === 'string'
          ? args.subjectId
          : project.id;
    if (!interactionKey(subjectId)) throw Object.assign(new Error('INVALID_INPUT'), { status: 400 });
    const anchor: UnifiedCommentAnchor =
      args.anchor !== undefined
        ? (() => {
            const parsed = readUnifiedCommentAnchor(args.anchor);
            if (!parsed) throw Object.assign(new Error('INVALID_INPUT'), { status: 400, detail: 'Invalid anchor.' });
            return parsed;
          })()
        : { kind: 'general', channel: subjectKind === 'session' ? 'session' : subjectKind === 'folder' ? 'folder' : 'project' };
    const threadId = args.id !== undefined ? String(args.id) : `thr_${randomId(10)}`;
    if (!commentId(threadId)) throw Object.assign(new Error('INVALID_INPUT'), { status: 400 });
    const mentions = await resolveProjectMentions(project, grants, authorId, requestedMentions);
    const msg: SocialCommentMessage = {
      id: messageId,
      authorId,
      authorName,
      authorKind: 'agent',
      body: rawBody.trim(),
      createdAt: now,
      ...(mentions.length ? { mentions } : {}),
      ...(workRefs.length ? { workRefs } : {}),
    };
    const thread: SocialThread = {
      id: threadId,
      subjectKind,
      subjectId,
      projectId: project.id,
      ...(subjectKind === 'session' ? { sessionId: subjectId } : {}),
      anchor,
      authorId,
      authorName,
      authorKind: 'agent',
      revision: 1,
      createdAt: now,
      updatedAt: now,
      messages: [msg],
    };
    if (!readSocialThread(thread)) throw Object.assign(new Error('INVALID_INPUT'), { status: 400 });
    const created = await d.store.createSocialThread(thread);
    if (created !== 'created') throw Object.assign(new Error('CONFLICT'), { status: 409 });
    await d.audit(agentActor(agent), 'social.thread.create', `project:${project.id}`, {
      ...agentAttribution(agent),
      projectId: project.id,
      threadId: thread.id,
      subjectKind: thread.subjectKind,
      anchorKind: thread.anchor.kind,
    });
    emitThread(thread, { id: `act_${randomId(8)}`, action: 'social.thread.create', at: now });
    await recordAgentThreadWakeups({
      store: d.store,
      eventsHub: d.eventsHub,
      thread,
      message: msg,
      senderActorId: authorId,
      requestedMentions,
    }).catch(() => {});
    return thread;
  }

  async function agentResolveThread(opts: {
    agent: AccountAgentRecord | ProjectAgentRecord | DocumentAgentRecord;
    scope: 'account' | 'project' | 'document';
    creator: UserRecord;
    grants: Grant[];
    threadId: string;
    resolved: boolean;
  }): Promise<SocialThread> {
    const { agent, scope, creator, grants, threadId, resolved } = opts;
    if (agent.role !== 'editor') throw Object.assign(new Error('READ_ONLY'), { status: 403 });
    const found = await findUnifiedThread(threadId);
    if (!found || !found.thread.projectId) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const targetProjectId = found.thread.projectId;
    const current = found.thread;
    if (scope === 'project' && 'projectId' in agent && agent.projectId !== targetProjectId) {
      throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    }
    if (scope === 'document' && 'sessionId' in agent && current.subjectId !== agent.sessionId) {
      throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    }
    const [project, membership] = await Promise.all([
      d.store.getProject(targetProjectId),
      d.store.getProjectMember(targetProjectId, creator.id),
    ]);
    if (!project || project.archivedAt) throw Object.assign(new Error('FORBIDDEN'), { status: 403 });
    const access = effectiveProjectAccess(creator, project, membership, grants);
    if (!accessAtLeast(access, 'editor')) throw Object.assign(new Error('FORBIDDEN'), { status: 403 });
    if (!evaluate(principalOf(creator), 'comment.resolve', ['*', `project:${project.id}`], grants)) {
      throw Object.assign(new Error('FORBIDDEN'), { status: 403 });
    }
    const now = new Date().toISOString();
    if (found.storage === 'canvas') {
      const nextCanvas = structuredClone(found.canvas);
      if (resolved) {
        nextCanvas.resolvedAt = now;
        nextCanvas.resolvedBy = `agent:${agent.id}`;
      } else {
        delete nextCanvas.resolvedAt;
        delete nextCanvas.resolvedBy;
      }
      nextCanvas.revision += 1;
      nextCanvas.updatedAt = now;
      if (!(await d.store.casCommentThread(nextCanvas, found.canvas.revision))) {
        throw Object.assign(new Error('COMMENT_CHANGED'), { status: 409 });
      }
      const unified = sessionThreadToSocialThread(nextCanvas, project.id);
      await d.audit(agentActor(agent), resolved ? 'social.thread.resolve' : 'social.thread.reopen', `project:${project.id}`, {
        ...agentAttribution(agent),
        projectId: project.id,
        threadId: unified.id,
        revision: unified.revision,
      });
      emitThread(unified, { id: `act_${randomId(8)}`, action: resolved ? 'social.thread.resolve' : 'social.thread.reopen', at: now });
      return unified;
    }
    const next = structuredClone(current);
    if (resolved) {
      next.resolvedAt = now;
      next.resolvedBy = `agent:${agent.id}`;
    } else {
      delete next.resolvedAt;
      delete next.resolvedBy;
    }
    next.revision += 1;
    next.updatedAt = now;
    if (!(await d.store.casSocialThread(next, current.revision))) {
      throw Object.assign(new Error('COMMENT_CHANGED'), { status: 409 });
    }
    await d.audit(agentActor(agent), resolved ? 'social.thread.resolve' : 'social.thread.reopen', `project:${project.id}`, {
      ...agentAttribution(agent),
      projectId: project.id,
      threadId: next.id,
      revision: next.revision,
    });
    emitThread(next, { id: `act_${randomId(8)}`, action: resolved ? 'social.thread.resolve' : 'social.thread.reopen', at: now });
    return next;
  }

  return {
    emitThread,
    resolveProjectMentions,
    listProjectThreadsForUser,
    findUnifiedThread,
    resolveOwnInvitedAgent,
    usersShareProject,
    agentPostThreadMessage,
    agentResolveThread,
  };
}

export type SocialService = ReturnType<typeof createSocialService>;

export function registerSocialRoutes(
  router: ReturnType<typeof createRouter>,
  d: SocialDependencies,
  service = createSocialService(d),
): SocialService {
  const sessionVerify = sessionKeys(d.secrets);
  const quotas = {
    writeMinute: createWindowQuota(COMMENT_WRITES_PER_MINUTE, 60_000),
    writeHour: createWindowQuota(COMMENT_WRITES_PER_HOUR, 3_600_000),
    reads: createWindowQuota(COMMENT_READS_PER_MINUTE, 60_000),
  };
  const takeQuota = (
    res: ServerResponse,
    userId: string,
    ...limits: Array<[ReturnType<typeof createWindowQuota>, number]>
  ): boolean => {
    for (const [quota, retrySec] of limits) {
      if (quota.take(userId)) continue;
      res.setHeader('retry-after', String(retrySec));
      sendError(res, 429, 'RATE_LIMITED', 'Too many thread requests. Try again shortly.');
      return false;
    }
    return true;
  };
  const writeAllowed = (res: ServerResponse, userId: string) =>
    takeQuota(res, userId, [quotas.writeMinute, 60], [quotas.writeHour, 3600]);

  const requirePerson = async (req: IncomingMessage, res: ServerResponse): Promise<UserRecord | null> => {
    const user = await d.memberOf(req);
    if (!user || user.id.startsWith('svc_')) {
      sendError(res, 401, 'UNAUTHORIZED', 'Sign in with a member account.');
      return null;
    }
    return user;
  };

  const projectThreadGate = async (
    req: IncomingMessage,
    res: ServerResponse,
    projectId: string,
  ): Promise<{
    user: UserRecord;
    project: ProjectRecord;
    access: ProjectAccess;
    grants: Grant[];
    enabled: boolean;
    permissions: ThreadPermissions;
  } | null> => {
    const user = await requirePerson(req, res);
    if (!user) return null;
    const [project, membership, grants] = await Promise.all([
      d.store.getProject(projectId),
      d.store.getProjectMember(projectId, user.id),
      d.store.listGrants(),
    ]);
    if (!project) {
      sendError(res, 404, 'NOT_FOUND', 'Project not found.');
      return null;
    }
    const access = effectiveProjectAccess(user, project, membership, grants);
    if (access === 'none') {
      sendError(res, 403, 'FORBIDDEN', 'Project access required.');
      return null;
    }
    const ctx = principalOf(user);
    const selectors = ['*', `project:${project.id}`];
    const can = (action: string) => evaluate(ctx, action, selectors, grants);
    if (!can('comment.view')) {
      sendError(res, 403, 'FORBIDDEN', 'Thread access required.');
      return null;
    }
    const enabled = d.config.policy.comments?.enabled !== false;
    const writable = enabled && !project.archivedAt;
    return {
      user,
      project,
      access,
      grants,
      enabled,
      permissions: {
        userId: user.id,
        create: writable && can('comment.create') && mayCommentOn(project, access),
        editOwn: writable && can('comment.edit'),
        resolveAny: writable && accessAtLeast(access, 'editor') && can('comment.resolve'),
        deleteAny: writable && accessAtLeast(access, 'manager') && can('comment.moderate'),
      },
    };
  };

  router.add('POST', '/api/v1/collab/workspace/socket-ticket', async (req, res) => {
    if (req.headers[VIEW_AS_HEADER] !== undefined) {
      return sendError(res, 403, 'VIEWING_AS', 'Not while viewing as a partner.');
    }
    const cookie = req.headers.cookie;
    const user = await resolveMember(d.store, cookie, sessionVerify);
    if (!user || !cookie || user.id.startsWith('svc_')) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Sign in first.');
    }
    const gateway = d.presence.gateway();
    if (!gateway || d.liveCollab === false) {
      return sendError(res, 501, 'UNAVAILABLE', 'Live workspace sockets are not available on this host.');
    }
    const ticket = gateway.issueSocketTicket(cookie);
    if (!ticket) return sendError(res, 429, 'BUSY', 'Try again shortly.');
    sendJson(res, 200, { ticket }, { 'cache-control': 'private, no-store' });
  });

  router.add(
    'GET',
    '/api/v1/workspace/presence',
    async (req, res) => {
      const user = await requirePerson(req, res);
      if (!user) return;
      const peers = await fenceWorkspacePeersForRecipient({
        store: d.store,
        recipient: user,
        presence: d.presence,
        projectPresence: d.projectPresence,
      });
      sendJson(res, 200, {
        available: d.liveCollab !== false,
        updatedAt: new Date().toISOString(),
        you: {
          id: user.id,
          name: nameWithoutEmail(user),
          color: peerColor(user.id),
        },
        peers,
      });
    },
    { delivery: 'person-private' },
  );

  router.add(
    'GET',
    '/api/v1/projects/:id/threads',
    async (req, res, ctx) => {
      const gate = await projectThreadGate(req, res, ctx.params.id!);
      if (!gate) return;
      if (!gate.enabled) {
        return sendJson(res, 200, {
          enabled: false,
          threads: [],
          reads: {},
          permissions: gate.permissions,
        });
      }
      const rawKind = ctx.url.searchParams.get('subjectKind');
      if (rawKind && (!SOCIAL_SUBJECT_KINDS.includes(rawKind as SocialSubjectKind) || rawKind === 'dm')) {
        return sendError(res, 400, 'INVALID_INPUT', 'Invalid subjectKind filter.');
      }
      const subjectId = ctx.url.searchParams.get('subjectId') ?? undefined;
      const includeSessions = ctx.url.searchParams.get('includeSessions') !== '0';
      const { threads, reads } = await service.listProjectThreadsForUser(gate.user, gate.project, gate.grants, {
        ...(rawKind ? { subjectKind: rawKind as SocialSubjectKind } : {}),
        ...(subjectId ? { subjectId } : {}),
        includeSessions,
      });
      sendJson(res, 200, {
        enabled: true,
        threads,
        reads,
        permissions: gate.permissions,
      });
    },
    { delivery: 'person-private' },
  );

  router.add('POST', '/api/v1/projects/:id/threads', async (req, res, ctx) => {
    const gate = await projectThreadGate(req, res, ctx.params.id!);
    if (!gate) return;
    if (!gate.permissions.create) {
      return sendError(res, 403, 'FORBIDDEN', 'Creating threads is not permitted here.');
    }
    if (!writeAllowed(res, gate.user.id)) return;
    const body = await readJson(req, COMMENT_BODY_BYTES);
    if (!isRecord(body) || !isBodyText(body.body)) {
      return sendError(res, 400, 'INVALID_INPUT', 'A thread message body is required.');
    }
    const id = body.id !== undefined ? body.id : `thr_${randomId(10)}`;
    const messageId = body.messageId !== undefined ? body.messageId : `msg_${randomId(10)}`;
    if (!commentId(id) || !commentId(messageId)) {
      return sendError(res, 400, 'INVALID_INPUT', 'Valid thread and message identifiers are required.');
    }
    const subjectKind: SocialSubjectKind =
      body.subjectKind !== undefined ? (body.subjectKind as SocialSubjectKind) : 'project';
    if (!SOCIAL_SUBJECT_KINDS.includes(subjectKind) || subjectKind === 'dm') {
      return sendError(res, 400, 'INVALID_INPUT', 'Choose a project subject kind (project, folder, file, session or campaign-cell).');
    }
    const subjectId =
      body.subjectId !== undefined
        ? body.subjectId
        : subjectKind === 'project'
          ? gate.project.id
          : null;
    if (!interactionKey(subjectId)) {
      return sendError(res, 400, 'INVALID_INPUT', 'A valid subjectId is required.');
    }
    if (subjectKind === 'project' && subjectId !== gate.project.id) {
      return sendError(res, 400, 'INVALID_INPUT', 'Project threads must target this project.');
    }
    if (subjectKind === 'session') {
      const session = await d.store.getSession(subjectId);
      if (!session || session.deletedAt || session.projectId !== gate.project.id) {
        return sendError(res, 404, 'NOT_FOUND', 'Session not found in this project.');
      }
      if (
        !evaluate(
          principalOf(gate.user),
          'session.view',
          [`session:${session.id}`, `project:${gate.project.id}`, '*'],
          gate.grants,
        )
      ) {
        return sendError(res, 403, 'FORBIDDEN', 'Session access required.');
      }
    }
    if (subjectKind === 'file' && subjectId.startsWith('fil_')) {
      const file = await d.store.getProjectFile(subjectId);
      if (file && file.projectId !== gate.project.id) {
        return sendError(res, 404, 'NOT_FOUND', 'File not found in this project.');
      }
    }
    if (subjectKind === 'folder' && subjectId.startsWith('fld_')) {
      const folders = await d.store.listProjectFolders(gate.project.id);
      if (!folders.some((f) => f.id === subjectId)) {
        return sendError(res, 404, 'NOT_FOUND', 'Folder not found in this project.');
      }
    }

    const defaultChannel = subjectKind === 'folder' ? 'folder' : subjectKind === 'session' ? 'session' : 'project';
    const anchor: UnifiedCommentAnchor | null =
      body.anchor !== undefined
        ? readUnifiedCommentAnchor(body.anchor)
        : { kind: 'general', channel: defaultChannel };
    if (!anchor) {
      return sendError(res, 400, 'INVALID_INPUT', 'A valid thread anchor is required.');
    }
    const workRefs = readWorkRefs(body.workRefs);
    if (workRefs === null) {
      return sendError(res, 400, 'INVALID_INPUT', 'workRefs must be a list of at most 8 work references.');
    }
    const requested = body.mentions === undefined ? [] : readMentionRequest(body.mentions);
    if (requested === null) {
      return sendError(res, 400, 'INVALID_INPUT', 'mentions must be a list of at most 10 identifiers.');
    }

    const prior = await d.store.getSocialThread(id);
    if (prior) {
      if (
        prior.projectId === gate.project.id &&
        prior.authorId === gate.user.id &&
        prior.messages[0]?.id === messageId &&
        prior.messages[0]?.body === body.body.trim()
      ) {
        return sendJson(res, 200, { thread: prior, notified: true });
      }
      return sendError(res, 409, 'CONFLICT', 'That thread identifier is already used.');
    }

    const mentions = await service.resolveProjectMentions(gate.project, gate.grants, gate.user.id, requested);
    const now = new Date().toISOString();
    const authorName = mentionName(gate.user);
    const message: SocialCommentMessage = {
      id: messageId,
      authorId: gate.user.id,
      authorName,
      authorKind: 'person',
      body: body.body.trim(),
      createdAt: now,
      ...(mentions.length ? { mentions } : {}),
      ...(workRefs.length ? { workRefs } : {}),
    };
    const thread: SocialThread = {
      id,
      subjectKind,
      subjectId,
      projectId: gate.project.id,
      ...(subjectKind === 'session' ? { sessionId: subjectId } : {}),
      anchor,
      authorId: gate.user.id,
      authorName,
      authorKind: 'person',
      revision: 1,
      createdAt: now,
      updatedAt: now,
      messages: [message],
    };
    if (!readSocialThread(thread)) {
      return sendError(res, 400, 'INVALID_INPUT', 'Thread exceeds allowed limits.');
    }
    const created = await d.store.createSocialThread(thread);
    if (created === 'limit') return sendError(res, 409, 'COMMENT_LIMIT', 'This project has reached its thread limit.');
    if (created === 'exists') return sendError(res, 409, 'CONFLICT', 'That thread identifier is already used.');

    await d.audit(`user:${gate.user.id}`, 'social.thread.create', `project:${gate.project.id}`, {
      projectId: gate.project.id,
      threadId: thread.id,
      subjectKind: thread.subjectKind,
      subjectId: thread.subjectId,
      anchorKind: thread.anchor.kind,
      mentioned: mentions.map((m) => m.id),
    });
    service.emitThread(thread, { id: `act_${randomId(8)}`, action: 'social.thread.create', at: now });
    await recordAgentThreadWakeups({
      store: d.store,
      eventsHub: d.eventsHub,
      thread,
      message,
      senderActorId: gate.user.id,
      requestedMentions: requested,
    }).catch(() => {});
    sendJson(res, 201, { thread, notified: true });
  });

  router.add('POST', '/api/v1/projects/:id/threads/:threadId', async (req, res, ctx) => {
    const gate = await projectThreadGate(req, res, ctx.params.id!);
    if (!gate) return;
    if (!gate.enabled) return sendError(res, 403, 'FORBIDDEN', 'Threads are disabled.');
    if (!writeAllowed(res, gate.user.id)) return;

    const body = await readJson(req, COMMENT_BODY_BYTES);
    if (!isRecord(body) || typeof body.action !== 'string') {
      return sendError(res, 400, 'INVALID_INPUT', 'A thread action is required.');
    }
    if (body.revision !== undefined && !Number.isSafeInteger(body.revision)) {
      return sendError(res, 400, 'INVALID_INPUT', 'revision must be an integer.');
    }
    const workRefs = body.workRefs === undefined ? undefined : readWorkRefs(body.workRefs);
    if (workRefs === null) {
      return sendError(res, 400, 'INVALID_INPUT', 'workRefs must be a list of at most 8 work references.');
    }
    const requested =
      body.mentions === undefined || !['reply', 'edit'].includes(body.action)
        ? undefined
        : readMentionRequest(body.mentions);
    if (requested === null) {
      return sendError(res, 400, 'INVALID_INPUT', 'mentions must be a list of at most 10 identifiers.');
    }

    const found = await service.findUnifiedThread(ctx.params.threadId!);
    if (!found || found.thread.projectId !== gate.project.id) {
      return sendError(res, 404, 'NOT_FOUND', 'Thread not found in this project.');
    }
    const previous = found.thread;
    if (previous.sessionId) {
      if (
        !evaluate(
          principalOf(gate.user),
          'session.view',
          [`session:${previous.sessionId}`, `project:${gate.project.id}`, '*'],
          gate.grants,
        )
      ) {
        return sendError(res, 403, 'FORBIDDEN', 'Session access required.');
      }
    }

    if (body.action === 'reply' && body.messageId !== undefined && commentId(body.messageId)) {
      const existing = previous.messages.find((m) => m.id === body.messageId);
      if (existing) {
        if (existing.authorId === gate.user.id && existing.body === (typeof body.body === 'string' ? body.body.trim() : '')) {
          return sendJson(res, 200, { thread: previous, notified: true });
        }
        return sendError(res, 409, 'CONFLICT', 'That reply identifier is already used.');
      }
    }
    if (body.revision !== undefined && body.revision !== previous.revision) {
      return sendError(res, 409, 'COMMENT_CHANGED', 'This thread changed. Refresh it before sending.');
    }

    const now = new Date().toISOString();
    const next = structuredClone(previous);
    let written: SocialCommentMessage | undefined;
    let mentions: CommentMention[] = [];

    if (body.action === 'reply') {
      if (!gate.permissions.create) return sendError(res, 403, 'FORBIDDEN', 'Replying is not permitted here.');
      const msgId = body.messageId !== undefined ? body.messageId : `msg_${randomId(10)}`;
      if (!commentId(msgId) || !isBodyText(body.body)) {
        return sendError(res, 400, 'INVALID_INPUT', 'A valid reply body is required.');
      }
      if (next.messages.length >= COMMENT_MESSAGE_LIMIT) {
        return sendError(res, 409, 'COMMENT_LIMIT', 'This thread has reached its reply limit.');
      }
      mentions = await service.resolveProjectMentions(gate.project, gate.grants, gate.user.id, requested ?? []);
      written = {
        id: msgId,
        authorId: gate.user.id,
        authorName: mentionName(gate.user),
        authorKind: 'person',
        body: body.body.trim(),
        createdAt: now,
        ...(mentions.length ? { mentions } : {}),
        ...(workRefs && workRefs.length ? { workRefs } : {}),
      };
      next.messages.push(written);
    } else if (body.action === 'resolve' || body.action === 'reopen') {
      if (!(gate.permissions.resolveAny || (gate.permissions.create && previous.authorId === gate.user.id))) {
        return sendError(res, 403, 'FORBIDDEN', 'You cannot resolve this thread.');
      }
      if (body.action === 'resolve') {
        next.resolvedAt = now;
        next.resolvedBy = gate.user.id;
      } else {
        delete next.resolvedAt;
        delete next.resolvedBy;
      }
    } else if (body.action === 'edit' || body.action === 'delete') {
      const targetMsg = next.messages.find((m) => m.id === body.messageId);
      if (!targetMsg || targetMsg.deletedAt) return sendError(res, 404, 'NOT_FOUND', 'Message not found.');
      const isOwn = gate.permissions.editOwn && targetMsg.authorId === gate.user.id;
      if (!isOwn && !(body.action === 'delete' && gate.permissions.deleteAny)) {
        return sendError(res, 403, 'FORBIDDEN', 'You cannot change this message.');
      }
      if (body.action === 'edit') {
        if (!isBodyText(body.body)) return sendError(res, 400, 'INVALID_INPUT', 'A message body is required.');
        targetMsg.body = body.body.trim();
        targetMsg.editedAt = now;
        mentions =
          requested === undefined
            ? mentionsStillInBody(targetMsg.mentions, targetMsg.body)
            : await service.resolveProjectMentions(gate.project, gate.grants, gate.user.id, requested);
        if (mentions.length) targetMsg.mentions = mentions;
        else delete targetMsg.mentions;
        if (workRefs !== undefined) {
          if (workRefs.length) targetMsg.workRefs = workRefs;
          else delete targetMsg.workRefs;
        }
        written = targetMsg;
      } else {
        targetMsg.body = '';
        targetMsg.deletedAt = now;
        delete targetMsg.mentions;
        delete targetMsg.workRefs;
      }
    } else {
      return sendError(res, 400, 'INVALID_INPUT', 'Unknown thread action.');
    }

    next.revision += 1;
    next.updatedAt = now;
    if (JSON.stringify(next).length > COMMENT_THREAD_BYTES) {
      return sendError(res, 409, 'COMMENT_LIMIT', 'This thread is full.');
    }

    if (found.storage === 'canvas') {
      const canvasNext: CommentThread = {
        id: next.id,
        sessionId: found.canvas.sessionId,
        anchor: next.anchor as CommentThread['anchor'],
        authorId: next.authorId,
        authorName: next.authorName,
        revision: next.revision,
        createdAt: next.createdAt,
        updatedAt: next.updatedAt,
        ...(next.resolvedAt ? { resolvedAt: next.resolvedAt } : {}),
        ...(next.resolvedBy ? { resolvedBy: next.resolvedBy } : {}),
        messages: next.messages as unknown as CommentMessage[],
      };
      if (!readUnifiedSessionThread(canvasNext) || !(await d.store.casCommentThread(canvasNext, previous.revision))) {
        return sendError(res, 409, 'COMMENT_CHANGED', 'This thread changed. Refresh it before sending.');
      }
    } else {
      if (!readSocialThread(next) || !(await d.store.casSocialThread(next, previous.revision))) {
        return sendError(res, 409, 'COMMENT_CHANGED', 'This thread changed. Refresh it before sending.');
      }
    }

    await d.audit(`user:${gate.user.id}`, `social.thread.${body.action}`, `project:${gate.project.id}`, {
      projectId: gate.project.id,
      threadId: next.id,
      revision: next.revision,
      ...(written ? { mentioned: mentions.map((m) => m.id) } : {}),
    });
    service.emitThread(next, { id: `act_${randomId(8)}`, action: `social.thread.${body.action}`, at: now });
    if (written && (body.action === 'reply' || body.action === 'edit')) {
      await recordAgentThreadWakeups({
        store: d.store,
        eventsHub: d.eventsHub,
        thread: next,
        message: written,
        senderActorId: gate.user.id,
        requestedMentions: requested ?? [],
      }).catch(() => {});
    }
    sendJson(res, 200, { thread: next, notified: true });
  });

  router.add('POST', '/api/v1/projects/:id/thread-reads', async (req, res, ctx) => {
    const gate = await projectThreadGate(req, res, ctx.params.id!);
    if (!gate) return;
    if (!gate.enabled) return sendError(res, 403, 'FORBIDDEN', 'Threads are disabled.');
    if (!takeQuota(res, gate.user.id, [quotas.reads, 60])) return;
    const body = (await readJson(req, JSON_BODY_CONTROL_BYTES)) ?? {};
    if (!isRecord(body)) return sendError(res, 400, 'INVALID_INPUT', 'A JSON object is required.');
    const ids = body.threadIds;
    if (
      ids !== undefined &&
      (!Array.isArray(ids) || ids.length > COMMENT_READS_MAX_IDS || !ids.every((id) => commentId(id)))
    ) {
      return sendError(res, 400, 'INVALID_INPUT', `threadIds must be a list of at most ${COMMENT_READS_MAX_IDS} ids.`);
    }
    if (body.at !== undefined && !isIsoTime(body.at)) {
      return sendError(res, 400, 'INVALID_INPUT', 'at must be an ISO time.');
    }
    const { threads } = await service.listProjectThreadsForUser(gate.user, gate.project, gate.grants);
    const byId = new Map(threads.map((t) => [t.id, t]));
    const targetIds = ids === undefined ? [...byId.keys()] : [...new Set(ids as string[])];
    if (targetIds.some((id) => !byId.has(id))) {
      return sendError(res, 404, 'NOT_FOUND', 'Thread not found in this project.');
    }
    const nowMs = Date.now();
    const readAt = new Date(Math.min(isIsoTime(body.at) ? Date.parse(body.at) : nowMs, nowMs)).toISOString();
    if (targetIds.length) {
      await d.store.markSocialThreadsRead(
        gate.user.id,
        gate.project.id,
        targetIds.map((threadId) => ({ threadId, at: readAt })),
      );
      const bySession = new Map<string, string[]>();
      for (const tid of targetIds) {
        const t = byId.get(tid);
        if (t?.sessionId) {
          const list = bySession.get(t.sessionId) ?? [];
          list.push(tid);
          bySession.set(t.sessionId, list);
        }
      }
      for (const [sessionId, sThreadIds] of bySession) {
        await d.store.markCommentsRead(
          gate.user.id,
          sessionId,
          sThreadIds.map((threadId) => ({ threadId, at: readAt })),
        );
      }
      await d.store.deleteCommentNotices(gate.user.id, { threadIds: targetIds });
      d.presence.gateway()?.refreshInboxBadge(gate.user.id);
    }
    sendJson(res, 200, { readAt, count: targetIds.length });
  });

  router.add(
    'GET',
    '/api/v1/me/threads',
    async (req, res) => {
      const user = await requirePerson(req, res);
      if (!user) return;
      const [threads, reads] = await Promise.all([
        d.store.listParticipantSocialThreads(`user:${user.id}`),
        d.store.readSocialThreadReads(user.id, null),
      ]);
      sendJson(res, 200, { threads, reads });
    },
    { delivery: 'person-private' },
  );

  router.add('POST', '/api/v1/me/thread-reads', async (req, res) => {
    const user = await requirePerson(req, res);
    if (!user) return;
    if (!takeQuota(res, user.id, [quotas.reads, 60])) return;
    const body = (await readJson(req, JSON_BODY_CONTROL_BYTES)) ?? {};
    if (!isRecord(body)) return sendError(res, 400, 'INVALID_INPUT', 'A JSON object is required.');
    const ids = body.threadIds;
    if (
      ids !== undefined &&
      (!Array.isArray(ids) || ids.length > COMMENT_READS_MAX_IDS || !ids.every((id) => commentId(id)))
    ) {
      return sendError(res, 400, 'INVALID_INPUT', `threadIds must be a list of at most ${COMMENT_READS_MAX_IDS} ids.`);
    }
    if (body.at !== undefined && !isIsoTime(body.at)) {
      return sendError(res, 400, 'INVALID_INPUT', 'at must be an ISO time.');
    }
    const ownThreads = await d.store.listParticipantSocialThreads(`user:${user.id}`);
    const ownSet = new Set(ownThreads.map((t) => t.id));
    const targetIds = ids === undefined
      ? [...ownSet]
      : [...new Set((ids as string[]).filter((id) => ownSet.has(id)))];
    const nowMs = Date.now();
    const readAt = new Date(Math.min(isIsoTime(body.at) ? Date.parse(body.at) : nowMs, nowMs)).toISOString();
    if (targetIds.length) {
      await d.store.markSocialThreadsRead(
        user.id,
        null,
        targetIds.map((threadId) => ({ threadId, at: readAt })),
      );
      d.presence.gateway()?.refreshInboxBadge(user.id);
    }
    sendJson(res, 200, { readAt, count: targetIds.length });
  });

  router.add('POST', '/api/v1/me/threads', async (req, res) => {
    const user = await requirePerson(req, res);
    if (!user) return;
    if (!writeAllowed(res, user.id)) return;
    const body = await readJson(req, COMMENT_BODY_BYTES);
    if (!isRecord(body)) return sendError(res, 400, 'INVALID_INPUT', 'A JSON object is required.');

    // Updating or marking read an existing DM thread by threadId
    if (body.threadId !== undefined) {
      if (!commentId(body.threadId)) return sendError(res, 400, 'INVALID_INPUT', 'Invalid threadId.');
      const existing = await d.store.getSocialThread(body.threadId);
      if (!existing || existing.subjectKind !== 'dm' || !existing.participants?.includes(`user:${user.id}`)) {
        return sendError(res, 404, 'NOT_FOUND', 'Direct message thread not found.');
      }
      const action = typeof body.action === 'string' ? body.action : 'reply';
      if (action === 'read') {
        const readAt = new Date().toISOString();
        await d.store.markSocialThreadsRead(user.id, null, [{ threadId: existing.id, at: readAt }]);
        d.presence.gateway()?.refreshInboxBadge(user.id);
        return sendJson(res, 200, { readAt, threadId: existing.id });
      }
      if (body.revision !== undefined && body.revision !== existing.revision) {
        return sendError(res, 409, 'COMMENT_CHANGED', 'This thread changed. Refresh it before sending.');
      }
      const workRefs = body.workRefs === undefined ? undefined : readWorkRefs(body.workRefs);
      if (workRefs === null) return sendError(res, 400, 'INVALID_INPUT', 'workRefs must hold at most 8 references.');
      const now = new Date().toISOString();
      const next = structuredClone(existing);
      let written: SocialCommentMessage | undefined;
      if (action === 'reply') {
        const msgId = body.messageId !== undefined ? body.messageId : `msg_${randomId(10)}`;
        if (!commentId(msgId) || !isBodyText(body.body)) {
          return sendError(res, 400, 'INVALID_INPUT', 'A message body is required.');
        }
        const dup = existing.messages.find((m) => m.id === msgId);
        if (dup) {
          if (dup.authorId === user.id && dup.body === body.body.trim()) {
            return sendJson(res, 200, { thread: existing });
          }
          return sendError(res, 409, 'CONFLICT', 'Message identifier already used.');
        }
        if (next.messages.length >= COMMENT_MESSAGE_LIMIT) {
          return sendError(res, 409, 'COMMENT_LIMIT', 'This thread is full.');
        }
        written = {
          id: msgId,
          authorId: user.id,
          authorName: mentionName(user),
          authorKind: 'person',
          body: body.body.trim(),
          createdAt: now,
          ...(workRefs && workRefs.length ? { workRefs } : {}),
        };
        next.messages.push(written);
      } else if (action === 'edit' || action === 'delete') {
        const target = next.messages.find((m) => m.id === body.messageId);
        if (!target || target.deletedAt) return sendError(res, 404, 'NOT_FOUND', 'Message not found.');
        if (target.authorId !== user.id) return sendError(res, 403, 'FORBIDDEN', 'You can only edit your own message.');
        if (action === 'edit') {
          if (!isBodyText(body.body)) return sendError(res, 400, 'INVALID_INPUT', 'A message body is required.');
          target.body = body.body.trim();
          target.editedAt = now;
          if (workRefs !== undefined) {
            if (workRefs.length) target.workRefs = workRefs;
            else delete target.workRefs;
          }
          written = target;
        } else {
          target.body = '';
          target.deletedAt = now;
          delete target.workRefs;
        }
      } else {
        return sendError(res, 400, 'INVALID_INPUT', 'Unknown direct message action.');
      }
      next.revision += 1;
      next.updatedAt = now;
      if (!readSocialThread(next) || !(await d.store.casSocialThread(next, existing.revision))) {
        return sendError(res, 409, 'COMMENT_CHANGED', 'This thread changed. Refresh it before sending.');
      }
      await d.audit(`user:${user.id}`, `social.dm.${action}`, `user:${user.id}`, {
        threadId: next.id,
        revision: next.revision,
      });
      service.emitThread(next);
      if (written) {
        await recordAgentThreadWakeups({
          store: d.store,
          eventsHub: d.eventsHub,
          thread: next,
          message: written,
          senderActorId: user.id,
        }).catch(() => {});
      }
      return sendJson(res, 200, { thread: next });
    }

    // Creating or appending to a 1:1 DM by targetUserId or targetAgentId
    if (!isBodyText(body.body)) {
      return sendError(res, 400, 'INVALID_INPUT', 'A message body is required.');
    }
    const workRefs = readWorkRefs(body.workRefs);
    if (workRefs === null) {
      return sendError(res, 400, 'INVALID_INPUT', 'workRefs must hold at most 8 references.');
    }
    const anchorInput = isRecord(body.anchor) ? body.anchor : undefined;
    const rawTargetUser =
      typeof body.targetUserId === 'string'
        ? body.targetUserId
        : typeof anchorInput?.targetUserId === 'string'
          ? anchorInput.targetUserId
          : undefined;
    const rawTargetAgent =
      typeof body.targetAgentId === 'string'
        ? body.targetAgentId
        : typeof anchorInput?.targetAgentId === 'string'
          ? anchorInput.targetAgentId
          : undefined;

    if ((!rawTargetUser && !rawTargetAgent) || (rawTargetUser && rawTargetAgent)) {
      return sendError(res, 400, 'INVALID_INPUT', 'Specify either targetUserId or targetAgentId.');
    }

    let dmKey: string;
    let participants: [string, string];
    let dmAnchor: UnifiedCommentAnchor;

    if (rawTargetUser) {
      if (!interactionKey(rawTargetUser) || rawTargetUser === user.id || rawTargetUser.startsWith('svc_')) {
        return sendError(res, 400, 'INVALID_INPUT', 'Choose a colleague account.');
      }
      const colleague = await d.store.getUser(rawTargetUser);
      if (!colleague || colleague.disabledAt || colleague.id.startsWith('svc_')) {
        return sendError(res, 404, 'NOT_FOUND', 'Colleague not found.');
      }
      if (!(await service.usersShareProject(user, colleague))) {
        return sendError(res, 403, 'FORBIDDEN', 'Direct messages require at least one shared project.');
      }
      const pair = dmUsersKey(user.id, colleague.id);
      dmKey = pair.dmKey;
      participants = pair.participants;
      dmAnchor = { kind: 'general', channel: 'dm', targetUserId: colleague.id };
    } else {
      const invited = await service.resolveOwnInvitedAgent(user.id, rawTargetAgent!);
      if (!invited) {
        return sendError(res, 404, 'NOT_FOUND', 'Active agent invitation not found for your account.');
      }
      const pair = dmAgentKey(user.id, invited.id);
      dmKey = pair.dmKey;
      participants = pair.participants;
      dmAnchor = { kind: 'general', channel: 'dm', targetAgentId: invited.id };
    }

    const messageId = body.messageId !== undefined ? body.messageId : `msg_${randomId(10)}`;
    if (!commentId(messageId)) return sendError(res, 400, 'INVALID_INPUT', 'Invalid messageId.');
    const now = new Date().toISOString();
    const message: SocialCommentMessage = {
      id: messageId,
      authorId: user.id,
      authorName: mentionName(user),
      authorKind: 'person',
      body: body.body.trim(),
      createdAt: now,
      ...(workRefs.length ? { workRefs } : {}),
    };

    const existingDm = await d.store.getSocialThreadByDmKey(dmKey);
    if (existingDm) {
      const dup = existingDm.messages.find((m) => m.id === messageId);
      if (dup) {
        if (dup.authorId === user.id && dup.body === message.body) {
          return sendJson(res, 200, { thread: existingDm });
        }
        return sendError(res, 409, 'CONFLICT', 'Message identifier already used.');
      }
      if (existingDm.messages.length >= COMMENT_MESSAGE_LIMIT) {
        return sendError(res, 409, 'COMMENT_LIMIT', 'This thread is full.');
      }
      const next: SocialThread = {
        ...structuredClone(existingDm),
        revision: existingDm.revision + 1,
        updatedAt: now,
        messages: [...structuredClone(existingDm.messages), message],
      };
      if (!readSocialThread(next) || !(await d.store.casSocialThread(next, existingDm.revision))) {
        return sendError(res, 409, 'COMMENT_CHANGED', 'This thread changed. Retry your message.');
      }
      await d.audit(`user:${user.id}`, 'social.dm.reply', `user:${user.id}`, {
        threadId: next.id,
        revision: next.revision,
      });
      service.emitThread(next);
      await recordAgentThreadWakeups({
        store: d.store,
        eventsHub: d.eventsHub,
        thread: next,
        message,
        senderActorId: user.id,
      }).catch(() => {});
      return sendJson(res, 200, { thread: next });
    }

    const threadId = body.id !== undefined ? body.id : `thr_${randomId(10)}`;
    if (!commentId(threadId)) return sendError(res, 400, 'INVALID_INPUT', 'Invalid thread id.');
    const thread: SocialThread = {
      id: threadId,
      subjectKind: 'dm',
      subjectId: dmKey,
      projectId: null,
      dmKey,
      participants,
      anchor: dmAnchor,
      authorId: user.id,
      authorName: mentionName(user),
      authorKind: 'person',
      revision: 1,
      createdAt: now,
      updatedAt: now,
      messages: [message],
    };
    if (!readSocialThread(thread)) {
      return sendError(res, 400, 'INVALID_INPUT', 'Thread exceeds allowed limits.');
    }
    const created = await d.store.createSocialThread(thread);
    if (created !== 'created') {
      return sendError(res, 409, 'CONFLICT', 'Direct message thread already exists; retry.');
    }
    await d.audit(`user:${user.id}`, 'social.dm.create', `user:${user.id}`, {
      threadId: thread.id,
      revision: thread.revision,
    });
    service.emitThread(thread);
    await recordAgentThreadWakeups({
      store: d.store,
      eventsHub: d.eventsHub,
      thread,
      message,
      senderActorId: user.id,
    }).catch(() => {});
    sendJson(res, 201, { thread });
  });

  router.add(
    'GET',
    '/api/v1/projects/:id/activity',
    async (req, res, ctx) => {
      const user = await requirePerson(req, res);
      if (!user) return;
      if (d.config.policy.activity.mode === 'off') {
        return sendError(res, 403, 'ACTIVITY_DISABLED', 'Activity access is disabled by deployment policy.');
      }
      const projectId = ctx.params.id!;
      const [project, membership, grants] = await Promise.all([
        d.store.getProject(projectId),
        d.store.getProjectMember(projectId, user.id),
        d.store.listGrants(),
      ]);
      if (!project) return sendError(res, 404, 'NOT_FOUND', 'Project not found.');
      const access = effectiveProjectAccess(user, project, membership, grants);
      if (access === 'none') return sendError(res, 403, 'FORBIDDEN', 'Project access required.');

      const [auditEvents, summaries, users] = await Promise.all([
        d.store.listAudit(),
        d.store.listSessionSummaries(project.id),
        d.store.listUsers(),
      ]);
      const principal = principalOf(user);
      const visibleSessions = new Set(
        summaries
          .filter(
            (s) =>
              !s.deletedAt &&
              evaluate(principal, 'session.view', [`session:${s.id}`, `project:${project.id}`, '*'], grants),
          )
          .map((s) => s.id),
      );
      const allProjectSessions = new Set(summaries.map((s) => s.id));
      const macKey = deriveAuditMacKey(d.secrets.session);

      const scopedAudit: AuditEvent[] = [];
      for (const ev of auditEvents) {
        if (!PROJECT_ACTIVITY_PREFIXES.some((prefix) => ev.action.startsWith(prefix))) continue;
        const subject = ev.subject ?? '';
        let inProject = false;
        if (subject === `project:${project.id}`) {
          inProject = true;
        } else if (subject.startsWith('session:')) {
          const sid = subject.slice(8);
          if (!visibleSessions.has(sid)) continue;
          inProject = true;
        } else if (ev.payload?.projectId === project.id) {
          const payloadSession = typeof ev.payload.sessionId === 'string' ? ev.payload.sessionId : null;
          if (payloadSession && allProjectSessions.has(payloadSession) && !visibleSessions.has(payloadSession)) {
            continue;
          }
          inProject = true;
        }
        if (!inProject) continue;
        const scrubbed = privateAuditBody(
          {
            at: ev.at,
            actor: ev.actor,
            action: ev.action,
            subject: ev.subject ?? `project:${project.id}`,
            ...(ev.payload ? { payload: ev.payload } : {}),
          },
          macKey,
        );
        scopedAudit.push({
          ...ev,
          at: scrubbed.at,
          actor: scrubbed.actor,
          action: scrubbed.action,
          ...(scrubbed.subject ? { subject: scrubbed.subject } : {}),
          ...(scrubbed.payload ? { payload: scrubbed.payload } : {}),
        });
      }

      const nameById = new Map(users.map((u) => [u.id, nameWithoutEmail(u)]));
      const groupsByUser = new Map(users.map((u) => [u.id, u.groups]));
      const p = ctx.url.searchParams;
      const page = buildActivity(
        scopedAudit,
        [],
        nameById,
        {
          category: p.get('category'),
          actor: p.get('actor'),
          day: p.get('day'),
          q: p.get('q'),
          before: p.get('before'),
          limit: Number(p.get('limit') ?? 50),
        },
        groupsByUser,
      );
      sendJson(res, 200, { projectId: project.id, ...page });
    },
    { delivery: 'person-private' },
  );

  return service;
}
