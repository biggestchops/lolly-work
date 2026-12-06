// SPDX-License-Identifier: MPL-2.0
import { interactionKey } from '@lolly-tools/core/canvas-interaction-v1';
import {
  COMMENT_BODY_LIMIT,
  COMMENT_MENTION_LIMIT,
  COMMENT_MESSAGE_LIMIT,
  COMMENT_THREAD_BYTES,
  commentId,
  readCommentAnchor,
  type CommentAnchor,
  type CommentMention,
  type CommentThread,
} from '@lolly-tools/core/canvas-review-v1';

export const SOCIAL_THREAD_LIMIT = 500;
export const WORK_REF_LIMIT = 8;

export type SocialSubjectKind = 'session' | 'file' | 'folder' | 'project' | 'campaign-cell' | 'dm';
export const SOCIAL_SUBJECT_KINDS: readonly SocialSubjectKind[] = [
  'session',
  'file',
  'folder',
  'project',
  'campaign-cell',
  'dm',
];

export type WorkRefKind = 'session' | 'file' | 'folder' | 'asset' | 'tool' | 'cell';
export const WORK_REF_KINDS: readonly WorkRefKind[] = [
  'session',
  'file',
  'folder',
  'asset',
  'tool',
  'cell',
];

export interface WorkRef {
  kind: WorkRefKind;
  id: string;
  projectId?: string;
  label: string;
  routeHash?: string;
}

export type UnifiedCommentAnchor =
  | CommentAnchor
  | {
      kind: 'general';
      channel?: 'project' | 'folder' | 'session' | 'dm';
      targetAgentId?: string;
      targetUserId?: string;
    }
  | {
      kind: 'input';
      surface: string;
      inputId: string;
      blockId?: string;
      field?: string;
      label?: string;
    }
  | {
      kind: 'file';
      surface: string;
      page?: number;
      x?: number;
      y?: number;
      w?: number;
      h?: number;
      timeSec?: number;
    }
  | {
      kind: 'cell';
      surface: string;
      cellCoordinate: string;
      stepId?: string;
    };

export interface SocialCommentMessage {
  id: string;
  authorId: string;
  authorName: string;
  authorKind?: 'person' | 'agent';
  body: string;
  createdAt: string;
  editedAt?: string;
  deletedAt?: string;
  mentions?: CommentMention[];
  workRefs?: WorkRef[];
}

export interface SocialThread {
  id: string;
  subjectKind: SocialSubjectKind;
  subjectId: string;
  projectId: string | null;
  sessionId?: string;
  anchor: UnifiedCommentAnchor;
  authorId: string;
  authorName: string;
  authorKind?: 'person' | 'agent';
  revision: number;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  dmKey?: string;
  participants?: [string, string];
  messages: SocialCommentMessage[];
}

export type SocialAgentEventKind = 'dm' | 'mention' | 'thread-reply';

export interface SocialAgentEvent {
  seq: number;
  agentId: string;
  kind: SocialAgentEventKind;
  projectId: string | null;
  subjectKind: SocialSubjectKind;
  subjectId: string;
  threadId: string;
  messageId: string;
  actorId: string;
  createdAt: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

const isIsoDate = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 32 && Number.isFinite(Date.parse(v));

const isCleanLabel = (v: unknown, max = 200): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f\u007f-\u009f]/.test(v);

const isFiniteBounded = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

export function readWorkRefs(value: unknown): WorkRef[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > WORK_REF_LIMIT) return null;
  const out: WorkRef[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) return null;
    if (!WORK_REF_KINDS.includes(raw.kind as WorkRefKind)) return null;
    if (!interactionKey(raw.id) || raw.id.length > 160) return null;
    if (!isCleanLabel(raw.label, 200)) return null;
    if (raw.projectId !== undefined && (!interactionKey(raw.projectId) || raw.projectId.length > 80)) return null;
    if (raw.routeHash !== undefined) {
      if (typeof raw.routeHash !== 'string' || raw.routeHash.length > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(raw.routeHash)) {
        return null;
      }
      if (!raw.routeHash.startsWith('#') && !raw.routeHash.startsWith('/')) return null;
    }
    out.push({
      kind: raw.kind as WorkRefKind,
      id: raw.id,
      label: raw.label.trim(),
      ...(raw.projectId !== undefined ? { projectId: raw.projectId } : {}),
      ...(raw.routeHash !== undefined ? { routeHash: raw.routeHash } : {}),
    });
  }
  return out;
}

