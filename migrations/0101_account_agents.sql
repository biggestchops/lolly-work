-- One member delegates their current access across the instance to a named agent.
-- The credential holds nothing of its own: every call is checked against the
-- member's standing at that moment (server/src/agents/access.ts).
create table account_agents (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  created_by text not null references users(id) on delete cascade,
  label text not null,
  role text not null check (role in ('viewer', 'editor')),
  token_hash text unique not null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (user_id = created_by)
);
create index account_agents_creator on account_agents(created_by);
