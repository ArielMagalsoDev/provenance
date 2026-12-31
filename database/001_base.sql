create extension if not exists vector;

create table passages (
  id           text primary key,        -- e.g. "refunds-03"
  source_file  text not null,           -- e.g. "refunds.md"
  heading      text,
  content      text not null,
  token_count  int not null,
  embedding    vector(384) not null,    -- gte-small (Supabase built-in), not OpenAI's 1536-dim
  created_at   timestamptz default now()
);


alter table passages enable row level security;
create table rate_limit_events (
  id         bigint generated always as identity primary key,
  rl_key     text not null,             -- hashed IP
  created_at timestamptz not null default now()
);

create index on rate_limit_events (rl_key, created_at);

alter table rate_limit_events enable row level security;

create or replace function check_rate_limit(p_key text, p_limit int, p_window_minutes int default 60)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int;
begin
  perform pg_advisory_xact_lock(hashtext('rl:' || p_key));

  delete from rate_limit_events
    where rl_key = p_key
      and created_at < now() - (p_window_minutes || ' minutes')::interval;

  select count(*) into v_count
    from rate_limit_events
    where rl_key = p_key
      and created_at > now() - (p_window_minutes || ' minutes')::interval;

  if v_count >= p_limit then
    return false;
  end if;

  insert into rate_limit_events (rl_key) values (p_key);
  return true;
end;
$$;
create table response_cache (
  question_hash text primary key,      -- sha256 of normalised question text
  response      jsonb not null,
  created_at    timestamptz not null default now()
);

alter table response_cache enable row level security;

create or replace function get_cached_response(p_hash text, p_ttl_hours int default 24)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select response from response_cache
  where question_hash = p_hash
    and created_at > now() - (p_ttl_hours || ' hours')::interval;
$$;
create table spend_ledger (
  day        date primary key default current_date,
  spent_usd  numeric not null default 0
);

alter table spend_ledger enable row level security;

create or replace function increment_spend(p_amount numeric)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total numeric;
begin
  insert into spend_ledger (day, spent_usd)
  values (current_date, p_amount)
  on conflict (day) do update set spent_usd = spend_ledger.spent_usd + excluded.spent_usd
  returning spent_usd into v_total;
  return v_total;
end;
$$;

create or replace function get_today_spend()
returns numeric
language sql
security definer
set search_path = public
as $$
  select coalesce(spent_usd, 0) from spend_ledger where day = current_date;
$$;
revoke execute on function check_rate_limit(text, int, int) from public;
revoke execute on function get_cached_response(text, int) from public;
revoke execute on function increment_spend(numeric) from public;
revoke execute on function get_today_spend() from public;
create or replace function match_passages(query_embedding vector(384), match_count int)
returns table(id text, source_file text, heading text, content text, similarity float)
language sql
stable
as $$
  select id, source_file, heading, content, 1 - (embedding <=> query_embedding) as similarity
  from passages
  order by embedding <=> query_embedding
  limit match_count;
$$;

revoke execute on function match_passages(vector, int) from public;
create table audit_events (
  id         bigint generated always as identity primary key,
  ticket_id  text not null,
  stage      text not null, -- intake|screening|retrieval|generation|verification|routing|action
  outcome    text not null,
  detail     text,
  created_at timestamptz not null default now()
);

create index on audit_events (ticket_id, created_at);

alter table audit_events enable row level security;

alter table passages add column workspace_id uuid null;
alter table passages add column origin text not null default 'corpus'
  check (origin in ('corpus', 'learned', 'uploaded'));

create index passages_workspace_id_idx on passages (workspace_id) where workspace_id is not null;

drop function if exists match_passages(vector, int);

create function match_passages(
  query_embedding vector(384),
  match_count int,
  p_workspace uuid default null,
  p_include_shared boolean default true,
  p_ttl_minutes int default 30
)
returns table(id text, source_file text, heading text, content text, similarity float, origin text)
language sql
stable
as $$
  select id, source_file, heading, content, 1 - (embedding <=> query_embedding) as similarity, origin
  from passages
  where
    (p_include_shared and workspace_id is null)
    or (workspace_id = p_workspace and created_at > now() - (p_ttl_minutes || ' minutes')::interval)
  order by embedding <=> query_embedding
  limit match_count;
$$;

revoke execute on function match_passages(vector, int, uuid, boolean, int) from public;
create table tickets (
  id                text primary key,
  workspace_id      uuid null,
  channel           text not null,
  customer_name     text not null,
  customer_context  text,
  category           text not null,
  message           text not null,
  outcome           text not null,             -- approved | human_review | blocked
  reason            text not null,
  proposed_response text,
  citations         jsonb not null default '[]',
  groundedness      numeric,
  status            text not null default 'open'
    check (status in ('open', 'resolved')),
  resolution        jsonb,                      -- {action, editedResponse, resolvedAt}
  created_at        timestamptz not null default now()
);

create index tickets_status_created_idx on tickets (status, created_at desc);
create index tickets_workspace_id_idx on tickets (workspace_id) where workspace_id is not null;

alter table tickets enable row level security;
alter table tickets add column ask_response jsonb null;
drop function if exists get_cached_response(text, int);

create function get_cached_response(p_hash text, p_ttl_minutes int default 1440)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select response from response_cache
  where question_hash = p_hash
    and created_at > now() - (p_ttl_minutes || ' minutes')::interval;
$$;

revoke execute on function get_cached_response(text, int) from public;
alter table tickets
  add column slack_channel text null,
  add column slack_ts      text null;

