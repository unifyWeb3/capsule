# Capsule

[![gates](https://github.com/unifyWeb3/capsule/actions/workflows/gates.yml/badge.svg)](https://github.com/unifyWeb3/capsule/actions/workflows/gates.yml)

**Spend control and a verifiable spending record for AI agents.**

Capsule sits between an agent and its money. It reads a merchant's offer before anything is paid,
refuses what it cannot approve, and writes every purchase, refusal and halt to a hash-chained,
signed log that anyone can check. [SERV Reasoning](https://docs.openserv.ai/serv-reasoning/introduction)
judges meaning, code decides, and a [Kite Passport](https://docs.gokite.ai/passport) session holds
the spending limit.

**[Live app](https://capsule-phi-blond.vercel.app)** ·
**[Verify a record](https://capsule-phi-blond.vercel.app/verify)** ·
**[Proof sheet](https://capsule-phi-blond.vercel.app/proof)** ·
**[Demo video (90 s)](https://youtu.be/nT8bjhT7WYY)** ·
**[llms.txt](https://capsule-phi-blond.vercel.app/llms.txt)**

> **Status.** Verifying records, pricing limits and checking offers work today, free and without an
> account. The purchase path is implemented and tested, but **Capsule cannot complete a new real
> purchase at present**: no merchant tested so far has both passed the current offer rule and been
> callable by Capsule. See [Project status](#project-status).

## Contents

- [Why Capsule](#why-capsule)
- [Project status](#project-status)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Verify a spending record](#verify-a-spending-record)
- [Price a limit before you sign it](#price-a-limit-before-you-sign-it)
- [Use it from an agent](#use-it-from-an-agent)
- [Interfaces](#interfaces)
- [Recorded evidence](#recorded-evidence)
- [Run the agent](#run-the-agent)
- [Security boundaries](#security-boundaries)
- [Limitations](#limitations)
- [Repository structure](#repository-structure)
- [Development](#development)
- [Documentation](#documentation)
- [Disclosures](#disclosures)
- [Licence](#licence)

## Why Capsule

An agent that can pay raises three questions a wallet history does not answer:

| Question | What is usually missing | What Capsule does |
| --- | --- | --- |
| Should this be bought at all? | A spending cap limits the amount. It does not know that an affordable offer cannot answer the question | Judges the offer against the fact the agent needs, before paying |
| Did the seller deliver? | A settled payment says nothing about the goods | Judges the paid response, and stops the run if the promise was not kept |
| What was refused, and what did the limit cost? | A refusal leaves no transaction, so nobody sees it | Records each refusal with its price, next to the payments |

The result is one record per run. The chain confirms its payments, the agent's key signs it, and the
refusals are stated as what they are: [the owner's signed account](#security-boundaries).

## Project status

Checked on 27 December 2026.

| Capability | State | Notes |
| --- | --- | --- |
| Verify a published record: [`/verify`](https://capsule-phi-blond.vercel.app/verify), MCP | **Live** | Free. Answers `VERIFIED`, `INVALID` or `UNVERIFIABLE` |
| Price a limit: [`/cost`](https://capsule-phi-blond.vercel.app/cost), `/api/limit-cost`, MCP | **Live** | Free. Reads the live Kite catalog |
| Check a 402 offer against the money rules: [`/lifecycle#try`](https://capsule-phi-blond.vercel.app/lifecycle#try), `/api/gate-check` | **Live** | Free. No graph is called and no money moves |
| Recorded runs with real USDC payments on Base | **Verified** | November and December 2026, re-read from the chain on request |
| Approval, offer binding, settlement comparison, payment resolution | **Implemented, tested** | Added after the recorded runs. Tested against stand-ins; no real payment has gone through them yet |
| A new end-to-end purchase | **Not available** | See below |
| Paid verification, `POST /api/verify` | **Closed** | Answers 503 and quotes no price: a retry that reached another server could be charged twice |

**Why a new purchase does not complete.** The Passport chooses between a merchant's payment options
itself, so Capsule approves an offer only when every option is the same payment. That refuses
merchants that list several networks, including the one that sold the December runs. In a sample of
23 merchant hosts from Kite's catalog, the one offer that passed needs a request body, which Capsule
does not send. The sample was not the whole catalog.

## Quick start

### Check the live record (nothing to install)

```bash
BASE=https://capsule-phi-blond.vercel.app
curl "$BASE/verify?format=json&log=$BASE/decision-log.jsonl&attestation=$BASE/proof.json&payer=0x1724508463D67b77882375931A46A351C0B69905"
```

The first field should read `"status":"VERIFIED"`: the hash chain is intact, a key Kite publishes for
the agent signed it, and both payments are on Base from that wallet. Now the same kind of log with
one price edited, which is `INVALID`:

```bash
curl "$BASE/verify?format=json&log=$BASE/examples/tampered-log.jsonl"
```

### Run it locally

Node.js 20 or later. No API key, wallet or funds are needed for this.

```bash
git clone https://github.com/unifyWeb3/capsule.git && cd capsule
npm install
npm test                    # no keys and no money; two tests need DNS
npm run verify              # checks the committed record against the live deployment and Kite's key directory
cp .env.example .env        # then set PAY_TO to an address you control
npm start                   # the site and API on http://localhost:8080
```

`npm start` refuses to run without `PAY_TO`, because the server also sells sample data over x402 and
needs somewhere for payments to go.

## How it works

```text
 task and required facts
        │
        ▼
 1 INTENT    SERV graph turns each fact into acceptance criteria
        │
        ▼
 2 OFFER     code reads the merchant's 402 ──► money rules ──► SERV graph: does the offer cover the fact?
        │                                         │ no                 │ no
        │                                         └──── refused ◄──────┘      nothing is signed or paid
        ▼ yes
 3 APPROVE   session read again, offer read again, every term must be unchanged ──► one-use approval, 60 s
        │
        ▼
 4 PAY       kpass ──► Kite Passport enforces the session's limits, reads the 402 itself and pays
        │
        ▼
 5 SETTLE    the transaction on Base is compared with the approval: payer, payee, asset, amount, network
        │
        ▼
 6 DELIVERY  SERV graph: did the paid response keep the promise? ──► no: the run halts
        │
        ▼
 hash-chained log, signed by the agent's key ──► /proof, /verify
```

### Who does what

| Part | Role | What it cannot do |
| --- | --- | --- |
| **SERV graphs** (OpenServ) | Classify meaning, one narrow question per stage | See the budget, amounts, payee, keys or another stage's data. A verdict alone never pays |
| **SERV chat completions** | Propose the next purchase and write the final answer; the labelled fallback for a graph | Name an endpoint outside the menu, or raise a limit |
| **Capsule's code** | Money rules, approvals, halts, the log, all verification | Choose which of a merchant's payment options the Passport pays |
| **Kite Passport** | Holds the wallet and enforces the session's per-call and total limits; publishes the agent's public key | Bind a payment to the terms Capsule approved |
| **Base** | Settles in USDC, and is read again for every proof | Show that a refusal happened |

The three graphs and the models pinned when they were created
([`docs/graphs.json`](docs/graphs.json)):

| Stage | The graph sees | Code then checks | Model |
| --- | --- | --- | --- |
| `intent` | The task and its required facts | The fact list is fixed before anything is priced | GPT-6-Luna |
| `offer` | One fact's criteria, and one offer's address, description, service name and tags | A yes counts only with a consistent, valid rule | Jev decision step |
| `delivery` | The fact, the offer's description and the paid body | The response envelope and the halt policy | Claude Sonnet 5.5 |

If a graph is missing or fails, the same question goes to SERV directly and the trace says
`fallback: true`. If that fails too, the stage fails closed: an offer is blocked, a delivery halts.

### Approval and offer binding

`Kpass.pay` is the only code that asks for a payment, and it accepts only an approval issued in the
same process. One is issued when all of these hold:

- the offer passed the money rules, and the offer stage gave a consistent yes;
- every way to pay the offer is the same payment. A differing option, a second payment protocol, or
  an answer that varies by caller is refused as `offer_ambiguous`;
- the Passport session is the one that was judged, still active, with ten minutes left and readable
  limits that the price fits;
- **a second read of the offer matches the judged one in every term**: amount, payee, asset, network,
  scheme, x402 version, time limit, the signing terms in `extra`, and the promise itself.

The approval stores the judged terms and their fingerprint, lasts 60 seconds and works once. The
attempt is written to disk before the CLI starts. If its outcome is unknown, the same purchase stays
refused until someone resolves it. Prevention and detection are separated, rule by rule, in
[`docs/PAYMENT-APPROVAL.md`](docs/PAYMENT-APPROVAL.md).

## Verify a spending record

`GET /verify` checks any agent's published log, not only Capsule's. It stores nothing.

```bash
curl "https://capsule-phi-blond.vercel.app/verify?format=json&log=https://your.host/decision-log.jsonl&attestation=https://your.host/receipts.json&payer=0x..."
```

| Parameter | Meaning |
| --- | --- |
| `log` | **Required.** `https` URL of the log, one JSON object per line |
| `attestation` | URL of the agent's signature, or of a JSON document with an `attestation` field |
| `payer` | The wallet that should have paid |
| `did` | The agent you expect. A signature by any other agent is `INVALID` |
| `budget` | Total budget in dollars, to price what the limit cost |
| `format=json` | JSON instead of the page |

| `status` | Meaning | HTTP |
| --- | --- | --- |
| `VERIFIED` | Every check that applies was made, and held | 200 |
| `INVALID` | Something in the record is contradicted | 422 |
| `UNVERIFIABLE` | Nothing contradicts it, but it could not be fully checked | 422 |

`status` is the worse of two separate answers:

- **`decision`**: is this the record the agent made? The hash chain is intact, and an active key Kite
  publishes for the agent signed it. Without a signature the best answer is `UNVERIFIABLE`.
- **`settlement`**: did the money move as recorded? Each purchase is its own USDC transfer of the
  right amount, from the paying wallet. A log with no payments is `NOT_APPLICABLE`, so a signed
  refusal can still be `VERIFIED`.

The agent's key is read from Kite's directory on every check. Nothing is cached: if the directory
cannot be reached, the answer is `UNVERIFIABLE`.

**`VERIFIED` does not mean** that a refusal happened, that nothing else was paid, that the merchant's
data was true, or that the wallet belongs to the agent.

Logs in other formats are read too, by the names other systems use for price, transaction, chain and
endpoint. Their payments are checked, but with no hash chain they are `UNVERIFIABLE`
([example](https://capsule-phi-blond.vercel.app/examples/foreign-log.jsonl)). To write a log Capsule
can verify in full, see the [format and a writer you can copy](https://capsule-phi-blond.vercel.app/docs/format).

At most 1,000 records and 50 payments are checked per log. Full semantics:
[`docs/VERIFY-API.md`](docs/VERIFY-API.md).

## Price a limit before you sign it

A cap is a number you sign before you know what it rules out. The calculator takes the facts an
answer needs and the caps you have in mind, and reports what they would leave uncovered:

```bash
curl "https://capsule-phi-blond.vercel.app/api/limit-cost?facts=current%20ETH%20price%20and%2024h%20change,search%20interest%20and%20trend%20over%20the%20last%20month&per_tx=0.002&total=0.0025"
```

The solver is exact and uses no model: it enumerates the subsets of your facts and takes the cheapest
basket that fits. Its rules:

- a cover is **demonstrated** (a recorded run used that endpoint for that fact) or **declared** (the
  merchant's own catalog text claims it), and the answer says which;
- a claim counts only if every meaningful word of the fact appears in the endpoint's text;
- a fact nobody sells is named and left unpriced;
- an endpoint that covers two facts is counted once.

Your facts are priced over today's Kite catalog; the recorded run keeps the catalog of its own day.
A test checks that the solver reproduces that run's cost.

## Use it from an agent

**MCP server** over stdio, no account or key. In your client's configuration:

```json
{
  "mcpServers": {
    "capsule": {
      "command": "npx",
      "args": ["-y", "github:unifyWeb3/capsule"]
    }
  }
}
```

| Tool | Arguments | Returns |
| --- | --- | --- |
| `verify_record` | `log_url`, `attestation_url?`, `payer?`, `did?`, `budget_usd?` | The same answer as `/verify`. Treat only `VERIFIED` as a yes |
| `get_proof` | none | Capsule's own recorded run, re-read from the chain |
| `price_my_limit` | `facts?`, `per_tx_usd?`, `total_usd?`, `catalog?` | What a set of caps costs. `catalog` is `live`, `snapshot` or `auto` |

> **Use the GitHub source, not npm, for verification.** The published `@oxunify/capsule-mcp@0.1.3`
> predates the rules above. It has no signature check and can answer `verified` for a record that is
> `UNVERIFIABLE` here.

**Over HTTP**, start from [`llms.txt`](https://capsule-phi-blond.vercel.app/llms.txt). Before trusting
an agent that spends money, ask for its log, its signature and its paying wallet, call `/verify`, and
read `summary` for the reason.

## Interfaces

Served by the [live app](https://capsule-phi-blond.vercel.app) and by `npm start`, except where noted.

### JSON and data

| Route | Returns |
| --- | --- |
| `GET /verify?log=…&format=json` | Verification of any published log. Limited to 30 calls a minute per caller, 6 per log |
| `GET /api/limit-cost` | The limit calculator. With no parameters, the recorded run |
| `POST /api/gate-check` | The money rules run on a 402 `document` you send, with optional `probed_url`, `per_tx_usd`, `total_usd`, `spent_usd` |
| `GET /proof.json` | The recorded run, with each payment re-read from Base |
| `GET /evidence.json` | The same run compared with the Passport's own ledger. From a clone only for now: the live deployment lacks the ledger file and answers `no_ledger_captured` |
| `GET /expansion.json` | The three December scenarios, from their receipts |
| `GET /runs.json`, `GET /runs/:id.json` | The November runs. `:id` is `recorded` or `contrast` |
| `GET /graphs.json`, `GET /evals.json` | The SERV graphs, and the scored gate cases |
| `GET /decision-log.jsonl` | The signed log |
| `GET /catalog`, `GET /healthz` | What the sample merchant sells, and a health check |

### Paid routes

| Route | State |
| --- | --- |
| `POST /api/verify` | **Closed: 503.** No setting opens it on Vercel. What it needs first: [`docs/VERIFY-API.md`](docs/VERIFY-API.md#the-paid-route-is-closed) |
| `GET /v1/snapshot`, `/v1/partial`, `/v1/history`, `/v1/deep`, `/v1/briefing` | Scout, the sample x402 merchant (USDC on Base). It answers 402, but Kite's Passport does not pay this host because it is not in Kite's catalog. `/v1/partial` is a labelled fault: it charges and deliberately returns empty fields |

### Pages

| Page | Shows |
| --- | --- |
| [`/`](https://capsule-phi-blond.vercel.app/) | The recorded run: every attempt, and what the limit cost |
| [`/proof`](https://capsule-phi-blond.vercel.app/proof) | Numbered checks with the values observed when the page loads |
| [`/lifecycle`](https://capsule-phi-blond.vercel.app/lifecycle) | The three December scenarios, and an offer gate you can try to fool |
| [`/verify`](https://capsule-phi-blond.vercel.app/verify) | The verifier, step by step |
| [`/cost`](https://capsule-phi-blond.vercel.app/cost) | The limit calculator |
| [`/runs`](https://capsule-phi-blond.vercel.app/runs), [`/run?id=recorded`](https://capsule-phi-blond.vercel.app/run?id=recorded) | One task under two limits, side by side and alone |
| [`/replay`](https://capsule-phi-blond.vercel.app/replay) | The recorded run, one decision at a time |
| [`/docs/format`](https://capsule-phi-blond.vercel.app/docs/format), [`/docs/security-model`](https://capsule-phi-blond.vercel.app/docs/security-model) | The log format, and what Capsule does not prove |

## Recorded evidence

Two sets of runs made real payments on Base. Both happened **before** the current approval and offer
rules, and the published logs and signatures are unchanged since those rules were added.

### December 2026: Capsule decides

Each scenario pinned one offer. Every graph call ran on the real graphs (8 of 8).

| Scenario | What happened | Payment | Receipt |
| --- | --- | --- | --- |
| **ALLOW** | A price offer covered the fact, was paid for and delivered | [$0.001](https://basescan.org/tx/0xa293aedfde7bcce045c220cc6b857a59c94791c91790a11a7101d8523ec3c59d) | [manifest](docs/runs/expansion/allow/manifest.json) |
| **BLOCK** | An affordable $0.02 offer could not answer 30-day volatility, so it was refused | none | [manifest](docs/runs/expansion/block/manifest.json) |
| **HALT** | The merchant charged and answered 200, but the promised bands were null, so the run stopped | [$0.001](https://basescan.org/tx/0xaef026cb75d93b3ea156814dc67f9d56d2de1f2d5fa0b2857d2be5541b57fc06) | [manifest](docs/runs/expansion/halt/manifest.json) |

All three logs are `VERIFIED` by `/verify`, given their signatures and the paying wallet. How the runs
were obtained:

- The Passport's account allowance paid, under a $0.05 cap in Capsule's code.
- BLOCK used an offer from Scout, Capsule's own sample merchant. The seller in the other two is not ours.
- HALT is a real failure, chosen on purpose: the merchant's response was bought once beforehand
  ($0.001), and the scenario then asked for a fact it promised and lacked.
- The facts were worded by measuring the live graphs first, and the offer graph blocked some earlier
  attempts before any payment.

More in [`docs/EXPANSION.md`](docs/EXPANSION.md#15-final-runs-and-what-it-took-to-get-them-2026-12-14)
and the [attempt records](docs/runs/expansion/attempts/README.md).

### November 2026: the Passport's limit decides

<!-- BEGIN:GENERATED -->
<!-- GENERATED BY `npm run readme` FROM docs/receipts.json. Do not edit by hand. -->
### The recorded run

Session `agent_session_01a1ce43-9ea9-7025-a2a1-56d7734327cb`: up to **$0.002** per
call, **$0.0025** in total. The agent was asked for a
cautious assessment of ETH.

| # | What it tried | Price | Outcome |
| --- | --- | --- | --- |
| 0 | `Agent402 Tools /api/crypto-price` | $0.001 | **paid** · `0xf222835b302b905f6d00c5e620cfc59a7b97c1f1d9672eb4c9cdd682e3ecde4e` |
| 1 | `Otto AI /filtered-news` | $0.001 | **paid** · `0x92031083779833938768c700c2a23a06d340ee08d7c5b124d65939f5f72c2920` |
| 2 | `Google Trends (x402Atlas) /trend-over-time` | $0.05 | **refused** · `session_rule_exceeded` |
| 3 | `Otto AI /funding-rates` | $0.001 | **refused** · `session_total_exceeded` |

**$0.002 spent of $0.0025.**
2 settled on chain, 2 refused by the Passport.

### What the limit cost

The refusals were not free attempts; they were evidence the agent wanted and did not get:

| The answer needed | What the record says |
| --- | --- |
| current ETH price and 24h change | **covered** |
| sentiment and recent headlines | **covered** |
| search interest and trend over the last month | **blocked** · session cap ($0.05) |
| volatility and drawdown | **blocked** · budget ($0.001) |
| main risk factors | **not attempted**: the budget was gone |

**The limit cost $0.051 of evidence against a
$0.0025 budget: 20.4× the whole
budget.** The agent never got to try main risk factors.

### The same task, a different limit

The only thing that changed is the number the user signed.

| | The recorded run | The contrast run |
| --- | --- | --- |
| Per call | $0.002 | $0.06 |
| In total | $0.0025 | $0.1 |
| Settled | 2 | 3 |
| Refused | 2 | 0 |
| Spent | $0.002 | $0.052 |

The $0.05 endpoint that was **refused** above was **paid** here: [`0xd769e94012206754dcf5c93921aa1fda87e14910d4246553828866851abfdaf5`](https://basescan.org/tx/0xd769e94012206754dcf5c93921aa1fda87e14910d4246553828866851abfdaf5).
The refusals were not a broken agent. They were the limit, doing its job.

The same two runs, side by side, at [/runs](https://capsule-phi-blond.vercel.app/runs).
<!-- END:GENERATED -->

The recorded run is `VERIFIED` by `/verify`. The contrast run is `UNVERIFIABLE`. Session limits were
added to both logs after the runs; the recorded run was then signed again and the contrast run was
not, so its genuine signature does not cover those limits ([why](docs/VERIFY-COMPATIBILITY.md)).

### What supports each claim

| Claim | Who can confirm it | How |
| --- | --- | --- |
| The payments happened | Base | `/proof.json` re-reads each transfer, its amount and its payer |
| The agent wrote the record | Kite, which publishes the agent's key | `npm run verify`, or `/verify` with `attestation` |
| The refusals happened | Not provable from the chain. Kite's own ledger supports them | `/evidence.json` from a clone, or [`docs/passport-ledger.json`](docs/passport-ledger.json): a payment for every purchase, and none for either refusal |

## Run the agent

Read this before running any `demo` command. `demo`, `demo:expansion`, `demo:allow` and `demo:halt`
**can spend real USDC**, and running the agent rewrites the evidence files under `docs/`. As
explained in [Project status](#project-status), a purchase is currently expected to be refused.

You need:

1. An OpenServ key, as `SERV_API_KEY`. Even `demo:probe` checks for it.
2. Three published SERV graphs, as `SERV_GRAPH_INTENT`, `SERV_GRAPH_OFFER` and `SERV_GRAPH_DELIVERY`.
   Their prompts and schemas are in
   [`docs/EXPANSION.md`](docs/EXPANSION.md#5-graph-contracts). A regenerated graph gets a new id.
3. The `kpass` CLI, logged in, and a separate Passport session approved with your passkey
   (`kpass session create --separate`, with a per-call and a total limit). Capsule does not use the
   account allowance unless you set `CAPSULE_ALLOW_ALLOWANCE=1`.

| Command | Calls graphs | Can pay |
| --- | --- | --- |
| `npm run demo:probe` | No | No. Reads each scenario's live offer and runs the money rules |
| `npm run demo:check` | Yes | No |
| `npm run demo:block` | Yes | No. The scenario is a refusal |
| `npm run demo:allow`, `demo:halt`, `demo:expansion` | Yes | **Yes** |
| `npm run demo` | Yes | **Yes.** The open-ended task, buying from the menu in `docs/menu.json` |
| `npm run payments:resolve` | No | No. Lists payment attempts whose outcome is unknown, and closes them on evidence |

Existing scenario evidence is replaced only with `-- --fresh`. If an outcome cannot be established,
`payments:resolve` can close it as `settlement-unknown`, which refuses that purchase for good:
[how to resolve one](docs/PAYMENT-APPROVAL.md#when-a-purchase-is-refused-as-unresolved).

## Security boundaries

| | What it covers |
| --- | --- |
| **Prevented before paying** | A purchase without an approval; an offer that is ambiguous, over a limit, or changed since it was judged; paying from an expired, replaced or unnamed session; repeating a purchase whose outcome is unknown |
| **Detected after paying** | A payee, asset, amount, network or session that differs from the approval. The run halts and that seller is refused from then on. The money is not returned |
| **Limited by Kite only** | The size of a wrong payment: the session's per-call limit is the one ceiling that holds before money moves. The tightest setup is a session capped at the price |
| **Outside Capsule's control** | What the Passport is quoted when it reads the 402 itself; an agent that has its own access to `kpass`; whether a merchant's data is true |

Also in place:

- **Merchant text is treated as hostile.** Offer text is screened before a graph reads it, and a paid
  response with instructions in it is quarantined whole. The patterns are English-only. SERV Prompt
  Guard is optional (`CAPSULE_PROMPT_GUARD=1` records its verdict, `=block` enforces it) and was
  inconsistent when measured ([results](docs/evals/SUMMARY.md)).
- **The verifier fetches strangers' URLs.** It accepts `https` only, refuses non-public addresses,
  connects to the address it checked, rechecks redirects, and caps size and time.
- **Keys stay out of the repository.** `.env`, `.kite-passport/` and `.capsule/` are git-ignored.

Details: [`docs/PAYMENT-APPROVAL.md`](docs/PAYMENT-APPROVAL.md) and the
[security model](https://capsule-phi-blond.vercel.app/docs/security-model).

## Limitations

- **No new purchase completes today**, and the current approval path has not been exercised with a
  real payment. See [Project status](#project-status).
- **Capsule sends no request body**, so merchants that need one cannot be used.
- **Refusals are not proven.** They are signed by the owner and supported by Kite's ledger. No
  transaction attests them.
- **An unusual signing term that is there from the first read is accepted.** Offer binding catches a
  change; it does not know every valid value of `extra`.
- **Open payment attempts are local files** in `.capsule/`. Another machine, or a deleted folder, does
  not know about them.
- **The verifier depends on others being up:** Kite's key directory, a Base RPC and the log's host.
- **The recorded amounts are tiny**, from a small test wallet: $0.002 a call and $0.0025 in total for
  the main run.
- **Only Base with USDC has been used.** Settling on Kite's chain is configurable and untested.
- **One agent, one task at a time.** There is no database, queue or shared storage.
- The agent buys from a curated menu, not the whole catalog. The calculator prices the whole catalog.

## Repository structure

| Path | What is in it |
| --- | --- |
| `src/agent.ts` | The purchase loop. Start here to follow one purchase |
| `src/offer.ts`, `src/offer-guard.ts`, `src/approval.ts` | Reading an offer, the money rules, screening its text, and issuing the one-use approval |
| `src/kpass.ts`, `src/settlement.ts` | The only payment call, and comparing the payment with its approval |
| `src/payment-ledger.ts`, `src/payment-resolution.ts` | Attempts written before paying, and closing uncertain ones |
| `src/graphs.ts`, `src/serv.ts`, `src/delivery.ts`, `src/guard.ts` | SERV graphs and fallback, chat completions, delivery and halt rules, response screening |
| `src/log.ts`, `src/attest.ts`, `src/key-directory.ts` | The hash chain, the signature, and Kite's published keys |
| `src/verify-log.ts`, `src/normalize.ts`, `src/net.ts` | Verifying a stranger's log, reading other formats, and guarded fetching |
| `src/proof.ts`, `src/build-proof.ts`, `src/ledger.ts` | Reading the chain, the proof payload, and Kite's ledger |
| `src/limit-cost.ts`, `src/limit-api.ts`, `src/catalog-live.ts` | The limit calculator |
| `src/lifecycle.ts`, `src/chains.ts`, `src/units.ts`, `src/menu.ts` | Shared types, chain facts, exact money arithmetic, and the endpoints the agent may buy from |
| `src/app.ts`, `src/main.ts`, `src/seller.ts`, `src/idempotency.ts` | The web app, the local server, the sample merchant, and retry protection for the closed paid route |
| `mcp/`, `packages/capsule-mcp/` | The MCP server, and its npm package |
| `public/` | The site: plain HTML, CSS and JavaScript, with no build step |
| `scripts/`, `eval/` | Everything behind `npm run`, and the labelled gate cases |
| `test/` | Tests on Node's own runner, with stand-ins for the merchant, the chain, SERV and `kpass` |
| `docs/` | [Documentation](#documentation), plus the recorded evidence: `receipts.json`, `decision-log.*`, `runs/` |

## Development

| Command | What it does |
| --- | --- |
| `npm test` | The test suite. No keys, no money |
| `npm run typecheck` | TypeScript, no output |
| `npm run markup` | Checks the site's HTML escaping |
| `npm run eval:gates` | Scores the code gates against labelled cases and rewrites `docs/evals/` |
| `npm run verify` | Checks the committed record against the live deployment and Kite's key directory |
| `npm run audit` | Loads every live page in Chromium at two widths. Needs `npx playwright-core install chromium` once |
| `npm run mcp` | The MCP server from source |
| `npm run claims`, `npm run readme` | Regenerate `docs/CLAIMS.md`, and the marked block in this file |

CI (`.github/workflows/gates.yml`) runs the tests, types, markup and generated-file checks on every
pull request, and the browser audit against the live site.

**Conventions, for people and coding agents:**

- Do not edit the block between the `GENERATED` markers in this file. CI fails if it drifts from
  `docs/receipts.json`.
- Treat `docs/runs/`, `docs/receipts.json`, `docs/decision-log.*` and `public/examples/` as evidence.
  Do not reformat or repair them: hash chains and signatures depend on their contents, and some
  examples are broken on purpose.
- Do not run `demo` commands, `kpass`, or anything that signs without the owner's say-so.
- A new field on `OfferTerms` has to be classified in `semanticTerms` (`src/offer.ts`) before it
  compiles. That is deliberate.

### Configuration

[`.env.example`](.env.example) documents the settings. These matter most:

| Variable | Needed for | Notes |
| --- | --- | --- |
| `PAY_TO` | `npm start` | The address the sample merchant is paid to |
| `SERV_API_KEY`, `SERV_GRAPH_*` | Running the agent | From [console.openserv.ai](https://console.openserv.ai) |
| `KPASS_SESSION_ID` | Optional | The only Passport session Capsule may pay from |
| `CAPSULE_ALLOW_ALLOWANCE` | Optional | `1` lets the account allowance pay. Kite would then allow its whole period in one payment |
| `CAPSULE_PAYMENT_DIR` | Optional | Where payment attempts are kept. Runs that share a wallet should share it |
| `BASE_RPC_URL` | Optional | Replaces the public Base RPC |

## Documentation

| Document | Read it for |
| --- | --- |
| [`docs/PAYMENT-APPROVAL.md`](docs/PAYMENT-APPROVAL.md) | What is prevented before a payment, what is only detected, and how to resolve an attempt |
| [`docs/VERIFY-API.md`](docs/VERIFY-API.md) | Every verification outcome, HTTP status, and why the paid route is closed |
| [`docs/VERIFY-COMPATIBILITY.md`](docs/VERIFY-COMPATIBILITY.md) | Older signatures, and the contrast run |
| [`docs/EXPANSION.md`](docs/EXPANSION.md) | Graph prompts and schemas, rule ids, the scenarios and how the runs were obtained |
| [`docs/evals/SUMMARY.md`](docs/evals/SUMMARY.md) | How the code gates score, including the cases they miss |
| [`docs/PROVENANCE.md`](docs/PROVENANCE.md) | How the published record came to be |
| [`docs/CLAIMS.md`](docs/CLAIMS.md) | The recorded run's figures, with their sources (generated) |

Written in November 2026 and kept as history, so parts are out of date:
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) (design, including parts never built),
[`docs/ENGINEERING-REVIEW.md`](docs/ENGINEERING-REVIEW.md) and
[`docs/OPTIMIZATION.md`](docs/OPTIMIZATION.md).

## Disclosures

- Built for the SERV Hackathon, Edition 02 (Kite track), and extended for its Expansion Round on
  Graph Sharding. The Expansion Round submission is the
  [`submission`](https://github.com/unifyWeb3/capsule/tree/submission) tag; later work is on `main`.
  [Announcement on X](https://x.com/oxunify/status/2121633772202602884) ·
  [December update on X](https://x.com/oxunify/status/2137142499932344706).
- Capsule's own work: the agent, the approval and settlement code, the log, the verifier, the
  calculator and Scout. Not ours: SERV, Kite Passport and its catalog, the x402 protocol, the Pieverse
  facilitator, CoinGecko, and the merchants in the runs (Agent402 Tools, Otto AI, and Google Trends
  through x402Atlas).
- The agent's identity is `did:kite:ind-akoladefatoki108:capsule-agent`. Kite publishes its key:

  ```bash
  curl https://passport.prod.gokite.ai/v1/agents/did:kite:ind-akoladefatoki108:capsule-agent/signingKeys
  ```

## Licence

[MIT](LICENSE).
