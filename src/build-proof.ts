/**
 * The proof payload, built for every surface that needs it: the HTTP routes,
 * and the MCP verifier. No side effects at import: building a proof is a call,
 * not a consequence of importing.
 */
import {
  chainFor,
  expectedBaseUnits,
  readerFor,
  verifyStep,
  type Receipts,
} from "./proof.js";
import { verifyAttestation, type Attestation } from "./attest.js";
import { verifyLogChain, type PublishedRecord } from "./verify-log.js";

type Check = Awaited<ReturnType<typeof verifyStep>>;

/** What one part of a proof came to. Only `verified` means it was checked and held. */
export interface PartCheck {
  result: "verified" | "failed" | "unavailable" | "not_applicable";
  detail: string;
}

/**
 * The whole answer.
 *
 * - `verified`     every check was made, now, and held
 * - `failed`       at least one check contradicts the record
 * - `unverified`   nothing contradicts it, but something could not be checked
 * - `no_payments`  there is no payment to confirm, and the rest held
 */
export type ProofStatus = "verified" | "failed" | "unverified" | "no_payments";

/**
 * Checks every paid step of a record against the chain.
 *
 * One head read for the whole record, and one read per transaction, in
 * parallel. A transaction that cannot be read is "unavailable", which is not
 * the same as "did not match".
 */
export async function checkRecord(
  receipts: Receipts,
): Promise<{
  checks: Check[];
  allVerified: boolean;
}> {
  const chain = chainFor(receipts.chain.network);
  const reader = readerFor(chain);
  const paid = receipts.steps.filter((step) => step.outcome === "paid");
  // The head does not depend on the receipts, so it is asked for first and
  // read while the receipts are on the way.
  if (paid.length) reader.prewarm();
  const checks = await Promise.all(
    paid.map(async (step) => {
      const amount = expectedBaseUnits(step.price_usd, chain);
      const check = await verifyStep(
        step,
        chain,
        amount,
        receipts.payer_address,
        reader,
        step.approval?.terms.pay_to ?? step.offer?.pay_to ?? null,
      );
      // `verifyStep` reads a missing payer or price as "any", which is right for
      // a stranger's log and wrong for a claim that this record is verified.
      if (check.outcome === "confirmed" && (receipts.payer_address === null || amount === null)) {
        return {
          ...check,
          outcome: "unavailable" as const,
          note: `the record does not state ${amount === null ? "a readable price" : "the paying wallet"}, so this transfer cannot be tied to it`,
        };
      }
      // A run that already found the payment different from its approval is not
      // cured by the transfer being real.
      if (step.settlement?.status === "mismatched") {
        return { ...check, outcome: "mismatch" as const, note: step.settlement.reason };
      }
      return check;
    }),
  );
  return {
    checks,
    allVerified:
      checks.length > 0 && checks.every((check) => check.outcome === "confirmed"),
  };
}

function paymentsPart(checks: Check[]): PartCheck {
  if (!checks.length) return { result: "not_applicable", detail: "the record holds no payment" };
  const wrong = checks.filter((check) => check.outcome === "mismatch");
  if (wrong.length) return { result: "failed", detail: wrong.map((check) => check.note).join("; ") };
  const unread = checks.filter((check) => check.outcome !== "confirmed");
  if (unread.length) return { result: "unavailable", detail: unread.map((check) => check.note).join("; ") };
  return { result: "verified", detail: `${checks.length} payment(s) confirmed on chain` };
}

/** Re-hashes the log itself. The receipts' own `verified: true` is a claim, not a check. */
async function logPart(receipts: Receipts, records?: readonly unknown[]): Promise<PartCheck> {
  if (!records?.length) {
    return { result: "unavailable", detail: "the log was not supplied, so its hash chain was not checked" };
  }
  const log = records as PublishedRecord[];
  const chain = await verifyLogChain(log);
  if (!chain.ok) return { result: "failed", detail: chain.detail ?? "the hash chain is broken" };
  const head = log[log.length - 1]?.hash;
  if (head !== receipts.log.head || log.length !== receipts.log.records) {
    return { result: "failed", detail: "the log is intact, but it is not the one these receipts were built from" };
  }
  return { result: "verified", detail: `${log.length} records re-hashed, and the head matches` };
}

/** Whether the published key signed this log, and this version of it. */
async function signaturePart(receipts: Receipts): Promise<PartCheck> {
  const { attestation, published_key: key } = receipts;
  if (!attestation) return { result: "unavailable", detail: "the record carries no signature" };
  if (!key?.address) {
    return { result: "unavailable", detail: "the record carries no published key with an address to check the signature against" };
  }
  if (attestation.head !== receipts.log.head) {
    return { result: "failed", detail: "the signature covers another version of the log, not this one" };
  }
  const checked = await verifyAttestation(attestation as Attestation, [key], {
    records: receipts.log.records,
    chain: receipts.chain.network,
  });
  return {
    result: checked.ok ? "verified" : "failed",
    // The key is the copy kept in the receipts. Whether Kite still publishes it
    // is a separate question, which `npm run verify` asks.
    detail: checked.ok ? "the key recorded for this agent signed this log head" : checked.reason,
  };
}

export function overallStatus(parts: Record<string, PartCheck>): ProofStatus {
  const results = Object.values(parts).map((part) => part.result);
  if (results.includes("failed")) return "failed";
  if (results.includes("unavailable")) return "unverified";
  return parts.payments?.result === "not_applicable" ? "no_payments" : "verified";
}

/**
 * The proof payload for one run, with its payments re-read from the chain.
 *
 * One builder, so the owner's page, the run pages and the API cannot disagree
 * about what a run says.
 */
export async function buildProof(
  receipts: Receipts,
  options: {
    run_id?: string;
    contrast?: Receipts | null;
    /** The decision log the receipts were built from. Without it the log is not checked, and the proof says so. */
    records?: readonly unknown[];
  } = {},
): Promise<Record<string, unknown>> {
  const [{ checks, allVerified }, log, signature] = await Promise.all([
    checkRecord(receipts),
    logPart(receipts, options.records),
    signaturePart(receipts),
  ]);
  const parts = { payments: paymentsPart(checks), log, signature };
  return {
    status: overallStatus(parts),
    checks: parts,
    run_id: options.run_id ?? "recorded",
    // When the run happened. This does not move.
    generated_at: receipts.generated_at,
    // When the chain was read for this answer. This moves every time the
    // answer is made, and it is the honest answer to "how old is this
    // check?" — `generated_at` would say "as old as the run".
    checked_at: new Date().toISOString(),
    task: receipts.task,
    claim: receipts.claim,
    session: receipts.session,
    agent: receipts.agent,
    payer_address: receipts.payer_address,
    chain: receipts.chain,
    seller: receipts.seller,
    log: { ...receipts.log, verified: log.result === "verified" },
    counterfactual: receipts.counterfactual,
    attestation: receipts.attestation,
    published_key: receipts.published_key,
    serv: receipts.serv,
    substitutions: receipts.substitutions,
    contrast: options.contrast ?? null,
    totals: receipts.totals,
    steps: receipts.steps,
    chain_checks: checks,
    all_payments_verified_on_chain: allVerified,
    note:
      "status is the worst of `checks`, which are made when this answer is made: the payments are read from the chain, the log is re-hashed and the signature is recovered. checked_at says when.",
  };
}
