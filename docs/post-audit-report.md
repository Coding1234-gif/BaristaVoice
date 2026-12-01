# BaristaVoice — post-audit reliability & security report

Period: 2026-11-28 to 2026-12-01. Covers everything done since the voice-pipeline audit (findings H1–H5, M1–M6) plus a final review for gaps, written with BaristaVoice's direction as a B2B product in mind.

## 1. Where things stand

| | |
|---|---|
| Audit findings fixed in code | **H1, H2, H3, H4, H5, M3, M4, M5, M6** — and **M1** (covered by H1's session model) |
| Partly addressed | **M2** (error mapping done; Android "late final result" grace window needs a real device) |
| Extra gaps found in the final review and fixed | **6** (section 4) |
| Automated tests | Flutter **240 pass** · Deno: order-agent **80**, tts-speak **10**, create-order **38** — all pass |
| Pre-existing failures (not caused by this work) | `pos-square-order-pay` tests fail to load (stale import); 8 analyzer *info* notes |
| **Live verification** | **The rate-limit SQL is verified in the real database** (2026-12-01: `endpoint_rate_limits_test.sql` returned PASS 1–5). Everything else is tested with fakes/stubs. Nothing from H4 onward is deployed. |

The honest summary: the code is substantially more dependable and safer than at the audit, but **apart from the rate-limit SQL, it has not yet been deployed, rebuilt or exercised against live Groq, ElevenLabs, Supabase or real devices.** Section 6 is the ordered path to get there.

## 2. What was done, finding by finding

### High — dependability

| ID | Problem at audit | What changed | Commit |
|---|---|---|---|
| **H1** Speech callback lifecycle | After the controller was rebuilt (café/menu change) the speech plugin kept talking to the old controller's callbacks, so the mic could stop responding or "listen" forever. | `SpeechService` now owns the plugin and routes events to the *current* owner/session; stale events are dropped; sessions end on status/error/stop/cancel/detach or a watchdog; tapping the mic while listening cancels. | `7fdfc98` |
| **H2** One message for every failure | Every failure said "didn't catch that", so customers repeated themselves to no effect. | Distinct, accurate messages for no-speech, permission, audio, network, busy, language; and for server failures: timeout, rate limit, auth, upstream, truncated, malformed. Server returns a machine-readable `errorCode`. | `739e092` |
| **H3** No timeouts | A hung request left the kiosk "thinking" forever, blocking typed input too. | Layered deadlines, inner < outer: Groq/Gemini 12s → app 20s → controller backstop 22s; ElevenLabs 9s → 12s → 14s. A late reply from an abandoned turn is ignored. A failed turn restores the cart and history. | `d917eb1` |
| **H4** Token limits / truncation | Reasoning tokens shared the output cap, so complex orders were cut off; prompt size fed the 8k tokens/min limit. | Retry once with a larger cap on `finish_reason: length`; distinct "too much at once" reply if still cut off; token usage recorded (counts only); history capped (8 turns × 400 chars) and transcript capped (600). | `d154a7d` |
| **H5** Reply ≠ cart | The AI could say "added" while validation silently dropped the item or an option; a missing list could wipe the cart. | The validated cart is authoritative: invalid items/options/quantities are refused **and explained**; existing lines survive unless explicitly removed (`removedItemIds`); removals are always announced; if the outcome differs from the proposal, the server writes the reply from what actually happened. Quantities must be whole numbers 1–20. | `47094d7` |

### Medium

| ID | What changed | Commit |
|---|---|---|
| **M1** Late status events | Resolved by H1's session model (a terminal status before the new session's own "listening" is dropped). | `7fdfc98` |
| **M2** Truncated utterances | Error mapping done (H2). **Open:** a final result arriving just after "stopped listening" is still discarded on Android — needs a device to tune a grace window. | `739e092` |
| **M3** TTS failures invisible | Transient failures retried once; persistent ones logged and shown as a "Couldn't play the voice reply — Replay" banner; a later-chunk failure no longer cuts off audio already playing. | `966548c` |
| **M4** Public, unmetered endpoints | Postgres-backed rate limits (per-IP + per-café; per-IP + global for TTS), with per-instance fallback if the limiter is down; request size caps; debug output (`_timing`/`_usage`/`_debug`) only with a server-held token. Security review fixes: trust only Cloudflare's IP header (IPv6 as /64), café key by canonical id, bounded cleanup. | `10c268e` |
| **M5** Confirm during an in-flight turn | Confirm/review ignored while a turn is running; no new turns once an order is submitting/confirmed; a reply can never change the order's confirmed status; "New order" cancels pending replies; typing closes an open review. | `cbcbfa6` |
| **M6** TTS chunk race | A chunk arriving after earlier audio finished is now started explicitly (it used to be queued behind a stopped player and never play). | `966548c` |

### Follow-ups from the audit's "recommended fixes"

- **Case-insensitive option matching** ("oat" → "Oat"; exact match wins; ambiguous matches refused) — needed because H5 made validation strict. `5efd5a2`
- **Request ids**: the app sends `x-request-id` on order-agent and TTS calls and logs failures under it; the server sanitises it before logging. `5efd5a2`

## 3. Final review: how it was done

Every item above was re-read against the code, then the paths a business customer relies on were checked end to end — in particular everything a customer-facing call *trusts*: the order-creation endpoint, the confirm and payment calls, logging, and the rate-limit SQL.

## 4. Gaps found in the final review — and fixed

