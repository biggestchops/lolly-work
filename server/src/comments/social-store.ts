// SPDX-License-Identifier: MPL-2.0
import { inTransaction, type RenderDatabase } from '../renders/batch-postgres.ts';
import {
  SOCIAL_THREAD_LIMIT,
  type SocialAgentEvent,
  type SocialSubjectKind,
  type SocialThread,
} from './social-types.ts';

export interface SocialStore {
  getSocialThread(id: string): Promise<SocialThread | null>;
  getSocialThreadByDmKey(dmKey: string): Promise<SocialThread | null>;
  listProjectSocialThreads(
    projectId: string,
    filter?: { subjectKind?: SocialSubjectKind; subjectId?: string },
  ): Promise<SocialThread[]>;
  listParticipantSocialThreads(principalKey: string): Promise<SocialThread[]>;
  createSocialThread(thread: SocialThread): Promise<'created' | 'exists' | 'limit'>;
  casSocialThread(thread: SocialThread, expectedRevision: number): Promise<boolean>;
  readSocialThreadReads(principalId: string, projectId?: string | null): Promise<Record<string, string>>;
  markSocialThreadsRead(
    principalId: string,
    projectId: string | null,
    items: Array<{ threadId: string; at: string }>,
  ): Promise<void>;
  enqueueSocialAgentEvent(event: Omit<SocialAgentEvent, 'seq'>): Promise<SocialAgentEvent | null>;
  listSocialAgentEvents(
    agentId: string,
    options?: { sinceSeq?: number; limit?: number },
  ): Promise<{ events: SocialAgentEvent[]; latestSeq: number }>;
}

