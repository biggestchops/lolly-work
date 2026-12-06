-- SPDX-License-Identifier: MPL-2.0
-- Social content calendar metadata, schedule lifecycle, embargo and expiry windows,
-- and publishing receipt tracking on campaign cells.

alter table campaign_cells add column if not exists editorial jsonb not null default '{}'::jsonb;
alter table campaign_cells add column if not exists schedule_status text not null default 'planned';
alter table campaign_cells add column if not exists embargo_until timestamptz;
alter table campaign_cells add column if not exists expires_at timestamptz;
alter table campaign_cells add column if not exists timezone text;
alter table campaign_cells add column if not exists destination_id text;
alter table campaign_cells add column if not exists assignee text;
alter table campaign_cells add column if not exists published_url text;
alter table campaign_cells add column if not exists published_at timestamptz;
alter table campaign_cells add column if not exists last_delivery_id text;
alter table campaign_cells add column if not exists updated_at timestamptz not null default '1970-01-01T00:00:00Z'::timestamptz;
