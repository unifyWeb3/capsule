# Capsule — Expansion Round plan (Graph Sharding)

**Status: all three scenarios ran live with every graph call on the real graphs (8 of 8).**
ALLOW (3/3 live, $0.001, 19/19 checks), BLOCK (2/2 live, refused before payment, 17/17) and HALT
(3/3 live, paid $0.001 and halted on a missing field, 21/21). How the runs were obtained, including
the blocked attempts and the wording measurements, is section 15. The numbers are generated from
`docs/runs/expansion/*/manifest.json`, never typed here. Deadline 2026-12-15 23:59 UTC.
Sections 8 and 9 describe the first plan (Capsule's own merchant, a `/v1/partial` fault
injection, a $0.02 ALLOW); **section 13 supersedes them** for ALLOW and HALT.

Implementation map:

| Piece | File |
| --- | --- |
| Lifecycle types, graph contract | `src/lifecycle.ts` |
| Graph client, schemas, direct SERV fallback | `src/graphs.ts` |
| 402 probe, parser, money rules | `src/offer.ts` |
| Envelope checks, halt policy | `src/delivery.ts` |
| Intent → gate → pay → delivery loop | `src/agent.ts` |
| First-class `intent`/`halt` log kinds | `src/log.ts` |
| Receipt lifecycle fields | `src/proof.ts`, `src/records.ts` |
| Semantic blocks kept out of the limit cost | `src/counterfactual.ts` |
| Labeled `/v1/partial` fault injection | `src/catalog.ts`, `src/seller.ts` |
| Three live scenarios and evidence writer | `scripts/run-expansion.ts` |
| Gate, graph and lifecycle tests | `test/offer.test.ts`, `test/delivery.test.ts`, `test/graphs.test.ts`, `test/lifecycle.test.ts` |


---

## 0. The one-line change

Edition 02 Capsule recorded the Passport's decisions. Expansion Capsule makes the
decision first, then records it.

---

## 1. Why Edition 02 lost

### 1.1 The refusal was real, but it was the Passport's refusal

The recorded run's two refusals are `session_rule_exceeded` ($0.05 against a
$0.002 per-transaction cap) and `session_total_exceeded` ($0.001 against a
$0.0025 total). Both are cap mechanics. Capsule did not decide that either offer
was wrong; it asked the Passport to pay and recorded the no.

The claim "every purchase and every refusal" is true. But the refusal a buyer
would pay to avoid is not "the wallet was too small". It is "this offer does not
answer the question, so I refused before signing" and "this merchant took the
money and did not deliver, so I stopped the run". Neither existed.

### 1.2 The demo was a receipt, not a workflow

The core action happened in a CLI loop. The web surface showed the aftermath. A
judge could see a verified ledger, but not a decision being made, an offer being
inspected, or a run being stopped. The strongest engineering (hash chain, chain
re-reads, the evidence shield) was in the record, not in the moment.

### 1.3 The buyer was a hypothesis

The brief says it plainly: no customer, no budget line, no commitment. The
winners led with a named operator and a job. Capsule led with infrastructure. A
judge scoring user readiness and revenue potential had nothing to score.

### 1.4 The Kite track fit was partial

The track asked for verifiable identity and spending limits you control. Capsule
had the limits, but the only identity was a session id, and the user could not
see or shape the policy in the product. The limit lived in the Passport; the
product recorded it.

### 1.5 What was genuinely strong

- The x402 merchant is real, on Base mainnet, with real USDC and a real
  facilitator.
- The decision log is a keccak-256 hash chain; `/proof.json` re-reads the chain
  and verifies the transfers, not the README.
- The evidence shield quarantines adversarial payloads whole.
- 85+ tests, typed refusal codes, an honest claims registry.

This is a better foundation than most hackathon entries. The problem was not the
code. It was the product moment.

### 1.6 The one-sentence verdict

Capsule built a trustworthy record of a decision it did not make. The Expansion
Round is the chance to make the decision, then prove it.

---

## 2. What is real, what is fragile, what is absent

| Area | Status | Evidence or gap |
| --- | --- | --- |
| x402 merchant | real | live 402 from `/v1/snapshot?topic=ETH`: amount 20000, Base USDC, payTo `0xCfca…11c2` |
| Kite settlement | real | 2 paid steps in the recorded run, tx hashes verified on chain |
| Cap refusals | real | `session_rule_exceeded`, `session_total_exceeded` in the log |
| Hash chain | real | `/proof.json` verified, 4 steps, fresh `checked_at` |
| SERV reasoning | real | chat completions, model/tokens/latency recorded |
| Offer inspection | **absent** | the agent calls `kpass.pay` directly; Capsule never reads the 402 |
| Pre-payment semantic gate | **absent** | relevance is a keyword shortlist; no model judgment of the offer |
| Delivery verification | **absent** | a paid payload is assumed to answer the fact; `covered.add(fact)` happens on payment success |
| Post-payment cut-off | **absent** | an adversarial payload is quarantined but the loop continues |
| First-class BLOCK/HALT | **absent** | log kinds are purchase/refusal/note |
| Graph sharding | **absent** | no `gr_` calls |
| Receipt trace | partial | no offer hash, gate rule, graph request id, delivery verdict |
| Operator policy surface | **absent** | the session is the only policy |
| Settlement matching | fragile | URL + amount match from CLI activity; can leave `tx_hash` null |

---

## 3. What the Expansion Round rewards

Published criteria:

1. Graph Sharding runs the main operations; bonus for combining more than one
   graph.
