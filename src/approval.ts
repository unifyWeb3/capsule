/**
 * The approval: the only thing that can make Capsule pay.
 *
 * `Kpass.pay` takes one of these and nothing else. It is issued after the money
 * rules, the offer graph and a second read of the offer all agree; it names the
 * exact terms that were judged; it expires; and it can be redeemed once.
 *
 * What this does not do: it does not reach the Passport. `kpass session
 * execute` takes a URL and asks the merchant for its price again, with no way
 * to pass an amount, a payee, an asset or a network. So an approval stops
 * Capsule from paying without one, and `settlement.ts` checks afterwards that
 * the payment matched it. It cannot make the Passport honour the terms.
 *
 * It is also a rule inside one process, not a security boundary between
 * processes: an agent with its own access to `kpass` can pay without Capsule.
 */
import { createHash, randomUUID } from "node:crypto";
import { capInBaseUnits } from "./units.js";
import {
  evaluateOfferCode,
  offerChanged,
  semanticTerms,
  termsFingerprint,
  type OfferExpectations,
  type SemanticTerms,
} from "./offer.js";
import type { GateRecord, OfferGateOutput, OfferTerms } from "./lifecycle.js";

/** An approval is redeemed straight after it is issued. A minute is generous. */
export const APPROVAL_TTL_MS = 60_000;

/** How long the session has to last: the approval, then the CLI's own limit, then room to spare. */
const SESSION_MUST_LAST_MS = 10 * 60_000;

export interface ApprovalSession {
  id: string;
  kind: "session" | "allowance";
  max_amount_per_tx: string;
  max_total_amount: string;
  spent_total: string;
  /**
   * The most the Passport itself lets one payment cost, as far as Capsule can
   * read it. It is the only limit on an overcharge that holds before the money
   * moves. Null when the Passport states none.
   */
  passport_max_amount_per_tx: string | null;
  /** Null only for the account allowance, which renews instead of ending. */
  expires_at: string | null;
}

export interface PaymentApproval {
  readonly id: string;
  readonly issued_at: string;
  readonly expires_at: string;
  /** The wallet that is expected to pay. */
  readonly payer: string;
  readonly fact: string;
  readonly terms: {
    readonly url: string;
    readonly method: string;
    readonly scheme: string;
    readonly network: string;
    readonly chain_id: number;
    readonly asset: string;
    readonly asset_symbol: string;
    readonly pay_to: string;
    readonly amount_atomic: string;
    readonly amount_usd: string;
    /** keccak-256 of the exact 402 document these terms were read from. */
    readonly offer_hash: string;
  };
  /** The offer the money rules and the graph judged. `terms` was read later, and says the same. */
  readonly offer: {
    /** keccak-256 of the exact 402 document that was judged. */
    readonly evaluated_hash: string;
    /** keccak-256 of `terms` in canonical form. */
    readonly fingerprint: string;
    readonly terms: Readonly<SemanticTerms>;
  };
  readonly session: Readonly<ApprovalSession>;
  /** Who allowed it, and on which rule. */
  readonly gate: { readonly actor: string; readonly rule: string };
}

export type Refusal = { ok: false; rule: string; reason: string };

/** Approvals this process issued. A copy, a clone or a forgery is not in it. */
const issued = new WeakSet<object>();
const redeemed = new WeakSet<object>();

const ADDRESS = /^0x[a-fA-F0-9]{40}$/;

/**
 * Whether the offer graph really said yes.
 *
 * The shape check in `graphs.ts` accepts an "allow" that also names a blocking
 * rule or lists what is missing. That is a contradiction, not a permission.
 */
