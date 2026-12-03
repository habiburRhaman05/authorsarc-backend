import type { Pool } from "pg";

/** Idempotent table creation. Keep in sync with schema.ts. */
const STATEMENTS = [
  `create table if not exists authors (
    email text primary key,
    name text, contact_id text, location_id text,
    status text, billing_status text,
    title text, subtitle text, description text, bio text, tagline text, genre text, publisher text,
    template text, isbn text, asin text, amazon_link text, book_status text,
    website text, facebook text, instagram text, twitter text, extra text,
    error text, ai_text text,
    cover_url text, cover_final text, cover_3d text, photo_url text,
    trial_start_at date, trial_end_at date, cancelled_at date,
    build_state jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create index if not exists authors_location_idx on authors (location_id)`,
  `create index if not exists authors_billing_idx on authors (billing_status)`,
  `create table if not exists author_events (
    id bigserial primary key,
    email text not null,
    kind text not null,
    detail jsonb,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists author_events_email_idx on author_events (email, created_at)`,
  `create table if not exists ghl_calls (
    id bigserial primary key,
    at timestamptz not null default now(),
    flow text, email text,
    method text not null, path text not null,
    status integer, ok boolean not null, ms integer, note text
  )`,
  `create index if not exists ghl_calls_at_idx on ghl_calls (at)`,
  `create table if not exists plan_links (
    plan_id text not null,
    interval text not null default 'month',
    payment_url text not null,
    updated_at timestamptz not null default now(),
    primary key (plan_id, interval)
  )`,
  // Upgrade an older single-link table (plan_id was the whole key).
  `alter table plan_links add column if not exists interval text not null default 'month'`,
  `do $$ begin
    if (select count(*) from information_schema.key_column_usage
        where table_schema = current_schema() and table_name = 'plan_links' and constraint_name = 'plan_links_pkey') = 1 then
      alter table plan_links drop constraint plan_links_pkey;
      alter table plan_links add primary key (plan_id, interval);
    end if;
  end $$`,
  `create table if not exists ghl_oauth (
    id text primary key,
    company_id text not null,
    access_token text not null,
    refresh_token text not null,
    expires_at timestamptz not null,
    scopes text,
    updated_at timestamptz not null default now()
  )`,
];

export async function initDatabase(pool: Pool): Promise<void> {
  for (const statement of STATEMENTS) {
    await pool.query(statement);
  }
}
