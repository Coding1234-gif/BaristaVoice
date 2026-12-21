-- Fixes two problems in the live database. Run in the Supabase SQL editor,
-- then run tests/signup_and_policies_test.sql. Safe to run more than once.
--
--   1. Sign-up created a cafés + profiles row but no cafe_admins row, which
--      current_cafe_id() (and so most security rules) reads.
--   2. "public read/write" rules on order_items and menu_uploads let callers
--      reach every café's rows.
--
-- The result lists the existing accounts that were given a missing link.

begin;

-- 1. Sign-up ----------------------------------------------------------------
-- Same as the previous live function, plus the cafe_admins insert.
-- (No ON CONFLICT here: "cafe_id" would clash with the output column name,
-- and a brand new café cannot already have a link.)
create or replace function public.create_cafe_admin_account(cafe_name text)
returns table(cafe_id uuid, role text)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  new_cafe_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;

  if exists (select 1 from public.profiles where id = auth.uid()) then
    raise exception 'A profile already exists for this account';
  end if;

  if coalesce(trim(cafe_name), '') = '' then
    raise exception 'Cafe name is required';
  end if;

  insert into public.cafes (name) values (trim(cafe_name)) returning id into new_cafe_id;

  insert into public.profiles (id, role, cafe_id, display_name)
  values (auth.uid(), 'cafe_admin', new_cafe_id, trim(cafe_name));

  insert into public.cafe_admins (cafe_id, user_id, role)
  values (new_cafe_id, auth.uid(), 'owner');

  return query select new_cafe_id, 'cafe_admin'::text;
end;
$function$;

revoke all on function public.create_cafe_admin_account(text) from public, anon;
grant execute on function public.create_cafe_admin_account(text) to authenticated;

-- 2. Open rules -------------------------------------------------------------
-- What remains: café admins manage their own uploads and read their own order
-- items; Edge Functions use the service role, which these rules do not limit.
drop policy if exists "public read/write order_items" on public.order_items;
drop policy if exists "public read/write menu_uploads" on public.menu_uploads;

-- Nothing anonymous uses menu uploads.
revoke all on public.menu_uploads from anon;

commit;

-- 3. Accounts that signed up before this fix --------------------------------
-- Kept as one statement, last, so its result is what the editor shows. (A
-- temporary table did not survive between statements in the Supabase editor.)
-- profiles.cafe_id can be trusted: the protect_profile_privileges trigger
-- stops users changing it.
with added as (
  insert into public.cafe_admins (cafe_id, user_id, role)
  select p.cafe_id, p.id, 'owner'
    from public.profiles p
   where p.role = 'cafe_admin'
     and p.cafe_id is not null
     and not exists (
       select 1 from public.cafe_admins ca
        where ca.user_id = p.id and ca.cafe_id = p.cafe_id
     )
  returning cafe_id, user_id
)
select 'linked account' as what, a.user_id, c.name as cafe
  from added a
  join public.cafes c on c.id = a.cafe_id
union all
select 'accounts linked in this run: ' || count(*), null, null from added;