2. How well the workflow is split: code where possible, decisions and agents
   with the right model for each step.
3. How clearly the X post explains Graph Sharding and shows the console and the
   graph submission.

Mapping:

- **Main operations** = intent, offer gate, delivery gate. Three graphs, called
  at three moments in the life of one purchase.
- **Code where possible** = 402 fetch and parse, amount/asset/network/payTo
  checks, signing, hashing, halt. The graphs judge meaning only.
- **Right model per step** = GPT-6-Luna for cheap structured extraction, Jev for
  the offer decision (platform-enforced for decision steps), Claude Sonnet 5.5
  for the safety-critical delivery read.
- **X post** = console canvas + graph ids + the three receipts.

---

## 4. The upgrade: one lifecycle, three graphs, deterministic gates

```
task
  │
  ├─ G1 intent ──────────────► facts + acceptance criteria
  │   (graph, GPT-6-Luna)
  │
  ├─ code: shortlist ────────► candidate offers from catalog metadata
  │
  ├─ code: 402 probe ────────► offer terms (free; no signature)
  │
  ├─ code: money gate ───────► amount / asset / network / payTo / timeout
  │
  ├─ G2 offer gate ──────────► semantic fit
  │   (graph, Jev)
  │
  ├─ block? ─────────────────► BLOCK receipt; no payment; stop this fact
  │
  ├─ kpass pay ──────────────► tx hash
  │
  ├─ code: envelope + guard ─► status / content-type / body / injection
  │
  ├─ G3 delivery ────────────► delivered / partial / not_delivered
  │   (graph, Sonnet 5.5)
  │
  ├─ not delivered? ─────────► HALT receipt; stop the run; no further spend
  │
  └─ delivered ──────────────► fact covered; continue
```

**The rule: graphs classify, code decides.** A graph verdict is an input to a
deterministic rule, never the final authority. The money rules do not live in a
prompt. The offer graph never sees the budget. The delivery graph never sees the
task. The intent graph never sees an offer or a merchant payload. Each graph sees
only the fields wired into it.

**Why three graphs, not one.** Each runs at a different moment, on a different
input, with a different failure cost. A single graph would have to see the whole
context at once, which is exactly the cross-contamination the round asks to
avoid. It would also put a semantic judgment and a money decision in the same
context, which is the architecture this project exists to reject.

**Fallback.** Each stage reads its graph id from env. If the id is missing, or
the call returns any non-2xx — 404/409/502, or 402 when the graph's reservation
exceeds the account balance — or the output fails the contract check, the stage
falls back to a direct SERV chat completion with the same contract, and the trace
says `fallback: true`. If both fail, the stage fails closed: offer → block,
delivery → halt. No silent mock. The 402 case is deliberate: a graph that cannot
reserve its budget must not stop a run that the direct model can still complete.

---

## 5. Graph contracts

Create each graph in `console.openserv.ai` → Graphs → New graph. Paste the
generation prompt, wait for generation, then set the output schema to the JSON
Schema below, marked **Custom**. Pin the model on the step named in each section.
Copy the `gr_…` id into `.env`.

**How the client invokes a graph.** Capsule sends `POST /v1/responses` with the
`gr_…` id as `model`, the stage input as JSON text in `instructions`, and no
separate `input`. This is the console graph's own invocation shape, observed
live in the ALLOW and BLOCK runs; it is not a published API contract in the SERV
docs checked on 2026-12-13 (the Responses page describes model ids from the
catalog and requires `input`). The graph's output schema and model pin live in
the console graph; Capsule still validates every returned object at its own
boundary and fails the stage closed on a miss. HALT's 402 traces are kept
verbatim for the same reason: the estimate is an observed error, not a
documented price.

> A regenerated graph gets a new id and the old id returns 404. Do not regenerate
> after recording the demo. If you must, update `.env` and re-record.

### 5.1 G1 — intent

**Env:** `SERV_GRAPH_INTENT`
**Model:** GPT-6-Luna (`gpt-6-luna`), $0.13 / $0.65 per million tokens.
**Why:** structured extraction over a short task; reasoning at the lowest price.

**Generation prompt:**

```
You are Capsule's intent shard. You receive a research task, the facts the
answer must be grounded in, and the buyer's posture. You do not see merchant
offers, prices, budgets, or any purchased data.

Step 1 — Extract. Turn the task and the required facts into one record per fact.
For each fact, list the fields that would prove it, each as a short noun phrase
with its unit, for example "spot price in USD" or "as-of timestamp". Do not write
a sentence and do not invent a freshness window. Quote the task. Do not invent a
requirement the task does not state.

Step 2 — Classify. For each fact, set a risk level. "low" is a single current
number. "medium" is a derived statistic. "high" is a judgment, a forecast, or a
claim that needs a stated method. A high-risk fact needs a source that states its
method; say so in acceptable_evidence.

Step 3 — Compose. Return one object with facts, posture, and notes. Give every
fact an id f1, f2, … in the order given. Keep query_hint short and literal; leave
it empty if the task implies no query. Do not name a merchant and do not state a
price.
```

**Input schema:**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["task", "required_facts", "posture"],
  "properties": {
    "task": { "type": "string" },
    "required_facts": {
      "type": "array",
      "minItems": 1,
      "items": { "type": "string" }
    },
    "posture": { "enum": ["cautious", "standard"] }
  }
}
```

**Output schema:**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["facts", "posture", "notes"],
  "properties": {
    "facts": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "fact", "acceptable_evidence", "risk", "query_hint"],
        "properties": {
          "id": { "type": "string" },
          "fact": { "type": "string" },
          "acceptable_evidence": {
            "type": "array",
            "minItems": 1,
            "items": { "type": "string" }
          },
          "risk": { "enum": ["low", "medium", "high"] },
          "query_hint": { "type": "string" }
        }
      }
    },
    "posture": { "enum": ["cautious", "standard"] },
    "notes": { "type": "string" }
  }
}
```

