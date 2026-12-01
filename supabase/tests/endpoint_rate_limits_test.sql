-- Tests for the rate limiter behind order-agent, tts-speak and create-order
-- (supabase/endpoint_rate_limits.sql). Run that file first.
--
-- HOW TO RUN: paste this whole file into the Supabase SQL editor and run it.
-- The result is a TABLE of lines in the results panel:
--     PASS 1: ...   PASS 2: ...   PASS 3: ...   PASS 4: ...   PASS 5: ...
-- Five PASS rows = everything works. Any row starting with FAIL says what
-- broke (checks after the first failure do not run).
-- (The editor does not show NOTICE messages, which is why results are rows.)
--
-- Safe to run on a live project: all test writes happen inside a
-- sub-transaction that is rolled back at the end, and the helper function
-- lives in pg_temp (it disappears with the session). Nothing is left behind
-- and real rate-limit counters are never touched.
--
-- Checks, against the REAL database:
--   1. counting and blocking at the limit, with a sensible retry delay
--   2. a caller who is over their own limit does NOT use up the café's bucket
--   3. bad arguments are rejected
--   4. anon / authenticated can neither call the function nor touch the table
--      (only service_role can) — this is what stops a caller from burning
--      someone else's bucket or bypassing the limiter by calling it directly
--   5. housekeeping removes only old windows, in bounded batches, never a live one
--
-- Concurrency: the counter is one INSERT ... ON CONFLICT DO UPDATE ...
-- RETURNING statement, which Postgres makes atomic per row. A sequential
-- script cannot race it, so that property rests on the statement's design,
-- as with order_submission_test.sql.

create or replace function pg_temp.run_rate_limit_tests()
returns table (result text)
language plpgsql
as $fn$
declare
    lines       text[] := '{}';
    r           record;
    v_allowed   boolean[] := '{}';
    i           integer;
    v_hits      integer;
    v_left      integer;
    role_name   text;
    stmt        text;
    denied      boolean;
begin
    begin  -- everything in this block is rolled back at the end

        -- 1. counting and blocking -----------------------------------------
        -- (3600s windows so a minute rolling over mid-test can't skew it)
        for i in 1 .. 4 loop
            select * into r from public.check_rate_limits(array['t:ip', 't:cafe'], array[3, 100], 3600);
            v_allowed := v_allowed || r.allowed;
        end loop;
        if v_allowed <> array[true, true, true, false] then
            raise exception 'FAIL 1: expected allow x3 then block, got %', v_allowed;
        end if;
        if r.blocked_bucket <> 't:ip' then
            raise exception 'FAIL 1: blocked bucket should be t:ip, got %', r.blocked_bucket;
        end if;
        if r.retry_after_seconds < 1 or r.retry_after_seconds > 3600 then
            raise exception 'FAIL 1: retry_after_seconds out of range: %', r.retry_after_seconds;
        end if;
        lines := lines || format('PASS 1: allows up to the limit, then blocks with a retry delay (%s s)', r.retry_after_seconds);

        -- 2. a blocked caller must not charge the café bucket ---------------
        perform * from public.check_rate_limits(array['t:ip', 't:cafe'], array[3, 100], 3600);
        select hits into v_hits from public.rate_limit_hits where bucket = 't:cafe';
        if v_hits <> 3 then
            raise exception 'FAIL 2: café bucket was charged for blocked calls (hits=%, expected 3)', v_hits;
        end if;
        lines := array_append(lines, 'PASS 2: blocked callers do not use up the café allowance'::text);

        -- 3. argument validation ---------------------------------------------
        begin
            perform * from public.check_rate_limits(array['a'], array[1, 2], 60);
            raise exception 'FAIL 3: mismatched array lengths were accepted';
        exception when others then
            if sqlerrm not like '%invalid rate-limit arguments%' then raise; end if;
        end;
        begin
            perform * from public.check_rate_limits(array['a'], array[1], 0);
            raise exception 'FAIL 3: a zero-length window was accepted';
        exception when others then
            if sqlerrm not like '%invalid rate-limit arguments%' then raise; end if;
        end;
        lines := array_append(lines, 'PASS 3: invalid arguments are rejected'::text);

        -- 4. privileges: every statement must be DENIED for these roles -------
        foreach role_name in array array['anon', 'authenticated'] loop
            foreach stmt in array array[
                'select * from public.check_rate_limits(array[''x''], array[1], 60)',
                'select * from public.rate_limit_hits',
                'insert into public.rate_limit_hits values (''z'', now(), 1)',
                'delete from public.rate_limit_hits'
            ] loop
                denied := false;
                begin
                    execute format('set local role %I', role_name);
                    execute stmt;
                exception when insufficient_privilege then
                    denied := true;
                end;
                reset role;
                if not denied then
                    raise exception 'FAIL 4: role % was ALLOWED to run: %', role_name, stmt;
                end if;
            end loop;
        end loop;
        lines := array_append(lines, 'PASS 4: anon and authenticated cannot call the limiter or read/write its table'::text);

        -- 5. housekeeping --------------------------------------------------
        delete from public.rate_limit_hits;
        insert into public.rate_limit_hits
            select 'old' || g, now() - interval '3 hours', 1 from generate_series(1, 1200) g;
        insert into public.rate_limit_hits values ('live', date_trunc('minute', now()), 5);
        for i in 1 .. 600 loop
            -- each allowed call has a ~2% chance of running cleanup
            perform * from public.check_rate_limits(array['tick'], array[1000000], 60);
        end loop;
        select count(*) into v_left from public.rate_limit_hits where bucket like 'old%';
        if v_left >= 1200 then
            raise exception 'FAIL 5: no old rows were cleaned up in 600 calls (this should be astronomically unlikely — re-run once to confirm)';
        end if;
        if not exists (select 1 from public.rate_limit_hits where bucket = 'live' and hits = 5) then
            raise exception 'FAIL 5: housekeeping touched a live counter';
        end if;
        lines := lines || format('PASS 5: housekeeping removes old windows only (%s of 1200 old rows remain), live counter untouched', v_left);

        -- Undo every write above.
        raise exception 'rate_limit_tests_done';
    exception when others then
        if sqlerrm <> 'rate_limit_tests_done' then
            lines := lines || ('FAIL: ' || sqlerrm);
        end if;
    end;

    return query select unnest(lines);
end;
$fn$;

select * from pg_temp.run_rate_limit_tests();
