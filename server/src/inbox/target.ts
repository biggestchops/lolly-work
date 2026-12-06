/**
 * Message bridge audience targeting (plans/10 §2): groups × engine-version
 * range × shell selectors decide who sees a message. Version comparison is
 * plain dotted-numeric (engine versions are simple semver-shaped strings).
 */

export interface Audience {
  groups?: string[]; // '*' wildcard
  minEngine?: string | null;
  maxEngine?: string | null;
  shells?: string[];
  /** When set, an additional selector: only these user ids match (ANDs with the rest). */
  users?: string[];
}

export interface Message {
  id: string;
  /** `announcement`/`upgrade`/`policy` are composed in the console; the rest are
   *  system-generated on the same pipe - `approval`/`expiry` from plans/05/06,
   *  `collab` from a live-room invite (plans/14 §6, OSS plans/100 §7 item 9),
   *  `share` when someone adds you to a project (plans/74), `request` when
   *  someone asks for access and you may answer, and `notice` for the rest of
   *  the people notices (an answer, an accepted invitation, a welcome; built
   *  in access/messages.ts, sent through notify/people.ts). */
  kind: 'announcement' | 'upgrade' | 'policy' | 'approval' | 'expiry' | 'collab' | 'share' | 'request' | 'notice';
  severity: 'info' | 'action' | 'blocking';
  audience: Audience;
  title: string;
  body?: string;
  cta?: { label: string; url: string };
  /**
   * Machine-readable payload for a system-generated message, so a client can act
   * on it rather than parse the copy - e.g. a collab invite's `sessionId`, from
   * which the shell builds its own deep link (the server has no shell route to
   * bake in). String values only: this is a routing hint, never a document.
   */
  data?: Record<string, string>;
  startsAt?: string;
  endsAt?: string;
  dismissible?: boolean;
  /** Whether this item waits on the reader's move (`'you'`) or is informational (`null`). */
  awaits?: 'you' | null;
}

const TERMINAL_APPROVAL_STATES = new Set<string>([
  'approved',
  'rejected',
  'withdrawn',
  'live',
  'returned',
  'delivered',
  'failed',
  'cancelled',
]);

/**
 * Resolve whether an inbox message waits on the reader's move (`'you'`) or is
 * informational (`null`). Preserves an explicit `awaits` value when present.
 */
export function messageAwaits(msg: {
  kind: Message['kind'] | 'comment';
  severity: Message['severity'];
  data?: Record<string, string>;
  awaits?: 'you' | null;
}): 'you' | null {
  if (msg.awaits === 'you' || msg.awaits === null) return msg.awaits;
  if (msg.kind === 'request' || msg.kind === 'share' || msg.kind === 'collab') return 'you';
  if (msg.kind === 'comment') return msg.data?.['kind'] === 'comment-mention' ? 'you' : null;
  if (msg.kind === 'approval') {
    if (msg.severity === 'info') return null;
    const state = msg.data?.['state'];
    if (state && TERMINAL_APPROVAL_STATES.has(state)) return null;
    return 'you';
  }
  if (msg.kind === 'notice') return msg.data?.['kind'] === 'batch-ready' ? 'you' : null;
  return null;
}

/**
 * End open reviewer request messages for an approval (`endsAt = now`),
 * matching `retireRequestNotice` in `access/requests.ts`. When an approval
 * advances to a later step without reaching a terminal state, only messages
 * for completed steps are retired; when a quorum step stays open on the same
 * step, the acting reviewer's copy is acknowledged.
 */
export async function retireApprovalNotices(
  store: {
    listMessages(): Promise<Message[]>;
    putMessage(msg: Message): Promise<void>;
    ackMessage(messageId: string, userId: string): Promise<void>;
  },
  approvalId: string,
  opts: { completedBeforeStep?: number; actorId?: string; now?: Date } = {},
): Promise<void> {
  const nowMs = (opts.now ?? new Date()).getTime();
  const nowIso = new Date(nowMs).toISOString();
  for (const m of await store.listMessages()) {
    if (m.kind !== 'approval' || m.data?.['approvalId'] !== approvalId) continue;
    if (messageAwaits(m) !== 'you') continue;
    if (m.endsAt && Date.parse(m.endsAt) <= nowMs) continue;
    if (opts.completedBeforeStep === undefined) {
      await store.putMessage({ ...m, endsAt: nowIso });
      continue;
    }
    const msgStep = m.data?.['stepIndex'] !== undefined ? Number(m.data['stepIndex']) : 0;
    if (Number.isFinite(msgStep) && msgStep < opts.completedBeforeStep) {
      await store.putMessage({ ...m, endsAt: nowIso });
    } else if (opts.actorId) {
      await store.ackMessage(m.id, opts.actorId);
    }
  }
}

export interface ClientCtx {
  groups: string[];
  /** A partner programme member (plans/82 M1): an audience of everyone (`*`)
   *  does not reach them; a message reaches them when its groups name one of
   *  theirs or it is addressed to them by id. */
  programmeScoped?: boolean;
  shell?: string;
  engineVersion?: string;
  userId?: string;
}

/** Compare dotted numeric versions: -1 | 0 | 1. Missing segments are 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function audienceMatches(audience: Audience, client: ClientCtx): boolean {
  const groups = audience.groups ?? ['*'];
  const named = groups.some((g) => client.groups.includes(g));
  if (client.programmeScoped) {
    if (!named && !(client.userId && audience.users?.includes(client.userId))) return false;
  } else if (!groups.includes('*') && !named) return false;
  // Per-user targeting (e.g. an approval routed to its nominees): narrows further.
  if (audience.users?.length && (!client.userId || !audience.users.includes(client.userId))) return false;
  if (audience.shells?.length && (!client.shell || !audience.shells.includes(client.shell))) return false;
  if (audience.minEngine || audience.maxEngine) {
    // Version-scoped messages only reach clients whose version we can see.
    if (!client.engineVersion) return false;
    if (audience.minEngine && compareVersions(client.engineVersion, audience.minEngine) < 0) return false;
    if (audience.maxEngine && compareVersions(client.engineVersion, audience.maxEngine) > 0) return false;
  }
  return true;
}

/** A message is live between startsAt and endsAt (both optional). */
export function messageLive(msg: Message, now = new Date()): boolean {
  const t = now.getTime();
  if (msg.startsAt && Date.parse(msg.startsAt) > t) return false;
  if (msg.endsAt && Date.parse(msg.endsAt) <= t) return false;
  return true;
}

export function targetedMessages(messages: Message[], client: ClientCtx, acked: Set<string>, now = new Date()): Message[] {
  return messages.filter((m) => messageLive(m, now) && !acked.has(m.id) && audienceMatches(m.audience, client));
}
