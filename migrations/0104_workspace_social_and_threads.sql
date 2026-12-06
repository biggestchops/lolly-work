-- SPDX-License-Identifier: MPL-2.0
-- Unified workspace threads (project general chat, anchored file/folder/cell/session
-- threads, and 1:1 direct messages with colleagues or invited agents), per-principal
-- read watermarks, and ID-only agent wakeup events.

create table social_threads (
  id             text primary key,
  subject_kind   text not null check (subject_kind in ('session', 'file', 'folder', 'project', 'campaign-cell', 'dm')),
  subject_id     text not null,
  project_id     text references projects(id) on delete cascade,
  dm_key         text,
  participant_a  text,
  participant_b  text,
  author_id      text not null,
  revision       integer not null check (revision > 0),
  data           jsonb not null check (jsonb_typeof(data) = 'object'),
  created_at     timestamptz not null,
  updated_at     timestamptz not null,
  unique (dm_key)
);
create index social_threads_project on social_threads (project_id, updated_at desc, id);
create index social_threads_subject on social_threads (subject_kind, subject_id, updated_at desc);
create index social_threads_participant_a on social_threads (participant_a, updated_at desc) where participant_a is not null;
create index social_threads_participant_b on social_threads (participant_b, updated_at desc) where participant_b is not null;

create table social_thread_reads (
  principal_id   text not null,
  thread_id      text not null,
  project_id     text references projects(id) on delete cascade,
  read_at        timestamptz not null,
  primary key (principal_id, thread_id)
);
create index social_thread_reads_principal on social_thread_reads (principal_id, project_id);

create table social_agent_events (
  seq            bigserial primary key,
  agent_id       text not null,
  kind           text not null check (kind in ('dm', 'mention', 'thread-reply')),
  project_id     text references projects(id) on delete cascade,
  subject_kind   text not null,
  subject_id     text not null,
  thread_id      text not null,
  message_id     text not null,
  actor_id       text not null,
  created_at     timestamptz not null,
  unique (agent_id, thread_id, message_id)
);
create index social_agent_events_agent_seq on social_agent_events (agent_id, seq asc);
