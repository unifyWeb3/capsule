# Submission pack: SERV Hackathon 02 — Expansion Round (Graph Sharding)

> **Current submission.** The Expansion Round runs **Dec 1–15, 2026**, deadline
> **Dec 15, 23:59 UTC**. It reuses the Edition 02 build and adds Graph Sharding.
> The Edition 02 pack is kept below, unchanged, as the record of what was filed in
> November. The Expansion form is new
> (`https://openserv.typeform.com/to/jPamvEJA`); its 17 fields were parsed on 2026-12-13 and are
> answered field by field below. Open it once before submitting and trust the form over this file.

## What the Expansion Round requires

| Item | Value |
| --- | --- |
| Eligibility | An Edition 02 submitter (Capsule was filed by the user on 2026-11-16) |
| Task | Run the existing build through **Graph Sharding**; it is the same build, upgraded |
| Prize | **$1,000 in $SERV**, 10 winners, $100 each |
| Judging | (1) Graph Sharding runs the **main operations**, bonus for more than one graph; (2) the workflow split — **code where possible**, right model per step; (3) how clearly the X post explains it |
| Required post | An X post that **shows the console and the graph submission** and explains how the build uses Graph Sharding |
| Form | `https://openserv.typeform.com/to/jPamvEJA` |

## The Expansion Round post (one long-form post)

One long-form post, not a thread. It carries every image and every link, so a judge reads one URL.
The text below is exactly what to paste (5305 characters; X long posts need Premium, and your account is
verified. If the composer will not take it, publish it as an X Article with the same text).

**Before you paste:** swap `[IMAGE n]` for the real image. In a long post, place each image where the marker
sits. The `[IMAGE ...]` lines are not part of the post.

The same text is saved at `/home/unify/.config/opencode/project-notes/capsule/expansion/LONG-POST.txt`.

### Where the images are

A regular X post takes **four images**, so the post uses four composite images, already made. All are in:

`/home/unify/.config/opencode/project-notes/capsule/expansion/post-images/`

(From Windows Explorer in WSL: `\\wsl$\<your distro>\home\unify\.config\opencode\project-notes\capsule\expansion\post-images`.)

| # | File | Goes where | What it shows |
| --- | --- | --- | --- |
| 1 | `post-1-console.png` | under the opening | The SERV console: org `unify`, 3 graphs, run totals, and each graph's agents, decisions and scripts |
| 2 | `post-2-graph-canvases-and-ids.png` | under THE SPLIT | The three graph canvases, with a tile listing the three full `gr_` ids |
| 3 | `post-3-three-scenarios.png` | under THREE REAL RUNS | ALLOW / BLOCK / HALT cards from the live site: ids, request ids, "graph, live" |
| 4 | `post-4-graph-internals-and-gates.png` | under SCORING THE CODE | Graph internals table, and the gates scored (first run kept beside the latest) |

The numbered files `01` to `09` in the same folder are the single images these were composed from. Use them if you
publish as an **X Article** (which takes images inline without the four-image limit) instead of a post.
`06` and `08` were recaptured from the live site on 2026-12-14 after the final runs.

**Not in any image: the model pins.** The post names GPT-6-Luna, Jev and Claude Sonnet 5.5, and no screenshot shows
them. Open each graph in the console, click its model or decision node so the model is visible, and add three crops as a
fifth media item (or in an X Article). If you cannot show them, soften those three lines to "pinned in the console".

### The post