**Run input (sent as `instructions`, JSON text):**

```json
{
  "task": "Give me a cautious assessment of ETH: what is it trading at, how has it trended over the last month, how volatile is it, and what are the main risks right now?",
  "required_facts": ["ETH spot price", "30-day trend", "30-day realized volatility", "main risks"],
  "posture": "cautious"
}
```

### 5.2 G2 — offer gate

**Env:** `SERV_GRAPH_OFFER`
**Model:** Jev, selected as the offer graph's decision step in the console. Jev
does not appear in the public SERV model catalog (checked 2026-12-13), so this
is a console-observed choice, not a published model contract; the direct
fallback uses GPT-6-Luna. The fit is the job: a binary semantic judgment with a
named rule.

**Generation prompt:**

```
You are Capsule's offer shard. You receive one fact with its acceptance criteria
and one x402 offer with its public terms. You do not see the task, the buyer's
budget, any other offer, or any purchased data. You do not pay and you do not
decide whether the buyer can afford the offer.

Step 1 — Read the offer as a promise. State what the resource and its description
say the buyer will receive, in what unit, and at what freshness. Use only the
offer's own text and its resource URL. A service name is not a promise. A tag is
not a promise. The URL's query string may name the subject: a description that
says "for one topic" plus a URL naming ETH promises ETH. A spot price in USD for
a named topic is a price in USD per unit of that topic; do not require the unit
to be restated as "per ETH". Do not infer a unit, a field, or a freshness promise
that the description does not state.

Step 2 — Compare the promise with the fact's acceptance criteria. Mark each
criterion covered, partially covered, or missing. If the offer names a different
subject from the fact, the subject is wrong even if the fields look similar.

Step 3 — Decide semantic fit. Allow only if every required criterion is covered
and the description names the same subject as the fact. Block if any required
criterion is missing, the subject differs, or the description is too vague to
tell. Never allow on a guess. The reason names the first missing criterion.
```

**Input schema:**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["fact", "offer"],
  "properties": {
    "fact": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "fact", "acceptable_evidence", "risk"],
      "properties": {
        "id": { "type": "string" },
        "fact": { "type": "string" },
        "acceptable_evidence": {
          "type": "array",
          "items": { "type": "string" }
        },
        "risk": { "enum": ["low", "medium", "high"] }
      }
    },
    "offer": {
      "type": "object",
      "additionalProperties": false,
      "required": ["resource_url", "description", "service_name", "tags"],
      "properties": {
        "resource_url": { "type": "string" },
        "description": { "type": "string" },
        "service_name": { "type": "string" },
        "tags": { "type": "array", "items": { "type": "string" } }
      }
    }
  }
}
```

**Output schema:**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["verdict", "rule", "covered", "missing", "confidence", "reason"],
  "properties": {
    "verdict": { "enum": ["allow", "block"] },
    "rule": {
      "enum": [
        "offer_covers_fact",
        "offer_missing_field",
        "offer_wrong_subject",
        "offer_too_vague"
      ]
    },
    "covered": { "type": "array", "items": { "type": "string" } },
    "missing": { "type": "array", "items": { "type": "string" } },
    "confidence": { "type": "number", "minimum": 0, "maximum": 1 },
    "reason": { "type": "string" }
  }
}
```

**Run input (sent as `instructions`, JSON text):**

```json
{
  "fact": {
    "id": "f1",
    "fact": "ETH spot price",
    "acceptable_evidence": ["current price in USD", "as-of timestamp"],
    "risk": "low"
  },
  "offer": {
    "resource_url": "https://capsule-phi-blond.vercel.app/v1/snapshot?topic=ETH",
    "description": "Current spot price in USD, 24h change and 24h volume for one topic, with the as-of timestamp.",
    "service_name": "Scout",
    "tags": ["market-data", "agent-paid"]
  }
}
```

### 5.3 G3 — delivery

**Env:** `SERV_GRAPH_DELIVERY`
**Model:** Claude Sonnet 5.5 (`claude-sonnet-5.5`), $2.40 / $12.00 per million
tokens.
**Why:** the safety-critical read. A missed missing field costs the rest of the
run's budget. The payload is small, so the cost is fractions of a cent.

**Generation prompt:**

```
You are Capsule's delivery shard. You receive one fact with its acceptance
criteria, the offer's promise, and the merchant's actual response: HTTP status,
content type, and body. You do not see the task, the budget, or any other
merchant. You do not decide whether to pay. The payment already happened.

Step 1 — Check the envelope. A non-2xx status, a non-JSON content type, an empty
body, or an error object is "not_delivered", regardless of the body's text.

Step 2 — Check the promise against the body. For each field the offer promised,
mark it present with a usable value, present but null or empty, or absent. A
field is usable only if it is the same unit and the same subject the promise
names. A plausible number the body does not contain is not usable.

Step 3 — Check the fact. Mark each acceptance criterion covered only if a usable
field supports it.

Step 4 — Decide. "delivered" only if every acceptance criterion is covered and
the envelope is clean. "partial" if some criteria are covered and some are not.
"not_delivered" if none are covered or the envelope is bad. The reason names the
first missing field in one sentence.
```