export function readUnifiedCommentAnchor(value: unknown): UnifiedCommentAnchor | null {
  if (!isRecord(value) || typeof value.kind !== 'string') return null;
  if (value.kind === 'canvas' || value.kind === 'object') {
    return readCommentAnchor(value);
  }
  if (value.kind === 'general') {
    const channel = value.channel;
    if (channel !== undefined && !['project', 'folder', 'session', 'dm'].includes(String(channel))) return null;
    if (value.targetAgentId !== undefined && (!interactionKey(value.targetAgentId) || value.targetAgentId.length > 96)) return null;
    if (value.targetUserId !== undefined && (!interactionKey(value.targetUserId) || value.targetUserId.length > 96)) return null;
    return {
      kind: 'general',
      ...(channel !== undefined ? { channel: channel as 'project' | 'folder' | 'session' | 'dm' } : {}),
      ...(value.targetAgentId !== undefined ? { targetAgentId: value.targetAgentId } : {}),
      ...(value.targetUserId !== undefined ? { targetUserId: value.targetUserId } : {}),
    };
  }
  if (value.kind === 'input') {
    if (!interactionKey(value.surface) || !interactionKey(value.inputId)) return null;
    if (value.blockId !== undefined && !interactionKey(value.blockId)) return null;
    if (value.field !== undefined && !interactionKey(value.field)) return null;
    if (value.label !== undefined && !isCleanLabel(value.label, 200)) return null;
    return {
      kind: 'input',
      surface: value.surface,
      inputId: value.inputId,
      ...(value.blockId !== undefined ? { blockId: value.blockId } : {}),
      ...(value.field !== undefined ? { field: value.field } : {}),
      ...(value.label !== undefined ? { label: value.label.trim() } : {}),
    };
  }
  if (value.kind === 'file') {
    if (!interactionKey(value.surface)) return null;
    if (value.page !== undefined && (!Number.isSafeInteger(value.page) || Number(value.page) < 1 || Number(value.page) > 100_000)) return null;
    if (value.x !== undefined && !isFiniteBounded(value.x, -1e6, 1e6)) return null;
    if (value.y !== undefined && !isFiniteBounded(value.y, -1e6, 1e6)) return null;
    if (value.w !== undefined && !isFiniteBounded(value.w, 0, 1e6)) return null;
    if (value.h !== undefined && !isFiniteBounded(value.h, 0, 1e6)) return null;
    if (value.timeSec !== undefined && !isFiniteBounded(value.timeSec, 0, 864_000)) return null;
    return {
      kind: 'file',
      surface: value.surface,
      ...(value.page !== undefined ? { page: Number(value.page) } : {}),
      ...(value.x !== undefined ? { x: Number(value.x) } : {}),
      ...(value.y !== undefined ? { y: Number(value.y) } : {}),
      ...(value.w !== undefined ? { w: Number(value.w) } : {}),
      ...(value.h !== undefined ? { h: Number(value.h) } : {}),
      ...(value.timeSec !== undefined ? { timeSec: Number(value.timeSec) } : {}),
    };
  }
  if (value.kind === 'cell') {
    if (!interactionKey(value.surface) || !interactionKey(value.cellCoordinate)) return null;
    if (value.stepId !== undefined && !interactionKey(value.stepId)) return null;
    return {
      kind: 'cell',
      surface: value.surface,
      cellCoordinate: value.cellCoordinate,
      ...(value.stepId !== undefined ? { stepId: value.stepId } : {}),
    };
  }
  return null;
}

