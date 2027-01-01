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
  `create table if not exists resource_uses (
    email text not null,
    resource text not null,
    name text not null,
    uses integer not null default 0,
    first_at timestamptz not null default now(),
    last_at timestamptz not null default now(),
    primary key (email, resource)
  )`,
  `alter table resource_uses add column if not exists consent_at timestamptz`,
  `create table if not exists book_clicks (
    id bigserial primary key,
    author_email text not null,
    book_title text not null,
    link text not null,
    reader_email text,
    reader_name text,
    at timestamptz not null default now(),
    saved_at timestamptz
  )`,
  `create index if not exists book_clicks_author_idx on book_clicks (author_email, at)`,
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
  `create table if not exists users (
    id bigserial primary key,
    email text not null unique,
    role text not null default 'author',
    name text,
    password_hash text,
    setup_token_hash text,
    setup_expires_at timestamptz,
    disabled boolean not null default false,
    failed_logins integer not null default 0,
    locked_until timestamptz,
    last_login_at timestamptz,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists sessions (
    token_hash text primary key,
    user_id bigint not null references users(id) on delete cascade,
    expires_at timestamptz not null,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists sessions_user_idx on sessions (user_id)`,
  `alter table authors add column if not exists signup jsonb`,
  `alter table authors add column if not exists custom_domain text`,
  `alter table authors add column if not exists plan_interval text`,
  `alter table authors add column if not exists plan_tier text`,
  `alter table authors add column if not exists series_enabled boolean not null default true`,
  `create table if not exists lead_magnets (
    author_email text primary key,
    title text not null default '', subtitle text not null default '', message text not null default '',
    cover_url text, file_key text, file_name text, file_size integer, file_type text,
    active boolean not null default false,
    updated_at timestamptz not null default now()
  )`,
  `create table if not exists download_codes (
    id bigserial primary key,
    author_email text not null, location_id text not null, contact_id text, fan_email text not null,
    token text not null unique, code_hash text not null,
    status text not null default 'new', attempts integer not null default 0, locked_until timestamptz,
    created_at timestamptz not null default now(), expires_at timestamptz not null,
    used_at timestamptz, window_until timestamptz
  )`,
  `create index if not exists download_codes_fan_idx on download_codes (location_id, fan_email)`,
  `create index if not exists download_codes_author_idx on download_codes (author_email, created_at)`,
  `create table if not exists downloads (
    id bigserial primary key,
    code_id bigint not null, author_email text not null, contact_id text, ip_hash text,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists downloads_author_idx on downloads (author_email, created_at)`,
  `create table if not exists author_emails (
    author_email text not null,
    key text not null,
    subject text not null,
    body text not null,
    updated_at timestamptz not null default now(),
    primary key (author_email, key)
  )`,
  `alter table authors add column if not exists domain_status text`,
  `alter table authors add column if not exists admin_managed boolean not null default false`,
  `alter table authors add column if not exists tiktok text`,
  `alter table authors add column if not exists youtube text`,
  `alter table authors add column if not exists goodreads text`,
  `alter table authors add column if not exists logo_url text`,
  `create table if not exists books (
    id bigserial primary key,
    author_email text not null,
    title text not null,
    subtitle text,
    isbn text,
    amazon_url text,
    cover_url text,
    description text,
    genre text,
    status text not null default 'published',
    release_date text,
    sort_order integer not null default 0,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create index if not exists books_author_idx on books (author_email, sort_order)`,
  `alter table books add column if not exists back_cover_url text`,
  `alter table books add column if not exists short_description text`,
  `alter table books add column if not exists featured boolean not null default false`,
  `create table if not exists reviews (
    id bigserial primary key,
    author_email text not null,
    quote text not null,
    name text not null,
    source text,
    rating integer,
    sort_order integer not null default 0,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create index if not exists reviews_author_idx on reviews (author_email, sort_order)`,
  `create table if not exists site_content (
    key text primary key,
    draft jsonb,
    published jsonb,
    revision integer not null default 0,
    updated_by text, updated_at timestamptz not null default now(),
    published_by text, published_at timestamptz
  )`,
  `create table if not exists site_content_versions (
    id bigserial primary key,
    key text not null,
    data jsonb not null,
    published_by text not null,
    published_at timestamptz not null default now()
  )`,
  `create index if not exists site_content_versions_key_idx on site_content_versions (key, id)`,
  `create table if not exists site_pages (
    id text primary key,
    created_by text not null, created_at timestamptz not null default now(),
    deleted_at timestamptz, deleted_by text
  )`,
  `create table if not exists staff_activity (
    id bigserial primary key,
    at timestamptz not null default now(),
    email text not null, area text not null, action text not null, target text not null default ''
  )`,
  `create index if not exists staff_activity_at_idx on staff_activity (at)`,
  `create table if not exists media (
    id bigserial primary key,
    url text not null,
    kind text not null,
    name text not null,
    alt text not null default '',
    size integer not null,
    width integer, height integer,
    created_by text not null,
    created_at timestamptz not null default now(),
    deleted_at timestamptz
  )`,
  `create index if not exists media_created_idx on media (created_at)`,
  `alter table users add column if not exists phone text`,
  `alter table users add column if not exists job_title text`,
  `alter table users add column if not exists photo_url text`,
];

export async function initDatabase(pool: Pool): Promise<void> {
  for (const statement of STATEMENTS) {
    await pool.query(statement);
  }
}