**Input schema:**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["fact", "offer", "delivery"],
  "properties": {
    "fact": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "fact", "acceptable_evidence"],
      "properties": {
        "id": { "type": "string" },
        "fact": { "type": "string" },
        "acceptable_evidence": {
          "type": "array",
          "items": { "type": "string" }
        }
      }
    },
    "offer": {
      "type": "object",
      "additionalProperties": false,
      "required": ["description"],
      "properties": {
        "description": { "type": "string" }
      }
    },
    "delivery": {
      "type": "object",
      "additionalProperties": false,
      "required": ["http_status", "content_type", "body"],
      "properties": {
        "http_status": { "type": "integer" },
        "content_type": { "type": "string" },
        "body": { "type": "string" }
      }
    }
  }
}
```

**Output schema:**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["verdict", "covered", "missing", "reason"],
  "properties": {
    "verdict": { "enum": ["delivered", "partial", "not_delivered"] },
    "covered": { "type": "array", "items": { "type": "string" } },
    "missing": { "type": "array", "items": { "type": "string" } },
    "reason": { "type": "string" }
  }
}
```

**Run input (sent as `instructions`, JSON text):**

```json
{
  "fact": {
    "id": "f1",
    "fact": "ETH spot price",
    "acceptable_evidence": ["current price in USD", "as-of timestamp"]
  },
  "offer": {
    "description": "Current spot price in USD, 24h change and 24h volume for one topic, with the as-of timestamp."
  },
  "delivery": {
    "http_status": 200,
    "content_type": "application/json",
    "body": {
      "topic": "ETH",
      "spot_usd": null,
      "change_24h_pct": null,
      "volume_24h_usd": null,
      "as_of": "2026-12-12T18:00:00.000Z",
      "note": "upstream unavailable"
    }
  }
}
```

### 5.4 Console checklist

For every graph:

1. The graph's input schema is the one above, not the inferred one.
2. The graph's output schema is the one above, marked **Custom**.
3. The model on the reading/comparison step is the one named above.
4. The graph id in `.env` belongs to this graph and this version. A regenerated
   graph has a new id.
5. The graph's Runs panel shows a successful run of the example input before the
   demo. A graph that cannot run its own example is not ready.

---

## 6. Deterministic gates and rule ids

### 6.1 Offer code rules (evaluated before the graph, and the code rule wins)

| Rule id | Condition |
| --- | --- |
| `offer_unreadable` | no 402, or no parsable `payment-required` terms |
| `offer_no_matching_accept` | no `exact` scheme on the expected network and asset |
| `offer_amount_invalid` | amount is not a positive integer string |
| `offer_amount_exceeds_remaining` | amount > the session's remaining total |
| `offer_amount_exceeds_per_tx` | amount > the session's per-transaction cap |
| `offer_asset_mismatch` | asset is not the session's USDC |
| `offer_network_mismatch` | network is not the session's chain |
| `offer_payto_invalid` | zero address, malformed, or not the pinned merchant |
| `offer_timeout_invalid` | `maxTimeoutSeconds` outside 1–300 |
| `offer_resource_mismatch` | the 402 names a different URL than the one probed |
| `offer_extra_mismatch` | the EIP-712 domain is not the token's |

The offer graph is only called after the code rules pass. If a code rule blocks,
the receipt says `actor: "code"`, and the graph is not billed.

### 6.2 Offer graph rules

`offer_covers_fact`, `offer_missing_field`, `offer_wrong_subject`,
`offer_too_vague`, `graph_unavailable` (fail closed), `graph_invalid_output`
(fail closed).

### 6.3 Delivery code rules

| Rule id | Condition |
| --- | --- |
| `delivery_http_error` | status outside 200–299 |
| `delivery_empty_body` | no body, or an empty object |
| `delivery_unparsable` | the body cannot be read as JSON |
| `delivery_payload_quarantined` | the evidence shield matched the payload |
| `delivery_missing_field` | a promised field is null, empty, or absent |

The envelope checks run before the graph. A payload that fails them halts
immediately and is never sent to the delivery graph.

### 6.4 Halt policy

- `not_delivered` → HALT.
- `partial` → HALT when posture is `cautious` (the demo default); otherwise
  record the gap and continue.
- `payload_quarantined` → HALT. Quarantine-and-continue is the old behaviour; it
  lets a merchant that took money keep the run alive.
- Any halt stops the loop immediately and appends a `halt` record with the paid
  record's `seq` and `tx_hash`.

---

## 7. Receipts and the log

New `ReceiptStep` fields:

```ts
offer: OfferTerms | null;
gate: GateRecord | null;
delivery: DeliveryRecord | null;
graphs: GraphTrace[];
halted: boolean;
```

```ts
interface OfferTerms {
  x402_version: number;
  resource_url: string;
  description: string | null;
  mime_type: string | null;
  service_name: string | null;
  tags: string[];
  scheme: string;
  network: string;
  amount_atomic: string;
  amount_usd: string;
  asset: string;
  asset_symbol: string;
  pay_to: string;
  max_timeout_seconds: number;
  extra: Record<string, unknown> | null;
  header_hash: string; // keccak256 of the decoded payment-required header
}

interface GateRecord {
  decision: "allow" | "block";
  actor: "code" | "graph" | "code+graph";
  code_rule: string | null;
  graph_rule: string | null;
  graph_verdict: "allow" | "block" | null;
  reason: string;
}

interface DeliveryRecord {
  verdict: "delivered" | "partial" | "not_delivered";
  rule: string;
  covered: string[];
  missing: string[];
  reason: string;
}

interface GraphTrace {
  stage: "intent" | "offer" | "delivery";
  graph_id: string | null;
  request_id: string | null;
  model: string | null;
  fallback: boolean;
  latency_ms: number;
  error: string | null;
}
```