function readMentions(value: unknown): CommentMention[] {
  const mentions: CommentMention[] = [];
  if (!Array.isArray(value)) return mentions;
  for (const entry of value) {
    if (mentions.length >= COMMENT_MENTION_LIMIT) break;
    if (
      !isRecord(entry) ||
      !interactionKey(entry.id) ||
      typeof entry.name !== 'string' ||
      !entry.name.length ||
      entry.name.length > 256 ||
      mentions.some((m) => m.id === entry.id)
    ) {
      continue;
    }
    mentions.push({ id: entry.id, name: entry.name });
  }
  return mentions;
}

export function readSocialMessage(value: unknown): SocialCommentMessage | null {
  if (!isRecord(value)) return null;
  if (
    !commentId(value.id) ||
    !interactionKey(value.authorId) ||
    typeof value.authorName !== 'string' ||
    value.authorName.length > 256 ||
    typeof value.body !== 'string' ||
    value.body.length > COMMENT_BODY_LIMIT ||
    (!value.deletedAt && !value.body.trim()) ||
    !isIsoDate(value.createdAt) ||
    (value.editedAt !== undefined && !isIsoDate(value.editedAt)) ||
    (value.deletedAt !== undefined && !isIsoDate(value.deletedAt)) ||
    (value.authorKind !== undefined && value.authorKind !== 'person' && value.authorKind !== 'agent')
  ) {
    return null;
  }
  const workRefs = readWorkRefs(value.workRefs);
  if (workRefs === null) return null;
  const mentions = readMentions(value.mentions);
  return {
    id: value.id,
    authorId: value.authorId,
    authorName: value.authorName,
    ...(value.authorKind ? { authorKind: value.authorKind } : {}),
    body: value.body,
    createdAt: value.createdAt,
    ...(isIsoDate(value.editedAt) ? { editedAt: value.editedAt } : {}),
    ...(isIsoDate(value.deletedAt) ? { deletedAt: value.deletedAt } : {}),
    ...(mentions.length ? { mentions } : {}),
    ...(workRefs.length ? { workRefs } : {}),
  };
}

/** Validate a session comment thread allowing widened anchors, workRefs and authorKind. */
export function readUnifiedSessionThread(
  value: unknown,
): (Omit<CommentThread, 'anchor' | 'messages'> & { anchor: UnifiedCommentAnchor; messages: SocialCommentMessage[]; authorKind?: 'person' | 'agent' }) | null {
  if (!isRecord(value)) return null;
  const anchor = readUnifiedCommentAnchor(value.anchor);
  if (
    !anchor ||
    !commentId(value.id) ||
    !interactionKey(value.sessionId) ||
    !interactionKey(value.authorId) ||
    typeof value.authorName !== 'string' ||
    value.authorName.length > 256 ||
    !isIsoDate(value.createdAt) ||
    !isIsoDate(value.updatedAt) ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    (value.authorKind !== undefined && value.authorKind !== 'person' && value.authorKind !== 'agent') ||
    !Array.isArray(value.messages) ||
    !value.messages.length ||
    value.messages.length > COMMENT_MESSAGE_LIMIT ||
    JSON.stringify(value).length > COMMENT_THREAD_BYTES
  ) {
    return null;
  }
  const messages: SocialCommentMessage[] = [];
  for (const raw of value.messages) {
    const parsed = readSocialMessage(raw);
    if (!parsed) return null;
    messages.push(parsed);
  }
  if (
    new Set(messages.map((m) => m.id)).size !== messages.length ||
    (value.resolvedAt !== undefined && !isIsoDate(value.resolvedAt)) ||
    (value.resolvedBy !== undefined && !interactionKey(value.resolvedBy))
  ) {
    return null;
  }
  return {
    id: value.id,
    sessionId: value.sessionId,
    anchor,
    authorId: value.authorId,
    authorName: value.authorName,
    ...(value.authorKind ? { authorKind: value.authorKind } : {}),
    revision: value.revision,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    messages,
    ...(isIsoDate(value.resolvedAt) ? { resolvedAt: value.resolvedAt } : {}),
    ...(interactionKey(value.resolvedBy) ? { resolvedBy: value.resolvedBy } : {}),
  };
}

