-- TacticLab AI - Supabase/Postgres schema (free tier friendly)
-- Run in Supabase SQL Editor. Then: Storage -> create PRIVATE bucket "videos".
-- NOTE: gen_random_uuid() is built into Postgres 13+, no extension needed.

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  name text,
  club text,
  role text default 'Head coach',
  plan text not null default 'free' check (plan in ('free','coach_pro','club')),
  status text not null default 'free' check (status in ('free','active','cancelled','past_due')),
  credits int not null default 0,
  stripe_customer_id text,
  created_at timestamptz not null default now()
);

create table if not exists public.analyses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  sport text, level text,
  tactic text not null,
  questions jsonb not null default '[]',
  video_path text,
  report jsonb not null default '{}',
  unlocked boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  stripe_session_id text unique,
  amount_total int, currency text default 'eur',
  status text, created_at timestamptz not null default now()
);

create table if not exists public.club_members (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  email text not null, role text not null default 'Coach',
  created_at timestamptz not null default now(),
  unique (owner_id, email)
);

create table if not exists public.support_messages (
  id uuid primary key default gen_random_uuid(),
  name text, email text, topic text, message text,
  created_at timestamptz not null default now()
);

create table if not exists public.progress_snapshots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  data jsonb not null, created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;
alter table public.analyses enable row level security;
alter table public.payments enable row level security;
alter table public.club_members enable row level security;
alter table public.progress_snapshots enable row level security;

drop policy if exists "own profile" on public.profiles;
create policy "own profile" on public.profiles for all
  using (auth.uid() = id) with check (auth.uid() = id);

drop policy if exists "own analyses" on public.analyses;
create policy "own analyses" on public.analyses for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "own payments" on public.payments;
create policy "own payments" on public.payments for select
  using (auth.uid() = user_id);

drop policy if exists "own members" on public.club_members;
create policy "own members" on public.club_members for all
  using (auth.uid() = owner_id) with check (auth.uid() = owner_id);

drop policy if exists "own progress" on public.progress_snapshots;
create policy "own progress" on public.progress_snapshots for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, name, club, role)
  values (new.id, new.email,
          coalesce(new.raw_user_meta_data->>'name',''),
          coalesce(new.raw_user_meta_data->>'club',''),
          coalesce(new.raw_user_meta_data->>'role','Head coach'))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();
