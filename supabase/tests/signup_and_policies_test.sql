-- Tests for café sign-up and cross-café access rules
-- (supabase/fix_signup_and_open_policies.sql). Run that file first.
--
-- HOW TO RUN: paste this whole file into the Supabase SQL editor and run it.
-- The result is a table of PASS / FAIL lines. Every line should say PASS.
--
-- All test users, cafés and rows are created inside a sub-transaction that is
-- rolled back before the results are returned, so nothing is left behind.

create or replace function pg_temp.run_signup_policy_tests()
returns table (result text)
language plpgsql
as $fn$
declare
    lines    text[] := '{}';
    user_a   uuid := gen_random_uuid();
    user_b   uuid := gen_random_uuid();
    cafe_a   uuid;
    cafe_b   uuid;
    order_a  uuid;
    order_b  uuid;
    n        bigint;
    ok       boolean;
    fn_name  text;
begin
    begin  -- everything in this block is rolled back at the end
        insert into auth.users (id, email)
        values (user_a, user_a || '@test.invalid'), (user_b, user_b || '@test.invalid');

        -- Sign up both cafés the way the app does: signed in, via the RPC.
        perform set_config('request.jwt.claim.sub', user_b::text, true);
        perform set_config('request.jwt.claims', json_build_object('sub', user_b, 'role', 'authenticated')::text, true);
        set local role authenticated;
        select s.cafe_id into cafe_b from public.create_cafe_admin_account('Policy Test B') s;

        perform set_config('request.jwt.claim.sub', user_a::text, true);
        perform set_config('request.jwt.claims', json_build_object('sub', user_a, 'role', 'authenticated')::text, true);
        select s.cafe_id into cafe_a from public.create_cafe_admin_account('Policy Test A') s;
        reset role;

        select count(*) into n from public.cafe_admins ca
         where ca.user_id = user_a and ca.cafe_id = cafe_a and ca.role = 'owner';
        lines := array_append(lines, case when n = 1 then 'PASS' else 'FAIL' end || ': sign-up creates the cafe_admins link');

        -- One order and one upload per café.
        insert into public.orders (cafe_id, order_number, status, source, total, currency)
        values (cafe_a, 1, 'pending', 'voice', 1, 'GBP') returning id into order_a;
        insert into public.orders (cafe_id, order_number, status, source, total, currency)
        values (cafe_b, 1, 'pending', 'voice', 1, 'GBP') returning id into order_b;
        insert into public.order_items (order_id, name, quantity, unit_price)
        values (order_a, 'A item', 1, 1), (order_b, 'B item', 1, 1);
        insert into public.menu_uploads (cafe_id, source_type, source_ref)
        values (cafe_b, 'pdf', cafe_b || '/b.pdf');

        -- Café A, signed in -------------------------------------------------
        set local role authenticated;

        ok := public.current_cafe_id() = cafe_a
              and public.can_manage_cafe(cafe_a)
              and not public.can_manage_cafe(cafe_b);
        lines := array_append(lines, case when ok then 'PASS' else 'FAIL' end || ': a new café admin manages their own café only');

        select count(*) into n from public.orders where id = order_a;
        ok := n = 1;
        select count(*) into n from public.order_items where order_id = order_a;
        lines := array_append(lines, case when ok and n = 1 then 'PASS' else 'FAIL' end || ': a café admin sees their own order and its items');

        select count(*) into n from public.order_items where order_id = order_b;
        lines := array_append(lines, case when n = 0 then 'PASS' else 'FAIL' end || ': another café''s order items are hidden');

        begin
            insert into public.menu_items (cafe_id, status, data) values (cafe_a, 'draft', '{"name":"T"}'::jsonb);
            insert into public.menu_uploads (cafe_id, source_type, source_ref) values (cafe_a, 'pdf', cafe_a || '/a.pdf');
            update public.cafes set name = 'Policy Test A2' where id = cafe_a;
            get diagnostics n = row_count;
            ok := n = 1;
        exception when others then
            ok := false;
        end;
        lines := array_append(lines, case when ok then 'PASS' else 'FAIL' end || ': a new café can add a menu item and an upload, and rename itself');

        select count(*) into n from public.menu_uploads where cafe_id = cafe_b;
        lines := array_append(lines, case when n = 0 then 'PASS' else 'FAIL' end || ': another café''s uploads are hidden');

        begin
            insert into public.menu_uploads (cafe_id, source_type, source_ref) values (cafe_b, 'pdf', 'x');
            ok := false;
        exception when insufficient_privilege then
            ok := true;
        end;
        lines := array_append(lines, case when ok then 'PASS' else 'FAIL' end || ': cannot upload into another café');

        update public.menu_uploads set source_ref = 'changed' where cafe_id = cafe_b;
        get diagnostics n = row_count;
        ok := n = 0;
        delete from public.menu_uploads where cafe_id = cafe_b;
        get diagnostics n = row_count;
        lines := array_append(lines, case when ok and n = 0 then 'PASS' else 'FAIL' end || ': cannot change or delete another café''s uploads');

        begin
            insert into public.order_items (order_id, name, quantity, unit_price) values (order_a, 'x', 1, 0);
            ok := false;
        exception when insufficient_privilege then
            ok := true;
        end;
        lines := array_append(lines, case when ok then 'PASS' else 'FAIL' end || ': signed-in users cannot write order items');

        begin
            perform * from public.create_cafe_admin_account('Second');
            ok := false;
        exception when raise_exception then
            ok := sqlerrm like '%already exists%';
        end;
        lines := array_append(lines, case when ok then 'PASS' else 'FAIL' end || ': a second sign-up is rejected');

        -- Public key only ---------------------------------------------------
        reset role;
        -- A row that must stay hidden (earlier checks may have removed others).
        insert into public.menu_uploads (cafe_id, source_type, source_ref)
        values (cafe_b, 'pdf', cafe_b || '/c.pdf');
        perform set_config('request.jwt.claim.sub', '', true);
        perform set_config('request.jwt.claims', '', true);
        set local role anon;

        begin
            select count(*) into n from public.menu_uploads;
            ok := n = 0;
        exception when insufficient_privilege then
            ok := true;
        end;
        lines := array_append(lines, case when ok then 'PASS' else 'FAIL' end || ': the public key cannot read uploads');

        begin
            insert into public.menu_uploads (cafe_id, source_type, source_ref) values (cafe_a, 'pdf', 'x');
            ok := false;
        exception when insufficient_privilege then
            ok := true;
        end;
        lines := array_append(lines, case when ok then 'PASS' else 'FAIL' end || ': the public key cannot add uploads');

        begin
            select count(*) into n from public.order_items;
            ok := n = 0;
        exception when insufficient_privilege then
            ok := true;
        end;
        lines := array_append(lines, case when ok then 'PASS' else 'FAIL' end || ': the public key cannot read order items');

        begin
            perform * from public.create_cafe_admin_account('Anon');
            ok := false;
        exception when others then
            ok := true;
        end;
        lines := array_append(lines, case when ok then 'PASS' else 'FAIL' end || ': the public key cannot sign up a café');

        reset role;

        -- Whole database ----------------------------------------------------
        foreach fn_name in array array[
            'public.create_canonical_order(jsonb)',
            'public.next_order_number(uuid)',
            'public.calculate_cafe_usage(uuid, timestamptz, timestamptz)',
            'public.get_vault_secret(uuid)'
        ] loop
            ok := not has_function_privilege('anon', fn_name, 'execute')
                  and not has_function_privilege('authenticated', fn_name, 'execute')
                  and has_function_privilege('service_role', fn_name, 'execute');
            lines := array_append(lines, case when ok then 'PASS' else 'FAIL' end || ': only the server can run ' || fn_name);
        end loop;

        select count(*) into n from pg_policies
         where schemaname = 'public' and cmd <> 'SELECT'
           and (qual = 'true' or with_check = 'true');
        lines := array_append(lines, case when n = 0 then 'PASS' else 'FAIL' end || ': no rule lets everyone write');

        select count(*) into n from public.profiles p
         where p.role = 'cafe_admin' and p.cafe_id is not null
           and not exists (select 1 from public.cafe_admins ca
                            where ca.user_id = p.id and ca.cafe_id = p.cafe_id);
        lines := array_append(lines, case when n = 0 then 'PASS' else 'FAIL' end || ': every café admin account is linked');

        raise exception using errcode = 'ZZ999';
    exception
        when sqlstate 'ZZ999' then null;
        when others then
            lines := array_append(lines, 'FAIL: the test stopped early: ' || sqlerrm);
    end;

    return query select unnest(lines);
end;
$fn$;

select * from pg_temp.run_signup_policy_tests();