export function readSocialThread(value: unknown): SocialThread | null {
  if (!isRecord(value)) return null;
  const anchor = readUnifiedCommentAnchor(value.anchor);
  if (
    !anchor ||
    !commentId(value.id) ||
    !SOCIAL_SUBJECT_KINDS.includes(value.subjectKind as SocialSubjectKind) ||
    !interactionKey(value.subjectId) ||
    (value.projectId !== null && !interactionKey(value.projectId)) ||
    (value.sessionId !== undefined && !interactionKey(value.sessionId)) ||
    !interactionKey(value.authorId) ||
    typeof value.authorName !== 'string' ||
    value.authorName.length > 256 ||
    (value.authorKind !== undefined && value.authorKind !== 'person' && value.authorKind !== 'agent') ||
    !isIsoDate(value.createdAt) ||
    !isIsoDate(value.updatedAt) ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !Array.isArray(value.messages) ||
    !value.messages.length ||
    value.messages.length > COMMENT_MESSAGE_LIMIT ||
    JSON.stringify(value).length > COMMENT_THREAD_BYTES
  ) {
    return null;
  }
  const messages: SocialCommentMessage[] = [];
  for (const raw of value.messages) {
    const parsed = readSocialMessage(raw);
    if (!parsed) return null;
    messages.push(parsed);
  }
  if (
    new Set(messages.map((m) => m.id)).size !== messages.length ||
    (value.resolvedAt !== undefined && !isIsoDate(value.resolvedAt)) ||
    (value.resolvedBy !== undefined && !interactionKey(value.resolvedBy))
  ) {
    return null;
  }
  let participants: [string, string] | undefined;
  if (value.participants !== undefined) {
    if (
      !Array.isArray(value.participants) ||
      value.participants.length !== 2 ||
      !interactionKey(value.participants[0]) ||
      !interactionKey(value.participants[1])
    ) {
      return null;
    }
    participants = [value.participants[0], value.participants[1]];
  }
  if (value.dmKey !== undefined && !interactionKey(value.dmKey)) return null;
  return {
    id: value.id,
    subjectKind: value.subjectKind as SocialSubjectKind,
    subjectId: value.subjectId,
    projectId: value.projectId,
    ...(value.sessionId !== undefined ? { sessionId: value.sessionId } : {}),
    anchor,
    authorId: value.authorId,
    authorName: value.authorName,
    ...(value.authorKind ? { authorKind: value.authorKind } : {}),
    revision: value.revision,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(isIsoDate(value.resolvedAt) ? { resolvedAt: value.resolvedAt } : {}),
    ...(interactionKey(value.resolvedBy) ? { resolvedBy: value.resolvedBy } : {}),
    ...(value.dmKey !== undefined ? { dmKey: value.dmKey } : {}),
    ...(participants ? { participants } : {}),
    messages,
  };
}

export function sessionThreadToSocialThread(thread: CommentThread, projectId: string): SocialThread {
  const raw = thread as unknown as {
    anchor: UnifiedCommentAnchor;
    authorKind?: 'person' | 'agent';
    messages: SocialCommentMessage[];
  };
  return {
    id: thread.id,
    subjectKind: 'session',
    subjectId: thread.sessionId,
    projectId,
    sessionId: thread.sessionId,
    anchor: raw.anchor,
    authorId: thread.authorId,
    authorName: thread.authorName,
    ...(raw.authorKind ? { authorKind: raw.authorKind } : {}),
    revision: thread.revision,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    ...(thread.resolvedAt ? { resolvedAt: thread.resolvedAt } : {}),
    ...(thread.resolvedBy ? { resolvedBy: thread.resolvedBy } : {}),
    messages: raw.messages,
  };
}