| # | Gap | Why it matters for a B2B product | Fix |
|---|---|---|---|
| 1 | **`create-order` was public and unmetered.** Anyone with the public app key and a café id could flood the café's POS with junk orders. | Direct operational harm to a paying customer (kitchen tickets, Square). | Per-IP and per-café rate limit (same hardened design as M4); 429 with `Retry-After`. |
| 2 | **`create-order` accepted anything numeric/textual**: unbounded quantity, line count and text lengths, and **options that aren't on the menu** (pricing ignores an unknown option, so it reached the kitchen unpriced). | Price integrity and abuse: "1,000,000 lattes", a made-up free upgrade, megabyte bodies. | Body cap; ≤ 50 lines; quantity 1–20; length limits; every size/milk/temperature/decaf/modifier must be one the menu item offers (refused with a clear message *before* any order is written). |
| 3 | **Confirm and payment calls had no timeout.** A hung request left the kiosk on "submitting"/"starting checkout" forever — and my M5 lock made that state unrecoverable. | A stuck kiosk in a live café. | 35s (confirm) / 25s (payment) client timeouts that abort the request and surface the existing error/retry paths. Retrying is safe: same idempotency key; Terminal checkout is idempotent server-side. |
| 4 | **"New order" didn't stop speech** still playing for the previous customer. | Privacy/UX between customers. | `resetOrder` stops TTS. |
| 5 | **Provider error bodies were logged in full** and can echo request content. | Log volume and customer-content hygiene. | Truncated to 500 characters. |
| 6 | **The rate-limit SQL had never been executed or tested.** | An untested security control is not a control. | Added `supabase/tests/endpoint_rate_limits_test.sql` (same style as your existing SQL tests): counting/blocking, café not charged for blocked callers, argument validation, **anon/authenticated denied on both function and table**, bounded cleanup. **Run against the real database on 2026-12-01: all five checks passed.** |

## 5. Security posture for a B2B deployment

**Controls now in place**

- Secrets (Groq, ElevenLabs, Square, service role) are server-side only; the app bundle holds only public keys. `app/env` is git-ignored and its history contains no values (checked).
- Public functions are metered per IP and per café, bounded in request size, and validated server-side; the server never trusts a client-supplied price, voice, or option.
- The IP used for limiting comes only from Cloudflare's overwritten header; client-settable headers are ignored.
- Rate-limit table and function are service-role only (RLS on, grants revoked, `SECURITY DEFINER` with pinned `search_path`).
- Operator debug output requires a server-held token.
- Orders are idempotent; the canonical order is server-priced; the confirmed status cannot be undone by a late AI reply.
- Failure never blanks a customer's cart.

**Data handling a customer may ask about**

- Customer speech is converted to text on-device/browser; the **text** is sent to Groq (order understanding) and the **reply text** to ElevenLabs (voice). Both are third-party processors — list them in your privacy notice/DPA. Consider whether Groq's **free tier terms and limits** are acceptable for commercial use (the 8k tokens/min cap is also the largest remaining source of "try again" replies).
- The rate limiter stores **IP addresses** (personal data under UK GDPR) for ~1 hour in `rate_limit_hits`. Disclose it; retention is short and automatic.
- Server logs contain request ids, timings, token counts and error codes — not transcripts or carts.

## 6. What you must do to make this real (in order)

1. ~~**Run the SQL once**~~ **Done and verified (2026-12-01).** For reference: `supabase/endpoint_rate_limits.sql`, then paste `supabase/tests/endpoint_rate_limits_test.sql` and run it: it returns a table with five rows reading `PASS 1` … `PASS 5` (any `FAIL` row says what broke). It undoes its own writes, so it is safe on a live project.
2. **Redeploy the Edge Functions**: `order-agent`, `tts-speak`, `create-order`. *Functions first* — browsers block the new `x-request-id` header until CORS allows it.
3. **Optional secret** `DEBUG_TIMING_TOKEN` for operator probing (send as `x-debug-token`).
4. **Rebuild and deploy web** (`FLUTTER=/Applications/flutter/bin/flutter ./scripts/deploy_web.sh`), then **rebuild the APK** (it has the oldest code).
5. **Smoke test live**: a normal order; a removal; "make it large"; confirm; a pay; hold the mic; then check function logs for `no trusted client IP header` (header not arriving → all callers share one bucket) and `shared rate limiter unavailable` (SQL not applied / DB issue).

## 7. Known limitations & decisions needed

- **Payment endpoints** (`pos-square-terminal-checkout`, `pos-square-order-pay`) are still public and unmetered, protected only by unguessable order ids, and polled every 2s per kiosk. I left them alone: a limiter there needs live Square testing. **`pos-square-order-pay`'s test file doesn't load** (imports a symbol that no longer exists) — payment completion currently has no passing automated tests. Recommend a dedicated payments hardening pass.
- **LLM fallback provider**: when Groq is throttled there is no automatic fallback (Gemini code exists but isn't wired as a fallback). Needs a decision (second API key; customer text going to a second processor). Moving Groq to a paid tier is the simpler fix.
- **Android late final result (M2)** needs a physical device to tune.
- **Platform audio**: STT/TTS audio-focus behaviour on Android and iOS is unverified.
- **Limiter design**: fixed one-minute windows allow up to 2× the limit across a boundary; a blocked flood still costs database writes; public functions hold the service-role key to call the limiter (least-privilege improvement possible with a dedicated role).
- **Not changed on purpose**: `verify_jwt = false` (required by the new-format API keys; authorization is in code) and CORS `*` (the app key is public; restricting it would only risk breaking the web build).
- **No monitoring/alerting** yet: nothing pages anyone when rate limits fire, Groq throttles, or TTS fails. For B2B, add log-based alerts on `rate_limited`, `llm_*` error codes and `tts` failures.
- **No live load test**: the audit's plan (20 sequential + 5 concurrent turns, with rate-limit headers recorded) is still to do.
