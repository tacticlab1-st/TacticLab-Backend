-- TacticLab AI - additive upgrade for async analysis jobs (29 Dec 2026)
-- Run ONCE in Supabase SQL Editor (after the base schema.sql).
-- Safe to re-run: every statement is idempotent and nothing is dropped.

alter table public.analyses
  add column if not exists status text not null default 'done'
    check (status in ('processing', 'done', 'failed'));

alter table public.analyses
  add column if not exists error text;

alter table public.analyses
  add column if not exists updated_at timestamptz not null default now();

create index if not exists analyses_user_created_idx
  on public.analyses (user_id, created_at desc);

create index if not exists analyses_stale_processing_idx
  on public.analyses (status, updated_at);

-- Which analyses were funded by a reserved credit (for correct auto-refunds)
alter table public.analyses
  add column if not exists credit_funded boolean not null default false;
