# Verifying a log: what the answer means, and what it costs

## Two questions, one answer

| Field | Question | Values |
| --- | --- | --- |
| `decision` | Is this the record the agent made? The hash chain is intact, and an active key Kite publishes for the agent signed it | `VERIFIED`, `INVALID`, `UNVERIFIABLE` |
| `settlement` | Did the money move as the record says? | the same, or `NOT_APPLICABLE` |
| `status` | The worst of the two | `VERIFIED`, `INVALID`, `UNVERIFIABLE` |

`NOT_APPLICABLE` means the log records no payment, so there is nothing on chain to check. It is
neither a failure nor a confirmation.

| Example | `decision` | `settlement` | `status` |
| --- | --- | --- | --- |
| A signed refusal, such as the BLOCK run | `VERIFIED` | `NOT_APPLICABLE` | `VERIFIED` |
| A signed purchase, paid as recorded | `VERIFIED` | `VERIFIED` | `VERIFIED` |
| The same purchase, when the chain cannot be read | `VERIFIED` | `UNVERIFIABLE` | `UNVERIFIABLE` |
| A log that says a payment may have been made, and never found out | `VERIFIED` | `UNVERIFIABLE` | `UNVERIFIABLE` |
| Real payments, no signature | `UNVERIFIABLE` | `VERIFIED` | `UNVERIFIABLE` |
| Signed with a key that has since been retired | `UNVERIFIABLE` | as found | `UNVERIFIABLE` or `INVALID` |
| An edited record | `INVALID` | as found | `INVALID` |
| A transfer from another wallet | `VERIFIED` | `INVALID` | `INVALID` |

`VERIFIED` never means that a refusal happened, that nothing else was paid, that the merchant's
data was true, or that the wallet belongs to the agent.

## The paid route is closed

`POST /api/verify` answers 503 before it quotes a price, so nobody can pay for it. On Vercel no
setting opens it. Elsewhere `CAPSULE_PAID_VERIFY=single-server-experiment` does, for trying it with
one server. The two sections below describe how it behaves when open.

It is closed because purchases are remembered in the memory of one process. Tested with two server
processes and one facilitator: the same key, signed again, was charged once on the server that
remembered it and **a second time on the other one**. Files do not help, because servers do not
share a disk either.

**To open it**, purchases need storage that every server shares, with an atomic "create if absent"
(such as Redis `SET NX`, or a unique index in Postgres):

1. Claim `idempotency key + question` before asking the facilitator. If the claim cannot be made,
   or the store cannot be reached, answer 503 and charge nothing.
2. Record "settling", with the payment's nonce, *before* settlement, and "paid", with the answer
   and receipt, after it. A record left at "settling" is an unknown outcome, never a free key.
3. Settle an unknown outcome by reading the chain: the token's `authorizationState` for that payer
   and nonce, and the transfer itself.
4. Keep records for at least 24 hours, and require an `Idempotency-Key`.
5. Open the route only when the test "why it is closed" gives one charge on two servers, and also
   when a server is stopped between settlement and its record.

## HTTP status and price

| Answer | `GET /verify`, free | `POST /api/verify`, $0.001 | Charged |
| --- | --- | --- | --- |
| `VERIFIED` | 200 | 200 | yes |
| `INVALID` | 422 | **200** | yes |
| `UNVERIFIABLE`, for any reason | 422 | 422 | no |
| The log cannot be fetched or read | 422 | 422 | no |
| A malformed request | 400 | 400 | no |

On the paid route a 200 means an answer was reached. **Read `status`: it can be `INVALID`.** Both
definitive answers cost the same, so the verifier earns nothing by saying yes.

## Retrying without paying twice

Send `Idempotency-Key`, 16 to 200 characters, a new UUID for each purchase. Without one, the signed
payment itself is the key.

| A retry finds | Answer | Charged |
| --- | --- | --- |
| The purchase is already paid for | The same answer and payment receipt, with `Idempotent-Replayed: true` | no |
| It is still being answered | 409 `in_progress`, with `Retry-After` | no |
| It was settled and the outcome was lost | 409 `payment_outcome_unknown`. The same signed payment may be sent again; a newly signed one is refused | no |
| It was not charged | A normal purchase | once |
| The key was used for another request | 422 `idempotency_key_reused` | no |

**The limit of this.** Purchases are remembered for one hour, in one process. Sending the *same*
signed payment again is safe everywhere, because the token contract takes each signature once. A
retry that is *signed again* is safe only on the server that remembers it.

## Where the agent's key comes from

Kite's public directory, `https://passport.prod.gokite.ai`, and nowhere else (`src/key-directory.ts`).

- No address in a log, a signature or a request is used to find a key, and redirects are not
  followed.
- The directory has 3 seconds to start answering and 5 to finish, and may send 64 KB.
- It is asked on every check, so a new or revoked key counts at once.
- If it cannot be reached, keys read in the last 5 minutes are used. After that the signature is
  `UNVERIFIABLE`. A key revoked during such an outage can be accepted for up to those 5 minutes.
- "No such agent", a redirect or an unreadable answer is not an outage: nothing kept is used.
- A signature by a key the directory lists as retired or revoked is `UNVERIFIABLE`. The date in a
  signature is only its signer's word, so nothing shows that it was made in time.
