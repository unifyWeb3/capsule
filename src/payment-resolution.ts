/**
 * Closing a payment attempt whose outcome was left open.
 *
 * An open attempt refuses the same purchase until a person has looked. This is
 * how they say what they found. It adds a record beside the attempt; it never
 * edits or deletes the attempt, never talks to the Passport, and never pays.
 *
 *   paid                a transaction, read from the chain and compared with the
 *                       approval. Recorded as paid, or as paid differently.
 *   unpaid              needs two things that agree: a scan of the chain that
 *                       finds no transfer out of the wallet it cannot account
 *                       for, and the Passport's own decision for this payment key.
 *   settlement-unknown  there is no evidence and there will be none. An end, not
 *                       an answer: it says nobody knows, and the same purchase is
 *                       refused from then on. It cannot be changed afterwards.
 *
 * Why the scan alone is not enough for `unpaid`: the Passport can settle on
 * several networks, and one chain cannot show what happened on another.
 *
 * Only `paid` and `unpaid` let the purchase be considered again, because only
 * they are certain. It then starts from the beginning: the old approval was used
 * up when it was presented.
 */
import { createHash } from "node:crypto";
import { idempotencyKeyFor } from "./approval.js";
import type { PaymentLedger } from "./payment-ledger.js";
import { verifySettlement, type SettlementReader, type SettlementRecord } from "./settlement.js";

export type Outcome = "paid" | "unpaid" | "settlement-unknown";
export const OUTCOMES: readonly Outcome[] = ["paid", "unpaid", "settlement-unknown"];

export interface TransferOut {
  tx_hash: string;
  asset: string;
  to: string;
  amount_atomic: string;
}

export interface ResolutionReader extends SettlementReader {
  /** When a block was made, in milliseconds. */
  blockTime(block: number): Promise<number>;
  /** Every ERC-20 transfer out of a wallet between two moments. Throws if it cannot see them all. */
  transfersOut(wallet: string, fromMs: number, toMs: number): Promise<TransferOut[]>;
}

export interface Resolution {
  resolution_of: string;
  classification: "confirmed_paid" | "confirmed_paid_differently" | "confirmed_unpaid" | "settlement_unknown";
  /** Whether evidence outside the operator's word supports the classification. */
  verified: boolean;
  reason: string;
  operator: string;
  resolved_at: string;
  previous_state: string;
  /** SHA-256 of the attempt file, so a later edit of it can be noticed. */
  attempt_sha256: string;
  evidence: {
    settlement?: SettlementRecord;
    chain_scan?: { chain_id: number; from: string; to: string; transfers_out_for_other_attempts: number };
    passport_decision?: { payment_id: string | null; outcome: string; file_sha256: string };
  };
}

export type ResolutionResult =
  | { ok: true; resolution: Resolution }
  | { ok: false; rule: string; reason: string };

/** The CLI gives a payment five and a half minutes, and the comparison a little more. */
const MAY_STILL_RUN_MS = 10 * 60 * 1000;
/** Offers are signed for at most five minutes. An hour leaves no doubt that the window has closed. */
const SCAN_AFTER_MS = 60 * 60 * 1000;
/** Clocks differ. */
const SCAN_BEFORE_MS = 2 * 60 * 1000;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Kite's decision for one payment key, from the JSON `kpass session updates` printed. */
function passportDecision(
  text: string,
  key: string,
): { ok: true; payment_id: string | null; outcome: string } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "the Passport result is not JSON" };
  }
  const body = (parsed ?? {}) as { updates?: unknown; payment_updates?: unknown };
  const rows = [body.updates, body.payment_updates].flatMap((value) => (Array.isArray(value) ? value : []));
  const mine = rows.filter((row) => (row as { key?: unknown } | null)?.key === key) as Array<Record<string, unknown>>;
  if (!mine.length) return { ok: false, reason: "the Passport result says nothing about this payment's key" };
  const other = mine.find((row) => row.outcome !== "not_charged_released");
  if (other) return { ok: false, reason: `the Passport's decision for this payment is "${String(other.outcome)}", not that nothing was charged` };
  const id = mine[0]!.payment_id;
  return { ok: true, payment_id: typeof id === "string" ? id : null, outcome: "not_charged_released" };
}

