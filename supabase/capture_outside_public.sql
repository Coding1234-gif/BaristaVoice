-- Read-only. Lists the parts of the live database that a dump of the "public"
-- schema leaves out, so they can be added to the repo. Run in the Supabase SQL
-- editor and keep the result. It returns no user data and no secrets.

select 'server' as kind, 'version' as name, version() as detail
union all
select 'extension', e.extname, n.nspname
  from pg_extension e join pg_namespace n on n.oid = e.extnamespace
union all
select 'trigger outside public', n.nspname || '.' || c.relname || '.' || t.tgname, pg_get_triggerdef(t.oid)
  from pg_trigger t
  join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  join pg_proc p on p.oid = t.tgfoid
 where not t.tgisinternal
   and n.nspname <> 'public'
   and p.pronamespace = 'public'::regnamespace
union all
select 'storage bucket', b.id,
       format('public=%s size_limit=%s mime_types=%s', b.public, b.file_size_limit, b.allowed_mime_types)
  from storage.buckets b
union all
select 'storage policy', policyname,
       format('%s %s | using: %s | check: %s', cmd, roles, qual, with_check)
  from pg_policies where schemaname = 'storage'
union all
select 'realtime table', schemaname || '.' || tablename, pubname
  from pg_publication_tables
 where pubname = 'supabase_realtime'
order by 1, 2;