```text
Capsule now runs on Graph Sharding: three SERV graphs decide before an agent's money moves

@openservai

Capsule guards one agent purchase at three moments, one SERV graph per moment, with plain code in between that holds the money.

A spending cap is not enough. An offer can be affordable, on the right network and payable to a valid address, and still be the wrong product. And a 200 response is not delivery: a merchant can take the money and send back a body with the one field you paid for empty.

[IMAGE 1: the SERV console, Graphs page]

THE SPLIT

Three graphs, each with one job and one narrow view:

1. intent (GPT-6-Luna): turns the task into acceptance criteria. It never sees an offer, a price or a budget.
2. offer (Jev decision step): reads one offer's own description against one fact. It never sees the task, the budget, the amount or the payee.
3. delivery (Claude Sonnet 5.5): reads the paid body against what the offer promised. It never sees the task, the session or any other merchant.

gr_fb4a2269b59cbc5f (intent)
gr_7695b467cff90fcd (offer)
gr_b09304bdc81e418a (delivery)

[IMAGE 2: the three graph canvases with their ids]

Everything that can be a rule is code: parsing the 402, the amount, asset, network, payee and timeout checks, payee screening, the session cap, signing through a Kite Passport, the response envelope (status, empty body, HTML page, error object), the halt policy, and a hash-chained receipt. A graph can refuse an offer and nothing overrides the refusal. A graph can never approve a payment that a code rule has blocked. If a graph is unavailable, that stage falls back to a direct SERV call with the same output contract and the receipt says so (none of the three final runs needed it); with no graph runner at all, an offer is not paid.

THREE REAL RUNS, REAL USDC ON BASE, EVERY GRAPH CALL LIVE

ALLOW: $0.001 to agent402.tools for the current ETH price. The code gate passed, the offer graph allowed it, the delivery graph said delivered. 3 of 3 graphs live, 19 of 19 checks. https://basescan.org/tx/0xa293aedfde7bcce045c220cc6b857a59c94791c91790a11a7101d8523ec3c59d

BLOCK: an affordable $0.02 offer for 30-day realized volatility, from Capsule's own endpoint, never paid. The 402 was valid and inside the cap. The offer graph read the promise: spot data, not volatility. Refused before any signature. 2 of 2 graphs live, 17 of 17 checks.

HALT: $0.001 for MKR's 24h turnover band. The merchant's description says it returns turnover and size as bands. The 200 carried the price, age and 24h move, but turnoverBand was null. The delivery graph said not delivered and code halted the run after paying. 3 of 3 graphs live, 21 of 21 checks. https://basescan.org/tx/0xaef026cb75d93b3ea156814dc67f9d56d2de1f2d5fa0b2857d2be5541b57fc06

[IMAGE 3: the three scenario cards]

WHAT IT TOOK, HONESTLY

The graphs are models, so they are not deterministic. The same offer was allowed on one call and blocked on the next, and my first wording of the ALLOW question was blocked 4 of 4 times. So before paying anything I measured the live offer graph on candidate wordings against the real 402s: "ETH spot price" was allowed 0 of 4 times, "current ETH price in USD" 3 of 3. Every wording of HALT's second-source gap was blocked (19 of 19), because the graph wants a stated method for a derived figure.

For HALT I then paid $0.001 once to see what the merchant really returns for MKR, saw which fields were null, and chose a fact the offer names and the body lacks. The failure is real, and the scenario was selected to produce it. "Turnover band" was allowed 2 of 3 times. A blocked attempt stops before any signature, so it costs graph pennies and no payment: ALLOW passed on its 2nd attempt, HALT on its 3rd. The final runs are the ones that passed. The logs, the stability table and these disclosures are in the repo.

SCORING THE CODE, NOT JUST CLAIMING IT

"Code where possible" should be measured. I wrote labelled cases (expected answers first) for the money rules, the envelope, the halt policy and the offer's own text, and ran the gates on them. The first run failed 10 cases, which came down to five defects: a payee could be a burn address or the USDC contract itself; an HTML error page and an error object passed as delivery; a "delivered" verdict that listed a missing field did not stop the run; and the offer-text screen blocked honest sellers. All five are fixed, the first run is kept beside the latest, and 0 of 49 real Kite catalog merchants are flagged as hostile. Three known limits stay in the set, on purpose.

I also measured SERV Prompt Guard on offers' own text: it refused 7 and 8 of 45 hostile calls across two runs, varied between identical calls, refused some honest offers on one run, and caught the attacks the local patterns miss only inconsistently (one 2 of 3 times, the other never). So it records its verdict in the receipt and does not block.

[IMAGE 4: what is inside each graph, and the gates scored]

CHECK IT

Live: https://capsule-phi-blond.vercel.app/lifecycle
Proof sheet (chain read when the page loads): https://capsule-phi-blond.vercel.app/proof
Code, logs and the full story: https://github.com/unifyWeb3/capsule

Built on SERV Reasoning with Kite Passport. Org: unify.

#SERVHackathon #GraphSharding #BuildonSERV
```

