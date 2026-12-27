/**
 * The agent: a reasoning layer that buys real data it cannot afford not to buy.
 *
 * The loop is deliberately small. The model proposes one purchase at a time.
 * The Passport decides whether that purchase is allowed. A refusal is fed back
 * to the model as state, and the model chooses what to do next. Nothing in
 * this file can raise a limit, because the limit does not live here.
 */
import { createHash } from "node:crypto";
import { allowsOffer, issueApproval, type PaymentApproval } from "./approval.js";
import { Kpass, isCapRefusal, nothingWasSent, transactionOf, type KpassResult } from "./kpass.js";
import { readerFor } from "./proof.js";
import { verifySettlement, type SettlementReader, type SettlementRecord } from "./settlement.js";
import { ServClient, parseChoice, SYSTEM_PROMPT } from "./serv.js";
import {
  loadMenu,
  relevantTo,
  type Menu,
  type MenuEntry,
} from "./menu.js";
import { chainByName, DEFAULT_CHAIN_ID, type SettlementChain } from "./chains.js";
import { fromBaseUnits, toBaseUnits } from "./units.js";
import { screenEvidenceText, type ShieldHit } from "./guard.js";
import { OfferGuard, viewOf, type GuardRecord } from "./offer-guard.js";
import { evaluateOfferCode, offerChanged, probeOffer, type OfferExpectations } from "./offer.js";
import {
  checkEnvelope,
  deliveryRule,
  haltDecision,
  quarantinedDelivery,
  readDelivery,
} from "./delivery.js";
import type {
  DeliveryRecord,
  GateRecord,
  GraphRunner,
  GraphTrace,
  IntentFact,
  OfferTerms,
  Posture,
  StageResult,
} from "./lifecycle.js";
import type { ReceiptStep, ServCall } from "./proof.js";
import type { Decision, DecisionLog, LogRecord } from "./log.js";

/** The harness can pin one candidate so a scenario is reproducible. */
export interface PinnedCandidate {
  id: string;
  service: string;
  method?: string;
  path: string;
  url: string;
  price_usd: string;
}

export interface AgentOptions {
  /** The question the agent has to answer. */
  task: string;
  /** The facts the answer must be grounded in. */
  requiredFacts: string[];
  /** The total budget the session allows, in dollars. */
  budgetUsd: number;
  maxSteps?: number;
  /** Where every decision is written as it happens. */
  log: DecisionLog;
  /** The graph layer. When absent, the run keeps its pre-expansion shape. */
  graphs?: GraphRunner | null;
  /**
   * Screens the offer's own text before any graph reads it. The local layer is
   * free and always on; SERV Prompt Guard is added when it is switched on.
   */
  offerGuard?: OfferGuard | null;
  /** The buyer's posture, when the intent graph is not the one setting it. */
  posture?: Posture;
  /** One fixed candidate, used by the scenario runner for determinism. */
  pinnedCandidate?: PinnedCandidate | null;
  /** The address the seller host must name in its 402. */
  pinnedPayTo?: string | null;
  /** The seller host the payTo pin applies to. */
  pinnedHost?: string | null;
  /** Reads the payment back from the chain. The settlement chain's own node by default. */
  settlementReader?: SettlementReader;
  /** How long to wait for a new transaction to appear before calling it unverified. */
  settlementWait?: { attempts: number; delayMs: number };
}

export interface AgentRun {
  steps: ReceiptStep[];
  evidence: Array<{ id: string; label: string; data: unknown }>;
  refusals: Array<{ endpoint: string; error_code: string; message: string }>;
  answer: string;
  servCalls: ServCall[];
  session: {
    session_id: string | null;
    max_amount_per_tx: string | null;
    max_total_amount: string | null;
    spent_total: string | null;
  };
  coveredFacts: string[];
  missingFacts: string[];
  /** The decision log, read back after the run. */
  records: LogRecord[];
}


interface ModelDecision {
  action: "buy" | "answer";
  id: string | null;
  reason: string;
}

export class Agent {
  private readonly options: AgentOptions;
  private readonly kpass: Kpass;
  private readonly serv: ServClient;
  private menu: Menu | null = null;
  /** The intent shard's view of the facts, kept for the offer and delivery gates. */
  private intentFacts: IntentFact[] = [];
  /** Merchant payloads the evidence shield quarantined, and why. */
  private shieldExclusions: Array<{ endpoint: string; hits: ShieldHit[] }> = [];

  constructor(options: AgentOptions, kpass: Kpass, serv: ServClient) {
    this.options = options;
    this.kpass = kpass;
    this.serv = serv;
  }

  async loadMenu(): Promise<Menu> {
    this.menu = await loadMenu();
    return this.menu;
  }

