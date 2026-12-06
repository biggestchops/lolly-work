// SPDX-License-Identifier: MPL-2.0
import type { SocialSubjectKind, SocialCommentMessage, UnifiedCommentAnchor } from '../comments/social-types.ts';
import { evaluate } from '../rbac/evaluate.ts';
import { effectiveProjectAccess } from '../rbac/project-access.ts';
import type { Store } from '../store/types.ts';
import { accountAgentStanding, agentStanding, principalOf, projectAgentStanding } from './access.ts';

export const AGENT_EVENTS_URI = 'lolly-work://agent/events';
export const WAIT_FOR_EVENTS_MAX_MS = 25_000;
const SSE_HEARTBEAT_MS = 15_000;
const WAIT_RECHECK_MS = 250;

interface SseClient {
  checkStanding: () => Promise<boolean>;
  push: () => void;
  close: () => void;
  timer: ReturnType<typeof setInterval>;
}

interface EventWaiter {
  wake: () => void;
  revoke: () => void;
}

export interface AgentEventsHub {
  subscribeSse(
    agentId: string,
    checkStanding: () => Promise<boolean>,
    push: () => void,
    close: () => void,
  ): () => void;
  waitForEvents(
    agentId: string,
    timeoutMs: number,
    checkStanding: () => Promise<boolean>,
  ): Promise<'event' | 'timeout'>;
  notifyAgent(agentId: string): void;
  revokeAgent(agentId: string): void;
  close(): void;
}