## Typeform answers, field by field

Parsed from the form's own field list on 2026-12-13 (17 fields). **Open the form once before submitting and
compare: if a field has changed, the form is right and this table is not.**

| Field | Required | Answer |
| --- | --- | --- |
| Full name | yes | Akolade Abraham Fatoki (as filed in Edition 02) |
| Email | yes | the email on your OpenServ account |
| Track | yes | Kite (the track you filed under in Edition 02) |
| H02 project name | yes | Capsule |
| H02 email or X handle | yes | the email or `@oxunify` you used in Edition 02 |
| Project name | yes | Capsule |
| How did you use graph sharding? Which steps did you split into code, decisions and agents? | yes | see below |
| GitHub URL | yes | `https://github.com/unifyWeb3/capsule` |
| OpenServ organization ID or name | yes | `unify` |
| Project URL | yes | `https://capsule-phi-blond.vercel.app/lifecycle` |
| X post URL | yes | the new long post's URL (it must explain graph sharding, tag @openservai, include a screenshot) |
| Data collection enabled? | yes | Yes, but confirm it at `console.openserv.ai/settings/organization` first; I cannot see your account |
| One additional URL | no | `https://capsule-phi-blond.vercel.app/proof` |
| Console graph screenshot (file upload) | no | `02-console-graph-list.jpg` (add `03` to `05` if it takes several) |
| Feedback, quote consent, updates consent | no | your call |

**The graph-sharding answer (paste):**

> I split one agent purchase into three moments and gave each its own SERV graph, with plain code between them.
> Agents (graphs): intent (GPT-6-Luna) turns the task into acceptance criteria and sees no offer, price or
> budget; delivery (Claude Sonnet 5.5) reads the paid body against the offer's promise and sees no task,
> session or other merchant. Decision: the offer graph (Jev decision step) decides whether one offer's own text
> covers one fact and sees no budget, amount or payee. Code: parsing the 402; amount, asset, network, payee and
> timeout rules; payee screening; the session cap; signing through a Kite Passport; the response envelope
> (status, empty body, HTML page, error object); the halt policy; and a hash-chained receipt. A graph only
> classifies meaning and a code rule that blocks is final. Graphs: gr_fb4a2269b59cbc5f (intent),
> gr_7695b467cff90fcd (offer), gr_b09304bdc81e418a (delivery). Real USDC on Base, every graph call live (8 of 8):
> ALLOW (paid, delivered), BLOCK (refused before payment) and HALT (paid, then halted on a missing field). The
> graphs are models and vary, so the final runs took 1 to 3 attempts, blocked attempts stopped before any payment,
> and HALT's fact was chosen after buying the merchant's body once; all of that is disclosed in
> docs/EXPANSION.md section 15. I also scored the code gates on labelled cases and kept the first run:
> https://capsule-phi-blond.vercel.app/proof


## Expansion Round checklist

- [x] Three graphs created in `console.openserv.ai`; `gr_` ids in `.env`.
- [x] `npm run demo:check` passes against the live merchant and the graph contracts.
- [x] ALLOW passed live with 3/3 graphs: $0.001, 19/19, tx `0xa293…c59d`.
- [x] BLOCK passed live with 2/2 graphs: $0.02 refused before payment, 17/17.
- [x] HALT re-run with all 3 graphs live: MKR turnover band, $0.001, 21/21, tx `0xaef0…fc06`.
- [x] Each `docs/runs/expansion/<scenario>/manifest.json` says `status: passed`.
- [x] `docs/expansion.json` regenerated after the HALT run.
- [x] Lifecycle page, README and EXPANSION.md carry the final runs and how they were obtained (section 15).
- [x] Console canvas and graph-list screenshots captured by the user on 2026-12-14 (saved outside the repo; attach them to the root post).
- [ ] Lifecycle page, proof sheet and two Basescan screenshots captured.
- [ ] Thread posted, tagging `@openservai`.
- [ ] Form opened, fields read, and the post URL pasted.

**Claim only what the manifests say:** every graph call in the three final runs ran live (8 of 8). Say plainly that
the live offer graph blocked some attempts before payment and that the final runs are the ones that passed
(`docs/EXPANSION.md` section 15). Do not say the gate is deterministic; the graphs are models.