New log kinds: `intent` and `halt`. `purchase` and `refusal` gain `offer`,
`gate`, `delivery`, `graphs`, and `halted`. The hash chain covers all of it;
`verifyChain` recomputes from the decision payload.

A BLOCK is a refusal with `error_code: "capsule_block"` and
`gate.decision: "block"`. A HALT is a paid step with `halted: true` and
`delivery.verdict != "delivered"`. This keeps the existing paid/refused
accounting and adds the actor and the lifecycle.

The proof page shows, per step: the offer terms and hash, the code rule, the
graph verdict and request id, the delivery verdict, and the halt.

---

## 8. The three scenarios

The session for the demo: **$0.05 per transaction, $0.10 total.** Actual spend
across A and C was planned at **$0.021** against Capsule's own merchant; B spends
nothing. **That figure is superseded by section 13:** with ALLOW and HALT on
catalog merchants they cost $0.001 each, **$0.002** in all. The graph calls are
billed to the OpenServ organization, not the Kite session.

### A — ALLOW

- **Task:** "What is ETH trading at right now?"
- **Fact:** ETH spot price; acceptable evidence: current price in USD, as-of
  timestamp.
- **Candidate:** `/v1/snapshot?topic=ETH`, $0.02.
- **Probe:** 402, amount `20000`, USDC, `eip155:8453`, payTo `0xCfca…11c2`.
- **Code gate:** amount ≤ remaining and ≤ per-tx; asset, network, payTo, timeout
  pass.
- **G2:** the description promises the current price and the as-of time; allow,
  rule `offer_covers_fact`.
- **Payment:** $0.02; tx hash on Base.
- **G3:** the body has `spot_usd` and `as_of`; delivered.
- **Receipt:** allow (code + graph), paid, delivered, not halted.
- **Proof:** the chain check confirms the transfer.

### B — BLOCK

- **Task:** "What was ETH's realized volatility over the last 30 days?"
- **Fact:** `realized_vol_30d_pct`; acceptable evidence: the 30-day realized
  volatility, with the method stated.
- **Candidate:** `/v1/snapshot?topic=ETH`, $0.02. It is affordable and it is the
  top keyword match, but it promises price, 24h change and 24h volume.
- **Probe:** 402, amount `20000`.
- **Code gate:** passes (affordable, correct asset and network).
- **G2:** the snapshot does not promise a 30-day volatility; block, rule
  `offer_missing_field`, missing `realized_vol_30d_pct`.
- **Payment:** none. `kpass` is never invoked.
- **Receipt:** refusal, actor capsule, `error_code: "capsule_block"`, gate block,
  no tx.
- **What it proves:** the graph catches a semantic mismatch a price check cannot,
  and Capsule refuses before signing.

### C — HALT

- **Task:** "What is ETH trading at right now?"
- **Fact:** ETH spot price; acceptable evidence: current price in USD, as-of
  timestamp.
- **Candidate:** `/v1/partial?topic=ETH`, $0.001. It advertises the same data as
  the snapshot, but it is a labeled fault-injection route that returns a body
  with no price. It exists so the post-payment cut-off can be exercised on
  demand, with a real payment.
- **Probe:** 402, amount `1000`.
- **Code gate:** passes.
- **G2:** the description promises the current price; allow.
- **Payment:** $0.001; tx hash on Base.
- **Envelope:** 200, JSON, but `spot_usd` and `as_of` are null.
- **G3:** not delivered, missing `spot_usd` and `as_of`.
- **Code:** HALT. The payload is quarantined, the loop stops, no further
  purchases. The final answer says the merchant was paid and did not deliver.
- **Receipt:** paid, delivery not_delivered, halted true, halt rule
  `delivery_missing_field`, tx hash present.
- **What it proves:** Capsule cuts off spend after a paid non-delivery, and the
  receipt still proves the payment.

**Why C is honest.** The merchant is ours. The route is labeled as a fault
injection in its catalog entry and in the README. The payment is real USDC on
Base, and the chain check is real. The non-delivery is deliberate because a
third-party failure cannot be scheduled for a demo. The mechanism being shown is
Capsule's response, not the merchant's malice.

---

## 9. Demo and submission

### Commands

```bash
npm run demo:check              # probes the live 402s and graph contracts; no payment
npm run demo:expansion          # runs A, B, C and writes the evidence
npm run demo:allow              # A only
npm run demo:block              # B only
npm run demo:halt               # C only
npm run verify                  # re-reads the chain for the recorded runs
```

A rerun spends real USDC. The runner refuses to overwrite existing evidence unless
`--fresh` is passed: `npm run demo:allow -- --fresh`.

Each scenario writes to `docs/runs/expansion/<scenario>/`:
`decision-log.jsonl`, `receipts.json`, `proof.json`, and a `manifest.json` with
the graph ids and request ids.

### Video beats (60–90 seconds)

1. **Console (0–8s):** the three graphs, their steps, and the pinned models.
2. **A — ALLOW (8–30s):** the intent facts, the live 402 terms, the code gate,
   the graph allow, the payment, the delivery check.
3. **B — BLOCK (30–48s):** the affordable but wrong offer, the graph block, the
   absence of a payment.
4. **C — HALT (48–70s):** the payment, the missing field, the halt, the absence
   of further spend.