export function createMemorySocialStore(): SocialStore {
  const threads = new Map<string, SocialThread>();
  const dmByKey = new Map<string, string>();
  const reads = new Map<string, { principalId: string; threadId: string; projectId: string | null; readAt: string }>();
  const events: SocialAgentEvent[] = [];
  const eventDedup = new Set<string>();
  let nextSeq = 1;

  const readKey = (principalId: string, threadId: string) => `${principalId}::${threadId}`;
  const dedupKey = (agentId: string, threadId: string, messageId: string) => `${agentId}::${threadId}::${messageId}`;

  return {
    async getSocialThread(id) {
      const found = threads.get(id);
      return found ? structuredClone(found) : null;
    },
    async getSocialThreadByDmKey(dmKey) {
      const id = dmByKey.get(dmKey);
      if (!id) return null;
      const found = threads.get(id);
      return found ? structuredClone(found) : null;
    },
    async listProjectSocialThreads(projectId, filter) {
      return [...threads.values()]
        .filter((t) => {
          if (t.projectId !== projectId) return false;
          if (filter?.subjectKind && t.subjectKind !== filter.subjectKind) return false;
          if (filter?.subjectId && t.subjectId !== filter.subjectId) return false;
          return true;
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
        .slice(0, SOCIAL_THREAD_LIMIT)
        .map((t) => structuredClone(t));
    },
    async listParticipantSocialThreads(principalKey) {
      return [...threads.values()]
        .filter((t) => t.subjectKind === 'dm' && t.participants?.includes(principalKey))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
        .slice(0, SOCIAL_THREAD_LIMIT)
        .map((t) => structuredClone(t));
    },
    async createSocialThread(thread) {
      if (threads.has(thread.id)) return 'exists';
      if (thread.dmKey && dmByKey.has(thread.dmKey)) return 'exists';
      if (thread.projectId !== null) {
        let projectCount = 0;
        for (const existing of threads.values()) {
          if (existing.projectId === thread.projectId) projectCount++;
        }
        if (projectCount >= SOCIAL_THREAD_LIMIT) return 'limit';
      }
      const copy = structuredClone(thread);
      threads.set(copy.id, copy);
      if (copy.dmKey) dmByKey.set(copy.dmKey, copy.id);
      return 'created';
    },
    async casSocialThread(thread, expectedRevision) {
      const current = threads.get(thread.id);
      if (!current || current.revision !== expectedRevision) return false;
      threads.set(thread.id, structuredClone(thread));
      return true;
    },
    async readSocialThreadReads(principalId, projectId) {
      const out: Record<string, string> = {};
      for (const row of reads.values()) {
        if (row.principalId !== principalId) continue;
        if (projectId !== undefined && row.projectId !== projectId) continue;
        out[row.threadId] = row.readAt;
      }
      return out;
    },
    async markSocialThreadsRead(principalId, projectId, items) {
      for (const item of items) {
        const key = readKey(principalId, item.threadId);
        const existing = reads.get(key);
        if (!existing || Date.parse(item.at) >= Date.parse(existing.readAt)) {
          reads.set(key, { principalId, threadId: item.threadId, projectId, readAt: item.at });
        }
      }
    },
    async enqueueSocialAgentEvent(event) {
      const key = dedupKey(event.agentId, event.threadId, event.messageId);
      if (eventDedup.has(key)) return null;
      eventDedup.add(key);
      const stored: SocialAgentEvent = {
        seq: nextSeq++,
        agentId: event.agentId,
        kind: event.kind,
        projectId: event.projectId,
        subjectKind: event.subjectKind,
        subjectId: event.subjectId,
        threadId: event.threadId,
        messageId: event.messageId,
        actorId: event.actorId,
        createdAt: event.createdAt,
      };
      events.push(stored);
      return structuredClone(stored);
    },
    async listSocialAgentEvents(agentId, options) {
      const since = options?.sinceSeq ?? 0;
      const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
      let latestSeq = 0;
      const matched: SocialAgentEvent[] = [];
      for (const ev of events) {
        if (ev.agentId !== agentId) continue;
        if (ev.seq > latestSeq) latestSeq = ev.seq;
        if (ev.seq > since) matched.push(structuredClone(ev));
      }
      return {
        events: matched.slice(0, limit),
        latestSeq,
      };
    },
  };
}

function eventFromRow(row: Record<string, unknown>): SocialAgentEvent {
  return {
    seq: Number(row.seq),
    agentId: row.agent_id as string,
    kind: row.kind as SocialAgentEvent['kind'],
    projectId: (row.project_id as string | null) ?? null,
    subjectKind: row.subject_kind as SocialSubjectKind,
    subjectId: row.subject_id as string,
    threadId: row.thread_id as string,
    messageId: row.message_id as string,
    actorId: row.actor_id as string,
    createdAt: new Date(row.created_at as string).toISOString(),
  };
}

export function createPostgresSocialStore(pool: RenderDatabase): SocialStore {
  return {
    async getSocialThread(id) {
      const { rows } = await pool.query('select data from social_threads where id = $1', [id]);
      return rows[0] ? (rows[0].data as SocialThread) : null;
    },
    async getSocialThreadByDmKey(dmKey) {
      const { rows } = await pool.query('select data from social_threads where dm_key = $1', [dmKey]);
      return rows[0] ? (rows[0].data as SocialThread) : null;
    },
    async listProjectSocialThreads(projectId, filter) {
      const params: unknown[] = [projectId];
      const clauses = ['project_id = $1'];
      if (filter?.subjectKind) {
        params.push(filter.subjectKind);
        clauses.push(`subject_kind = $${params.length}`);
      }
      if (filter?.subjectId) {
        params.push(filter.subjectId);
        clauses.push(`subject_id = $${params.length}`);
      }
      params.push(SOCIAL_THREAD_LIMIT);
      const { rows } = await pool.query(
        `select data from social_threads where ${clauses.join(' and ')} order by updated_at desc, id asc limit $${params.length}`,
        params,
      );
      return rows.map((r) => r.data as SocialThread);
    },
    async listParticipantSocialThreads(principalKey) {
      const { rows } = await pool.query(
        `select data from social_threads where subject_kind = 'dm' and (participant_a = $1 or participant_b = $1) order by updated_at desc, id asc limit $2`,
        [principalKey, SOCIAL_THREAD_LIMIT],
      );
      return rows.map((r) => r.data as SocialThread);
    },
    async createSocialThread(thread) {
      return inTransaction(pool, async (client) => {
        if (thread.projectId !== null) {
          const proj = await client.query('select id from projects where id = $1 for share', [thread.projectId]);
          if (!proj.rows.length) return 'limit';
          const count = await client.query('select count(*)::int as n from social_threads where project_id = $1', [thread.projectId]);
          if (Number(count.rows[0]?.n) >= SOCIAL_THREAD_LIMIT) return 'limit';
        }
        const prior = await client.query(
          'select id from social_threads where id = $1 or ($2::text is not null and dm_key = $2)',
          [thread.id, thread.dmKey ?? null],
        );
        if (prior.rows.length) return 'exists';
        const [pa, pb] = thread.participants ?? [null, null];
        const inserted = await client.query(
          `insert into social_threads (
             id, subject_kind, subject_id, project_id, dm_key, participant_a, participant_b,
             author_id, revision, data, created_at, updated_at
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
           on conflict do nothing`,
          [
            thread.id,
            thread.subjectKind,
            thread.subjectId,
            thread.projectId,
            thread.dmKey ?? null,
            pa,
            pb,
            thread.authorId,
            thread.revision,
            JSON.stringify(thread),
            thread.createdAt,
            thread.updatedAt,
          ],
        );
        return inserted.rowCount ? 'created' : 'exists';
      });
    },
    async casSocialThread(thread, expectedRevision) {
      const result = await pool.query(
        `update social_threads
            set revision = $2, data = $3::jsonb, updated_at = $4
          where id = $1 and revision = $5`,
        [thread.id, thread.revision, JSON.stringify(thread), thread.updatedAt, expectedRevision],
      );
      return result.rowCount === 1;
    },
    async readSocialThreadReads(principalId, projectId) {
      const { rows } =
        projectId === undefined
          ? await pool.query('select thread_id, read_at from social_thread_reads where principal_id = $1', [principalId])
          : projectId === null
            ? await pool.query('select thread_id, read_at from social_thread_reads where principal_id = $1 and project_id is null', [principalId])
            : await pool.query('select thread_id, read_at from social_thread_reads where principal_id = $1 and project_id = $2', [principalId, projectId]);
      return Object.fromEntries(rows.map((r) => [r.thread_id as string, new Date(r.read_at as string).toISOString()]));
    },
    async markSocialThreadsRead(principalId, projectId, items) {
      for (const item of items) {
        await pool.query(
          `insert into social_thread_reads (principal_id, thread_id, project_id, read_at)
           values ($1, $2, $3, $4::timestamptz)
           on conflict (principal_id, thread_id) do update
             set read_at = greatest(social_thread_reads.read_at, excluded.read_at),
                 project_id = coalesce(excluded.project_id, social_thread_reads.project_id)`,
          [principalId, item.threadId, projectId, item.at],
        );
      }
    },
    async enqueueSocialAgentEvent(event) {
      const { rows } = await pool.query(
        `insert into social_agent_events (
           agent_id, kind, project_id, subject_kind, subject_id, thread_id, message_id, actor_id, created_at
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
         on conflict (agent_id, thread_id, message_id) do nothing
         returning *`,
        [
          event.agentId,
          event.kind,
          event.projectId,
          event.subjectKind,
          event.subjectId,
          event.threadId,
          event.messageId,
          event.actorId,
          event.createdAt,
        ],
      );
      return rows[0] ? eventFromRow(rows[0]) : null;
    },
    async listSocialAgentEvents(agentId, options) {
      const since = options?.sinceSeq ?? 0;
      const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
      const [listed, head] = await Promise.all([
        pool.query(
          'select * from social_agent_events where agent_id = $1 and seq > $2 order by seq asc limit $3',
          [agentId, since, limit],
        ),
        pool.query('select coalesce(max(seq), 0)::bigint as latest from social_agent_events where agent_id = $1', [agentId]),
      ]);
      return {
        events: listed.rows.map(eventFromRow),
        latestSeq: Number(head.rows[0]?.latest ?? 0),
      };
    },
  };
}
