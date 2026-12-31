create or replace function record_capacity() returns bigint
language plpgsql as $$
declare bytes_used bigint;
begin
  if not exists (select 1 from capacity_samples where day=current_date)
     and pg_try_advisory_xact_lock(752251) then
    delete from rate_limit_events where created_at < now()-interval '24 hours';
    delete from response_cache where created_at < now()-interval '24 hours';
    delete from passages where workspace_id is not null and created_at < now()-interval '24 hours';
    insert into capacity_samples values(current_date,pg_database_size(current_database())) on conflict do nothing;
  end if;
  select database_bytes into bytes_used from capacity_samples order by day desc limit 1;
  return bytes_used;
end;
$$;
revoke execute on function record_capacity() from public;