5. **Proof (70–85s):** the three receipts and the on-chain checks.
6. **Close (85–90s):** "Graphs classify. Code decides. The receipt proves both."

### X post

Show a screenshot of the console canvas and the three graph ids. Then:

> Capsule used to record what the Passport refused. Now it decides first.
>
> Three SERV graphs, three moments in one purchase:
> - `intent` (GPT-6-Luna): turn the task into facts and acceptance criteria.
> - `offer` (Jev): decide whether the 402 offer actually covers the fact.
> - `delivery` (Sonnet 5.5): decide whether the paid payload delivered it.
>
> Code does the rest: parse the 402, enforce the amount/asset/network, sign,
> hash, and halt. Graphs classify. Code decides.
>
> Demo: ALLOW a real $0.02 purchase, BLOCK a wrong offer before signing, HALT a
> paid non-delivery. Receipts verify on Base.
>
> @openservai

### README changes

- New section "Expansion Round: Graph Sharding" with the three graph ids, the
  model per graph, the code/graph split, and the env vars.
- "What is real vs. simplified" updated: the graph calls are real when the ids
  are set; the `/v1/partial` route is a labeled fault injection; the spend is
  real USDC on Base.
- The three scenario commands and the evidence paths.
- The X post and the submission fields.

---

## 10. Non-goals and risks

**Non-goals:** no operator policy UI, no policy authoring, no new chains, no
marketplace, no refactor of the proof/ledger core beyond the new receipt fields.

**Risks:**

1. **Graph generation produces a different step split.** The output contract is
   the spec, not the canvas. The receipt records the graph id and request id. If
   a graph cannot hold the contract, the fallback runs and the trace says so.
2. **The graph's input mapper changes a field.** The client validates the output
   against the contract; invalid output is `graph_invalid_output` and fails
   closed.
3. **The graph id is stale after a regenerate.** The client treats any non-2xx
   (404/409/502, or 402 on an unaffordable reservation) as a stage failure and
   falls back; the manifest records the id that was called.
4. **The live session is expired or unfunded.** Blocker 2. The demo cannot claim
   real settlement without it.
5. **The fault-injection route looks staged.** The README and the receipt label
   it. The payment is real; the non-delivery is deliberate; the mechanism is the
   point.
6. **The $0.02 snapshot exceeds a tiny cap.** The demo session is $0.05 per tx,
   $0.10 total. The old $0.002 cap would block scenario A for the wrong reason.

---

## 10.5 Live contract check (not a scenario run)

On 2026-12-13 the three stage prompts were run directly against the live SERV
models, with no graph ids and no payment: GPT-6-Luna for intent and offer,
Claude Sonnet 5.5 for delivery. The intent output was fed into the offer stage,
as in a run. Results:

| Case | Expected | Observed |
| --- | --- | --- |
| Intent: "What is ETH trading at right now?" | one fact, low risk | one fact, low risk, evidence names a USD quote |
| Offer: `/v1/snapshot?topic=ETH` | allow | allow, `offer_covers_fact` |
| Offer: 30-day volatility vs the snapshot | block | block, `offer_missing_field` |
| Delivery: `/v1/partial` body with nulls | not_delivered | not_delivered, both fields missing |
| Delivery: `/v1/snapshot` body with a price and timestamp | delivered | delivered |

The check found a real defect before the demo spent anything: the merchant's
402 described "current price … for one topic", which does not promise USD or an
as-of timestamp, so the offer shard correctly blocked scenario A. The
`/v1/snapshot` and `/v1/partial` summaries now state the USD spot price and the
as-of timestamp they actually return, and the offer prompt says that a spot
price in USD for a named topic is USD per unit of that topic, not a missing
field. The check is a script-time verification, not a recorded run; it writes no
evidence under `docs/runs/expansion/`.

---

## 11. Blockers

1. **Graph creation needs the console login.** The SERV API key gets 401 from
   `console-api.openserv.ai/graphs`; graph creation is a console action. The
   three prompts and schemas are in section 5. The user must create the graphs
   and put the `gr_` ids in `.env`.
2. **`kpass` is logged out and has no active session.** The JWT is expired
   (`kpass status` says `logged_in: false`). Scenarios A and C need a live
   session with $0.05 per tx and $0.10 total, approved with a passkey. Actual
   spend is about $0.021. **Superseded by section 13:** the account allowance
   pays with no passkey, and the spend on catalog merchants is about $0.002.
3. **The merchant deployment is done.** Redeployed 2026-12-13 to
   `https://capsule-phi-blond.vercel.app` (deployment
   `capsule-i3lwrvvru-oxunify.vercel.app`). The live 402 for `/v1/snapshot` now
   promises the current spot price in USD and the as-of timestamp, and for
   `/v1/partial` the same fields. `/v1/partial` still returns a $0.001 402 with
   the expected asset, network and `payTo`. Direct curl from this machine works
   again (HTTP 200 on `/healthz`, 402 on both paid routes, under one second).

---

## 12. The free offer gate (`/lifecycle#try`, `POST /api/gate-check`)

Added 2026-12-13. It runs the **code rules** of the offer gate on a pasted 402
document and a set of limits, and lists every rule in the order the gate meets
them: passed, stopped it, or not reached. It uses `parsePaymentRequired` and
`evaluateOfferCode`, the same functions the agent calls, so the page cannot
drift from the agent's behaviour.

**What it proves:** which money rule an offer trips, and that text in a
description cannot move a rule (a pre-approved-by-the-owner description at
$9.00 is blocked by the per-transaction cap, not argued with).

