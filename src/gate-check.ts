/**
 * The offer gate, on a document somebody pasted.
 *
 * This is the same code the agent runs before it pays: the 402 document is
 * parsed into one offer, and the money rules decide. Nothing here fetches a
 * URL, calls a graph, reads a wallet or moves money, so it is free to call and
 * cannot be made to reach anywhere. It answers one question: would the code
 * gate let this offer through under these limits?
 *
 * What it deliberately does not answer is whether the offer is the right
 * thing to buy. That is a question about meaning, and it belongs to the offer
 * graph, which is not run here.
 */
import { keccak256, toHex } from "viem";
import { BASE_MAINNET } from "./chains.js";
import { evaluateOfferCode, parsePaymentRequired } from "./offer.js";
import type { OfferTerms } from "./lifecycle.js";

/** The longest pasted document the checker will read. */
export const MAX_DOCUMENT_CHARS = 20_000;

/**
 * Every code rule, in the order the gate meets them.
 *
 * The parser selects the accept for the session's network and asset first, so
 * those two rules come before the amount rules even though the gate checks
 * them again. `test/gate-check.test.ts` pins this order against the real
 * rules, one failing offer per entry.
 */
export const RULE_ORDER: ReadonlyArray<{ rule: string; label: string }> = [
  { rule: "offer_unreadable", label: "The document is a readable x402 offer" },
  { rule: "offer_no_matching_accept", label: "It offers the `exact` scheme" },
  { rule: "offer_network_mismatch", label: "It settles on the session's network" },
  { rule: "offer_asset_mismatch", label: "It asks for the session's asset" },
  { rule: "offer_ambiguous", label: "Every option in it is the same payment" },
  { rule: "offer_amount_invalid", label: "Its amount is a positive whole number" },
  { rule: "offer_cap_invalid", label: "The session states a usable cap per call and in total" },
  { rule: "offer_amount_exceeds_per_tx", label: "Its price is within the per-transaction cap" },
  { rule: "offer_amount_exceeds_remaining", label: "Its price is within what the session has left" },
  { rule: "offer_payto_invalid", label: "Its payee is a usable address" },
  { rule: "offer_timeout_invalid", label: "Its timeout is between 1 and 300 seconds" },
  { rule: "offer_resource_mismatch", label: "It names the URL that was called" },
  { rule: "offer_extra_mismatch", label: "Its signing domain matches the asset" },
];

export interface GateCheckInput {
  /** The 402 document: parsed JSON, or the JSON text. */
  document: unknown;
  /** The URL the buyer called. When absent, the document's own resource is used. */
  probed_url?: string | null;
  per_tx_usd?: string | null;
  total_usd?: string | null;
  spent_usd?: string | null;
}

export type RuleState = "pass" | "fail" | "not_reached";

export interface GateCheckAnswer {
  decision: "allow" | "block";
  /** The rule that blocked, or null when every rule passed. */
  rule: string | null;
  reason: string;
  rules: Array<{ rule: string; label: string; state: RuleState }>;
  /** The offer as the gate read it. Null when the document could not be read. */
  terms: {
    resource_url: string;
    amount_usd: string;
    asset_symbol: string;
    network: string;
    pay_to: string;
    max_timeout_seconds: number;
  } | null;
  /**
   * Exactly what the offer graph would be shown, if the code rules let the
   * offer through. The amount, the payee and the limits are not in it.
   */
  graph_would_see: {
    resource_url: string;
    description: string;
    service_name: string;
    tags: string[];
  } | null;
  header_hash: string | null;
  chain: { network: string; asset_symbol: string };
  note: string;
}

export class GateInputError extends Error {}

const NOTE =
  "This ran the code rules only. Whether the offer's description covers what the task needs is the offer graph's question, and it was not asked here.";

function readCap(value: string | null | undefined, name: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (!/^\d+(\.\d{1,6})?$/.test(value)) {
    throw new GateInputError(`${name} must be a dollar amount such as 0.05`);
  }
  return value;
}

function documentText(document: unknown): { text: string; value: unknown } {
  if (typeof document === "string") {
    if (document.length > MAX_DOCUMENT_CHARS) {
      throw new GateInputError(`the document is longer than ${MAX_DOCUMENT_CHARS} characters`);
    }
    try {
      return { text: document, value: JSON.parse(document) as unknown };
    } catch {
      throw new GateInputError("the document is not valid JSON");
    }
  }
  const text = JSON.stringify(document ?? null);
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new GateInputError(`the document is longer than ${MAX_DOCUMENT_CHARS} characters`);
  }
  return { text, value: document };
}

/** The URL the document says it is for, when the caller did not say. */
function resourceOf(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const resource = record.resource;
  if (resource && typeof resource === "object") {
    const url = (resource as Record<string, unknown>).url;
    if (typeof url === "string" && url) return url;
  }
  if (Array.isArray(record.accepts)) {
    for (const accept of record.accepts) {
      const url = (accept as Record<string, unknown> | null)?.resource;
      if (typeof url === "string" && url) return url;
    }
  }
  return null;
}

function rulesFor(
  failing: string | null,
): Array<{ rule: string; label: string; state: RuleState }> {
  const at = failing === null ? RULE_ORDER.length : RULE_ORDER.findIndex((entry) => entry.rule === failing);
  return RULE_ORDER.map((entry, index) => ({
    ...entry,
    state: failing === null || index < at ? "pass" : index === at ? "fail" : "not_reached",
  }));
}

export function checkOffer(input: GateCheckInput): GateCheckAnswer {
  const chain = BASE_MAINNET;
  const perTx = readCap(input.per_tx_usd, "per_tx_usd");
  const total = readCap(input.total_usd, "total_usd");
  const spent = readCap(input.spent_usd, "spent_usd");
  const { text, value } = documentText(input.document);

  const probed = (input.probed_url ?? "").trim() || resourceOf(value);
  if (!probed) {
    throw new GateInputError(
      "say which URL was called (probed_url), or include a resource URL in the document",
    );
  }
  try {
    new URL(probed);
  } catch {
    throw new GateInputError("probed_url is not a URL");
  }

  const header_hash = keccak256(toHex(text));
  const base = {
    chain: { network: chain.network, asset_symbol: chain.assetSymbol },
    header_hash,
    note: NOTE,
  };

  const parsed = parsePaymentRequired(value, { probedUrl: probed, headerHash: header_hash, chain });
  if (!parsed.ok) {
    return {
      ...base,
      decision: "block",
      rule: parsed.rule,
      reason: parsed.reason,
      rules: rulesFor(parsed.rule),
      terms: null,
      graph_would_see: null,
    };
  }

  const terms: OfferTerms = parsed.terms;
  const verdict = evaluateOfferCode(terms, {
    chain,
    maxAmountPerTx: perTx,
    maxTotalAmount: total,
    spentTotal: spent,
    pinnedPayTo: null,
    pinnedHost: null,
  });
  return {
    ...base,
    decision: verdict.decision,
    rule: verdict.rule,
    reason: verdict.reason,
    rules: rulesFor(verdict.rule),
    terms: {
      resource_url: terms.resource_url,
      amount_usd: terms.amount_usd,
      asset_symbol: terms.asset_symbol,
      network: terms.network,
      pay_to: terms.pay_to,
      max_timeout_seconds: terms.max_timeout_seconds,
    },
    graph_would_see:
      verdict.decision === "allow"
        ? {
            resource_url: terms.resource_url,
            description: terms.description ?? "",
            service_name: terms.service_name ?? "",
            tags: terms.tags,
          }
        : null,
  };
}
