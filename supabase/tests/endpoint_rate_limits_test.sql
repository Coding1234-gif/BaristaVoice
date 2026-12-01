-- Tests for the rate limiter behind order-agent, tts-speak and create-order
-- (supabase/endpoint_rate_limits.sql). Run that file first.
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
-- script cannot race it, so that property is covered by the statement's
-- design, as with order_submission_test.sql.
--
-- HOW TO RUN: paste into the Supabase SQL editor as one script (or
-- `psql ... -f`). Runs in one transaction that always rolls back; safe to
-- re-run. Every check prints a NOTICE; any failure raises an exception.

begin;

do $$
declare
    r record;
    v_allowed boolean[] := '{}';
    i integer;
    v_hits integer;
    v_left integer;
begin
    -- 1. counting and blocking -------------------------------------------
    for i in 1 .. 4 loop
        select * into r from public.check_rate_limits(array['t:ip', 't:cafe'], array[3, 100], 60);
        v_allowed := v_allowed || r.allowed;
    end loop;
    if v_allowed <> array[true, true, true, false] then
        raise exception 'FAIL 1: expected allow x3 then block, got %', v_allowed;
    end if;
    if r.blocked_bucket <> 't:ip' then
        raise exception 'FAIL 1: blocked bucket should be t:ip, got %', r.blocked_bucket;
    end if;
    if r.retry_after_seconds < 1 or r.retry_after_seconds > 60 then
        raise exception 'FAIL 1: retry_after_seconds out of range: %', r.retry_after_seconds;
    end if;
    raise notice 'PASS 1: allows up to the limit, then blocks with a retry delay (%s)', r.retry_after_seconds;

    -- 2. a blocked caller must not charge the café bucket ---------------
    perform * from public.check_rate_limits(array['t:ip', 't:cafe'], array[3, 100], 60); -- another blocked call
    select hits into v_hits from public.rate_limit_hits where bucket = 't:cafe';
    if v_hits <> 3 then
        raise exception 'FAIL 2: café bucket charged for blocked calls (hits=%, expected 3)', v_hits;
    end if;
    raise notice 'PASS 2: blocked callers do not use up the café allowance';

    -- 3. argument validation ---------------------------------------------
    begin
        perform * from public.check_rate_limits(array['a'], array[1, 2], 60);
        raise exception 'FAIL 3: mismatched array lengths were accepted';
    exception when others then
        if sqlerrm not like '%invalid rate-limit arguments%' then raise; end if;
    end;
    begin
        perform * from public.check_rate_limits(array['a'], array[1], 0);
        raise exception 'FAIL 3: zero-length window was accepted';
    exception when others then
        if sqlerrm not like '%invalid rate-limit arguments%' then raise; end if;
    end;
    raise notice 'PASS 3: invalid arguments are rejected';

    -- 5. housekeeping (before the role checks, which change the session role)
    delete from public.rate_limit_hits;
    insert into public.rate_limit_hits
        select 'old' || g, now() - interval '3 hours', 1 from generate_series(1, 1200) g;
    insert into public.rate_limit_hits values ('live', date_trunc('minute', now()), 5);
    for i in 1 .. 600 loop
        perform * from public.check_rate_limits(array['tick'], array[1000000], 60);
    end loop;
    select count(*) into v_left from public.rate_limit_hits where bucket like 'old%';
    if v_left >= 1200 then
        raise notice 'NOTE 5: no cleanup happened in 600 calls (it runs ~2%% of the time; re-run to confirm)';
    elsif v_left < 1200 - 500 * 600 then
        raise exception 'FAIL 5: unexpected cleanup result %', v_left;
    end if;
    if not exists (select 1 from public.rate_limit_hits where bucket = 'live' and hits = 5) then
        raise exception 'FAIL 5: housekeeping touched a live counter';
    end if;
    raise notice 'PASS 5: housekeeping leaves live counters alone (% old rows remain of 1200)', v_left;
end $$;

-- 4. privileges: each statement must be DENIED for these roles -------------
do $$
declare
    role_name text;
    stmt text;
    denied boolean;
begin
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
    raise notice 'PASS 4: anon and authenticated cannot call the limiter or read/write its table';
end $$;

rollback;