export async function resolveAttempt(input: {
  ledger: PaymentLedger;
  attemptId: string;
  outcome: string;
  reason: string;
  operator: string;
  reader: (network: string) => ResolutionReader;
  txHash?: string | null;
  /** The text of the file holding the Passport's decision. */
  passportResult?: string | null;
  now?: number;
}): Promise<ResolutionResult> {
  const now = input.now ?? Date.now();
  const refuse = (rule: string, reason: string): ResolutionResult => ({ ok: false, rule, reason });

  if (!OUTCOMES.includes(input.outcome as Outcome)) {
    return refuse("outcome_invalid", `the outcome must be one of ${OUTCOMES.join(", ")}`);
  }
  const reason = input.reason.trim();
  if (!reason) return refuse("reason_missing", "say why the attempt is being closed");
  const operator = input.operator.trim();
  if (!operator) return refuse("operator_missing", "say who is closing the attempt");

  const found = input.ledger.find(input.attemptId);
  if (!found.ok) return found;
  const { approval, state, text } = found.attempt;
  const { terms } = approval;
  const issued = Date.parse(approval.issued_at);
  if (!Number.isFinite(issued)) return refuse("attempt_unreadable", "the attempt does not say when it was made");
  if (now - issued < MAY_STILL_RUN_MS) {
    return refuse("attempt_may_be_running", "the attempt is less than ten minutes old, and may still be running");
  }

  const finish = (
    classification: Resolution["classification"],
    verified: boolean,
    evidence: Resolution["evidence"],
  ): ResolutionResult => {
    const resolution: Resolution = {
      resolution_of: approval.id,
      classification,
      verified,
      reason,
      operator,
      resolved_at: new Date(now).toISOString(),
      previous_state: state,
      attempt_sha256: sha256(text),
      evidence,
    };
    const written = input.ledger.recordResolution(approval, resolution);
    return written.ok ? { ok: true, resolution } : written;
  };

  if (input.outcome === "settlement-unknown") return finish("settlement_unknown", false, {});

  const reader = input.reader(terms.network);

  if (input.outcome === "paid") {
    if (!input.txHash) return refuse("evidence_missing", "give the transaction that paid for it, with --tx");
    const settlement = await verifySettlement({
      approval,
      txHash: input.txHash,
      reader,
      doubt: input.ledger.hasSeen(input.txHash, approval) ? "that transaction is already counted for another attempt" : null,
      attempts: 1,
    });
    if (settlement.status === "unverified") return refuse("evidence_unverified", settlement.reason);
    if (!settlement.observed) {
      return refuse("evidence_unverified", `that transaction is not a payment from ${approval.payer}: ${settlement.reason}`);
    }
    let paidAt: number;
    try {
      paidAt = await reader.blockTime(settlement.observed.block_number);
    } catch (error) {
      return refuse("evidence_unverified", `the time of that transaction could not be read: ${message(error)}`);
    }
    if (paidAt < issued - SCAN_BEFORE_MS || paidAt > issued + SCAN_AFTER_MS) {
      return refuse(
        "evidence_unverified",
        `that transaction was made at ${new Date(paidAt).toISOString()}, which does not fit an attempt made at ${approval.issued_at}`,
      );
    }
    return finish(settlement.status === "matched" ? "confirmed_paid" : "confirmed_paid_differently", true, { settlement });
  }

  // unpaid
  if (!input.passportResult) {
    return refuse(
      "evidence_missing",
      "one chain cannot show that nothing was paid on another. Save the Passport's decision for this payment " +
        "(`kpass session updates --payment-id <id> --output json`) and give the file with --passport-result. " +
        "Without it, the attempt can only be closed as settlement-unknown, and the purchase stays refused",
    );
  }
  const decision = passportDecision(input.passportResult, idempotencyKeyFor(approval));
  if (!decision.ok) return refuse("evidence_unverified", decision.reason);

  const from = issued - SCAN_BEFORE_MS;
  const to = issued + SCAN_AFTER_MS;
  if (now < to) {
    return refuse("evidence_too_early", `a payment could still have been made until ${new Date(to).toISOString()}. Try again after that`);
  }
  let out: TransferOut[];
  try {
    const chainId = await reader.chainId();
    if (chainId !== terms.chain_id) {
      return refuse("evidence_unverified", `the chain that was read is ${chainId}, not the approved ${terms.chain_id}`);
    }
    out = await reader.transfersOut(approval.payer, from, to);
  } catch (error) {
    return refuse("evidence_unverified", `the chain could not be scanned: ${message(error)}`);
  }
  const unexplained = out.filter((transfer) => !input.ledger.hasSeen(transfer.tx_hash, approval));
  if (unexplained.length) {
    return refuse(
      "evidence_contradicts",
      `money left the wallet in that window and no other attempt explains it: ${unexplained
        .slice(0, 3)
        .map((transfer) => transfer.tx_hash)
        .join(", ")}. If one of these is this payment, close it with --outcome paid --tx`,
    );
  }
  return finish("confirmed_unpaid", true, {
    chain_scan: {
      chain_id: terms.chain_id,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      transfers_out_for_other_attempts: out.length,
    },
    passport_decision: {
      payment_id: decision.payment_id,
      outcome: decision.outcome,
      file_sha256: sha256(input.passportResult),
    },
  });
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
