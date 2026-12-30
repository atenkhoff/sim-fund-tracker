-- SIM Fund Tracker: run this once in Supabase → SQL Editor → New query → Run.
-- It creates the tables for notes and alerts, plus a private table of member emails.

-- ---------------------------------------------------------------- notes
create table if not exists public.notes (
  id          bigint generated always as identity primary key,
  ticker      text not null,
  author      text not null check (char_length(author) between 1 and 60),
  tag         text not null default 'note'
              check (tag in ('note','thesis','earnings','news','risk','valuation')),
  body        text not null check (char_length(body) between 1 and 5000),
  created_at  timestamptz not null default now()
);
create index if not exists notes_ticker_idx on public.notes (ticker, created_at desc);

-- ---------------------------------------------------------------- alerts
-- kind: above / below      -> price crosses threshold (dollars)
--       day_up / day_down  -> daily move of at least threshold (percent)
create table if not exists public.alerts (
  id              bigint generated always as identity primary key,
  ticker          text not null,
  member          text not null check (char_length(member) between 1 and 60),
  kind            text not null check (kind in ('above','below','day_up','day_down')),
  threshold       numeric not null check (threshold > 0),
  comment         text check (char_length(comment) <= 300),
  notify_email    boolean not null default true,
  active          boolean not null default true,
  created_at      timestamptz not null default now(),
  triggered_at    timestamptz,
  triggered_price numeric,
  acknowledged    boolean not null default false
);
create index if not exists alerts_active_idx on public.alerts (active);

-- ---------------------------------------------------------------- member emails (private)
-- Only the GitHub Action (service-role key) can read this table; the website cannot.
-- Add rows in Table Editor → member_emails, e.g. ('Aidan', 'someone@asu.edu').
create table if not exists public.member_emails (
  member  text primary key,
  email   text not null
);

-- ---------------------------------------------------------------- row level security
alter table public.notes          enable row level security;
alter table public.alerts         enable row level security;
alter table public.member_emails  enable row level security;  -- no policies = no public access

-- The site uses the public "anon" key. Anyone with the site link can read/write
-- notes and alerts (the team chose a filtered view, not logins).
drop policy if exists notes_read   on public.notes;
drop policy if exists notes_insert on public.notes;
drop policy if exists notes_delete on public.notes;
create policy notes_read   on public.notes for select to anon using (true);
create policy notes_insert on public.notes for insert to anon with check (true);
create policy notes_delete on public.notes for delete to anon using (true);

drop policy if exists alerts_read   on public.alerts;
drop policy if exists alerts_insert on public.alerts;
drop policy if exists alerts_update on public.alerts;
drop policy if exists alerts_delete on public.alerts;
create policy alerts_read   on public.alerts for select to anon using (true);
create policy alerts_insert on public.alerts for insert to anon with check (true);
create policy alerts_update on public.alerts for update to anon using (true) with check (true);
create policy alerts_delete on public.alerts for delete to anon using (true);

grant select, insert, delete         on public.notes  to anon;
grant select, insert, update, delete on public.alerts to anon;
revoke all on public.member_emails from anon, authenticated;
