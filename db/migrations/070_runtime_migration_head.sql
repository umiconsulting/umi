-- Idempotent forward migration: expose a least-privilege migration head summary
-- function so the api role can inspect runtime.migration_ledger state without
-- direct SELECT privileges on the table.

create or replace function runtime.migration_head()
returns table (
  applied_count integer,
  latest_filename text,
  ledger_digest text
)
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select
    count(*)::integer as applied_count,
    max(l.filename)::text as latest_filename,
    encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          coalesce(
            string_agg(l.filename || ':' || l.checksum, E'\n' order by l.filename),
            ''
          ),
          'UTF8'
        )
      ),
      'hex'
    ) as ledger_digest
  from runtime.migration_ledger as l;
$$;

revoke all on function runtime.migration_head() from public;
grant execute on function runtime.migration_head() to api;
