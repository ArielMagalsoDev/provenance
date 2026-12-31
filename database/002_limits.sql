create index if not exists passage_expiry on passages(created_at) where workspace_id is not null;
create index if not exists response_expiry on response_cache(created_at);
create index if not exists rate_expiry on rate_limit_events(created_at);
create table if not exists capacity_samples(day date primary key, database_bytes bigint not null);

