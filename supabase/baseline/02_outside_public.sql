-- What a dump of the "public" schema leaves out. Run after 01_public_schema.sql.
-- Copied from the live database with capture_outside_public.sql.

create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;
-- supabase_vault is already enabled on every Supabase project (check Database > Extensions).

-- Storage buckets
insert into storage.buckets (id, name, public) values
  ('menu-uploads', 'menu-uploads', false),
  ('product-images', 'product-images', true)
on conflict (id) do nothing;

-- Storage rules
drop policy if exists "cafe admin manages own menu upload files" on storage.objects;
create policy "cafe admin manages own menu upload files" on storage.objects for all
  using (bucket_id = 'menu-uploads' and (public."current_role"() = 'super_admin'
    or (public."current_role"() = 'cafe_admin' and (storage.foldername(name))[1] = public.current_cafe_id()::text)))
  with check (bucket_id = 'menu-uploads' and (public."current_role"() = 'super_admin'
    or (public."current_role"() = 'cafe_admin' and (storage.foldername(name))[1] = public.current_cafe_id()::text)));

drop policy if exists "public read product images" on storage.objects;
create policy "public read product images" on storage.objects for select
  using (bucket_id = 'product-images');

drop policy if exists "cafe admin writes own product images" on storage.objects;
create policy "cafe admin writes own product images" on storage.objects for insert
  with check (bucket_id = 'product-images' and (public."current_role"() = 'super_admin'
    or (public."current_role"() = 'cafe_admin' and (storage.foldername(name))[1] = public.current_cafe_id()::text)));

drop policy if exists "cafe admin updates own product images" on storage.objects;
create policy "cafe admin updates own product images" on storage.objects for update
  using (bucket_id = 'product-images' and (public."current_role"() = 'super_admin'
    or (public."current_role"() = 'cafe_admin' and (storage.foldername(name))[1] = public.current_cafe_id()::text)));

drop policy if exists "cafe admin deletes own product images" on storage.objects;
create policy "cafe admin deletes own product images" on storage.objects for delete
  using (bucket_id = 'product-images' and (public."current_role"() = 'super_admin'
    or (public."current_role"() = 'cafe_admin' and (storage.foldername(name))[1] = public.current_cafe_id()::text)));

-- Realtime (Live Orders)
do $$
declare t text;
begin
  foreach t in array array['orders', 'order_items'] loop
    if not exists (select 1 from pg_publication_tables
                    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