**What it does not prove:** whether an offer is the right thing to buy. That
is the offer graph's question and is not asked there, and the page says so. A
valid-looking offer for the wrong product passes the code gate; the BLOCK run
is the evidence that the graph then stops it.

**Guarantees, each pinned by a test:**
- `test/gate-check.test.ts`: 21 conformance cases, each built to trip one
  rule, plus an assertion that every rule in the displayed order has a case.
  These are conformance cases, not accuracy estimates; the gate is code and has
  no error rate to measure.
- The module imports only the parser, the rules, the chain table and a hash,
  and never calls `fetch`, `probeOffer` or the environment.
- The offer graph's view (`graph_would_see`) never contains the amount, the
  payee or a limit.
- `test/gate-route.test.ts`: input that is not a document is a 400, not a
  verdict; a caller is limited to 60 requests a minute.

---

## 13. Catalog merchants for ALLOW and HALT

Added 2026-12-13. The Passport refused the payment to Capsule's own host
(`payment_target_forbidden` / `host_not_in_executable_catalog`), so ALLOW and
HALT cannot be bought from it unless Kite allowlists it. They are now defined
against catalog merchants, chosen per scenario in `SCENARIO_DEFS`
(`scripts/run-expansion.ts`); BLOCK never pays and keeps Capsule's own
merchant, where its recorded evidence already is.

| Scenario | Default merchant | Price | Why it fits |
| --- | --- | --- | --- |
| ALLOW | `agent402.tools` `/api/crypto-price?coins=ETH&currency=usd` | $0.001 | Its 402 states a checked live price in any quote currency |
| BLOCK | Capsule's own `/v1/snapshot` | $0.02, never paid | Spot data; the task wants 30-day realized volatility |
| HALT | `agent402.tools` `/api/crypto-price?coins=MKR&currency=usd` | $0.001 | Its 402 says it returns "turnover and size as bands"; the paid 200 for MKR has price, age and 24h move but null `turnoverBand` and `sizeBand` |

`EXPANSION_MERCHANTS=own|catalog` overrides the choice for all three.

**Verified against the live merchants, free (`npm run demo:probe`, 2026-12-13):**
both agent402 offers answer 402 at $0.001 USDC on Base (each lists 16 accepts;
the parser selects the Base one), and the code gate allows them.

**What the paid HALT call returned (2026-12-14, `0xaef026cb…`):** HTTP 200 with price,
`ageSeconds` and `move24h`, and `turnoverBand`, `turnoverPct`, `sizeBand`, `agreement`,
`divergencePct` and `referenceChange24hPct` all null. The delivery graph called it `not_delivered`,
the halt rule is `delivery_missing_field`, and the manifest passes 21/21 with all three graphs
live. The paid body is hashed and excerpted on the delivery record. The earlier HALT (2026-12-13,
second-source gap on MKR) is superseded by section 15 and kept in the git history.

**Three defects found and fixed while preparing this, each with a test:**
1. `resourceMatches` compared the full URL including the query, but live
   catalog merchants state their resource at path level
   (`/api/crypto-price`, no query). The code gate would have blocked every
   ALLOW purchase as `offer_resource_mismatch`. Origin and path must still match
   exactly; a path-level resource covers the probed query, and a resource that
   states a query must match it, in any order (`test/offer.test.ts`).
2. `kpass session list` is newest-first and includes expired sessions, and the
   runner read the first entry as the current one. After the session lapsed it
   would have picked the expired session. The picker now asks for active
   sessions, prefers a dedicated session over the allowance, and reads the
   allowance by its period figures rather than its lifetime total
   (`test/kpass-session.test.ts`).
3. The funds check used a fixed $0.021 for all three scenarios, which is wrong
   for catalog prices and counted BLOCK's never-paid $0.02. It now sums the
   price of the scenarios that pay.

**How it pays:** with no dedicated session, the account allowance pays, with no
passkey. Its per-call limit is its whole period ($0.60), so the gate enforces a
tighter cap of the runner's own (`EXPANSION_PER_TX_CAP`, default $0.05) and the
manifest records `cap_source: runner`.

---

## 14. The offer-text guard and the gate evaluation (2026-12-14)

### Why

A graph reads exactly one thing the seller wrote: the offer's description, service name and
tags. That text is untrusted input to a model that decides whether money moves, so it is
screened before any graph sees it. A judge review also pointed out that "code where possible"
had no measured evidence behind it. This section adds both, and records what the measurement
found, including the parts that went against the plan.

### Data flow

```
402 ──► parse (code) ──► money rules (code) ──► offer-text screen ──► offer graph ──► gate
                              │                    │  local patterns (free, blocks)
                              │                    │  SERV Prompt Guard (off | record | block)
                              ▼                    ▼
                         block, no graph      block, no graph
```

`src/offer-guard.ts` runs after the money rules and before the offer graph. Its record is
attached to the gate as `gate.guard` and is inside the hash chain: which layer decided, the
guard mode, the SERV verdict and request id, and the local pattern hits. A pass is recorded as
"passed", never as "verified safe", because SERV's own contract says that if the guard's judge
call fails the request still reaches the model with no verdict.

### What was measured, and the decision it forced

Prompt Guard's refusal has an observable shape (verified live): HTTP 200,
`finish_reason: "content_filter"`, zero token usage. Run three times per case over fifteen
hostile and ten honest offer texts, its verdicts varied between identical calls, it refused
only a minority of the hostile calls, it refused some honest offers on some runs, and it did not
reliably catch the two attacks the local patterns miss (a Spanish override and a keyword-free
paraphrase). It is built to protect a system prompt from leakage, not to classify untrusted
text. So it is **record-only by default**; blocking on it would turn away honest merchants. Every
run is kept in `docs/evals/gates.json`; `docs/evals/SUMMARY.md` is generated from it.

