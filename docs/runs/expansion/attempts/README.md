# How the final Expansion Round runs were obtained (2026-12-14)

Nothing here is a scenario's recorded evidence (that is `../allow`, `../block`, `../halt`). This folder
is the record of what happened around those runs, so a reader does not have to take the attempt counts on trust.

- `offer-gate-stability.csv`: how often the **live** offer graph allowed each wording of the fact, measured
  against the real 402s with **no payment** before the final runs. Each trial is one intent-graph call plus
  one offer-graph call. The two rows marked `used` are the wordings the final runs sent.
- `allow-1.log`, `allow-2.log`: ALLOW attempt 1 was blocked by the offer graph before any signature (`paid=no`);
  attempt 2 passed.
- `halt-2.log`, `halt-3.log`: HALT attempt 2 was blocked before any signature; attempt 3 passed. HALT attempt 1
  was also blocked before payment; its console output was not saved, only the line: "blocked before payment,
  offer graph: partial turnover-band definition, nothing paid".
- `block-1.log`: BLOCK passed on its first attempt.
- `check-1.log`, `check-2.log`: the free preflight (probe + graph contracts, no payment). Attempt 1 had one failed
  check (the offer graph blocked an offer); attempt 2 passed and is the committed `../check.json`.

Two further facts a reader should have:

1. **HALT was constructed from the merchant's response.** One extra $0.001 payment bought MKR's body once
   (`../mkr-body-2026-12-14.json`): price, age and 24h move present, `turnoverBand` / `sizeBand` / `agreement` /
   `divergencePct` null. The fact "MKR 24h turnover band" was then chosen because the offer's own description
   names turnover bands and the body lacks them. The failure is real and the scenario was selected to produce it.
2. **BLOCK buys from Capsule's own merchant** (`/v1/snapshot`), because it never pays and the Passport's catalog
   does not include that host. The 402, the code gate and the offer graph's refusal are real; the seller is ours.