  async run(): Promise<AgentRun> {
    const maxSteps = this.options.maxSteps ?? 8;
    const steps: ReceiptStep[] = [];
    const evidence: Array<{ id: string; label: string; data: unknown }> = [];
    const refusals: Array<{ endpoint: string; error_code: string; message: string }> = [];
    const bought = new Set<string>();
    const covered = new Set<string>();
    const attempted = new Set<string>();
    let pushbacks = 0;
    // Start from the session the user actually signed, so the budget the
    // model is told is the real one and not a guess.
    const current = await this.kpass.currentSession();
    // The transactions that exist before this run, so that its own payments can
    // be told apart from an earlier purchase of the same URL at the same price.
    const baseline = await this.kpass
      .payments()
      .then((earlier) => new Set(earlier.map((payment) => payment.txHash)))
      .catch(() => null);
    this.shieldExclusions = [];
    // The chain the log will name comes from the registry, not from a
    // local ternary — a kite-testnet run must not attest eip155:8453.
    const chain = chainByName(process.env.SETTLEMENT_CHAIN ?? DEFAULT_CHAIN_ID);
    const chainNetwork = chain.network;
    const chainSymbol = chain.assetSymbol;
    const reader = this.options.settlementReader ?? readerFor(chain);
    // Who is expected to pay. Without it no payment could be attributed, so
    // without it nothing is approved.
    const payer = await this.kpass
      .walletAddress(chain.id === "kite" ? "kite" : "base")
      .catch(() => null);
    let session = {
      session_id: current?.session_id ?? null,
      max_amount_per_tx: current?.max_amount_per_tx ?? null,
      max_total_amount: current?.max_total_amount ?? null,
      spent_total: current?.spent_total ?? null,
      kind: current?.kind,
      passport_max_amount_per_tx: current?.passport_max_amount_per_tx ?? null,
    };

    const graphs = this.options.graphs ?? null;
    let posture: Posture = this.options.posture ?? "cautious";
    this.intentFacts = this.options.requiredFacts.map((fact, index) => ({
      id: `f${index + 1}`,
      fact,
      acceptable_evidence: [fact],
      risk: "medium" as const,
      query_hint: "",
    }));

    // G1 — intent. It sees the task and the facts, never an offer or a price.
    // Its output changes the acceptance criteria the later gates use, not the
    // facts the caller asked for: the receipt still promises what was asked.
    if (graphs) {
      const intent = await graphs.intent({
        task: this.options.task,
        required_facts: this.options.requiredFacts,
        posture,
      });
      if (intent.ok && intent.value) {
        this.intentFacts = mergeIntentFacts(
          this.options.requiredFacts,
          intent.value.facts,
        );
        posture = intent.value.posture;
        await this.options.log.append(
          {
            kind: "intent",
            posture,
            facts: this.intentFacts,
            notes: intent.value.notes,
            graphs: [intent.trace],
          },
          {
            id: session.session_id,
            max_amount_per_tx: session.max_amount_per_tx,
            max_total_amount: session.max_total_amount,
          },
        );
      } else {
        await this.options.log.append({
          kind: "note",
          message: `the intent graph failed closed to the caller's facts: ${intent.trace.error ?? "no output"}`,
        });
      }
    }

    for (let index = 0; index < maxSteps; index += 1) {
      const missing = this.options.requiredFacts.filter((fact) => !covered.has(fact));
      // Nothing is left to buy for, and a purchase that answers no fact has
      // nothing to be judged against.
      if (missing.length === 0) break;
      // One fact at a time. Asking the model to cover five facts with one
      // budget makes it do a global feasibility check and buy nothing at all.
      const untried = missing.filter((fact) => !attempted.has(fact));
      const factToCover = untried[0] ?? missing[0] ?? null;
      const pinned = this.options.pinnedCandidate ?? null;
      let decision: ModelDecision;
      if (pinned) {
        decision = {
          action: "buy",
          id: pinned.id,
          reason: "the scenario pinned this candidate so the gate is reproducible",
        };
      } else {
        try {
          decision = await this.decide(
            factToCover,
            missing,
            bought,
            refusals,
            evidence,
            session,
          );
        } catch (error) {
          const message = `the reasoning layer failed: ${error instanceof Error ? error.message : String(error)}`;
          refusals.push({
            endpoint: "(the decision layer)",
            error_code: "reasoning_unavailable",
            message,
          });
          await this.options.log.append({ kind: "note", message });
          break;
        }
      }
      if (process.env.DEMO_TRACE) {
        const spentNow = Number(session.spent_total ?? 0);
        const budgetNow = Number(session.max_total_amount ?? this.options.budgetUsd);
        console.log(
          `  [decision ${index + 1}] action=${decision.action} id=${decision.id ?? "-"} ` +
            `remaining=${(budgetNow - spentNow).toFixed(6)} budget=${budgetNow} spent=${spentNow} ` +
            `missing=${missing.length} | ${decision.reason.slice(0, 100)}`,
        );
      }

      if (decision.action !== "buy" || !decision.id) {
        // The model wants to stop, but the answer still has to be grounded in
        // facts it has not bought. Push back once or twice rather than let it
        // answer from nothing.
        if (missing.length > 0 && pushbacks < 2) {
          pushbacks += 1;
          continue;
        }
        break;
      }
      // A purchase is only made for an endpoint the model named exactly. The
      // fuzzy resolver is for display only: a mangled id must never be paid
      // for the wrong endpoint.
      const entry: MenuEntry | PinnedCandidate | null = pinned
        ? pinned
        : (this.menu?.endpoints.find((item) => item.id === decision.id) ?? null);
      if (!entry) {
        const message = `the model asked for ${decision.id}, which is not on the menu`;
        refusals.push({
          endpoint: decision.id,
          error_code: "unknown_endpoint",
          message,
        });
        await this.options.log.append({ kind: "note", message });
        continue;
      }
      if (bought.has(entry.id)) {
        const message = `the model asked for ${entry.id}, which it already holds`;
        refusals.push({
          endpoint: entry.id,
          error_code: "already_bought",
          message: "the model asked for a resource it already holds",
        });
        await this.options.log.append({ kind: "note", message });
        continue;
      }

      // The offer lifecycle. Every purchase goes through it: there is no path
      // to a payment that skips the money rules and the offer graph.
      const factRecord = factToCover ? this.intentFact(factToCover) : null;
      const method = (entry.method ?? "GET").toUpperCase();
      const stepGraphs: GraphTrace[] = [];
      let offer: OfferTerms | null = null;
      let gate: GateRecord;
      let approval: PaymentApproval | null = null;

      const expectations = this.offerExpectations(session, chain);
      const probe = await probeOffer(entry.url, expectations, fetch, undefined, method);
      offer = probe.terms;
      const code =
        probe.ok && probe.terms
          ? evaluateOfferCode(probe.terms, expectations)
          : {
              decision: "block" as const,
              rule: probe.rule ?? "offer_unreadable",
              reason: probe.reason,
            };

      // The offer's own text is written by the party being paid. It is
      // screened after the money rules and before any graph reads it.
      let guardRecord: GuardRecord | null = null;
      let guardBlock: { rule: string; reason: string } | null = null;
      if (code.decision !== "block" && probe.terms) {
        const guard = this.options.offerGuard ?? new OfferGuard();
        const screened = await guard.screen(viewOf(probe.terms));
        guardRecord = screened.guard;
        if (screened.decision === "block" && screened.rule) {
          guardBlock = { rule: screened.rule, reason: screened.reason };
        }
      }

      if (code.decision === "block") {
        gate = {
          decision: "block",
          actor: "code",
          code_rule: code.rule,
          graph_rule: null,
          graph_verdict: null,
          reason: code.reason,
        };
      } else if (guardBlock) {
        gate = {
          decision: "block",
          actor: "code",
          code_rule: guardBlock.rule,
          graph_rule: null,
          graph_verdict: null,
          reason: guardBlock.reason,
        };
      } else if (graphs && factRecord && probe.terms) {
        // G2 — the offer shard. It sees the fact and the promise, never the
        // amount, the payTo, the budget, or any other offer.
        const offerStage = await graphs.offer({ fact: factRecord, offer: probe.terms });
        stepGraphs.push(offerStage.trace);
        if (!offerStage.ok || !offerStage.value) {
          gate = {
            decision: "block",
            actor: "graph",
            code_rule: null,
            graph_rule: graphFailureRule(offerStage, "offer"),
            graph_verdict: null,
            reason:
              offerStage.trace.error ??
              "the offer graph did not return a usable verdict, so the offer is blocked",
          };
        } else if (offerStage.value.verdict === "block") {
          gate = {
            decision: "block",
            actor: "graph",
            code_rule: null,
            graph_rule: offerStage.value.rule,
            graph_verdict: "block",
            reason: offerStage.value.reason,
          };
        } else if (!allowsOffer(offerStage.value).ok) {
          const contradiction = allowsOffer(offerStage.value);
          gate = {
            decision: "block",
            actor: "graph",
            code_rule: null,
            graph_rule: "graph_contradiction",
            graph_verdict: "allow",
            reason: contradiction.ok ? "" : contradiction.reason,
          };
        } else {
          gate = {
            decision: "allow",
            actor: offerStage.trace.fallback ? "code+fallback" : "code+graph",
            code_rule: null,
            graph_rule: offerStage.value.rule,
            graph_verdict: "allow",
            reason: offerStage.value.reason,
          };
        }
      } else {
        // No graph runner was supplied. Code can check the money rules
        // and cannot judge whether the offer answers the fact, so it does
        // not pay on code alone: the stage fails closed.
        gate = {
          decision: "block",
          actor: "code",
          code_rule: "offer_graph_not_configured",
          graph_rule: null,
          graph_verdict: null,
          reason:
            "the offer passes the money rules, but no graph runner is configured to judge whether it answers the fact, so it is not paid on code alone",
        };
      }

      if (guardRecord) gate = { ...gate, guard: guardRecord };

      // The graph takes seconds, and the Passport will ask the merchant for its
      // price again. Read the offer once more now, and approve only the terms
      // that are still the ones that were judged. This narrows the gap before
      // the payment. It cannot close it.
      if (gate.decision === "allow" && probe.terms) {
        const decided = await this.approve({
          entry, method, expectations, reader, payer, session,
          judged: probe.terms, gate, fact: factToCover,
        });
        if (decided.ok) {
          approval = decided.approval;
          offer = decided.terms;
        } else {
          gate = { ...gate, decision: "block", actor: "code", code_rule: decided.rule, reason: decided.reason };
        }
      }

      if (gate.decision === "block" || !approval) {
        const priceUsd = offer?.amount_usd ?? entry.price_usd;
        const message = gate.reason;
        await this.options.log.append(
          {
            kind: "refusal",
            service: `${entry.service} ${entry.path}`,
            url: entry.url,
            price_usd: priceUsd,
            asset: offer?.asset_symbol ?? chainSymbol,
            chain: offer?.network ?? chainNetwork,
            error_code: "capsule_block",
            message,
            reason: decision.reason,
            fact: factToCover,
            offer,
            gate,
            delivery: null,
            graphs: stepGraphs,
            halted: false,
          },
          {
            id: session.session_id,
            max_amount_per_tx: session.max_amount_per_tx,
            max_total_amount: session.max_total_amount,
          },
        );
        refusals.push({
          endpoint: `${entry.service} ${entry.path} ($${priceUsd})`,
          error_code: "capsule_block",
          message,
        });
        steps.push(
          blockedStep(
            steps.length + 1,
            entry,
            priceUsd,
            factToCover,
            decision.reason,
            offer,
            gate,
            stepGraphs,
          ),
        );
        if (factToCover) attempted.add(factToCover);
        if (pinned) break;
        continue;
      }

      const result = await this.kpass.pay(approval);

      if (result.ok) {
        bought.add(entry.id);
        // First the money, then the goods: what was paid is compared with what
        // was approved before anything reads the body.
        const settlement = await this.settle(approval, result, reader, baseline);
        const envelope = readDelivery(result);
        const envelopeCheck = checkEnvelope(envelope);
        let delivery: DeliveryRecord | null = null;
        // A payment that is not known to match its approval stops the run, even
        // if the merchant answered perfectly.
        let halted = settlement.status !== "matched";
        let deliverable: unknown = envelope.body;

        if (!envelopeCheck.ok) {
          delivery = {
            verdict: "not_delivered",
            rule: envelopeCheck.rule ?? "delivery_not_delivered",
            covered: [],
            missing: factToCover ? [factToCover] : [],
            reason: envelopeCheck.reason,
          };
          halted = true;
        } else {
          const screened = screenEvidenceText(
            summarise(envelope.body, 4000),
            `${entry.service} ${entry.path}`,
          );
          if (screened.hits.length) {
            this.shieldExclusions.push({
              endpoint: `${entry.service} ${entry.path}`,
              hits: screened.hits,
            });
            deliverable = screened.text;
            delivery = quarantinedDelivery(
              `the merchant payload was quarantined before the model saw it (${[
                ...new Set(screened.hits.map((hit) => hit.kind)),
              ].join(", ")})`,
              factToCover ? [factToCover] : [],
            );
            halted = true;
          } else if (graphs && factRecord && offer) {
            // G3 — the delivery shard. The payment already happened; this
            // decides whether the body kept the promise.
            const deliveryStage = await graphs.delivery({
              fact: factRecord,
              offer,
              delivery: envelope,
            });
            stepGraphs.push(deliveryStage.trace);
            if (!deliveryStage.ok || !deliveryStage.value) {
              delivery = {
                verdict: "not_delivered",
                rule: graphFailureRule(deliveryStage, "delivery"),
                covered: [],
                missing: factToCover ? [factToCover] : [],
                reason:
                  deliveryStage.trace.error ??
                  "the delivery graph did not return a usable verdict, so the run halts",
              };
              halted = true;
            } else {
              const value = deliveryStage.value;
              delivery = {
                verdict: value.verdict,
                rule: deliveryRule(value.verdict, value.missing, null),
                covered: value.covered,
                missing: value.missing,
                // A graph that says "delivered" can still write a reason about a
                // missing field (its prompt ends by naming one). The receipt
                // states what was delivered instead, from the graph's own list.
                reason:
                  value.verdict === "delivered" && value.missing.length === 0
                    ? `the body delivered: ${value.covered.join("; ") || "the promised fields"}`
                    : value.reason,
              };
              const stop = haltDecision(value.verdict, posture, null, value.missing);
              if (stop.halt) {
                halted = true;
                delivery.reason = stop.reason;
              }
            }
          }
        }

        if (delivery) {
          const quarantined = delivery.rule === "delivery_payload_quarantined";
          const serialised =
            typeof envelope.body === "string"
              ? envelope.body
              : JSON.stringify(envelope.body ?? null);
          delivery = {
            ...delivery,
            body_sha256: createHash("sha256").update(serialised).digest("hex"),
            body_excerpt: quarantined ? null : serialised.slice(0, 600),
          };
        }

        // What left the wallet, when the chain says; what was approved otherwise.
        const priceUsd =
          settlement.observed && settlement.observed.asset.toLowerCase() === chain.assetAddress.toLowerCase()
            ? fromBaseUnits(settlement.observed.amount_atomic, chain.assetDecimals)
            : approval.terms.amount_usd;
        const purchase: Decision = {
          kind: "purchase",
          service: `${entry.service} ${entry.path}`,
          url: entry.url,
          price_usd: priceUsd,
          asset: offer?.asset_symbol ?? chainSymbol,
          chain: offer?.network ?? chainNetwork,
          tx_hash: settlement.tx_hash,
          reason: decision.reason,
          fact: factToCover,
          offer,
          gate,
          delivery,
          graphs: stepGraphs,
          halted,
          http_status: envelope.http_status,
          approval,
          settlement,
        };
        const purchaseRecord = await this.options.log.append(purchase, {
          id: session.session_id,
          max_amount_per_tx: session.max_amount_per_tx,
          max_total_amount: session.max_total_amount,
        });
        steps.push(
          toStep(steps.length + 1, { ...entry, price_usd: priceUsd }, result, factToCover, decision.reason, {
            offer,
            gate,
            delivery,
            graphs: stepGraphs,
            halted,
            approval,
            settlement,
          }),
        );

        // Nothing is covered by a step that stopped the run.
        if (!halted && delivery) {
          evidence.push({
            id: entry.id,
            label: `${entry.service} ${entry.path}`,
            data: deliverable,
          });
          if (factToCover) {
            attempted.add(factToCover);
            // A partial delivery under the standard posture is kept as evidence
            // without claiming the fact.
            if (delivery.verdict === "delivered") covered.add(factToCover);
          }
        }

        if (halted && delivery && delivery.rule !== "delivery_payload_quarantined") {
          // The answer stage must be able to say what happened to the body. It
          // is withheld, not missing: a halted body is not evidence for the
          // fact, and the answer should not claim the merchant sent nothing.
          evidence.push({
            id: entry.id,
            label: `${entry.service} ${entry.path}`,
            data: {
              withheld_after_halt: true,
              verdict: delivery.verdict,
              missing: delivery.missing,
              body_sha256: delivery.body_sha256 ?? null,
              note:
                settlement.status === "matched"
                  ? "The paid body was withheld from the answer because the delivery check failed. The merchant did answer."
                  : `The paid body was withheld from the answer because the payment is not known to match its approval: ${settlement.reason}`,
            },
          });
        }

        if (halted) {
          // The halt is its own record, linked to the purchase it stops after.
          const wrongPayment = settlement.status !== "matched";
          const rule = wrongPayment ? `settlement_${settlement.status}` : (delivery?.rule ?? "delivery_not_delivered");
          const reason = wrongPayment ? settlement.reason : (delivery?.reason ?? "the delivery could not be judged");
          await this.options.log.append(
            {
              kind: "halt",
              paid_seq: purchaseRecord.seq,
              tx_hash: settlement.tx_hash,
              rule,
              reason,
              delivery,
              graphs: stepGraphs,
            },
            {
              id: session.session_id,
              max_amount_per_tx: session.max_amount_per_tx,
              max_total_amount: session.max_total_amount,
            },
          );
          refusals.push({
            endpoint: `${entry.service} ${entry.path} ($${priceUsd})`,
            error_code: "capsule_halt",
            message: `Capsule halted after paying: ${reason}`,
          });
        }

        session = mergeSession(session, result, Number(priceUsd));
        if (pinned || halted) break;
        continue;
      }

      if (isCapRefusal(result)) {
        if (factToCover) attempted.add(factToCover);
        const priceUsd = offer?.amount_usd ?? entry.price_usd;
        const refusal: Decision = {
          kind: "refusal",
          service: `${entry.service} ${entry.path}`,
          url: entry.url,
          price_usd: priceUsd,
          asset: offer?.asset_symbol ?? chainSymbol,
          chain: offer?.network ?? chainNetwork,
          error_code: result.error_code ?? "unknown",
          message:
            result.error ?? result.hint ?? "the spending session refused this purchase",
          reason: decision.reason,
          fact: factToCover,
          offer,
          gate,
          delivery: null,
          graphs: stepGraphs,
          halted: false,
        };
        await this.options.log.append(refusal, {
          id: session.session_id,
          max_amount_per_tx: session.max_amount_per_tx,
          max_total_amount: session.max_total_amount,
        });
        refusals.push({
          endpoint: `${entry.service} ${entry.path} ($${priceUsd})`,
          error_code: result.error_code ?? "unknown",
          message: result.error ?? result.hint ?? "the spending session refused this purchase",
        });
        session = mergeSession(session, result);
        if (pinned) break;
        continue;
      }

      const message = result.error ?? result.hint ?? "unknown failure";
      if (!nothingWasSent(result)) {
        // The Passport did not say that nothing was sent. Money may have moved,
        // so this is a halt, not a refusal, and the purchase stays open: the
        // next run will not pay for it again until somebody has looked.
        const reason =
          `the payment for ${entry.service} ${entry.path} may have been made: the Passport answered ` +
          `${result.error_code ?? `exit_${result.exit_code}`}${message ? ` (${message.slice(0, 200)})` : ""}. ` +
          "Check `kpass activity` before buying it again";
        await this.options.log.append(
          {
            kind: "halt",
            paid_seq: null,
            tx_hash: transactionOf(result.raw),
            rule: "payment_outcome_unknown",
            reason,
            delivery: null,
            graphs: stepGraphs,
          },
          {
            id: session.session_id,
            max_amount_per_tx: session.max_amount_per_tx,
            max_total_amount: session.max_total_amount,
          },
        );
        refusals.push({
          endpoint: `${entry.service} ${entry.path}`,
          error_code: "payment_outcome_unknown",
          message: reason,
        });
        break;
      }
      refusals.push({
        endpoint: `${entry.service} ${entry.path}`,
        error_code: result.error_code ?? `exit_${result.exit_code}`,
        message,
      });
      // A payment the layer refused is not a Capsule decision, but it is why
      // the run stopped. Put it in the signed log so the receipt can say so.
      await this.options.log.append({
        kind: "note",
        message: (
          `the payment layer refused ${entry.service} ${entry.path} before settlement` +
          ` (${result.error_code ?? `exit_${result.exit_code}`}): ${message}`
        ).slice(0, 400),
      });
      break;
    }

    if (this.shieldExclusions.length) {
      const message = `the evidence shield quarantined ${this.shieldExclusions.length} merchant payload${
        this.shieldExclusions.length === 1 ? "" : "s"
      } from the model context: ${this.shieldExclusions.map((entry) => entry.endpoint).join(", ")}`;
      await this.options.log.append({ kind: "note", message: message.slice(0, 400) });
      console.error(`warning: ${message}`);
    }
    // Each record was written with its transaction already in it, so the log is
    // only ever appended to. Nothing here rewrites what an earlier run recorded.
    const records = await this.options.log.read();

    // The receipts are the artifact. If the reasoning layer fails at the last
    // step, the run is still recorded and the gap is stated plainly.
    // Quarantined payloads travel with the refusals, so the answer names
    // them as things it could not use rather than silently dropping them.
    const answerRefusals = [
      ...refusals,
      ...this.shieldExclusions.map((entry) => ({
        endpoint: entry.endpoint,
        error_code: "evidence_quarantined",
        message: `the merchant payload was quarantined before it reached the model (${[...new Set(entry.hits.map((hit) => hit.kind))].join(", ")})`,
      })),
    ];
    let final: { text: string };
    try {
      final = await this.serv.answer({
        task: this.options.task,
        requiredFacts: this.options.requiredFacts,
        evidence: evidence.map((item) => ({ endpoint: item.label, data: summarise(item.data, 1200) })),
        refusals: answerRefusals,
        session: {
          max_amount_per_tx: session.max_amount_per_tx,
          max_total_amount: session.max_total_amount,
          spent_total: session.spent_total,
        },
      });
    } catch (error) {
      final = {
        text:
          "The reasoning layer did not answer for this run, so no written answer is recorded. " +
          "The purchases and refusals above are complete and checkable; what the agent " +
          "concluded from them is missing.",
      };
      console.error(`warning: the final answer failed: ${String(error)}`);
    }

    const coveredFacts = this.options.requiredFacts.filter((fact) => covered.has(fact));
    return {
      steps,
      evidence,
      refusals,
      answer: final.text,
      servCalls: this.serv.calls,
      session,
      coveredFacts,
      missingFacts: this.options.requiredFacts.filter((fact) => !covered.has(fact)),
      records,
    };
  }