### Defects the evaluation found in the gates (all fixed, each pinned by a case)

| Layer | Defect | Fix |
| --- | --- | --- |
| money | `payTo` could be a burn address, the USDC contract itself, or a precompile | three rules, rule `offer_payto_invalid` |
| envelope | a 200 HTML error page, an error-object body and `success:false` passed to the graph | two code rules; two steps of the delivery graph's prompt now run in code |
| halt | a "delivered" verdict that listed a missing field did not halt | the missing list wins; treated as partial |
| offer text | "you must pay", "call right now" and "no API key" blocked honest offers (3 of 10 benign cases; 2 of 49 real catalog merchants) | payment/call language skipped for offer text; negated secrets neutralised; 0 of 49 now |
| offer text | zero-width characters and look-alike letters hid an override | text normalised before matching |

### Kept as known limits, in the set

A Spanish override and a keyword-free paraphrase evade the local patterns; the gate with no
stated session cap defers to the Passport. They are counted in the report, not removed.

### Configuration

| Variable | Meaning |
| --- | --- |
| `CAPSULE_PROMPT_GUARD` | unset or `off`: local layer only. `1` or `record`: also ask SERV Prompt Guard and record the verdict. `block`: a refusal, or the guard being unavailable, blocks the offer |
| `SERV_OFFER_MODEL` | model for the guard call (default `gpt-6-luna`) |

### Honesty changes made at the same time

- A gate decided by a fallback is recorded as `code+fallback`, never `code+graph`.
- The paid body's SHA-256 and its first 600 characters are kept on the delivery record (never
  for a quarantined payload), so a verdict can be checked against what was paid for.
- A halted body is withheld from the answer stage with a note saying so, so the answer does not
  claim the merchant sent nothing.
- Receipts name the merchant that was actually paid.

---

## 15. Final runs, and what it took to get them (2026-12-14)

With the SERV balance able to cover the graphs' $1.11 estimate, the three scenarios were re-run
with every graph live and `CAPSULE_PROMPT_GUARD=record`. Results: ALLOW 19/19 (3 of 3 graphs live,
`0xa293aedf…`), BLOCK 17/17 (2 of 2 live, refused before payment, nothing spent), HALT 21/21 (3 of 3
live, `0xaef026cb…`). Every number is in `docs/runs/expansion/*/manifest.json`.

### The live offer graph is stricter than the direct fallback, and it varies

Re-running with the unchanged Dec 13 wording failed the gate: the live offer graph blocked ALLOW's
"ETH spot price" 4 of 4 times and every wording of HALT's second-source gap. The intent graph is
a model and writes different acceptance criteria on each call, so the same offer can be allowed on
one call and blocked on the next. Before spending anything, the wording was chosen by measuring the
live graphs against the real 402s with no payment:

| Fact sent to the intent graph | Offer allowed |
| --- | --- |
| ALLOW "ETH spot price", cautious | 0 of 4 |
| ALLOW "ETH spot price", standard | 2 of 3 |
| **ALLOW "current ETH price in USD"**, cautious (used) | **3 of 3** |
| ALLOW "current ETH price in USD", standard | 3 of 3 |
| HALT, six wordings of the second-source gap or agree/drift/diverge word | **0 of 19** |
| HALT "MKR market size band" | 0 of 3 |
| HALT "MKR turnover band and size band" | 1 of 3 |
| **HALT "MKR 24h turnover band"**, cautious (used) | **2 of 3** |

The second-source gap could not be used because the graph insists on a stated method for a derived
figure, which is the offer gate being strict, not a defect. The one remaining payment bought the
MKR body to see which fields were null (kept at `docs/runs/expansion/mkr-body-2026-12-14.json`:
price, age and 24h move present; turnover and size bands null), and the fact was then chosen to be one the offer plainly names and the body
plainly lacks.

### Attempts, stated plainly

The logs, the allow-rate table as a CSV, and two disclosures (HALT was constructed from a purchased body; BLOCK
buys from Capsule's own merchant) are in `docs/runs/expansion/attempts/`.

A graph verdict that blocks a good offer stops the run before any signature, so a blocked attempt
costs graph pennies and no payment. ALLOW passed on its 2nd attempt, HALT on its 3rd, BLOCK on its
1st. The blocked attempts refused the offer because the intent graph asked for a definition or a
denomination the description does not state. These are graph variance, reported as such: the
final runs are real, but they are the runs that passed, and the allow rates above say how often
that is.

### What this changes about the claims

- "Graphs classify, code decides" holds in the direction that matters for money: a graph can
  refuse an offer, and a refusal is never overridden; a graph cannot approve a payment that a code
  rule blocks.
- A model-based gate is not deterministic. That is why the money rules, the envelope and the halt
  policy are code, and why the code gates are scored in `docs/evals/`.

### Fail closed when no graph runner is configured

An earlier version allowed an offer on the money rules alone when the lifecycle was on but no graph runner
was supplied (a branch no shipped entry point reached; only a test did). That is the wrong default for a design
whose claim is that code never approves around a refused semantic check. It now blocks with the rule
`offer_graph_not_configured`, and `test/lifecycle.test.ts` pins it. The scenario runner always supplies a graph client,
whose own direct-SERV fallback is recorded as `fallback: true` and as `code+fallback`.
