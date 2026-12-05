-- SPDX-License-Identifier: MPL-2.0
-- First-use experience settings configured by an administrator for connected
-- Lolly shells: featured tools and utilities before a person's first favourite,
-- starting/locked theme, starting/locked browse view, and the first-visit
-- welcome notice. Stored as jsonb keyed by scope (`*` for the deployment) so
-- policy-as-code export, apply, diff and prune carry the whole record cleanly.

create table first_experience_policy (
  scope      text primary key,
  policy     jsonb not null,
  updated_at timestamptz not null default now()
);