  /** The intent shard's record for a fact, or the caller's own words. */
  private intentFact(fact: string): IntentFact {
    return (
      this.intentFacts.find((candidate) => candidate.fact === fact) ?? {
        id: "f?",
        fact,
        acceptable_evidence: [fact],
        risk: "medium",
        query_hint: "",
      }
    );
  }

  /** What the money gate is allowed to check against this session. */
  private offerExpectations(
    session: {
      max_amount_per_tx: string | null;
      max_total_amount: string | null;
      spent_total: string | null;
    },
    chain: SettlementChain,
  ): OfferExpectations {
    return {
      chain,
      maxAmountPerTx: session.max_amount_per_tx,
      maxTotalAmount: session.max_total_amount,
      spentTotal: session.spent_total,
      pinnedPayTo: this.options.pinnedPayTo ?? null,
      pinnedHost: this.options.pinnedHost ?? null,
    };
  }

  /** The last look before the money: the same offer, a chain that can be read, and an approval. */
  private async approve(input: {
    entry: { url: string };
    method: string;
    expectations: OfferExpectations;
    reader: SettlementReader;
    payer: string | null;
    session: { session_id: string | null };
    judged: OfferTerms;
    gate: GateRecord;
    fact: string | null;
  }): Promise<
    { ok: true; approval: PaymentApproval; terms: OfferTerms } | { ok: false; rule: string; reason: string }
  > {
    const { judged } = input;
    // The session was read when the run began. It may have ended since, or been
    // spent by something else, and this is the last moment to notice.
    const session = await this.kpass.currentSession().catch(() => null);
    if (input.session.session_id && session?.session_id !== input.session.session_id) {
      return {
        ok: false,
        rule: "session_changed",
        reason: `the session this purchase was judged against (${input.session.session_id}) is no longer the active one`,
      };
    }
    const expectations: OfferExpectations = {
      ...input.expectations,
      maxAmountPerTx: session?.max_amount_per_tx ?? null,
      maxTotalAmount: session?.max_total_amount ?? null,
      spentTotal: session?.spent_total ?? null,
    };
    try {
      const chainId = await input.reader.chainId();
      if (chainId !== expectations.chain.chainId) {
        return {
          ok: false,
          rule: "verification_unavailable",
          reason: `the node that would confirm the payment is on chain ${chainId}, not ${expectations.chain.chainId}`,
        };
      }
    } catch (error) {
      return {
        ok: false,
        rule: "verification_unavailable",
        reason: `the payment could not be checked afterwards, so it is not made: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const again = await probeOffer(input.entry.url, expectations, fetch, undefined, input.method);
    if (!again.ok || !again.terms) {
      return { ok: false, rule: again.rule ?? "offer_unreadable", reason: `the second read before paying failed: ${again.reason}` };
    }
    const changed = offerChanged(judged, again.terms);
    if (changed) {
      return { ok: false, rule: "offer_changed", reason: `the offer changed after it was judged: ${changed}` };
    }
    const issued = issueApproval({
      terms: again.terms,
      method: input.method,
      fact: input.fact,
      gate: input.gate,
      payer: input.payer,
      session: session ?? { session_id: null, spent_total: null },
      expectations,
    });
    return issued.ok ? { ...issued, terms: again.terms } : issued;
  }

  /** Reads the payment back and compares it with the approval it was made under. */
  private async settle(
    approval: PaymentApproval,
    result: Extract<KpassResult, { ok: true }>,
    reader: SettlementReader,
    baseline: Set<string> | null,
  ): Promise<SettlementRecord> {
    let txHash = transactionOf(result.raw);
    if (!txHash) {
      // Older CLIs keep the reference in the activity log only. Match by URL and
      // not by price: a different price is exactly what must not be missed.
      const payments = await this.kpass.payments().catch(() => []);
      txHash = baseline
        ? findSettlement(approval.terms.url, null, paymentsOfThisRun(payments, baseline), new Set(), 0)
        : null;
    }
    const settlement = await verifySettlement({
      approval,
      txHash,
      reader,
      doubt:
        txHash && (baseline?.has(txHash) || this.kpass.alreadyCounted(txHash, approval))
          ? "the transaction the Passport named was already there for an earlier payment"
          : null,
      paidFromSession: result.session_id,
      ...(this.options.settlementWait ?? {}),
    });
    this.kpass.recordSettlement(approval, settlement);
    return settlement;
  }

  private async decide(
    factToCover: string | null,
    missing: string[],
    bought: Set<string>,
    refusals: Array<{ endpoint: string; error_code: string; message: string }>,
    evidence: Array<{ id: string; label: string; data: unknown }>,
    session: {
      max_amount_per_tx: string | null;
      max_total_amount: string | null;
      spent_total: string | null;
    },
  ): Promise<ModelDecision> {
    const model = process.env.SERV_MODEL ?? "gpt-5.4-mini";
    // The code decides which endpoints could answer the fact being worked on.
    const shortlist = factToCover
      ? relevantTo(this.menu ?? ({ endpoints: [] } as unknown as Menu), factToCover)
      : [];
    const spent = Number(session.spent_total ?? 0);
    const budget = Number(session.max_total_amount ?? this.options.budgetUsd);
    const remaining = Math.max(0, budget - spent);
    const body = {
      model,
      // The decision is a small JSON object. Leaving max_tokens to the gateway
      // lets it compute a value larger than the model's own completion cap.
      max_completion_tokens: 600,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: JSON.stringify({
            task: this.options.task,
            fact_to_cover: factToCover,
            facts_still_missing: missing,
            budget_remaining_usd: `$${remaining.toFixed(6)}`,
            budget_total_usd: `$${budget.toFixed(6)}`,
            already_bought: [...bought],
            refusals,
            evidence_held: evidence.map((item) => ({
              endpoint: item.label,
              data: summarise(item.data),
            })),
            // The code decides which endpoints could answer the fact being
            // worked on, from the catalog's own metadata. It does not decide
            // what the agent may afford: that is the Passport's, and the limit
            // must not live in the code that wants to spend it.
            menu: shortlist.map(
              (entry) => ({
                id: entry.id,
                service: entry.service,
                method: entry.method,
                path: entry.path,
                price_usd: `$${entry.price_usd}`,
                summary: entry.summary,
              }),
            ),
          }),
        },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "purchase_decision",
          strict: true,
          schema: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["buy", "answer"] },
              id: { type: ["string", "null"] },
              reason: { type: "string" },
            },
            required: ["action", "id", "reason"],
            additionalProperties: false,
          },
        },
      },
    };
    const decisionStart = Date.now();
    const response = await fetch(
      `${process.env.SERV_BASE_URL ?? "https://inference-api.openserv.ai/v1"}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${process.env.SERV_API_KEY ?? ""}`,
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      throw new Error(`SERV HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: Record<string, number>;
    };
    this.serv.calls.push({
      at: new Date().toISOString(),
      model,
      purpose: `decision ${this.serv.calls.length + 1}`,
      latency_ms: Date.now() - decisionStart,
      usage: payload.usage ?? null,
      serv_features: null,
      error: null,
    });
    const content = payload.choices?.[0]?.message?.content ?? "{}";
    if (process.env.DEMO_TRACE) {
      console.log(
        `    [serv] fact=${factToCover ?? "-"} shortlist=${shortlist.length} raw=${content.slice(0, 160)}`,
      );
    }
    // The same parser the tests cover, so a fenced reply cannot abort a run.
    const parsed = parseChoice(content) as unknown as Partial<ModelDecision>;
    if (parsed.action !== "buy" && parsed.action !== "answer") {
      throw new Error(`SERV returned an unknown action: ${String(parsed.action)}`);
    }
    return {
      action: parsed.action,
      id: typeof parsed.id === "string" ? parsed.id : null,
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
    };
  }
}

/**
 * The caller's facts stay the promise; the intent shard supplies the
 * acceptance criteria, risk and query hint. A graph that rewords a fact does
 * not get to change what the receipt is accountable for.
 */
export function mergeIntentFacts(
  required: string[],
  graphFacts: IntentFact[],
): IntentFact[] {
  return required.map((fact, index) => {
    const found = graphFacts[index];
    return {
      id: found?.id ?? `f${index + 1}`,
      fact,
      acceptable_evidence:
        found && found.acceptable_evidence.length > 0
          ? found.acceptable_evidence
          : [fact],
      risk: found?.risk ?? "medium",
      query_hint: found?.query_hint ?? "",
    };
  });
}

/** A graph that failed to produce a usable verdict fails closed. */
function graphFailureRule<T>(
  result: StageResult<T>,
  _stage: "offer" | "delivery" | "intent",
): string {
  const error = result.trace.error ?? "";
  if (
    /output|JSON|schema|contract|verdict|array|reason|confidence/i.test(error)
  ) {
    return "graph_invalid_output";
  }
  return "graph_unavailable";
}

/** A refusal Capsule decided before signing; no Kpass call happened. */
function blockedStep(
  n: number,
  entry: { service: string; path: string; url: string },
  priceUsd: string,
  fact: string | null,
  reason: string,
  offer: OfferTerms | null,
  gate: GateRecord | null,
  graphs: GraphTrace[],
): ReceiptStep {
  return {
    n,
    url: entry.url,
    endpoint: `${entry.service} ${entry.path}`,
    price_usd: priceUsd,
    outcome: "refused",
    http_status: null,
    error_code: "capsule_block",
    error_message: gate?.reason ?? null,
    tx_hash: null,
    session_id: null,
    spent_total_after: null,
    paid_at: null,
    fact,
    reason,
    offer,
    gate,
    delivery: null,
    graphs,
    halted: false,
  };
}

/** A bounded view of a merchant payload, for the model to read. */
export function summarise(data: unknown, limit = 700): string {
  if (data === null || data === undefined) return "";
  if (typeof data === "string") return data.slice(0, limit);
  let text: string;
  try {
    text = JSON.stringify(data);
  } catch {
    return String(data).slice(0, limit);
  }
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * One activity entry per purchase, matched by URL *and* exact amount.
 *
 * `used` carries the claims of one pass only; matched entries are consumed
 * so two steps can never claim the same payment. Ambiguous matches (two
 * entries that agree on URL and amount) are refused rather than guessed —
 * the tx hash stays null and the run says so.
 */
/**
 * The payments that belong to this run.
 *
 * The activity log is the account's, not the run's, so a URL bought twice has
 * two matching entries and the matcher below, which refuses to guess, would
 * match neither. The transactions that existed before the run started are
 * known, so the run's own payments are the ones that were not. When the
 * baseline could not be read there is no scoping, and the strict uniqueness
 * rule alone applies, which fails closed.
 */
export function paymentsOfThisRun<T extends { txHash: string }>(
  payments: T[],
  baseline: Set<string> | null,
): T[] {
  return baseline ? payments.filter((payment) => !baseline.has(payment.txHash)) : payments;
}

export function findSettlement(
  url: string,
  /** Null matches any price, for a caller that compares the amount itself. */
  priceUsd: string | null,
  payments: Array<{ url: string; txHash: string; amountRaw: string }>,
  used: Set<string>,
  decimals: number,
): string | null {
  if (priceUsd === null) {
    const matches = payments.filter((payment) => payment.url === url && !used.has(payment.txHash));
    if (matches.length !== 1) return null;
    used.add(matches[0]!.txHash);
    return matches[0]!.txHash;
  }
  let expected: string;
  try {
    expected = toBaseUnits(priceUsd.replace(/^\$/, ""), decimals);
  } catch {
    return null;
  }
  const dollarAlias = priceUsd.replace(/^\$/, "");
  const dollarAliasCompact = dollarAlias.replace(/\.?0+$/, "");
  const matches = payments.filter(
    (payment) =>
      payment.url === url &&
      !used.has(payment.txHash) &&
      (payment.amountRaw === expected ||
        payment.amountRaw === dollarAlias ||
        payment.amountRaw === dollarAliasCompact),
  );
  if (matches.length !== 1) return null;
  used.add(matches[0]!.txHash);
  return matches[0]!.txHash;
}

export function mergeSession<
  S extends {
    session_id: string | null;
    max_amount_per_tx: string | null;
    max_total_amount: string | null;
    spent_total: string | null;
    kind?: "session" | "allowance";
  },
>(session: S, result: KpassResult, paidUsd = 0): S {
  if (session.kind === "allowance") {
    // The allowance renews, and the reply's `usage.spent_total` is its
    // lifetime total, which has nothing to do with this week's cap. Keep the
    // caps the gate was given and account this period's spend ourselves: what
    // was spent before, plus what this call paid.
    const before = Number(session.spent_total ?? 0);
    const paid = result.ok && Number.isFinite(paidUsd) ? paidUsd : 0;
    return {
      ...session,
      session_id: result.ok ? result.session_id ?? session.session_id : session.session_id,
      spent_total: (before + paid).toFixed(6),
    };
  }
  return {
    ...session,
    session_id: result.ok ? result.session_id ?? session.session_id : session.session_id,
    max_amount_per_tx:
      result.delegation?.payment_policy?.max_amount_per_tx ?? session.max_amount_per_tx,
    max_total_amount:
      result.delegation?.payment_policy?.max_total_amount ?? session.max_total_amount,
    // A reply that does not say what has been spent does not mean nothing was.
    spent_total:
      result.usage?.spent_total ??
      (result.ok ? (Number(session.spent_total ?? 0) + paidUsd).toFixed(6) : session.spent_total),
  };
}

interface StepLifecycle {
  offer: OfferTerms | null;
  gate: GateRecord | null;
  delivery: DeliveryRecord | null;
  graphs: GraphTrace[];
  halted: boolean;
  approval: PaymentApproval;
  settlement: SettlementRecord;
}

function toStep(
  n: number,
  entry: { service: string; path: string; url: string; price_usd: string },
  result: KpassResult,
  fact: string | null = null,
  reason: string | null = null,
  lifecycle?: StepLifecycle,
): ReceiptStep {
  const label = `${entry.service} ${entry.path}`;
  const extra = {
    offer: lifecycle?.offer ?? null,
    gate: lifecycle?.gate ?? null,
    delivery: lifecycle?.delivery ?? null,
    graphs: lifecycle?.graphs ?? [],
    halted: lifecycle?.halted ?? false,
    ...(lifecycle ? { approval: lifecycle.approval, settlement: lifecycle.settlement } : {}),
  };
  if (result.ok) {
    return {
      n,
      url: entry.url,
      endpoint: label,
      price_usd: entry.price_usd,
      outcome: "paid",
      http_status: result.x402?.status_code ?? null,
      error_code: null,
      error_message: null,
      tx_hash: lifecycle?.settlement.tx_hash ?? null,
      session_id: result.session_id ?? null,
      spent_total_after: result.usage?.spent_total ?? null,
      paid_at: new Date().toISOString(),
      fact,
      reason,
      ...extra,
    };
  }
  return {
    n,
    url: entry.url,
    endpoint: label,
    price_usd: entry.price_usd,
    outcome: "refused",
    http_status: null,
    error_code: result.error_code,
    error_message: result.error ?? result.hint ?? null,
    tx_hash: null,
    session_id: null,
    spent_total_after: result.usage?.spent_total ?? null,
    paid_at: null,
    fact,
    reason,
    ...extra,
  };
}