export function allowsOffer(
  value: OfferGateOutput,
): { ok: true } | { ok: false; reason: string } {
  if (value.verdict !== "allow") return { ok: false, reason: value.reason };
  if (value.rule !== "offer_covers_fact") {
    return { ok: false, reason: `the graph said allow under the rule ${value.rule}, which is a reason to block` };
  }
  if (value.missing.length > 0) {
    return { ok: false, reason: `the graph said allow and also listed as missing: ${value.missing.join("; ")}` };
  }
  if (value.covered.length === 0) {
    return { ok: false, reason: "the graph said allow without naming anything the offer covers" };
  }
  return { ok: true };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

export interface ApprovalRequest {
  /** The offer as the money rules and the graph judged it. */
  judged: OfferTerms;
  /** The offer as it reads now. */
  terms: OfferTerms;
  method: string;
  fact: string | null;
  gate: GateRecord;
  payer: string | null;
  session: {
    session_id: string | null;
    kind?: "session" | "allowance";
    spent_total: string | null;
    passport_max_amount_per_tx?: string | null;
    expires_at?: string | null;
  };
  expectations: OfferExpectations;
  now?: number;
  ttlMs?: number;
}

/**
 * Issues an approval, or says why not.
 *
 * It repeats the money rules on the terms it was given rather than trusting
 * that the caller ran them, and it compares those terms with the judged ones
 * itself, so no caller can obtain an approval by skipping a step.
 */
export function issueApproval(
  request: ApprovalRequest,
): { ok: true; approval: PaymentApproval } | Refusal {
  const { terms, gate, session, expectations } = request;
  const refuse = (rule: string, reason: string): Refusal => ({ ok: false, rule, reason });

  if (
    gate.decision !== "allow" ||
    gate.graph_verdict !== "allow" ||
    gate.graph_rule !== "offer_covers_fact" ||
    (gate.actor !== "code+graph" && gate.actor !== "code+fallback")
  ) {
    return refuse("approval_gate_not_passed", "the offer gate did not allow this purchase");
  }
  const changed = offerChanged(request.judged, terms);
  if (changed) {
    return refuse("offer_changed", `the offer changed after it was judged: ${changed}`);
  }
  if (!request.fact) {
    return refuse("approval_no_fact", "no fact is waiting for this purchase");
  }
  if (!session.session_id) {
    return refuse(
      "approval_no_session",
      "no active Passport session with its own limits could be read. Approve one with your passkey, or set " +
        "CAPSULE_ALLOW_ALLOWANCE=1 to pay from the account allowance",
    );
  }
  const now = request.now ?? Date.now();
  if (session.expires_at || session.kind !== "allowance") {
    const left = Date.parse(session.expires_at ?? "") - now;
    if (!(left >= SESSION_MUST_LAST_MS)) {
      return refuse(
        "approval_session_expiring",
        `the session has to last ten more minutes, and it expires ${session.expires_at ?? "at a time it does not state"}`,
      );
    }
  }
  if (!request.payer || !ADDRESS.test(request.payer)) {
    return refuse("approval_no_payer", "the paying wallet could not be read, so the payment could not be checked afterwards");
  }
  if (session.spent_total === null || !/^\d+(\.\d+)?$/.test(session.spent_total)) {
    return refuse("approval_spend_unreadable", "what the session has already spent could not be read");
  }
  const code = evaluateOfferCode(terms, expectations);
  if (code.decision !== "allow") {
    return refuse(code.rule ?? "approval_money_rules", code.reason);
  }

  const passportCap = session.passport_max_amount_per_tx ?? null;
  const judged = deepFreeze(semanticTerms(request.judged));
  const approval: PaymentApproval = {
    id: `ap_${randomUUID()}`,
    issued_at: new Date(now).toISOString(),
    expires_at: new Date(now + (request.ttlMs ?? APPROVAL_TTL_MS)).toISOString(),
    payer: request.payer,
    fact: request.fact,
    terms: Object.freeze({
      url: terms.probed_url,
      method: request.method.toUpperCase(),
      scheme: terms.scheme,
      network: terms.network,
      chain_id: expectations.chain.chainId,
      asset: terms.asset,
      asset_symbol: terms.asset_symbol,
      pay_to: terms.pay_to,
      amount_atomic: terms.amount_atomic,
      amount_usd: terms.amount_usd,
      offer_hash: terms.header_hash,
    }),
    offer: Object.freeze({
      evaluated_hash: request.judged.header_hash,
      fingerprint: termsFingerprint(judged),
      terms: judged,
    }),
    session: Object.freeze({
      id: session.session_id,
      kind: session.kind ?? "session",
      // `evaluateOfferCode` has just refused a cap that is missing or not positive.
      max_amount_per_tx: expectations.maxAmountPerTx!,
      max_total_amount: expectations.maxTotalAmount!,
      spent_total: session.spent_total,
      passport_max_amount_per_tx:
        capInBaseUnits(passportCap, expectations.chain.assetDecimals) === null ? null : passportCap,
      expires_at: session.expires_at ?? null,
    }),
    gate: Object.freeze({ actor: gate.actor, rule: gate.graph_rule }),
  };
  Object.freeze(approval);
  issued.add(approval);
  return { ok: true, approval };
}

/**
 * Uses an approval up.
 *
 * It is spent the moment it is presented, whatever happens next: a payment that
 * failed or timed out needs a new approval, not a second try with the old one.
 */
export function redeemApproval(
  candidate: unknown,
  now = Date.now(),
): { ok: true; approval: PaymentApproval } | Refusal {
  if (typeof candidate !== "object" || candidate === null || !issued.has(candidate)) {
    return { ok: false, rule: "approval_missing", reason: "no approval issued by Capsule was presented, so nothing was paid" };
  }
  const approval = candidate as PaymentApproval;
  if (redeemed.has(approval)) {
    return { ok: false, rule: "approval_reused", reason: `approval ${approval.id} has already been used` };
  }
  redeemed.add(approval);
  if (now < Date.parse(approval.issued_at) || now >= Date.parse(approval.expires_at)) {
    return { ok: false, rule: "approval_expired", reason: `approval ${approval.id} was valid until ${approval.expires_at}` };
  }
  return { ok: true, approval };
}

/**
 * The key the CLI is given.
 *
 * It comes from the approval, so one approval can only ever be one payment to
 * the Passport as well. It is kept in the payment record for a person who has
 * to retry by hand.
 */
export function idempotencyKeyFor(approval: PaymentApproval): string {
  return createHash("sha256").update(approval.id).digest("hex").slice(0, 32);
}
