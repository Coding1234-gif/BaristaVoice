-- ============================================================
-- Endpoint rate limits (M4) — run once in the Supabase SQL editor.
--
-- Backs the per-IP / per-café / global limits on the public Edge Functions
-- `order-agent` and `tts-speak` (which are verify_jwt = false, so anyone
-- holding the public anon key could otherwise drain Groq / ElevenLabs).
-- Fixed windows, one counter row per (bucket, window). Safe to re-run.
--
-- Only the service role can touch any of this: the table has RLS on with no
-- policies, and the function is executable by service_role alone. (If anon
-- could call it, anyone could burn another caller's bucket.)
-- The Edge Functions need SUPABASE_SERVICE_ROLE_KEY, which Supabase injects
-- automatically. Until this file has run, the functions log an error and
-- let requests through (fail-open) rather than breaking ordering.
-- ============================================================

create table if not exists public.rate_limit_hits (
    bucket       text        not null,
    window_start timestamptz not null,
    hits         integer     not null default 0,
    primary key (bucket, window_start)
);

create index if not exists rate_limit_hits_window_start_idx
    on public.rate_limit_hits (window_start);

alter table public.rate_limit_hits enable row level security;
revoke all on public.rate_limit_hits from public, anon, authenticated;

-- Counts one hit against each bucket IN ORDER and stops at the first bucket
-- that is over its limit, so later buckets (e.g. the café's) are not charged
-- for requests an earlier bucket (the caller's IP) already refused.
create or replace function public.check_rate_limits(
    p_buckets        text[],
    p_limits         integer[],
    p_window_seconds integer
)
returns table (allowed boolean, blocked_bucket text, retry_after_seconds integer)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_window_start timestamptz;
    v_hits         integer;
    i              integer;
begin
    if p_buckets is null
       or p_limits is null
       or p_window_seconds is null
       or p_window_seconds < 1
       or coalesce(array_length(p_buckets, 1), 0) <> coalesce(array_length(p_limits, 1), 0) then
        raise exception 'invalid rate-limit arguments';
    end if;

    v_window_start := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);

    for i in 1 .. coalesce(array_length(p_buckets, 1), 0) loop
        insert into public.rate_limit_hits as r (bucket, window_start, hits)
        values (left(p_buckets[i], 200), v_window_start, 1)
        on conflict (bucket, window_start) do update set hits = r.hits + 1
        returning r.hits into v_hits;

        if v_hits > p_limits[i] then
            return query select
                false,
                p_buckets[i],
                greatest(1, ceil(extract(epoch from (v_window_start + make_interval(secs => p_window_seconds) - now())))::integer);
            return;
        end if;
    end loop;

    -- Opportunistic housekeeping so the table never grows without bound.
    -- Windows are 60s, so an hour of history is ample; the batch is capped so
    -- the occasional request that does this work never pays for a big delete,
    -- and it can only ever touch long-finished windows (never a live count).
    if random() < 0.02 then
        delete from public.rate_limit_hits
        where ctid in (
            select ctid from public.rate_limit_hits
            where window_start < now() - interval '1 hour'
            limit 500
        );
    end if;

    return query select true, null::text, 0;
end;
$$;

revoke all on function public.check_rate_limits(text[], integer[], integer) from public, anon, authenticated;
grant execute on function public.check_rate_limits(text[], integer[], integer) to service_role;

comment on table public.rate_limit_hits is
'Fixed-window request counters for the public Edge Functions (order-agent, tts-speak). Service role only.';
