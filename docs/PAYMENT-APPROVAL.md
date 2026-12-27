# Payment approval: what is enforced, and what is only checked

Capsule pays only with an approval, and compares every payment with the approval it was made
under. This page says which half of that is prevention and which half is detection.

## Why Capsule cannot bind the payment

`kpass session execute` sends Kite's backend a URL, a method and a session. The backend requests
the merchant's 402 again, picks an option, and pays it. The request has no field for an amount, a
payee, an asset, a network or an option (read from the `kpass` 6.13.16 binary, 26 December 2026).

| Term | Can Capsule or the Passport enforce it before paying? |
| --- | --- |
| Amount | Only as a ceiling: the per-transaction cap of a Passport session. The account allowance's ceiling is its whole period |
| Payee | No |
| Asset | Unclear. Kite's site shows `--assets`; its skill files say the backend ignores it. Not relied on |
| Network | No |
| Option, scheme, protocol | No |

## Which options the Passport can pick

| Who pays | What Kite says it can pay |
| --- | --- |
| A session | x402 `exact` and MPP, on Base, Polygon, Avalanche, Tempo, Solana, Robinhood Chain and Arc, bridging between them when the money is elsewhere |
| The account allowance | "currently" only direct `exact` USDC on Base |

This is Kite's description of its server, which can change without an update here. So Capsule does
not filter options by it. **An offer is approved only when every way to pay it is the same
payment:** same scheme, network, asset, amount, payee, time limit and signing terms. It is refused
as `offer_ambiguous` when:

- any option differs, on any network, supported or not;
- the header and the body quote different things;
- `WWW-Authenticate` offers a second protocol, such as MPP, which Capsule does not read;
- `Vary` says the answer depends on who asks.

**The cost of this rule:** a merchant that lists several networks is refused, however honest it is.
That includes `agent402.tools`, which sold the December ALLOW and HALT runs: on 26 December it
listed 14 options and an MPP challenge, and varied its answer by `User-Agent`.

## Before the money moves

`Kpass.pay` is the only code that asks for a payment, and it accepts nothing but an approval
issued in the same process (`src/approval.ts`). An approval needs all of these:

- a fact that still needs an answer;
- a consistent yes from the offer graph, or from its labelled fallback;
- a session read again at that moment: the same one, still active, with readable caps the price
  fits, and at least ten minutes left;
- a known paying wallet, and a node on the right chain to check with;
- a second read of the offer in which every term is the one that was judged: amount, payee, asset,
  network, scheme, x402 version, time limit, everything in `extra`, and the promise itself
  (address, description, service, tags, type of the goods).

Nonces and ids elsewhere in the 402 may change. One inside `extra` may not: that is what gets
signed, and Capsule cannot tell a harmless value there from one that matters. The approval keeps
the judged terms, their fingerprint, and the hash of the document that was judged.

It lasts 60 seconds and works once. The attempt is written to `.capsule/payments/` before the
CLI starts (`src/payment-ledger.ts`). While an attempt's outcome is unknown, the same purchase is
refused, in this run and in later ones.

## After the money has moved

`src/settlement.ts` reads the transaction and compares network, payer, payee, asset and amount.

| Result | Meaning | What happens |
| --- | --- | --- |
| `matched` | Every term is the approved one | The run goes on |
| `mismatched` | At least one differs | The run halts, and the seller is refused from then on |
| `unverified` | It could not be checked | The run halts, and the purchase stays open |

None of this returns the money.

## Which budget pays

| The CLI is given | The session is active | It has expired, or is not there |
| --- | --- | --- |
| No `--session-id` | It pays | **The account allowance pays, with no prompt** |
| `--session-id` | It pays | The CLI refuses. Nothing is sent, and the allowance is not used |

Both rows were read from the 6.13.16 binary; the first is also in Kite's docs. So Capsule always
names the session it judged.

**A session is required.** The allowance is not used unless `CAPSULE_ALLOW_ALLOWANCE=1`. Capsule
applies its own $0.05 cap to it (`EXPANSION_PER_TX_CAP` in the runner), but Kite does not know about
that cap: it would let one payment take the whole period, $0.60 on this account. A session whose
per-transaction cap is the price is the only setup in which an overcharge is refused before any
money moves.

What Kite's backend does with a session that ends after the CLI has sent the request is not
documented. Capsule compares the session in the reply, and another one is a mismatch.

## When a purchase is refused as unresolved

```bash
npm run payments:resolve                       # list what is open
npm run payments:resolve -- <attempt-id> --outcome paid --tx 0x... --reason "..."
npm run payments:resolve -- <attempt-id> --outcome unpaid --passport-result decision.json --reason "..."
npm run payments:resolve -- <attempt-id> --outcome settlement-unknown --reason "..."
```

| Outcome | Evidence it needs | Recorded as | The same purchase afterwards |
| --- | --- | --- | --- |
| `paid` | A transaction from the paying wallet, made around the time of the attempt, compared with the approval | `confirmed_paid` or `confirmed_paid_differently` | Needs a new check and a new approval. If it was paid differently, the seller is refused |
| `unpaid` | A scan of the chain that finds no unexplained transfer out of the wallet, **and** Kite's decision for this payment key | `confirmed_unpaid` | Needs a new check and a new approval |
| `settlement-unknown` | None | `settlement_unknown`, not verified | **Refused for good** |

`settlement-unknown` closes the paperwork, not the question. It cannot be changed later, even if
evidence turns up.

The command writes one record beside the attempt: the reason, the time, who closed it and the
evidence. It never pays, retries, calls the Passport or deletes anything. An attempt can be closed
once, and not in its first ten minutes. "The same purchase" means the same method and address,
with the parameters in any order.

## What this does not stop

- An agent that can run `kpass` itself can pay without Capsule. Only giving Capsule its own
  login prevents that.
- Code running inside Capsule's process could build a false decision and be issued an approval.
- A payment routed across chains may show a different payee on Base. It is reported as a
  mismatch, because Capsule cannot tell the two apart.
- **A merchant that quotes the Passport something else and does not say so.** Capsule cannot see
  what the Passport is shown. This is found after the payment, and the seller is refused from then
  on. Only the session's cap limits what it can cost the first time.
- A way to pay that is announced somewhere Capsule does not look. It reads `payment-required`, the
  body's `accepts`, `WWW-Authenticate` and `Vary`.
- The Passport result given with `--outcome unpaid` is a file from the operator. Its hash is kept,
  but Capsule cannot tell whether Kite wrote it.
- Deleting `.capsule/`, or running from another machine, forgets open attempts and refused
  sellers.
