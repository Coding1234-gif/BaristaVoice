# Square Sandbox payment test plan

Sandbox only. The capture design is not being changed until these results are in.

## Automated, offline (done)

`deno test --allow-env --allow-net --no-lock supabase/functions/_payment_tests/`

Runs the real `pos-square-order-pay` and `pos-square-terminal-checkout` handlers
against a faked database and faked Square. It records what **our code** does for
a given Square answer. It cannot show what Square really answers.

## Probe against the real Square Sandbox (you run it; no physical terminal)

```bash
read -rs "SQUARE_SANDBOX_TOKEN?Sandbox token: " && export SQUARE_SANDBOX_TOKEN
deno run --allow-env --allow-net=connect.squareupsandbox.com,jsr.io --allow-write=supabase/sandbox supabase/sandbox/square_probe.ts
unset SQUARE_SANDBOX_TOKEN
```

It creates its own sandbox orders and writes `probe_results.json`.

| Scenario | Simulated by | Question | Square's docs say |
|---|---|---|---|
| Successful immediate capture | device `9fa747a2…` | Does the order become `COMPLETED`, and how soon? Does our code record `paid`? | Order completes when the amount equals the total |
| Buyer cancels | device `841100b9…` | Final status, reason; does the same key return the dead checkout? | Replays the first response (general rule) |
| Timeout | device `0a956d49…` | Same as above | Same |
| Not picked up (stands in for a late payment) | device `da40d603…` | How long does it stay `PENDING`; default deadline | Default and maximum 5 minutes |
| Over the $25 sandbox limit | success device, 2600 | What a never-completing payment looks like | Stays `PENDING` until timeout |
| Amount below order total | success device | Is money taken while the order stays `OPEN`? | Not documented |

## Cannot be simulated in the Sandbox

| Scenario | Why | How to test |
|---|---|---|
| Declined card at the terminal | Square documents no declining test device | Physical Square Terminal with production credentials, later |
| A customer tapping late | Sandbox devices respond at once | Physical terminal. Offline test covers our side |
| Buyer cancels part-way through a tap | Same | Physical terminal |

## End to end through the kiosk (manual)

The deployed function always uses the success device.

1. Normal order under $25 equivalent: expect "Payment received", order `paid` in Live Orders.
2. Order over the limit: expect the "ask a member of staff" message after about 90s.
   Then note the order's status and whether the checkout is still pending.

## Sandbox results, 2026-12-27 (GBP)

| Scenario | Observed |
|---|---|
| Successful capture | Checkout, payment and order `COMPLETED`, tender `CAPTURED`, nothing due. Our code records `paid` |
| Same key after success | **Refused**: "The order must be OPEN" (not a replay) |
| Buyer cancels | `CANCELED` / `BUYER_CANCELED`, order stays `OPEN`; same key returns the same dead checkout |
| Timeout | `CANCELED` / `TIMED_OUT`; same as above |
| Not picked up, and over the limit | Stays `PENDING`; same key returns it. No deadline field returned |
| Amount below order total | Checkout **refused**: total does not match the order |

Fix applied the same day: a retry walks the keys `-terminal`, `-terminal-2`, … past
`CANCELED` checkouts, and reports success if the order is already `COMPLETED`.
The probe's `ourRetry` field runs that real function against the sandbox.

`ourRetry` confirmed against the sandbox: after a cancel and after a timeout it
made a new checkout that completed and was recorded `paid`; a pending checkout was
reused; a paid order was reported as already paid.

Not yet tested: the default deadline.

## Cancelling and reporting the checkout

`pos-square-order-pay` accepts `checkoutId` (reports `CANCELED` at once) and
`cancelCheckout` (cancels it when the kiosk stops waiting). Offline tests:
`functions/_payment_tests/checkout_cancel.test.ts`.

Confirmed against the sandbox (2026-12-28): on both scenarios that stay
`PENDING`, `ourCancel` cancelled the checkout and reported `CANCELED`, and a
retry made a new one. Cancelling a checkout while a card is being read
(`IN_PROGRESS`) cannot be simulated and needs a physical terminal.

Confirmed end to end on the live web kiosk (2026-12-28): an order over the
sandbox limit, left alone, ended with the "so I cancelled it" message.