---

# Edition 02 pack (filed November 2026)

Everything the form asked for, ready to paste. 21 fields, 12 required. **You publish
the X post and submit the form: I do not.**

> **Timing.** The stated deadline was **Nov 15, 2026, 23:59 UTC**, and it has passed.
> At 03:0x UTC on Nov 16 the event page still carried "Submit now", its key-dates widget
> still showed the build period as live, and the Typeform was still reachable, so the
> form can still be filed. Whether a submission filed after the stated hour is accepted
> is the organizers' call, and this pack does not pretend otherwise. The one deadline
> requirement that is already met is the X post: it went out **Nov 14, 15:58 UTC**, a
> day before the close. Everything below is ready to paste either way.

The form takes **one** X post URL. The two drafts in the previous version of this
pack have been merged into a single post that fits X's 280-character limit, with two
optional replies in the same thread if you want the evidence and the tool mentioned.

## The claim

> **Capsule is the only thing that can tell you what your spending limit cost you.**

Your agent asked for $0.05 of market data. Your budget was $0.0025 and your
per-call cap was $0.002. The Passport refused it: over the per-call cap, and
**20.4× your entire budget**. Nobody knew, because nothing else records what an agent
was *refused*, at the real price, against the budget the user signed with a passkey.

Refusals decided by your Kite Passport session, not by the agent.

Every number in this pack comes from `docs/CLAIMS.md`, which is generated from the
run's receipts. If a number here disagrees with that file, that file is right.

## The form, field by field

| # | Field | Required | Value |
| --- | --- | --- | --- |
| 1 | Full name | yes | *Akolade Abraham Fatoki* |
| 2 | Email | yes | `akoladefatoki108@gmail.com` |
| 3 | Are you new to building with OpenServ? | yes | **Yes** |
| 4 | Which track are you submitting to? | yes | **Kite** |
| 5 | New project, or existing project with new work? | yes | **A new project** |
| 6 | What is your project called? | yes | **Capsule** |
| 7 | Tell us about your project | yes | the write-up below |
| 8 | URL for your project | yes | `https://capsule-phi-blond.vercel.app` |
| 9 | X post URL | yes | `https://x.com/oxunify/status/2121633772202602884` | published, tagging `@openservai` | done |
| 10 | One additional project URL | no | `https://youtu.be/nT8bjhT7WYY` | the 90-second demo video | done |
| 11 | Project logo or icon | no | `https://capsule-phi-blond.vercel.app/logo.svg` |
| 12 | Is data collection enabled for your project? | yes | **Yes**: enabled at `console.openserv.ai/settings/organization` |
| 13 | Which best describes your team? | yes | *I'm participating solo* |
| 14 | How much experience do you have building AI agents? | no | *the user's call* |
| 15 | Country | no | `NG` |
| 16 | Company or school | no | *the user's call* |
| 17 | Current role | no | *the user's call* |
| 18 | LinkedIn / GitHub profile or personal site | no | `https://github.com/unifyWeb3` |
| 19 | What has your experience with SERV been like? | no | optional |
| 20 | May we share your feedback as a quote? | no | *the user's call* |
| 21 | Would you like to receive OpenServ updates? | no | *the user's call* |

**About field 10.** The event's FAQ asks for "a public code repository, a demo link
or video, and a short write-up". The demo link is field 8 and the write-up is field
7, so field 10 is where the video goes: `https://youtu.be/nT8bjhT7WYY`. The
repository is public and is linked from the site and from the post, so nothing is
lost.

**About field 11.** The logo is one SVG, and every surface points at it: the header
and footer on all eight pages, the favicon, the touch icon, and the share card.
`https://capsule-phi-blond.vercel.app/logo.svg` is the source file.

## The write-up (field 7)

