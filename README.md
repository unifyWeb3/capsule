# Capsule

**A spending record for AI agents. Chain-verified where the chain can prove it, honest about the rest.**

Your agent asked for $0.05 of market data. Your cap was $0.002 a call, $0.0025 in
total. The Passport refused it.
Nobody knew what your limit had just cost you, because nothing else records what an agent
was refused, at the real price, against the budget you signed with a passkey.

Capsule records it. Every purchase, every refusal, and the price of each.
SERV Reasoning decides what to buy. Your Kite Passport session holds the cap.
The record keeps both halves. In the Expansion Round, Capsule makes the decision itself:
three SERV graphs classify intent, offer and delivery, and deterministic code holds the money.

| | |
| --- | --- |
| **Live app** | [capsule-phi-blond.vercel.app](https://capsule-phi-blond.vercel.app) |
| **Demo video** | [90 seconds: what a spending limit cost](https://youtu.be/nT8bjhT7WYY) |
| **Announcement** | [@oxunify on X](https://x.com/oxunify/status/2121633772202602884) |
| **Price a limit** | `/cost` (what your caps cost, before you sign them) |
| **Proof endpoint** | `/proof.json` (no account, no session) |
| **Replay** | `/replay` (watch the run in 30 seconds, no money moves) |
| **Repository** | `github.com/unifyWeb3/capsule` |
| **Agent identity** | `did:kite:ind-akoladefatoki108:capsule-agent` |
| **Settlement** | Base mainnet, USDC |

[![gates](https://github.com/unifyWeb3/capsule/actions/workflows/gates.yml/badge.svg)](https://github.com/unifyWeb3/capsule/actions/workflows/gates.yml)

Built for the **SERV Hackathon, Edition 02, Kite track**, and upgraded in place for the
**Expansion Round (Graph Sharding)**.

## Expansion Round — Capsule decides before it pays

The Edition 02 record showed what the Passport refused. The Expansion Round moves the
decision upstream: three SERV graphs, one per moment in the life of a purchase, each with a
narrow view and one classification job. Deterministic code sits between them and holds the
money.

| Stage | The graph sees | Code decides | Model |
| --- | --- | --- | --- |
| `intent` | the task and its required facts | the fact list, ids and posture are validated and fixed before anything is priced | GPT-6-Luna |
| `offer` | one fact's acceptance criteria and one 402 offer | the 402 is parsed; amount, asset, network, `payTo` and timeout are checked; the semantic verdict is accepted only with a valid rule | Jev (console-observed decision step) |
| `delivery` | the fact, the offer's promise and the paid body | the envelope is checked, the halt policy runs, and no further purchase can follow | Claude Sonnet 5.5 |

A graph never sees the budget, another merchant, a signing key, or another stage's data. It
classifies; code decides. If a graph id is missing or the call fails, the stage falls back to
a direct SERV call with the same output contract and the trace records `fallback: true`, so a
fallback run cannot pass itself off as a graph run. The spend runner refuses to start without
the three ids unless fallback is explicitly allowed with `EXPANSION_ALLOW_FALLBACK=1`.

### Judge the Expansion Round in 90 seconds

0. Open **`/proof`**: the proof sheet. Numbered checks with the value observed, the chain read at load time, each transaction linked, and an explicit row where a graph call ran on direct SERV.
1. Open **`/lifecycle`**. Three cards, each read from its own receipts: ALLOW bought and
   delivered, BLOCK refused before a signature, HALT paid and stopped. Each graph call says
   whether it ran live or fell back, with its `gr_…` id and request id.
2. Check the two settlements on Base:
   [ALLOW `0xa293…3c59d`](https://basescan.org/tx/0xa293aedfde7bcce045c220cc6b857a59c94791c91790a11a7101d8523ec3c59d)
   and [HALT `0xaef0…fc06`](https://basescan.org/tx/0xaef026cb75d93b3ea156814dc67f9d56d2de1f2d5fa0b2857d2be5541b57fc06).
   BLOCK has no transaction, by design.
3. Read the receipts: [ALLOW](docs/runs/expansion/allow/manifest.json),
   [BLOCK](docs/runs/expansion/block/manifest.json), [HALT](docs/runs/expansion/halt/manifest.json).
   Each lists every assertion, the graph request ids, the code rule, and the chain check.
   The counts are **19/19**, **17/17** and **21/21**; nothing is skipped.
4. Try to fool the code gate at `/lifecycle#try`: paste a 402, set the caps, and watch the
   money rules answer without a graph or a payment.

**Every graph call in the three runs ran on the real graphs (8 of 8).** HALT's first recording
(2026-12-13) fell back to direct SERV on a credit estimate; it was re-run on 2026-12-14 once the
balance covered it. Two things are worth knowing about how the final runs were obtained, and both
are in [`docs/EXPANSION.md` section 15](docs/EXPANSION.md): the live offer graph blocked some
attempts before any payment (a blocked attempt costs only graph pennies and was retried; ALLOW took
2 attempts, HALT 3), and the wording of each fact was chosen by measuring the live graphs without
paying.

### The gates are scored, and the first run is kept

`npm run eval:gates` scores the code gates against labelled cases whose expected answers were
written before the gates ran (`eval/gate-cases.ts`): the money rules, the delivery envelope, what
a delivery verdict does to the run, and the offer's own text. It is free, deterministic and needs
no graph. The first run found real defects (payee screening, an HTML or error-object body passing
as delivered, a self-contradicting "delivered" verdict, honest offers wrongly blocked), and all
were fixed; the first run is kept beside the latest in
[`docs/evals/gates-initial.json`](docs/evals/gates-initial.json) and
[`docs/evals/gates.json`](docs/evals/gates.json). The table, the cases a gate does not catch, and
the live SERV Prompt Guard measurement are in
[`docs/evals/SUMMARY.md`](docs/evals/SUMMARY.md), generated from those files, and shown on
`/proof`.

The seller's own words are the one place a merchant can speak to a graph, so they are screened
before any graph reads them: local patterns first (free; a hit blocks), then, if switched on,
SERV Prompt Guard. Measured live it varied between identical calls and was not reliable enough to
block on, so it defaults to **record** (`CAPSULE_PROMPT_GUARD=1`): its verdict goes into the
receipt and blocks nothing. `CAPSULE_PROMPT_GUARD=block` makes a refusal block.

### Create the three graphs

1. Open [console.openserv.ai](https://console.openserv.ai) → **Graphs** → **New graph**.
2. Paste the generation prompt for each stage from
   [`docs/EXPANSION.md` §5](docs/EXPANSION.md#5-graph-contracts). Set the output schema to the
   JSON Schema in that section, marked **Custom**, and pin the model named above.
3. Publish the graph and copy its `gr_…` id. A regenerated graph gets a new id and the old one
   returns 404, so update `.env` before recording.
4. Put the ids in `.env` (see `.env.example`):

   ```bash
   SERV_GRAPH_INTENT=gr_...
   SERV_GRAPH_OFFER=gr_...
   SERV_GRAPH_DELIVERY=gr_...
   ```

The client validates every graph output against its contract and treats a miss as a failed
stage, not as a verdict. (The validators are hand-written and tolerant of omitted optional
fields; the point is that a malformed verdict cannot reach the gate.) If the graph and the
fallback both fail, the stage fails closed: offer blocks, delivery halts.

### Run the three scenarios

```bash
npm run demo:probe        # read each live 402 and run the code gate on it; no graph, no payment
npm run demo:check        # probe the live 402s and run the graph contracts; no payment
npm run demo:expansion    # A, B and C, writing evidence
npm run demo:allow        # A only
npm run demo:block        # B only
npm run demo:halt         # C only
```

| Scenario | What the run does | What it proves |
| --- | --- | --- |
| **A — ALLOW** | a $0.001 `agent402.tools` `/api/crypto-price` offer passes the money gate and the offer graph, settles, and the delivery graph confirms the body | a purchase Capsule decided to make and then verified |
| **B — BLOCK** | an affordable $0.02 offer cannot answer 30-day realized volatility; the offer graph blocks it before a signature exists | a refusal Capsule made, not a cap mechanic |
| **C — HALT** | a $0.001 `agent402.tools` `/api/crypto-price?coins=MKR&currency=usd` offer says it returns "turnover and size as bands"; the paid 200 carries MKR's price and 24h move but `turnoverBand: null`, so the delivery graph says not delivered and the run halts | a paid partial delivery stops the spending |

Evidence lands in `docs/runs/expansion/{allow,block,halt}/`: the decision log, receipts,
`proof.json` with the chain re-read, and a manifest listing every assertion and graph run id.
`demo:check` writes `docs/runs/expansion/check.json` and spends nothing.

**Which merchants, and why.** Kite's Passport pays only hosts in its executable catalog, and
Capsule's own merchant is not in it (`host_not_in_executable_catalog`), so a payment to it is
refused before it starts. ALLOW and HALT therefore buy from catalog merchants by default. BLOCK
never pays, so it keeps Capsule's own merchant and its recorded evidence. Set
`EXPANSION_MERCHANTS=own` to put all three on Capsule's merchant (as the scenarios were first
written, with the labelled `/v1/partial` fault injection for C), or `catalog` to put all three on
catalog merchants.

**What the HALT payment actually returned.** The merchant answered 200 and charged $0.001. The
body carried MKR's price, age and 24h move, but `turnoverBand`, `sizeBand`, `turnoverPct`,
`agreement` and `divergencePct` were all null. The delivery graph said `not_delivered`, the run
halted, and the receipt says `capsule_halt`. The paid body's SHA-256 and its first 600 characters
are on the delivery record, so the verdict can be checked against what was paid for. The 402 is
probed and gated once; `kpass` performs its own handshake at signing, and a merchant that changes
price or payee between the two is outside this round's scope.

**How it paid.** The account allowance paid for these runs, under the gate's own per-call cap of
$0.05; the manifest records whose cap it was. Since then a run needs a Passport session you
approved, or `CAPSULE_ALLOW_ALLOWANCE=1`, and an offer with more than one way to pay is refused.
That includes this merchant today: [`docs/PAYMENT-APPROVAL.md`](docs/PAYMENT-APPROVAL.md). The
runner fails before spending when a graph id is missing, the Passport wallet cannot cover the
selected scenarios (about $0.002 for A and C), the wallet address cannot be read, or a live
402's price, asset, network or `payTo` differs from the scenario. A rerun spends real USDC and
needs `--fresh`.

## How it works

1. **You set the cap.** A Kite Passport session, approved with your passkey: a limit per
   call, a total budget, and an asset. The cap lives in Kite's backend, not in the agent's code.
2. **The agent asks. The Passport decides.** SERV Reasoning proposes one purchase at a time.
   The Passport checks every amount against the session and refuses in its own code.
   The agent can try for the better answer. It cannot pay for it.
3. **Capsule records and proves.** Every attempt is written to a hash-chained log, signed by
   the agent's Kite-bound key. Every payment is re-read from the chain when the proof is made.

## Judge it in 60 seconds

0. Watch the **[90-second demo](https://youtu.be/nT8bjhT7WYY)**, or open the app and
   read it yourself.
1. Open **`/proof.json`**. It lists every attempt, then re-reads each transaction from the
   chain and checks that the expected USDC transfer was paid by the session's wallet.
   The response carries `all_payments_verified_on_chain`.
2. Two purchases settled. Two were refused by the Passport, for two different reasons,
   each with the price it walked away from.
3. Read **what the limit cost**: **$0.051 of refused evidence against a $0.0025 budget.
   20.4× the whole budget.**
4. Open **`/evidence.json`**. This is the payment network's own ledger, checked against the
   record: every payment that session made, with its transaction, and **no payment for
   either refusal**. The two refusals are no longer only our account of themselves.
5. Open **/cost** and price a limit of your own. The solver prices the facts an answer
   needs against the caps you are thinking of signing, over the live Kite catalog, and
   arrives at the number above for the run's own facts.
6. Check the identity. The log head is signed with the agent's key, and the key is published
   by Kite for the agent's DID:

   ```bash
   curl -s https://passport.prod.gokite.ai/v1/agents/did:kite:ind-akoladefatoki108:capsule-agent/signingKeys
   ```

7. Open **/replay** and watch the recorded run unfold, one decision at a time.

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

## Price a limit before you sign it

A cap is a number you sign with a passkey, and until now the only way to learn what it
costs was to spend it. The recorded run spent it and kept the bill: **$0.051 of refused
evidence against a $0.0025 budget, 20.4× the whole budget.**

**/cost prices that trade for any set of facts and any pair of caps**, over the live Kite
service catalog, with the same solver:

```bash
curl "https://capsule-phi-blond.vercel.app/api/limit-cost?facts=current%20ETH%20price%20and%2024h%20change,search%20interest%20and%20trend%20over%20the%20last%20month&per_tx=0.002&total=0.0025"
```

Your facts are priced over the catalog as it stands today, read over plain HTTPS with no
key, no account and no payment. The recorded run is priced over the catalog of the day it
ran, because that is the catalog its prices belong to. The answer always says which
catalog it used and when it was read.

The solver is exact, not clever. It enumerates the subsets of your facts, costs the
cheapest endpoint that covers each one, takes the basket that fits inside your caps, and
reports what is left over. There is no model in the loop and no cut-off, so the same inputs
always give the same answer. Four rules keep it honest:

| Rule | What it means |
| --- | --- |
| **Demonstrated or declared** | A cover is either an endpoint the record already shows being chosen for that fact, with its price and transaction, or one whose own catalog text claims the fact. The answer says which. |
| **A claim has to be complete** | Every meaningful word of the fact has to appear in the endpoint's own text. Strictness costs recall and buys a cover that is never claimed without something behind it. |
| **Nobody sells it, nobody prices it** | A fact no merchant claims is named and left out of the total, rather than given a number that nothing backs. |
| **A shared endpoint is counted once** | If one endpoint would have covered two facts, it is priced once, because that is what it would have cost. |

The run's own facts are the regression test: the solver, given the catalog of that day and the
record, arrives at **$0.051 and 20.4×**, the number the log measured. Two routes to the same
number, one from the chain and one from the catalog, and a test that fails if they ever
diverge. The live catalog in reach does not move it: a run's prices belong to its day.

The same answer is available as the `price_my_limit` tool in the `@oxunify/capsule-mcp` package, so
an agent can price its own limits before it asks for a session.

## The four anchors

The record is checkable without trusting this program.
| Anchor | Who decides it | How a judge checks it |
| --- | --- | --- |
| **The refusals** | The Kite Passport backend, not this code | `session_rule_exceeded` and `session_total_exceeded` are Kite's own error codes |
| **The payments** | The chain | USDC transfers on Base, re-read from the chain at request time by `/proof.json` |
| **The record itself** | The agent's identity | The log head is signed with the secp256k1 key the Passport binds to the agent's DID; the key is published by Kite |
| **The payer** | The session's wallet | Every transfer in the record is checked on chain to have come from the wallet that funded the session |

A fifth source sits beside the first, and it is not ours: the payment network's own ledger.
`/evidence.json` checks the record against it, and finds every payment the session made,
with its transaction, and none for the two refusals.

`npm run verify` runs the whole check against the live deployment and exits zero only if
all of them hold.

## What the network's ledger says

The log is the owner's account of what its agent did. Kite Passport keeps its own account:
every x402 payment with its transaction, and every spending session the owner approved with
a passkey. A refusal leaves no payment behind, so that ledger corroborates a refusal by the
absence of the thing a payment would have left, in a record this project did not write.

`/evidence.json` matches the two accounts mechanically, by session, address and amount.
For the recorded run they agree on all **7** attempts: **2** refusals left no payment,
**0** disagreements, and the session's totals agree at **$0.002**. The session was approved
by a passkey. The control holds: the same **$0.05** endpoint was paid, with a transaction,
under the larger cap.

The capture keeps the account's own identifiers out, and the file says which ones it kept
out. A judge can read the ledger the same way, with `kpass activity --output json`, or check
the payments on Base.

## Bring your own record

Capsule verifies any agent's spending record, not just Capsule's.

Publish your agent's decision log (a hash-chained JSONL file) anywhere that serves it over
https. Hand the link to whoever needs to see it. Capsule fetches the log, reads every
payment off the chain, and answers. The owner keeps their data. Nothing is stored here.

```bash
curl "https://capsule-phi-blond.vercel.app/verify?log=https://example.com/decision-log.jsonl&attestation=https://example.com/receipts.json&payer=0x...&format=json"
```

The answer is one of three, and only the first is an HTTP 200:

| `status` | Meaning |
| --- | --- |
| `VERIFIED` | every check that applies was made, and held |
| `INVALID` | something in the record is contradicted |
| `UNVERIFIABLE` | nothing contradicts it, but it could not be fully checked |

It is the worst of `decision` (the log and its signature) and `settlement` (the payments):

| Check | What has to hold | What is missing makes it |
| --- | --- | --- |
| **The log** | Capsule's format, with an intact hash chain. This shows the file agrees with itself, not who wrote it | another format: `UNVERIFIABLE` |
| **The signature** | an active key Kite publishes for the agent signed this exact log (`attestation=`) | no signature: `UNVERIFIABLE` |
| **The payments** | each purchase is its own transfer on chain: right asset, amount, paying wallet and payee | no paying wallet (`payer=`), or an unreadable chain: `UNVERIFIABLE`. No payment in the log: `NOT_APPLICABLE`, and the decision alone decides |

`did=` adds the agent you expect; a signature by anyone else is `INVALID`. `VERIFIED` does not
prove that a refusal happened, that nothing else was paid, that a merchant's data was true, or
that the wallet belongs to the agent. Every case is in [`docs/VERIFY-API.md`](docs/VERIFY-API.md).

A signature made before the format had session limits (12 November 2026) covers a log's decisions
but not its limits. Such a log is `UNVERIFIABLE`, and the answer says which half is
signed. The contrast run is one: [`docs/VERIFY-COMPATIBILITY.md`](docs/VERIFY-COMPATIBILITY.md).

The reader tolerates other systems' formats. It looks for the price, the transaction hash,
the chain, the endpoint and the error code under the names those systems use: `price_usd`,
`amount_usd`, `cost.usd`; `tx_hash`, `tx`, `settlement.tx`; `network`, `settlement.network`;
`service`, `provider`, `target.provider`. A field it cannot find is left empty, never guessed.

There is a worked example, written in a flat schema with no hash chain and different keys:

```
https://capsule-phi-blond.vercel.app/examples/foreign-log.jsonl
```

Its payments are confirmed exactly as ours are. Its hash chain is skipped, and the answer says so.

The fetcher only fetches https, resolves the host once and **connects to the address it
checked**, refuses any non-public address, re-checks every redirect hop, and caps the size
and the time.

## Use it from an agent

No wallet, no account. A URL is the credential.

**MCP** (stdio), one command, straight from this repository:

```bash
npx -y github:unifyWeb3/capsule
```

It runs the TypeScript in this repository, so the code that answers is the code you can
read. The same three tools are **published on npm** as `@oxunify/capsule-mcp` (0.1.3),
verified from a clean directory against the registry: handshake, three tools, `$0.051`
and `20.4x`. So `npx -y @oxunify/capsule-mcp` is the same server from the registry.

Or, from a clone:

```bash
npm run mcp
```

```json
{
  "mcpServers": {
    "capsule-verifier": {
      "command": "node",
      "args": ["--import", "tsx", "/path/to/capsule/mcp/server.ts"]
    }
  }
}
```

Three tools. `verify_record(log_url, attestation_url?, payer?, did?, budget_usd?)` returns the
full published proof for any log. `get_proof()` returns this deployment's own recorded run, re-read from the chain at call
time. `price_my_limit(facts?, per_tx_usd?, total_usd?, catalog?)` prices what a set of caps
costs for a set of facts, says which cap forbade what, and takes `catalog: "live"` to price
over today's Kite catalog.

**HTTP**, paid by the caller: `POST /api/verify` is **not open yet** and answers 503. It would
charge $0.001 for a definitive answer, but a retry that reaches another server could be charged
twice. `GET /verify` gives the same answer free. What is missing:
[`docs/VERIFY-API.md`](docs/VERIFY-API.md).

**Browser**: `/verify`, paste a log URL and watch the check happen step by step.

## The asymmetry

One thing in this project is still not proven.

> **The payments are chain-verified. The refusals are corroborated by the payment network's
> own ledger, but not attested by the agent.**

A payment leaves a transaction, so anyone can re-read it. A refusal leaves nothing. It
exists in the signed log, in the Passport's error code, and now in a second record this
project did not write: the Passport's activity ledger holds every payment that session
made and no payment for either refusal. That is much closer to proof than the owner's word
was, and it is still not the same as an attestation transaction the agent signs for each
refusal.

Closing the rest of the gap means one attestation transaction per refusal, signed by the
agent. It needs a wallet and a few cents of gas. It has not been done.

## Capability → mechanism → code

| Capability | Mechanism | Code |
| --- | --- | --- |
| The agent decides what to buy | SERV Reasoning, chat completions with a strict JSON schema | `src/serv.ts` |
| The agent buys one fact at a time | A bounded loop: one fact, one proposal, one purchase | `src/agent.ts` |
| Relevance is decided by code, not the model | The catalog says what each endpoint returns; the code shortlists | `src/menu.ts` |
| Nothing is paid without an approval | The code refuses an offer it cannot approve within the owner's caps; the Passport enforces its own limits again. What this prevents and what it only detects: [`docs/PAYMENT-APPROVAL.md`](docs/PAYMENT-APPROVAL.md) | `src/approval.ts`, `src/kpass.ts`, `src/settlement.ts` |
| The spending limit is the user's | A Kite Passport session, approved with a passkey, enforced in Kite's backend | `kpass session create --separate` |
| The refusal is the product | `session_rule_exceeded` and `session_total_exceeded` are read as state, not as errors | `src/kpass.ts`, `src/agent.ts` |
| The record cannot be quietly edited | An append-only keccak-256 hash chain | `src/log.ts` |
| The record belongs to an identity | The head is signed with the agent's runtime key, checked against Kite's published key set | `src/attest.ts` |
| The proof is re-checked, not remembered | `/proof.json` reads each transaction and its transfer log at request time | `src/proof.ts` |
| What a limit costs is solved, not asserted | Exact enumeration over fact subsets against the catalog, with the recorded run as the regression test | `src/limit-cost.ts` |
| Your facts are priced at today's prices | The Kite service catalog is a public read; the calculator reads it live and says when | `src/catalog-live.ts` |
| The refusals have a second, independent record | The Passport's own ledger is captured, redacted, and reconciled against the log | `src/ledger.ts` |
| The numbers are not typed by hand | Every figure is generated from the receipts; `npm run readme` regenerates the tables above | `scripts/generate-readme.ts` |

## The pages

| Route | What it is |
| --- | --- |
| `/` | The owner's record: every attempt, what the limit cost, the chain checks |
| `/cost` | The limit calculator: what a set of caps costs for a set of facts |
| `/runs` | The experiment: the same task under two limits, one variable changed |
| `/runs/:id` | One run, with its payments re-read from the chain |
| `/replay` | The recorded run, played back one decision at a time |
| `/lifecycle` | The Expansion Round: three scenarios, the three graphs, and a free offer-gate you can try to fool |
| `/verify` | The third-party path: paste a log URL and watch the check happen |
| `/docs/security-model` | What Capsule does not prove, in our own words |
| `/docs/format` | The log format, and a writer you can copy |
| `/components` | The front-end library, rendered with its real props |
| `/proof.json` | The same facts as JSON, no account |
| `/evidence.json` | The payment network's ledger, checked against the record |
| `/expansion.json` | The Expansion Round runs, summarised from their receipts (`npm run expansion:build`) |
| `POST /api/gate-check` | The code rules of the offer gate on a pasted 402 document and a set of limits. Free; fetches nothing, calls no graph, moves no money |
| `/api/limit-cost` | The limit calculator as JSON, no account |
| `/decision-log.jsonl` | The published log itself |
| `/examples/foreign-log.jsonl` | The same run in another format, as a worked example |

## Run it yourself

```bash
git clone https://github.com/unifyWeb3/capsule.git && cd capsule
npm install
cp .env.example .env      # set PAY_TO to an address you control
npm test                   # no network, no keys, no money
npm run verify             # the checks against the live deployment
npm run audit              # every page in a real browser, at two widths
npm start                  # the merchant on :8080
npm run mcp                # the verifier and the limit calculator as MCP tools
```

`npm run audit` loads every page in Chromium at 1440px and 390px and checks for console
errors, failed requests, overflow, contrast below 4.5:1, and whether the page rendered the
elements it is supposed to render. A page that catches its own exception and shows a tidy
red box still reports no console error; the rendered-content check is the one that matters.

## The engineering record

| Document | What it is |
| --- | --- |
| [`docs/ENGINEERING-REVIEW.md`](docs/ENGINEERING-REVIEW.md) | Three passes as a senior engineer taking the codebase over |
| [`docs/EXPANSION.md`](docs/EXPANSION.md) | The Graph Sharding upgrade: graph prompts, schemas, scenarios and evidence map |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | The architecture and the minimal production version |
| [`docs/OPTIMIZATION.md`](docs/OPTIMIZATION.md) | The measured performance pass |
| [`docs/PROVENANCE.md`](docs/PROVENANCE.md) | How the published record came to be |

The numbers above come from two places. The run table and the cost-of-limit section are
**generated** by `npm run readme` from `docs/receipts.json`; the block is marked
`<!-- BEGIN:GENERATED -->`. Every claim about the run, its source of truth and the command
that checks it, is in [`docs/CLAIMS.md`](docs/CLAIMS.md), regenerated by `npm run claims`.
The numbers in the prose are typed by hand and are not covered by that generator.

## Honest limitations

- The pilot's caps are tiny ($0.002 per call, $0.0025 in total). The scale is set by a small
  test wallet, not by the design.
- Our own service could not be paid. Its host is not on the Passport's allowlist, so the run
  buys from third-party merchants and we earn nothing.
- The refusals are corroborated by the payment network's ledger, not attested by the agent,
  as above. The payments are not.
- The settlement chain is Base, not Kite chain. Settling on Kite chain instead is a
  configuration change, not a redesign, but it is untested here.
- The agent's endpoint choices come from a curated menu, not the whole catalog. The
  calculator prices over the whole catalog.
- A cover in the calculator is either demonstrated (the record shows the endpoint being
  chosen for that fact) or declared (the merchant's own catalog text claims it). A
  declared cover is the merchant's claim, not a purchase, and the answer says which is
  which. A cover the record already paid for keeps that price, which is a price from its
  day, not today's.
- One task, one agent, one session. No multi-agent orchestration, no retry policy, no
  database, no queue.
- The Expansion Round scenarios run live only with three graph ids, an active Kite session
  and the updated merchant deployed. Until `docs/runs/expansion/` holds a manifest, this
  README describes the mechanism, not a recorded run.
- Scenario C's non-delivery is a labeled fault injection on our own merchant. The payment is
  real; the empty body is deliberate. It demonstrates the halt path, not a real merchant
  failing.

## Disclosures

- Built with [SERV Reasoning](https://docs.openserv.ai/serv-reasoning/introduction) and
  [Kite Agent Passport](https://docs.gokite.ai/passport).
- The agent, the decision log, the proof endpoint, the verifier and Scout are ours.
  The x402 protocol, the Pieverse facilitator, the Kite service catalog, the catalog
  merchants (Agent402 Tools, Otto AI, Google Trends via x402Atlas) and CoinGecko are not.
- The private keys for Scout and the agent live outside this repository.
- Prices are quoted in USDC and settle on the chain named in the x402 challenge.

## Licence

MIT.
