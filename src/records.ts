/**
 * The record builder.
 *
 * One place turns a decision log into a receipts document. The demo run and the
 * rebuild both call it, so the artifact cannot drift between the two paths.
 */
import { HASH_ALGORITHM, isAttempt, split, substitutions, type LogRecord } from "./log.js";
import { computeCounterfactual } from "./counterfactual.js";
import { fromBaseUnits, toBaseUnits } from "./units.js";
import type { SettlementChain } from "./chains.js";
import type { Menu } from "./menu.js";
import type { Receipts, ReceiptStep } from "./proof.js";

/**
 * The trail a run that predates the transport log carries.
 *
 * The model is known — it is the one the reasoning layer is configured with —
 * but the calls were not recorded and the answer was not kept. Saying so is
 * better than inventing an empty audit trail that looks like a failure.
 */
const EMPTY_SERV_TRAIL: Receipts["serv"] = {
  model: null,
  calls: [],
  answer: null,
  note:
    "This run was recorded before the transport log was captured. The model's own reasoning for each attempt is in the signed decision log, on every step of the record.",
};

export interface BuildReceiptsInput {
  records: LogRecord[];
  /** The session that produced the log. */
  session: {
    id: string | null;
    max_amount_per_tx: string | null;
    max_total_amount: string | null;
  };
  /** The facts the answer had to cover. */
  facts: string[];
  menu: Menu;
  chain: SettlementChain;
  agent: { id: string | null; address: string | null };
  payer: string | null;
  seller: { name: string; pay_to: string };
  attestation?: Receipts["attestation"];
  publishedKey?: Receipts["published_key"];
  /** The reasoning trail, when the run captured one. */
  serv?: Receipts["serv"];
  task: string;
  claim: string;
  generatedAt?: string;
}

export function buildReceipts(input: BuildReceiptsInput): Receipts {
  const { records } = input;
  const { purchases, refusals } = split(records);
  // Only a purchase or a refusal is a step. Intent and halt records carry the
  // decision and the cut-off, and are surfaced in `lifecycle` instead of
  // pretending to be attempts.
  const actionable = records.filter(isAttempt);

  // The running total. A refused purchase does not move it, which is the whole
  // point of the column.
  let running = 0n;
  const steps: ReceiptStep[] = actionable.map((record, index) => {
    const decision = record.decision;
    if (decision.kind !== "purchase" && decision.kind !== "refusal") {
      // Unreachable — `actionable` is purchase/refusal — kept as the type guard.
      throw new Error(`record ${index} is not an attempt, which a step cannot be`);
    }
    if (decision.kind === "purchase") {
      running += BigInt(toBaseUnits(decision.price_usd, input.chain.assetDecimals));
    }
    return {
      n: index,
      url: decision.url,
      endpoint: decision.service,
      price_usd: decision.price_usd,
      outcome: decision.kind === "purchase" ? "paid" : "refused",
      http_status:
        decision.kind === "purchase" ? (decision.http_status ?? 200) : null,
      error_code: decision.kind === "refusal" ? decision.error_code : null,
      error_message: decision.kind === "refusal" ? decision.message : null,
      tx_hash: decision.kind === "purchase" ? decision.tx_hash : null,
      session_id: record.session?.id ?? input.session.id,
      spent_total_after: fromBaseUnits(running, input.chain.assetDecimals),
      paid_at: decision.kind === "purchase" ? record.at : null,
      // The model's own account of the attempt, taken from the signed log.
      fact: decision.fact ?? null,
      reason: decision.reason ?? null,
      offer: decision.offer ?? null,
      gate: decision.gate ?? null,
      delivery: decision.delivery ?? null,
      graphs: decision.graphs ?? [],
      halted: decision.halted ?? false,
      ...(decision.kind === "purchase" && decision.approval
        ? { approval: decision.approval, settlement: decision.settlement ?? null }
        : {}),
    };
  });

  const intentRecord = records.find((record) => record.decision.kind === "intent");
  const intent =
    intentRecord && intentRecord.decision.kind === "intent"
      ? {
          facts: intentRecord.decision.facts,
          posture: intentRecord.decision.posture,
          notes: intentRecord.decision.notes,
          graphs: intentRecord.decision.graphs,
        }
      : null;
  const halts = records
    .filter((record) => record.decision.kind === "halt")
    .map((record) => {
      const decision = record.decision;
      if (decision.kind !== "halt") throw new Error("unreachable");
      return {
        seq: record.seq,
        paid_seq: decision.paid_seq,
        tx_hash: decision.tx_hash,
        rule: decision.rule,
        reason: decision.reason,
        delivery: decision.delivery,
        graphs: decision.graphs,
      };
    });

  const counterfactual = computeCounterfactual({
    records,
    facts: input.facts,
    menu: input.menu,
    budgetUsd: Number(input.session.max_total_amount ?? 0),
  });

  return {
    generated_at: input.generatedAt ?? records[records.length - 1]?.at ?? new Date().toISOString(),
    task: input.task,
    claim: input.claim,
    session: {
      session_id: input.session.id,
      task_summary: null,
      max_amount_per_tx: input.session.max_amount_per_tx,
      max_total_amount: input.session.max_total_amount,
      assets: null,
    },
    agent: {
      agent_id: input.agent.id,
      address: input.agent.address,
    },
    payer_address: input.payer,
    chain: {
      network: input.chain.network,
      chain_id: input.chain.chainId,
      asset: input.chain.assetAddress,
      symbol: input.chain.assetSymbol,
      explorer: input.chain.explorerUrl,
    },
    seller: input.seller,
    log: {
      algorithm: HASH_ALGORITHM,
      path: "docs/decision-log.jsonl",
      records: records.length,
      head: records[records.length - 1]?.hash ?? null,
      verified: true,
    },
    attestation: input.attestation ?? null,
    published_key: input.publishedKey ?? null,
    serv: input.serv ?? EMPTY_SERV_TRAIL,
    counterfactual,
    substitutions: substitutions(records),
    steps,
    lifecycle: { intent, halts },
    totals: {
      payments: purchases.length,
      refusals: refusals.length,
      spent_usd: fromBaseUnits(running, input.chain.assetDecimals),
      session_budget_usd: input.session.max_total_amount ?? "0",
    },
  };
}