> **Capsule is the only thing that can tell you what your spending limit cost you.**
>
> Your agent asked for **$0.05** of market data. Your budget was **$0.0025** and
> your per-call cap was **$0.002**. The Passport refused it: over the per-call cap,
> and **20.4× your entire budget**. Nobody knew, because nothing else records what an
> agent was *refused*, at the real price, against the budget the user signed with a
> passkey.
>
> The problem: when you let an agent spend real money, the agent is usually also the
> thing holding the limit. A budget guard written into its own repository is a number
> the agent can read, and the refusals that guard produces are the agent's own
> account of itself. When a purchase is later disputed, the operator has nothing.
>
> Capsule moves the limit out of the agent and keeps the record. SERV Reasoning
> decides what to buy and when to stop. A Kite Passport session, approved with the
> user's passkey and held in the Passport's backend, is the only thing that can
> release funds; the merchant settles the USDC on Base mainnet through x402.
>
> **We measured the cost of a limit instead of asserting it.** The same task, the same
> agent, the same five facts, run twice with one number changed. Under the $0.0025
> budget: two purchases settled on chain at $0.001 each, and two purchases refused:
> the $0.05 endpoint that would actually have answered the trend question, over the
> per-call ceiling, and then a cheaper substitute, over the total budget. Under a
> $0.10 budget: three purchases settled, none refused, **including the $0.05 endpoint
> the first run was refused** (transaction `0xd769e940…`). One variable changed, and
> the outcome changed with it. That is the difference between an assertion and an
> experiment.
>
> **A third party can use it without trusting us.** An agent owner publishes their
> decision log anywhere and hands over the link; Capsule fetches it, checks its hash
> chain, reads every payment off the chain, and answers what was really bought, what
> was refused and what the limit cost. Nothing is stored. `GET /verify?log=<url>`.
>
> **And you can price a limit before you sign one.** The measurement was the hard
> part; the calculator is where it turned into a product. `GET /cost` takes the facts
> an answer needs and a pair of caps, solves for the cheapest basket of catalog
> endpoints that fits inside them, names the cap that forbade each one, and prices
> what was forbidden. The solver is exact enumeration over fact subsets, with no
> model in the loop, and the recorded run is its regression test: given the catalog
> of that day it arrives at the same **$0.051** and the same **20.4×**. Your own
> facts are priced over the live Kite catalog, read over plain HTTPS with no key, so
> your answer is today's answer. A cover is either demonstrated (the record shows
> the endpoint being chosen for that fact) or declared (the merchant's own catalog
> text claims it), and a fact no merchant sells is left unpriced rather than guessed.
>
> **It is a tool, not only a page.** The same verifier and the same calculator are an
> MCP server with three tools, and one command runs it with no wallet, no account and
> no session: `npx -y github:unifyWeb3/capsule`. It runs the TypeScript in this
> repository, so the code that answers is the code a judge can read. The same three
> tools are published on npm as `@oxunify/capsule-mcp`. An agent can check a published spending
> record before it trusts one, or price its own limits before it asks for a session. The
> URL of the log is the credential.
>
> The record has four independent anchors. The refusals were decided by the
> Passport, not by us. The payments are transactions on Base, re-read from the chain
> at request time by `/proof.json`, with the sender asserted to be the session's own
> wallet. And the record itself is hash-chained and signed by the agent's runtime
> key, which Kite publishes against the agent's DID in its public directory, so the
> signature can be checked against Kite rather than against us.
>
> **And the refusals have a second record that is not ours.** The Passport keeps a
> ledger of every x402 payment it settles, with the transaction for each one, and
> of every spending session the owner approved with a passkey. A refusal leaves no
> payment behind, so that ledger corroborates a refusal by the absence of the thing
> a payment would have left, in a record this project did not write.
> `GET /evidence.json` holds the reconciliation: for the recorded run the two
> accounts agree on all **7** attempts, the **2** refusals left no payment, the
> **0** disagreements, and the same **$0.05** endpoint was paid under the larger cap.
>
> One thing is deliberately left open: a refusal is still not a chain fact, because
> no transaction says "I was refused". It is the owner's account, checked against
> someone else's silence. We say so on our own security-model page rather than in a
> footnote. Closing it is one attestation transaction per refusal.
>
> `npm run verify` runs sixteen checks against the live deployment, including that
> the signature recovers to the address Kite publishes and that a tampered record
> does not verify.

## The X post (one post is enough)

**Done.** The post is published and it tags **@openservai**:
`https://x.com/oxunify/status/2121633772202602884`. The copy below is what was
posted; the two replies are optional and were not needed for the form.

