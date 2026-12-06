-- SPDX-License-Identifier: MPL-2.0
-- Campaigns, editions, cells, slice approvals, inbound webhook triggers, and
-- scheduled delivery sidecars. Every statement stays additive for zero-downtime
-- rollout across active replicas.

create table campaigns (
  id              text primary key,
  principal       text not null,
  name            text not null,
  description     text,
  slug            text,
  calendar_rev    integer not null default 1 check (calendar_rev >= 1),
  latest_edition  integer not null default 0 check (latest_edition >= 0),
  spec            jsonb not null default '{}'::jsonb,
  target_at       timestamptz,
  publish_at      timestamptz,
  created_by      text not null,
  created_at      timestamptz not null,
  updated_at      timestamptz not null
);
create index campaigns_principal_created on campaigns (principal, created_at desc);

create table campaign_editions (
  id                text primary key,
  campaign_id       text not null references campaigns(id) on delete cascade,
  principal         text not null,
  edition_number    integer not null check (edition_number >= 1),
  parent_edition_id text references campaign_editions(id) on delete set null,
  label             text,
  spec              jsonb not null default '{}'::jsonb,
  source_snapshots  jsonb not null default '[]'::jsonb,
  cmp_brief         jsonb,
  target_at         timestamptz,
  publish_at        timestamptz,
  idempotency_key   text,
  created_by        text not null,
  created_at        timestamptz not null,
  unique (campaign_id, edition_number),
  unique (campaign_id, idempotency_key)
);
create index campaign_editions_campaign on campaign_editions (campaign_id, edition_number desc);

create table campaign_cells (
  id                     text primary key,
  campaign_id            text not null references campaigns(id) on delete cascade,
  edition_id             text not null references campaign_editions(id) on delete cascade,
  cell_key               text not null,
  coordinates            jsonb not null default '{}'::jsonb,
  tool_id                text not null,
  format                 text not null,
  resolved_inputs        jsonb not null default '{}'::jsonb,
  binding_row_digest     text,
  binding_source_id      text,
  binding_record_key     text,
  watermark              boolean not null default false,
  dependency_hash        text not null,
  render_id              text references renders(id) on delete cascade,
  reused_from_edition_id text references campaign_editions(id) on delete set null,
  target_at              timestamptz,
  publish_at             timestamptz,
  created_at             timestamptz not null,
  unique (edition_id, cell_key)
);
create index campaign_cells_edition on campaign_cells (edition_id, cell_key);
create index campaign_cells_render on campaign_cells (render_id) where render_id is not null;

create table campaign_slice_approvals (
  id                      text primary key,
  campaign_id             text not null references campaigns(id) on delete cascade,
  edition_id              text not null references campaign_editions(id) on delete cascade,
  slice_key               text not null,
  selector                jsonb not null default '{}'::jsonb,
  cell_keys               jsonb not null default '[]'::jsonb,
  cells_digest            text not null,
  state                   text not null check (state in ('pending', 'approved', 'rejected', 'stale', 'withdrawn')),
  approval_id             text references approvals(id) on delete cascade,
  carried_from_edition_id text references campaign_editions(id) on delete set null,
  decided_by              text,
  comment                 text,
  target_at               timestamptz,
  created_by              text not null,
  created_at              timestamptz not null,
  updated_at              timestamptz not null,
  unique (edition_id, slice_key)
);
create index campaign_slice_approvals_edition on campaign_slice_approvals (edition_id, slice_key);
create index campaign_slice_approvals_approval on campaign_slice_approvals (approval_id) where approval_id is not null;

create table inbound_triggers (
  id                  text primary key,
  label               text not null,
  principal           text not null,
  action_kind         text not null check (action_kind in ('render', 'render-batch', 'campaign-edition')),
  action_spec         jsonb not null default '{}'::jsonb,
  secret_ciphertext   bytea not null,
  secret_fingerprint  text not null,
  replay_window_sec   integer not null default 300 check (replay_window_sec between 10 and 3600),
  enabled             boolean not null default true,
  created_by          text not null,
  created_at          timestamptz not null,
  updated_at          timestamptz not null,
  last_fired_at       timestamptz
);
create index inbound_triggers_principal on inbound_triggers (principal, created_at desc);

create table inbound_trigger_replays (
  trigger_id   text not null references inbound_triggers(id) on delete cascade,
  nonce        text not null,
  received_at  timestamptz not null,
  expires_at   timestamptz not null,
  primary key (trigger_id, nonce)
);
create index inbound_trigger_replays_expires on inbound_trigger_replays (expires_at);

alter table deliveries add column deliver_not_before timestamptz;
alter table deliveries add column packet_blob_key text;
alter table deliveries add column packet_sha256 text;
alter table deliveries add column campaign_id text;
alter table deliveries add column edition_id text;
