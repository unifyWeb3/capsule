# `/verify`: older signatures and answers

## The contrast run

The published contrast run (12 November 2026) carries a signature that does not match its log.
It was reported as [issue #2](https://github.com/unifyWeb3/capsule/issues/2). This is what happened.

| | Head |
| --- | --- |
| What was signed, 2026-11-12 | `0x279e1752…` |
| The published log | `0xfe47d4ba…` |
| The published log with its `session` blocks left out | `0x279e1752…` |

Later the same day each record gained a `session` block with the limits in force (committed on the
13th, `9f05c36`). That changed every hash. The other November run was signed again afterwards, at
13:28 UTC; the contrast run was not.

So the signature is genuine, and it covers every decision in the log. It does not cover the
session limits, and the limits are the point of that run.

## The decision

- **It is `UNVERIFIABLE`, not `VERIFIED`.** Part of what the log says was never signed.
- **It is not `INVALID`.** Nothing in it is contradicted, and calling it tampered would be false.
- The answer says which half is signed.
- The rule is narrow. The signed head has to equal the head of the same log without its `session`
  blocks. Change one decision and it is `INVALID`. A log signed *with* its limits gets no such
  allowance: change a limit and it is `INVALID`.
- The old records and the old signature stay as they are. Only the holder of the agent's key can
  sign the current log, and that would be a new signature with a new date, not a repair.

## Signing formats

| Format | Read? |
| --- | --- |
| `capsule.decision-log.v1`, DID written `did:kite:…` | Yes |
| `capsule.decision-log.v1`, DID written `did:did:kite:…` (the November runs) | Yes. The doubled prefix was a bug in the message, not in the signature |
| Any other domain or algorithm | No. `UNVERIFIABLE`, never a pass |

## A key that was replaced

A log signed with a key Kite now lists as retired or revoked is `UNVERIFIABLE`. It may be genuine,
and nothing shows when it was signed. A signer Kite does not list for the agent at all is `INVALID`.

## Changed answers

| Before | Now |
| --- | --- |
| `verified` | `VERIFIED`, and only with a signature, and a paying wallet when something was paid |
| `partially_verified` | `INVALID` or `UNVERIFIABLE`, depending on why |
| `unverified` (never returned) | gone |
| HTTP 200 for all of them | On the free route, HTTP 200 for `VERIFIED` and 422 for the other two, with the same body. The paid route also gives 200 for `INVALID`: [`VERIFY-API.md`](VERIFY-API.md) |

A client of the published npm package `@oxunify/capsule-mcp` up to 0.1.3 runs the old rules on its
own machine until it updates.