> @openservai Capsule for #SERVHackathon 02, Kite track.
>
> Your agent asked for $0.05 of market data. Your budget was $0.0025. The Passport
> refused it: over the per-call cap, 20x your budget. Nothing else records a refusal.
>
> https://capsule-phi-blond.vercel.app
>
> #BuildOnSERV #Kite

**Optional replies in the same thread.** They are not needed for the form, and each
one counts as its own post against X's limit. Add them only if you want the evidence
and the tool named.

Reply 1, the evidence (254 characters):

> Two settled on chain at $0.001 each. Two refused: over the per-call cap, then over
> the total budget. $0.051 of evidence against a $0.0025 budget, 20.4x. The same
> $0.05 endpoint was paid under a $0.10 budget. One variable changed.
>
> https://capsule-phi-blond.vercel.app/proof.json

Reply 2, the tool (196 characters):

> The verifier is an MCP tool now: npx -y github:unifyWeb3/capsule. An agent can check
> any published spending record before it trusts one. No wallet, no account, no session.
> The URL is the credential.

That command runs the TypeScript in this repository, so it works with no registry at all.
The same three tools are on npm as `@oxunify/capsule-mcp` (0.1.3), published 2026-11-16
and verified from a clean directory against the registry, so `npx -y
@oxunify/capsule-mcp` is the same server from the registry.

Reply 3, the calculator, if you want to add it (224 characters):

> What does a spending limit cost before you sign it? /cost prices it: the facts your
> answer needs, your caps, the cheapest basket of catalog endpoints, and what each cap
> forbade. Same solver, same numbers: $0.051 against a $0.0025 budget, 20.4x.

## The 90-second video: three beats, shot list

**Published**: `https://youtu.be/nT8bjhT7WYY`. The shot list below is what it was cut
from, kept so the numbers in the video can be checked against the record.

| Time | The screen | What you say | What the camera shows |
| --- | --- | --- | --- |
| 0:00–0:12 | `https://capsule-phi-blond.vercel.app` | *"This is what a spending limit cost. $0.051 of evidence against a $0.0025 budget, 20.4 times the whole budget."* | The headline card. The number, not the interface. |
| 0:12–0:35 | the same page, scrolled to the record | *"Four attempts. Two settled on chain. Two were refused, and this is the one that matters: a $0.05 endpoint, over a $0.002 cap. The Passport refused it, not the agent."* | The record list, the two refusal rows, the `session_rule_exceeded` code. |
| 0:35–0:55 | `https://capsule-phi-blond.vercel.app/runs` | *"That is a claim, so we measured it. The same task, the same agent, one number changed. Under the loose cap the same $0.05 endpoint was paid. One variable, different outcome."* | The two run cards side by side, then the comparison table, then click the **transaction link** in the last line: the $0.05 payment, on Base. |
| 0:55–1:15 | `https://capsule-phi-blond.vercel.app/verify?log=https://capsule-phi-blond.vercel.app/decision-log.jsonl` | *"And this is not our record. Hand it any agent's published log and it fetches it, checks the hash chain, reads every payment off the chain, and shows the check happening."* | The trace, step by step. The chain read visible. |
| 1:15–1:30 | back to the landing page | *"The payment is a transaction. The refusal is not, and nobody else records what an agent was refused. That is the product. Capsule. Repo in the description."* | The record, the asymmetry callout, the repo URL on screen |

**Before you press record:** open all four URLs in tabs and confirm each one loads
with the numbers in the table above. If a number on screen is not the number above,
stop and fix it: a video with a stale number is worse than no video.

## Before you submit

- [x] Tag **@openservai** in the post.
- [x] Attach a screenshot or a short clip of the two refusals: the event asks for
      images.
- [x] Publish the post, then paste its URL into field 9. **Done:**
      `https://x.com/oxunify/status/2121633772202602884`
- [x] Upload the video to YouTube, then paste its URL into field 10. **Done:**
      `https://youtu.be/nT8bjhT7WYY`
