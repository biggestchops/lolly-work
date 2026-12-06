// SPDX-License-Identifier: MPL-2.0
import { BROWSE_PRESENCE_VERSION, type BrowsePresence } from '@lolly-tools/core/collab-browse-v1';
import { sha256Hex } from '../lib/crypto.ts';
import type { SessionPresenceSnapshot } from '../collab/rooms.ts';
import { evaluate, type Role } from '../rbac/evaluate.ts';
import { effectiveProjectAccess } from '../rbac/project-access.ts';
import type { Store, UserRecord } from '../store/types.ts';

export const AGENT_IDLE_TTL_MS = 5 * 60_000;

const PALETTE = [
  '#0072B2',
  '#D55E00',
  '#009E73',
  '#CC79A7',
  '#E69F00',
  '#56B4E9',
  '#332288',
  '#882255',
] as const;

export function peerColor(id: string, preferred?: unknown): string {
  if (typeof preferred === 'string' && /^#[0-9a-f]{6}$/i.test(preferred)) return preferred;
  const byte = parseInt(sha256Hex(id).slice(0, 4), 16);
  return PALETTE[byte % PALETTE.length]!;
}

export interface WorkspacePeerSnapshot {
  seatId: string;
  id: string;
  name: string;
  color: string;
  kind: 'person' | 'agent';
  away: boolean;
  sponsorId?: string;
  agentPhase?: 'idle' | 'working' | 'paused';
  activity?: string;
  browse?: BrowsePresence;
}

export interface WorkspaceThreadEvent {
  t: 'thread-event';
  projectId: string | null;
  subjectKind: string;
  subjectId: string;
  threadId: string;
  revision: number;
  participants?: readonly string[];
}

export interface WorkspaceActivityEvent {
  t: 'activity-event';
  projectId: string;
  eventId: string;
  action: string;
  at: string;
}

export interface InternalAgentPeer {
  seatId: string;
  agentId: string;
  name: string;
  color: string;
  sponsorId: string;
  scope: 'account' | 'project' | 'document';
  scopeProjectId?: string;
  scopeSessionId?: string;
  agentPhase: 'idle' | 'working' | 'paused';
  activity?: string;
  browse?: BrowsePresence;
  inFlight: number;
  updatedAt: number;
  expiresAtMs: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export type AgentPresenceChange =
  | { type: 'update'; agent: InternalAgentPeer; snapshot: WorkspacePeerSnapshot }
  | { type: 'leave'; seatId: string; agentId: string };

export interface WorkspaceGatewayHooks {
  listHumanSeats(): WorkspacePeerSnapshot[];
  issueSocketTicket(cookie: string): string | null;
  emitThreadEvent(event: WorkspaceThreadEvent): void;
  emitActivityEvent(event: WorkspaceActivityEvent): void;
  refreshInboxBadge(userId: string): void;
}

export interface AgentWorkStart {
  agentId: string;
  label: string;
  sponsorId: string;
  scope: 'account' | 'project' | 'document';
  scopeProjectId?: string;
  scopeSessionId?: string;
  activity: string;
  browse?: BrowsePresence;
  expiresAt?: string;
}

export interface AgentPresenceReport {
  agentId: string;
  label: string;
  sponsorId: string;
  scope: 'account' | 'project' | 'document';
  scopeProjectId?: string;
  scopeSessionId?: string;
  phase?: 'idle' | 'working' | 'paused';
  activity?: string;
  browse?: BrowsePresence | null;
  expiresAt?: string;
}

export interface WorkspacePresenceRegistry {
  beginAgentWork(start: AgentWorkStart): void;
  endAgentWork(agentId: string): void;
  reportAgent(report: AgentPresenceReport): WorkspacePeerSnapshot;
  touchAgent(info: Omit<AgentWorkStart, 'activity'>): void;
  removeAgent(agentId: string): void;
  listAgents(): InternalAgentPeer[];
  onAgentChange(listener: (change: AgentPresenceChange) => void): () => void;
  attachGateway(hooks: WorkspaceGatewayHooks | null): void;
  gateway(): WorkspaceGatewayHooks | null;
  close(): void;
}

function toSnapshot(entry: InternalAgentPeer): WorkspacePeerSnapshot {
  return {
    seatId: entry.seatId,
    id: `agent:${entry.agentId}`,
    name: entry.name,
    color: entry.color,
    kind: 'agent',
    away: false,
    sponsorId: entry.sponsorId,
    agentPhase: entry.agentPhase,
    ...(entry.activity ? { activity: entry.activity } : {}),
    ...(entry.browse ? { browse: entry.browse } : {}),
  };
}

export function humanToolSummary(toolName: string): string {
  const summaries: Record<string, string> = {
    read_profile: 'Reading workspace profile',
    list_projects: 'Listing projects',
    list_project_sessions: 'Listing project documents',
    read_session: 'Reading document',
    read_project: 'Browsing project',
    read_document: 'Inspecting live document',
    apply_document_ops: 'Editing document',
    create_session: 'Creating document',
    create_folder: 'Creating folder',
    move_project_item: 'Organizing folder items',
    begin_asset_upload: 'Uploading project file',
    upload_asset_part: 'Uploading project file',
    finish_asset_upload: 'Finalizing project file',
    read_asset_part: 'Reading project file',
    list_threads: 'Checking threads',
    read_thread: 'Reading thread',
    post_thread_message: 'Replying in thread',
    resolve_thread: 'Updating thread status',
    report_agent_activity: 'Updating status',
    render_tool: 'Rendering output',
    get_render: 'Checking render output',
    list_tools: 'Browsing tools',
    describe_tool: 'Inspecting tool schema',
    search_assets: 'Searching catalog assets',
  };
  return summaries[toolName] ?? `Running ${toolName.replaceAll('_', ' ').slice(0, 60)}`;
}

export function buildAgentBrowse(opts: {
  projectId?: string;
  folderId?: string | null;
  sessionId?: string;
  fileId?: string;
  mode?: 'view' | 'edit';
  sponsorId: string;
  activity?: string;
}): BrowsePresence | undefined {
  if (!opts.projectId) return undefined;
  const open = opts.sessionId
    ? ({ kind: 'session', id: opts.sessionId, mode: opts.mode ?? 'view' } as const)
    : opts.fileId
      ? ({ kind: 'file', id: opts.fileId, mode: opts.mode ?? 'view' } as const)
      : undefined;
  return {
    v: BROWSE_PRESENCE_VERSION,
    projectId: opts.projectId,
    folderId: opts.folderId ?? null,
    ...(open ? { open } : {}),
    agent: {
      sponsorId: opts.sponsorId,
      ...(opts.activity ? { activity: opts.activity.slice(0, 120) } : {}),
    },
  };
}

export function createWorkspacePresenceRegistry(
  options: { idleTtlMs?: number; now?: () => number } = {},
): WorkspacePresenceRegistry {
  const idleTtlMs = options.idleTtlMs ?? AGENT_IDLE_TTL_MS;
  const now = options.now ?? Date.now;
  const agents = new Map<string, InternalAgentPeer>();
  const listeners = new Set<(change: AgentPresenceChange) => void>();
  let hooks: WorkspaceGatewayHooks | null = null;

  const notify = (change: AgentPresenceChange) => {
    for (const fn of listeners) {
      try {
        fn(change);
      } catch {
        /* listener isolation */
      }
    }
  };

  const scheduleIdleExpiry = (entry: InternalAgentPeer) => {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    const remainingCredMs = Number.isFinite(entry.expiresAtMs) ? Math.max(0, entry.expiresAtMs - now()) : idleTtlMs;
    const ttl = Math.min(idleTtlMs, remainingCredMs);
    if (ttl <= 0) {
      removeAgent(entry.agentId);
      return;
    }
    entry.idleTimer = setTimeout(() => {
      const current = agents.get(entry.agentId);
      if (current && current.inFlight === 0) removeAgent(entry.agentId);
    }, ttl);
    entry.idleTimer.unref?.();
  };

  const removeAgent = (agentId: string) => {
    const existing = agents.get(agentId);
    if (!existing) return;
    if (existing.idleTimer) clearTimeout(existing.idleTimer);
    agents.delete(agentId);
    notify({ type: 'leave', seatId: existing.seatId, agentId });
  };

  const sweepExpired = () => {
    const t = now();
    for (const [id, entry] of agents) {
      if (entry.expiresAtMs <= t || (entry.inFlight === 0 && t - entry.updatedAt >= idleTtlMs)) {
        removeAgent(id);
      }
    }
  };

  return {
    beginAgentWork(start) {
      sweepExpired();
      const t = now();
      const expiresAtMs = start.expiresAt && Number.isFinite(Date.parse(start.expiresAt))
        ? Date.parse(start.expiresAt)
        : t + 24 * 3_600_000;
      const prev = agents.get(start.agentId);
      if (prev?.idleTimer) clearTimeout(prev.idleTimer);
      const entry: InternalAgentPeer = {
        seatId: prev?.seatId ?? `ags_${start.agentId}`,
        agentId: start.agentId,
        name: start.label.slice(0, 80),
        color: prev?.color ?? peerColor(`agent:${start.agentId}`),
        sponsorId: start.sponsorId,
        scope: start.scope,
        ...(start.scopeProjectId ? { scopeProjectId: start.scopeProjectId } : {}),
        ...(start.scopeSessionId ? { scopeSessionId: start.scopeSessionId } : {}),
        agentPhase: 'working',
        activity: start.activity.slice(0, 120),
        ...(start.browse ? { browse: start.browse } : prev?.browse ? { browse: prev.browse } : {}),
        inFlight: (prev?.inFlight ?? 0) + 1,
        updatedAt: t,
        expiresAtMs,
      };
      agents.set(start.agentId, entry);
      notify({ type: 'update', agent: entry, snapshot: toSnapshot(entry) });
    },
    endAgentWork(agentId) {
      const entry = agents.get(agentId);
      if (!entry) return;
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      entry.updatedAt = now();
      if (entry.inFlight === 0) {
        entry.agentPhase = 'idle';
        delete entry.activity;
        if (entry.browse?.agent) {
          const { activity: _dropped, ...restAgent } = entry.browse.agent;
          entry.browse = { ...entry.browse, agent: restAgent };
        }
        scheduleIdleExpiry(entry);
        notify({ type: 'update', agent: entry, snapshot: toSnapshot(entry) });
      }
    },
    touchAgent(info) {
      sweepExpired();
      const prev = agents.get(info.agentId);
      if (prev) {
        prev.updatedAt = now();
        if (prev.inFlight === 0) scheduleIdleExpiry(prev);
        return;
      }
      const t = now();
      const expiresAtMs = info.expiresAt && Number.isFinite(Date.parse(info.expiresAt))
        ? Date.parse(info.expiresAt)
        : t + 24 * 3_600_000;
      const entry: InternalAgentPeer = {
        seatId: `ags_${info.agentId}`,
        agentId: info.agentId,
        name: info.label.slice(0, 80),
        color: peerColor(`agent:${info.agentId}`),
        sponsorId: info.sponsorId,
        scope: info.scope,
        ...(info.scopeProjectId ? { scopeProjectId: info.scopeProjectId } : {}),
        ...(info.scopeSessionId ? { scopeSessionId: info.scopeSessionId } : {}),
        agentPhase: 'idle',
        ...(info.browse ? { browse: info.browse } : {}),
        inFlight: 0,
        updatedAt: t,
        expiresAtMs,
      };
      agents.set(info.agentId, entry);
      scheduleIdleExpiry(entry);
      notify({ type: 'update', agent: entry, snapshot: toSnapshot(entry) });
    },
    reportAgent(report) {
      sweepExpired();
      const t = now();
      const prev = agents.get(report.agentId);
      if (prev?.idleTimer) clearTimeout(prev.idleTimer);
      const expiresAtMs = report.expiresAt && Number.isFinite(Date.parse(report.expiresAt))
        ? Date.parse(report.expiresAt)
        : prev?.expiresAtMs ?? t + 24 * 3_600_000;
      const nextBrowse = report.browse === null ? undefined : (report.browse ?? prev?.browse);
      const entry: InternalAgentPeer = {
        seatId: prev?.seatId ?? `ags_${report.agentId}`,
        agentId: report.agentId,
        name: report.label.slice(0, 80),
        color: prev?.color ?? peerColor(`agent:${report.agentId}`),
        sponsorId: report.sponsorId,
        scope: report.scope,
        ...(report.scopeProjectId ? { scopeProjectId: report.scopeProjectId } : {}),
        ...(report.scopeSessionId ? { scopeSessionId: report.scopeSessionId } : {}),
        agentPhase: report.phase ?? prev?.agentPhase ?? 'idle',
        ...(report.activity ? { activity: report.activity.slice(0, 120) } : {}),
        ...(nextBrowse ? { browse: nextBrowse } : {}),
        inFlight: prev?.inFlight ?? 0,
        updatedAt: t,
        expiresAtMs,
      };
      agents.set(report.agentId, entry);
      if (entry.inFlight === 0) scheduleIdleExpiry(entry);
      const snap = toSnapshot(entry);
      notify({ type: 'update', agent: entry, snapshot: snap });
      return snap;
    },
    removeAgent,
    listAgents() {
      sweepExpired();
      return [...agents.values()];
    },
    onAgentChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attachGateway(next) {
      hooks = next;
    },
    gateway() {
      return hooks;
    },
    close() {
      for (const entry of agents.values()) {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
      }
      agents.clear();
      listeners.clear();
      hooks = null;
    },
  };
}

export interface FencePeersOptions {
  store: Store;
  recipient: UserRecord;
  presence: WorkspacePresenceRegistry;
  projectPresence?: (projectId: string) => SessionPresenceSnapshot[];
  excludeSeatId?: string;
  projectFilter?: string;
  subscribedProjectIds?: ReadonlySet<string> | null;
}

/**
 * Compute the exact list of workspace peers visible to `recipient`, stripping
 * private project/session `browse` fields or omitting peers outside `recipient`'s
 * project reach so private identifiers never leak.
 */
export async function fenceWorkspacePeersForRecipient(opts: FencePeersOptions): Promise<WorkspacePeerSnapshot[]> {
  const { store, recipient, presence } = opts;
  const [grants, allProjects, recipientMemberships] = await Promise.all([
    store.listGrants(),
    store.listProjects(),
    store.listUserProjectMemberships(recipient.id),
  ]);
  const recipientMemberByProject = new Map(recipientMemberships.map((m) => [m.projectId, m]));
  const accessibleProjects = new Set<string>();
  const projectById = new Map(allProjects.map((p) => [p.id, p]));
  for (const proj of allProjects) {
    if (effectiveProjectAccess(recipient, proj, recipientMemberByProject.get(proj.id) ?? null, grants) !== 'none') {
      accessibleProjects.add(proj.id);
    }
  }
  const recipientPrincipal = { userId: recipient.id, groups: recipient.groups, role: recipient.role as Role };

  const sessionCache = new Map<string, Awaited<ReturnType<Store['getSession']>>>();
  const getSessionCached = async (id: string) => {
    if (!sessionCache.has(id)) sessionCache.set(id, await store.getSession(id));
    return sessionCache.get(id) ?? null;
  };

  const canSeeSession = async (projectId: string, sessionId: string): Promise<boolean> => {
    const session = await getSessionCached(sessionId);
    if (!session || session.deletedAt || session.projectId !== projectId) return false;
    return evaluate(recipientPrincipal, 'session.view', [`session:${session.id}`, `project:${projectId}`, '*'], grants);
  };

  const fenceBrowse = async (browse: BrowsePresence | undefined): Promise<BrowsePresence | undefined> => {
    if (!browse) return undefined;
    if (!accessibleProjects.has(browse.projectId)) return undefined;
    if (opts.projectFilter && browse.projectId !== opts.projectFilter) return undefined;
    if (opts.subscribedProjectIds && !opts.subscribedProjectIds.has(browse.projectId)) return undefined;
    if (browse.open?.kind === 'session') {
      if (!(await canSeeSession(browse.projectId, browse.open.id))) return undefined;
    }
    return browse;
  };

  const sharedUserCache = new Map<string, boolean>();
  const sharesAccessibleProjectWith = async (otherUserId: string): Promise<boolean> => {
    if (otherUserId === recipient.id) return !opts.projectFilter || accessibleProjects.has(opts.projectFilter);
    const cached = sharedUserCache.get(otherUserId);
    if (cached !== undefined) return cached;
    const [otherUser, otherMemberships] = await Promise.all([
      store.getUser(otherUserId),
      store.listUserProjectMemberships(otherUserId),
    ]);
    if (!otherUser || otherUser.disabledAt) {
      sharedUserCache.set(otherUserId, false);
      return false;
    }
    const byProj = new Map(otherMemberships.map((m) => [m.projectId, m]));
    let shared = false;
    for (const pid of accessibleProjects) {
      if (opts.projectFilter && pid !== opts.projectFilter) continue;
      if (opts.subscribedProjectIds && !opts.subscribedProjectIds.has(pid)) continue;
      const proj = projectById.get(pid);
      if (proj && effectiveProjectAccess(otherUser, proj, byProj.get(pid) ?? null, grants) !== 'none') {
        shared = true;
        break;
      }
    }
    sharedUserCache.set(otherUserId, shared);
    return shared;
  };

  const out: WorkspacePeerSnapshot[] = [];
  const seenSessionActors = new Set<string>();

  const humanSeats = presence.gateway()?.listHumanSeats() ?? [];
  for (const seat of humanSeats) {
    if (opts.excludeSeatId && seat.seatId === opts.excludeSeatId) continue;
    const browse = await fenceBrowse(seat.browse);
    if (browse) {
      if (browse.open?.kind === 'session') seenSessionActors.add(`person:${seat.id}:${browse.open.id}`);
      out.push({ ...seat, browse });
      continue;
    }
    if (opts.projectFilter) continue;
    if (await sharesAccessibleProjectWith(seat.id)) {
      const { browse: _stripped, ...withoutBrowse } = seat;
      out.push(withoutBrowse);
    }
  }

  for (const agent of presence.listAgents()) {
    if (opts.excludeSeatId && agent.seatId === opts.excludeSeatId) continue;
    const sponsor = await store.getUser(agent.sponsorId);
    if (!sponsor || sponsor.disabledAt) continue;
    const snap = {
      seatId: agent.seatId,
      id: `agent:${agent.agentId}`,
      name: agent.name,
      color: agent.color,
      kind: 'agent' as const,
      away: false,
      sponsorId: agent.sponsorId,
      agentPhase: agent.agentPhase,
      ...(agent.activity ? { activity: agent.activity } : {}),
    };
    const browse = await fenceBrowse(agent.browse);
    if (browse) {
      if (browse.open?.kind === 'session') seenSessionActors.add(`agent:${agent.agentId}:${browse.open.id}`);
      out.push({ ...snap, browse });
      continue;
    }
    if (!opts.projectFilter && recipient.id === agent.sponsorId) {
      out.push(snap);
      continue;
    }
    if (
      agent.scopeProjectId &&
      accessibleProjects.has(agent.scopeProjectId) &&
      (!opts.projectFilter || agent.scopeProjectId === opts.projectFilter) &&
      (!opts.subscribedProjectIds || opts.subscribedProjectIds.has(agent.scopeProjectId))
    ) {
      if (agent.scopeSessionId && !(await canSeeSession(agent.scopeProjectId, agent.scopeSessionId))) continue;
      out.push(snap);
    }
  }

  if (opts.projectPresence) {
    for (const pid of accessibleProjects) {
      if (opts.projectFilter && pid !== opts.projectFilter) continue;
      if (opts.subscribedProjectIds && !opts.subscribedProjectIds.has(pid)) continue;
      const roomRows = opts.projectPresence(pid);
      for (const room of roomRows) {
        if (!(await canSeeSession(pid, room.sessionId))) continue;
        for (const peer of room.peers) {
          if (peer.id.startsWith('guest:')) continue;
          const fullId = peer.kind === 'agent' && !peer.id.startsWith('agent:') ? `agent:${peer.id}` : peer.id;
          const rawAgentId = fullId.startsWith('agent:') ? fullId.slice(6) : peer.id;
          const actorKey =
            peer.kind === 'agent'
              ? `agent:${rawAgentId}:${room.sessionId}`
              : `person:${peer.id}:${room.sessionId}`;
          if (seenSessionActors.has(actorKey)) continue;
          seenSessionActors.add(actorKey);
          out.push({
            seatId: `collab_${room.sessionId}_${fullId}`,
            id: fullId,
            name: peer.name.slice(0, 100),
            color: peer.color ?? peerColor(fullId),
            kind: peer.kind,
            away: peer.away,
            ...(peer.kind === 'agent' ? { agentPhase: 'idle' as const } : {}),
            browse: {
              v: BROWSE_PRESENCE_VERSION,
              projectId: pid,
              folderId: null,
              open: {
                kind: 'session',
                id: room.sessionId,
                mode: peer.role === 'writer' ? 'edit' : 'view',
              },
            },
          });
        }
      }
    }
  }

  return out;
}

/** Validate that `sender` has access to `browse.projectId` (and `session.view` when `browse.open` names a session). */
export async function validateSenderBrowse(
  store: Store,
  sender: UserRecord,
  browse: BrowsePresence | null,
): Promise<BrowsePresence | null> {
  if (!browse) return null;
  const [project, membership, grants] = await Promise.all([
    store.getProject(browse.projectId),
    store.getProjectMember(browse.projectId, sender.id),
    store.listGrants(),
  ]);
  if (!project || effectiveProjectAccess(sender, project, membership, grants) === 'none') {
    return null;
  }
  if (browse.open?.kind === 'session') {
    const session = await store.getSession(browse.open.id);
    if (!session || session.deletedAt || session.projectId !== project.id) return null;
    const principal = { userId: sender.id, groups: sender.groups, role: sender.role as Role };
    if (!evaluate(principal, 'session.view', [`session:${session.id}`, `project:${project.id}`, '*'], grants)) {
      return null;
    }
  }
  // A human browse frame never carries an agent attribution block.
  const { agent: _ignored, ...clean } = browse;
  return clean;
}