export function createAgentEventsHub(): AgentEventsHub {
  const sseByAgent = new Map<string, Set<SseClient>>();
  const waitersByAgent = new Map<string, Set<EventWaiter>>();

  return {
    subscribeSse(agentId, checkStanding, push, close) {
      let active = true;
      const cleanup = () => {
        if (!active) return;
        active = false;
        clearInterval(client.timer);
        const set = sseByAgent.get(agentId);
        if (set) {
          set.delete(client);
          if (!set.size) sseByAgent.delete(agentId);
        }
      };
      const client: SseClient = {
        checkStanding,
        push,
        close: () => {
          cleanup();
          close();
        },
        timer: setInterval(() => {
          void checkStanding()
            .then((ok) => {
              if (!ok && active) client.close();
            })
            .catch(() => {
              if (active) client.close();
            });
        }, SSE_HEARTBEAT_MS),
      };
      client.timer.unref?.();
      let set = sseByAgent.get(agentId);
      if (!set) {
        set = new Set();
        sseByAgent.set(agentId, set);
      }
      set.add(client);
      return cleanup;
    },
    waitForEvents(agentId, timeoutMs, checkStanding) {
      const bounded = Math.min(Math.max(0, Math.trunc(timeoutMs)), WAIT_FOR_EVENTS_MAX_MS);
      if (bounded === 0) return Promise.resolve('timeout');
      return new Promise<'event' | 'timeout'>((resolve, reject) => {
        let settled = false;
        const finish = (outcome: 'event' | 'timeout' | 'revoked') => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          clearInterval(recheck);
          const set = waitersByAgent.get(agentId);
          if (set) {
            set.delete(waiter);
            if (!set.size) waitersByAgent.delete(agentId);
          }
          if (outcome === 'revoked') reject(new Error('AGENT_REVOKED'));
          else resolve(outcome);
        };
        const waiter: EventWaiter = {
          wake: () => finish('event'),
          revoke: () => finish('revoked'),
        };
        const deadline = setTimeout(() => finish('timeout'), bounded);
        deadline.unref?.();
        const recheck = setInterval(() => {
          void checkStanding()
            .then((ok) => {
              if (!ok) finish('revoked');
            })
            .catch(() => finish('revoked'));
        }, WAIT_RECHECK_MS);
        recheck.unref?.();
        let set = waitersByAgent.get(agentId);
        if (!set) {
          set = new Set();
          waitersByAgent.set(agentId, set);
        }
        set.add(waiter);
      });
    },
    notifyAgent(agentId) {
      const waiters = waitersByAgent.get(agentId);
      if (waiters) {
        for (const w of [...waiters]) w.wake();
      }
      const sseClients = sseByAgent.get(agentId);
      if (sseClients) {
        for (const client of [...sseClients]) {
          void client
            .checkStanding()
            .then((ok) => {
              if (!ok) client.close();
              else client.push();
            })
            .catch(() => client.close());
        }
      }
    },
    revokeAgent(agentId) {
      const waiters = waitersByAgent.get(agentId);
      if (waiters) {
        for (const w of [...waiters]) w.revoke();
      }
      const sseClients = sseByAgent.get(agentId);
      if (sseClients) {
        for (const client of [...sseClients]) client.close();
      }
    },
    close() {
      for (const set of waitersByAgent.values()) {
        for (const w of [...set]) w.wake();
      }
      waitersByAgent.clear();
      for (const set of sseByAgent.values()) {
        for (const client of [...set]) client.close();
      }
      sseByAgent.clear();
    },
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function bodyMentionsAgent(body: string, agentId: string, label: string): boolean {
  if (body.includes(`agent:${agentId}`) || body.includes(`@${agentId}`)) return true;
  const trimmed = label.trim();
  if (!trimmed) return false;
  const re = new RegExp(`(^|[\\s([{"'])@${escapeRegExp(trimmed)}(?=$|[\\s)\\]}"'.,!?;:])`, 'i');
  return re.test(body);
}

async function isAgentLiveById(store: Store, agentId: string): Promise<boolean> {
  if (agentId.startsWith('aag_')) {
    const rec = await store.getAccountAgent(agentId);
    return !!(rec && (await accountAgentStanding(store, rec)));
  }
  if (agentId.startsWith('pag_')) {
    const rec = await store.getProjectAgent(agentId);
    return !!(rec && (await projectAgentStanding(store, rec)));
  }
  if (agentId.startsWith('agt_')) {
    const rec = await store.getDocumentAgent(agentId);
    return !!(rec && (await agentStanding(store, rec)));
  }
  return false;
}

export interface WakeupCheckContext {
  store: Store;
  eventsHub?: AgentEventsHub;
  thread: {
    id: string;
    subjectKind: SocialSubjectKind;
    subjectId: string;
    projectId: string | null;
    sessionId?: string;
    anchor: UnifiedCommentAnchor;
    participants?: [string, string];
    messages: ReadonlyArray<Pick<SocialCommentMessage, 'id' | 'authorId' | 'deletedAt'>>;
  };
  message: Pick<SocialCommentMessage, 'id' | 'body' | 'createdAt'>;
  senderActorId: string;
  requestedMentions?: readonly string[];
}

export async function recordAgentThreadWakeups(ctx: WakeupCheckContext): Promise<string[]> {
  const { store, eventsHub, thread, message, senderActorId } = ctx;
  const woken: string[] = [];
  const requestedSet = new Set(
    (ctx.requestedMentions ?? []).map((m) => (m.startsWith('agent:') ? m.slice(6) : m)),
  );

  if (thread.subjectKind === 'dm') {
    const agentTargets = new Set<string>();
    for (const part of thread.participants ?? []) {
      if (part.startsWith('agent:')) agentTargets.add(part.slice(6));
    }
    if (thread.anchor.kind === 'general' && thread.anchor.targetAgentId) {
      const raw = thread.anchor.targetAgentId;
      agentTargets.add(raw.startsWith('agent:') ? raw.slice(6) : raw);
    }
    for (const agentId of agentTargets) {
      if (senderActorId === `agent:${agentId}` || senderActorId === agentId) continue;
      if (!(await isAgentLiveById(store, agentId))) continue;
      const inserted = await store.enqueueSocialAgentEvent({
        agentId,
        kind: 'dm',
        projectId: null,
        subjectKind: 'dm',
        subjectId: thread.subjectId,
        threadId: thread.id,
        messageId: message.id,
        actorId: senderActorId,
        createdAt: message.createdAt,
      });
      if (inserted) {
        woken.push(agentId);
        eventsHub?.notifyAgent(agentId);
      }
    }
    return woken;
  }

  if (!thread.projectId) return woken;
  const project = await store.getProject(thread.projectId);
  if (!project) return woken;
  const sessionId = thread.sessionId ?? (thread.subjectKind === 'session' ? thread.subjectId : undefined);
  const [projectAgents, docAgents, accountAgents, grants, session] = await Promise.all([
    store.listProjectAgents(project.id),
    sessionId ? store.listDocumentAgents(sessionId) : Promise.resolve([]),
    store.listAllAccountAgents(),
    store.listGrants(),
    sessionId ? store.getSession(sessionId) : Promise.resolve(null),
  ]);

  const nowMs = Date.now();
  const active = <T extends { revokedAt?: string; expiresAt: string }>(r: T) =>
    !r.revokedAt && Number.isFinite(Date.parse(r.expiresAt)) && Date.parse(r.expiresAt) > nowMs;

  const priorAgentAuthors = new Set<string>();
  for (const prior of thread.messages) {
    if (prior.id === message.id || prior.deletedAt) continue;
    if (prior.authorId.startsWith('agent:')) priorAgentAuthors.add(prior.authorId.slice(6));
  }
  const anchorTargetAgent =
    thread.anchor.kind === 'general' && thread.anchor.targetAgentId
      ? thread.anchor.targetAgentId.startsWith('agent:')
        ? thread.anchor.targetAgentId.slice(6)
        : thread.anchor.targetAgentId
      : undefined;

  const tryWake = async (agentId: string, label: string, verifyStanding: () => Promise<boolean>) => {
    if (senderActorId === `agent:${agentId}` || senderActorId === agentId) return;
    const isMention =
      requestedSet.has(agentId) ||
      anchorTargetAgent === agentId ||
      bodyMentionsAgent(message.body, agentId, label);
    const isReply = !isMention && priorAgentAuthors.has(agentId);
    if (!isMention && !isReply) return;
    if (!(await verifyStanding())) return;
    const inserted = await store.enqueueSocialAgentEvent({
      agentId,
      kind: isMention ? 'mention' : 'thread-reply',
      projectId: project.id,
      subjectKind: thread.subjectKind,
      subjectId: thread.subjectId,
      threadId: thread.id,
      messageId: message.id,
      actorId: senderActorId,
      createdAt: message.createdAt,
    });
    if (inserted) {
      woken.push(agentId);
      eventsHub?.notifyAgent(agentId);
    }
  };

  for (const rec of docAgents.filter(active)) {
    await tryWake(rec.id, rec.label, async () => !!(await agentStanding(store, rec)));
  }
  for (const rec of projectAgents.filter(active)) {
    await tryWake(rec.id, rec.label, async () => {
      const standing = await projectAgentStanding(store, rec);
      if (!standing) return false;
      if (session) {
        if (session.deletedAt || session.projectId !== project.id) return false;
        if (!evaluate(principalOf(standing.creator), 'session.view', [`session:${session.id}`, `project:${project.id}`, '*'], grants)) {
          return false;
        }
      }
      return true;
    });
  }
  for (const rec of accountAgents.filter(active)) {
    await tryWake(rec.id, rec.label, async () => {
      const standing = await accountAgentStanding(store, rec);
      if (!standing) return false;
      const membership = await store.getProjectMember(project.id, standing.creator.id);
      if (effectiveProjectAccess(standing.creator, project, membership, grants) === 'none') return false;
      if (session) {
        if (session.deletedAt || session.projectId !== project.id) return false;
        if (!evaluate(principalOf(standing.creator), 'session.view', [`session:${session.id}`, `project:${project.id}`, '*'], grants)) {
          return false;
        }
      }
      return true;
    });
  }

  return woken;
}