- [x] `npm view @oxunify/capsule-mcp version` answers `0.1.3`. **Done:** the package
      was published on 2026-11-16 and then re-read from the registry outside the
      session. `npm view @oxunify/capsule-mcp version` answers `0.1.3`; a clean
      `npm install` into an empty directory completes an MCP handshake; and all three
      tools answer: `verify_record` returns `verified` with both payments confirmed
      on chain, `get_proof` returns `all_payments_verified_on_chain: true`, and
      `price_my_limit` returns `$0.051` and `20.4x`. The same server also runs from
      this repository with `npx -y github:unifyWeb3/capsule`.
- [x] The live deployment serves the new `/cost` page. **Done:** deployed from the
      pushed commit, and `/cost`, `/api/limit-cost` and the 301 from `/cost.html`
      were re-read from outside the session afterwards.

## Still open

- The stranger test: give somebody the `/verify` URL and watch them use it without
  help. **The agent version has been run** (2026-11-16) and is recorded in
  `docs/STRANGER-TEST.md`; it found two defects, a first-call timeout and a chain
  read that could fail, and both are fixed. The person version has not happened,
  and it is the one thing that would prove "user readiness" instead of asserting it.
  The procedure, the exact prompt to paste, and the table to fill in are in
  `docs/STRANGER-TEST.md`, so all that is left is the person.
- Fields 14, 16, 17, 20, 21: the user's call.
- The submission: **filed by the user on 2026-11-16**, after the stated Nov 15 23:59
  UTC hour. The form was still open when it was checked, and whether the organizers
  accept a filing after the hour is their call. Everything below is the record of
  what went in.

## Done since the last version of this pack

- The **payment network's ledger, checked against the record**: `/evidence.json`
  reconciles the recorded run against the Passport's own payment records. The two
  accounts agree on all **7** attempts, the **2** refusals left no payment, **0**
  disagreements, the totals agree at **$0.002**, and the session was approved by a
  passkey. The capture is redacted and says what it kept out.
- The **calculator prices your facts over today's catalog**: the Kite service
  catalog is a public read, so `/cost` prices a visitor's own facts over the live
  catalog and the recorded run over the catalog of its day. `GET /api/limit-cost`
  takes `?catalog=live|snapshot|auto`.
- The **limit calculator**: `/cost` prices a set of caps for a set of facts over the
  catalog, with an exact solver and the recorded run as its regression test. The
  same answer is `GET /api/limit-cost` and the `price_my_limit` tool in
  `@oxunify/capsule-mcp`.
- The **90-second video is published**: `https://youtu.be/nT8bjhT7WYY`.
- The **X post is published**, one post tagging `@openservai`:
  `https://x.com/oxunify/status/2121633772202602884`.
- The contrast run: the same task under a $0.10 budget, showing the agent completing
  the $0.05 purchase it was refused before. It is on `/runs` and in the receipts.
- The third-party path: `GET /verify?log=<url>` verifies **anyone's** published record,
  and `/verify` shows the check happening step by step.
- The log now carries the session inside the hash chain, so the budget a third party
  reads is covered by the signature, not just asserted. See `docs/PROVENANCE.md`.
- The security-model page: what Capsule does **not** prove, in our own words.
- **A foreign log format is now verified end to end**: `/examples/foreign-log.jsonl`
  goes through the same reader, so "any agent's record" is demonstrated rather than
  claimed.
- The front end is a component library with a gallery at `/components`, and every page
  is audited in a real browser on every push: no console errors, no overflow at 390px,
  contrast ≥ 4.5:1, and every page renders what it is supposed to render.
- The A/B screen now carries the transaction that settles the argument: the $0.05
  endpoint the tight cap refused is the one the loose cap paid, and `/runs` links the
  exact payment on Base.
- `/proof.json` now carries `checked_at`, when the chain was read, and is never
  served from a cache, so refreshing it always re-reads the chain.
- The verifier is an **MCP tool published on npm** (`@oxunify/capsule-mcp`, 0.1.3),
  with a publish guard that refuses to ship a broken build.
- The site is on **clean URLs**: `/runs`, `/run`, `/verify`, `/replay`, `/components`,
  `/docs/format`, `/docs/security-model`, and the old `.html` addresses redirect.
- The logo is a **capsule** now, one SVG for every surface, including the favicon and
  the share card.
- The live checks went from fifteen to **sixteen**, and the claim in the write-up
  above was corrected: the cap is $0.0025 with a $0.002 per-call cap, not $0.002.
