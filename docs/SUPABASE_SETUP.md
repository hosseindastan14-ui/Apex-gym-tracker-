# Supabase Cloud Sync Setup Guide

APEX works 100% offline by default. When configured with a Supabase project, users can optionally sign in with Email (magic link), Google, or Apple to sync workouts, macros, routines, PRs, and biometrics across devices.

## 1. Configure `window.APEX_CLOUD_CONFIG`

In `index.html`, set `window.APEX_CLOUD_CONFIG` using your project's **base Project URL** (without `/rest/v1/`) and **public publishable (`sb_publishable_...`) or legacy `anon` key**:

```js
window.APEX_CLOUD_CONFIG = {
  supabaseUrl: 'https://<project-ref>.supabase.co',
  supabaseAnonKey: 'sb_publishable_...'
};
```

> Never put a `service_role` or `sb_secret_...` key in `index.html`. Only the public publishable/`anon` key belongs in client-side code, protected by Row Level Security (RLS) below.

## 2. Create the `apex_records` Table, Trigger, and RLS Policy

Run the following SQL once in **Supabase Dashboard → SQL Editor**:

```sql
create table if not exists public.apex_records (
  user_id uuid not null references auth.users(id) on delete cascade,
  collection text not null,
  record_id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at bigint not null default 0,
  deleted boolean not null default false,
  server_updated_at timestamptz not null default now(),
  primary key (user_id, collection, record_id)
);

create index if not exists apex_records_user_server_updated_idx
  on public.apex_records (user_id, server_updated_at);

create or replace function public.apex_touch_server_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.server_updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_apex_records_server_updated_at on public.apex_records;
create trigger trg_apex_records_server_updated_at
before insert or update on public.apex_records
for each row execute function public.apex_touch_server_updated_at();

alter table public.apex_records enable row level security;

drop policy if exists "Users can manage their own apex records" on public.apex_records;
create policy "Users can manage their own apex records"
  on public.apex_records
  for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
```

## 3. Configure Auth Redirect URLs

In **Supabase Dashboard → Authentication → URL Configuration**:

- **Site URL:** `https://hosseindastan14-ui.github.io/Apex-gym-tracker-/`
- **Redirect URLs:**
  - `https://hosseindastan14-ui.github.io/Apex-gym-tracker-/**`
  - `http://localhost:8080/**` (optional, for local testing)

## 4. Enable Sign-In Providers

In **Supabase Dashboard → Authentication → Sign In / Providers**:

- **Email:** Enabled by default (Magic Link / OTP).
- **Google:** Enable Google and paste your Google Cloud OAuth Client ID & Secret. In Google Cloud Console, add `https://<project-ref>.supabase.co/auth/v1/callback` as an Authorized Redirect URI.
- **Apple:** Enable Apple and paste your Apple Services ID & JWT Secret Key. In Apple Developer Portal, add `https://<project-ref>.supabase.co/auth/v1/callback` as a Return URL.
