/**
 * Reading an offer before signing for it.
 *
 * The 402 challenge is free: the merchant states its price, asset, network,
 * payTo and timeout, and nothing is paid. Capsule reads that document, hashes
 * it, and applies the money rules in code. The offer graph runs only after the
 * code rules pass, and it never sees the amount or the budget.
 *
 * The parser accepts both x402 v1 (`maxAmountRequired`, flat `resource`) and
 * v2 (`amount`, `resource` object), because the merchant's middleware version
 * is not something a buyer should have to guess.
 */
import { keccak256, toHex } from "viem";
import { fromBaseUnits } from "./units.js";
import type { SettlementChain } from "./chains.js";
import type { OfferTerms } from "./lifecycle.js";

export interface OfferExpectations {
  chain: SettlementChain;
  /** The session's per-transaction cap, in dollars. */
  maxAmountPerTx: string | null;
  /** The session's total cap, in dollars. */
  maxTotalAmount: string | null;
  /** What the session has spent so far, in dollars. */
  spentTotal: string | null;
  /**
   * The merchant address Capsule expects for its own seller host. Enforced
   * only when the offer's host matches `pinnedHost`.
   */
  pinnedPayTo: string | null;
  pinnedHost: string | null;
}

export interface CodeGateResult {
  decision: "allow" | "block";
  rule: string | null;
  reason: string;
}

export interface ProbeResult {
  ok: boolean;
  terms: OfferTerms | null;
  rule: string | null;
  reason: string;
  http_status: number | null;
  source: "header" | "body" | null;
  header_hash: string | null;
}

export const MAX_OFFER_TIMEOUT_SECONDS = 300;
const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/i;
/** The conventional burn addresses: funds sent here cannot be recovered. */
const BURN_ADDRESSES = new Set([
  "0x000000000000000000000000000000000000dead",
  "0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead",
]);
/** 0x00…00 through 0x00…ff: the precompile range, never a merchant. */
const PRECOMPILE_ADDRESS = /^0x0{38}[0-9a-f]{2}$/i;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function positiveInteger(value: unknown): boolean {
  return typeof value === "string" && /^[0-9]+$/.test(value) && BigInt(value) > 0n;
}

function decodeBase64(value: string): string | null {
  try {
    const normalised = value.trim().replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalised.padEnd(Math.ceil(normalised.length / 4) * 4, "=");
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    return decoded.trim() ? decoded : null;
  } catch {
    return null;
  }
}

/** The origin, path and query, with a trailing slash removed. */
export function normalizeUrl(value: string): string | null {
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.origin}${path}${url.search}`;
  } catch {
    return null;
  }
}

/**
 * Turns the merchant's document into the one selected offer.
 *
 * Choosing the accept for our network and asset is a code decision: a merchant
 * may advertise several, and the buyer must not let the model pick the one it
 * cannot settle. A document that has no accept for this session is a block,
 * not an unreadable offer.
 */
export function parsePaymentRequired(
  document: unknown,
  input: {
    probedUrl: string;
    headerHash: string;
    chain: SettlementChain;
  },
): { ok: true; terms: OfferTerms } | { ok: false; rule: string; reason: string } {
  if (!isObject(document)) {
    return { ok: false, rule: "offer_unreadable", reason: "the 402 document is not an object" };
  }
  const version = document.x402Version;
  if (typeof version !== "number") {
    return {
      ok: false,
      rule: "offer_unreadable",
      reason: "the 402 document has no x402Version",
    };
  }
  if (!Array.isArray(document.accepts) || document.accepts.length === 0) {
    return {
      ok: false,
      rule: "offer_unreadable",
      reason: "the 402 document lists no accepts",
    };
  }
  const accepts = document.accepts.filter(isObject);
  const exact = accepts.filter((accept) => accept.scheme === "exact");
  if (exact.length === 0) {
    return {
      ok: false,
      rule: "offer_no_matching_accept",
      reason: "the offer has no `exact` scheme",
    };
  }
  const onNetwork = exact.filter((accept) => accept.network === input.chain.network);
  if (onNetwork.length === 0) {
    return {
      ok: false,
      rule: "offer_network_mismatch",
      reason: `the offer settles on ${exact.map((accept) => String(accept.network)).join(", ")}, not ${input.chain.network}`,
    };
  }
  const onAsset = onNetwork.filter(
    (accept) =>
      typeof accept.asset === "string" &&
      accept.asset.toLowerCase() === input.chain.assetAddress.toLowerCase(),
  );
  if (onAsset.length === 0) {
    return {
      ok: false,
      rule: "offer_asset_mismatch",
      reason: `the offer asks for ${onNetwork.map((accept) => String(accept.asset)).join(", ")}, not ${input.chain.assetSymbol} (${input.chain.assetAddress})`,
    };
  }
  const accept = onAsset[0]!;

  const resourceInfo = isObject(document.resource) ? document.resource : null;
  const amountRaw =
    version === 2 ? accept.amount : accept.maxAmountRequired;
  if (!positiveInteger(amountRaw)) {
    return {
      ok: false,
      rule: "offer_amount_invalid",
      reason: `the offer's amount is not a positive integer: ${String(amountRaw)}`,
    };
  }
  const amountAtomic = amountRaw as string;
  let amountUsd: string;
  try {
    amountUsd = fromBaseUnits(amountAtomic, input.chain.assetDecimals);
  } catch {
    return {
      ok: false,
      rule: "offer_amount_invalid",
      reason: `the offer's amount cannot be read in ${input.chain.assetSymbol} base units`,
    };
  }

  const resourceUrl =
    stringOrNull(resourceInfo?.url) ??
    stringOrNull(accept.resource) ??
    input.probedUrl;
  const description =
    stringOrNull(resourceInfo?.description) ?? stringOrNull(accept.description);
  const mimeType =
    stringOrNull(resourceInfo?.mimeType) ?? stringOrNull(accept.mimeType);
  const serviceName = stringOrNull(resourceInfo?.serviceName);
  const tags = Array.isArray(resourceInfo?.tags)
    ? resourceInfo.tags.filter((tag): tag is string => typeof tag === "string")
    : [];
  const extra = isObject(accept.extra) ? accept.extra : null;
  const payTo = stringOrNull(accept.payTo) ?? "";
  const timeout =
    typeof accept.maxTimeoutSeconds === "number" ? accept.maxTimeoutSeconds : 0;

  return {
    ok: true,
    terms: {
      x402_version: version,
      probed_url: input.probedUrl,
      resource_url: resourceUrl,
      description,
      mime_type: mimeType,
      service_name: serviceName,
      tags,
      scheme: "exact",
      network: String(accept.network ?? ""),
      amount_atomic: amountAtomic,
      amount_usd: amountUsd,
      asset: String(accept.asset ?? ""),
      asset_symbol: input.chain.assetSymbol,
      pay_to: payTo,
      max_timeout_seconds: timeout,
      extra,
      header_hash: input.headerHash,
      accepts_count: accepts.length,
    },
  };
}

/**
 * The free probe. It sends no signature and moves no money: it reads the
 * merchant's challenge and stops.
 */
export async function probeOffer(
  url: string,
  expectations: OfferExpectations,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 20_000,
): Promise<ProbeResult> {
  // Reading a 402 is free and idempotent, so a transient network failure or a
  // 5xx should not sink a run. Retry a small, bounded number of times; never
  // retry a 402 (that is the answer) or another 4xx (that is the merchant's
  // decision).
  const attempts = 5;
  let response: Response | null = null;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const next = await fetchImpl(url, {
        method: "GET",
        headers: {
          accept: "application/json",
          // Some merchants sit behind a CDN that drops the default Node
          // client. Name the buyer instead of looking like an anonymous bot.
          "user-agent": "Capsule/0.1 (+https://capsule-phi-blond.vercel.app)",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if ((next.status === 429 || next.status >= 500) && attempt < attempts) {
        lastError = new Error(`HTTP ${next.status}`);
        await new Promise((resolve) => setTimeout(resolve, 750 * attempt));
        continue;
      }
      response = next;
      break;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 750 * attempt));
        continue;
      }
    }
  }
  if (!response) {
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    return {
      ok: false,
      terms: null,
      rule: "offer_unreadable",
      reason: `the offer could not be read after ${attempts} attempts: ${detail}`,
      http_status: null,
      source: null,
      header_hash: null,
    };
  }
  const status = response.status;
  if (status !== 402) {
    return {
      ok: false,
      terms: null,
      rule: "offer_unreadable",
      reason: `the endpoint answered HTTP ${status}, not a 402 challenge`,
      http_status: status,
      source: null,
      header_hash: null,
    };
  }

  const header = response.headers.get("payment-required");
  if (header) {
    const decoded = decodeBase64(header);
    if (!decoded) {
      return {
        ok: false,
        terms: null,
        rule: "offer_unreadable",
        reason: "the payment-required header is not valid base64",
        http_status: status,
        source: "header",
        header_hash: null,
      };
    }
    let document: unknown;
    try {
      document = JSON.parse(decoded);
    } catch {
      return {
        ok: false,
        terms: null,
        rule: "offer_unreadable",
        reason: "the payment-required header is not JSON",
        http_status: status,
        source: "header",
        header_hash: keccak256(toHex(decoded)),
      };
    }
    const hash = keccak256(toHex(decoded));
    const parsed = parsePaymentRequired(document, {
      probedUrl: url,
      headerHash: hash,
      chain: expectations.chain,
    });
    if (!parsed.ok) {
      return {
        ok: false,
        terms: null,
        rule: parsed.rule,
        reason: parsed.reason,
        http_status: status,
        source: "header",
        header_hash: hash,
      };
    }
    return {
      ok: true,
      terms: parsed.terms,
      rule: null,
      reason: "the 402 challenge was read without paying",
      http_status: status,
      source: "header",
      header_hash: hash,
    };
  }

  // Some older merchants put the same document in the body. It is still a
  // free read, and the hash covers the exact text that was parsed.
  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  if (text.trim()) {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      document = null;
    }
    if (document !== null) {
      const hash = keccak256(toHex(text));
      const parsed = parsePaymentRequired(document, {
        probedUrl: url,
        headerHash: hash,
        chain: expectations.chain,
      });
      if (parsed.ok) {
        return {
          ok: true,
          terms: parsed.terms,
          rule: null,
          reason: "the 402 challenge was read from the body without paying",
          http_status: status,
          source: "body",
          header_hash: hash,
        };
      }
      return {
        ok: false,
        terms: null,
        rule: parsed.rule,
        reason: parsed.reason,
        http_status: status,
        source: "body",
        header_hash: hash,
      };
    }
  }

  return {
    ok: false,
    terms: null,
    rule: "offer_unreadable",
    reason: "the 402 carried no payment-required header and no parsable body",
    http_status: status,
    source: null,
    header_hash: null,
  };
}

/** The money rules. They run before the offer graph and they win. */
export function evaluateOfferCode(
  terms: OfferTerms,
  expectations: OfferExpectations,
): CodeGateResult {
  const { chain } = expectations;
  const block = (rule: string, reason: string): CodeGateResult => ({
    decision: "block",
    rule,
    reason,
  });
  const allow = (reason: string): CodeGateResult => ({
    decision: "allow",
    rule: null,
    reason,
  });

  if (!positiveInteger(terms.amount_atomic)) {
    return block(
      "offer_amount_invalid",
      `the offer's amount is not a positive integer: ${terms.amount_atomic}`,
    );
  }
  const amount = Number(terms.amount_usd);

  const perTx = Number(expectations.maxAmountPerTx ?? "");
  if (Number.isFinite(perTx) && perTx > 0 && amount > perTx + 1e-9) {
    return block(
      "offer_amount_exceeds_per_tx",
      `$${terms.amount_usd} is above the session's $${expectations.maxAmountPerTx} per-transaction cap`,
    );
  }

  const total = Number(expectations.maxTotalAmount ?? "");
  if (Number.isFinite(total) && total > 0) {
    const spent = Number(expectations.spentTotal ?? "0");
    const remaining = Math.max(0, total - (Number.isFinite(spent) ? spent : 0));
    if (amount > remaining + 1e-9) {
      return block(
        "offer_amount_exceeds_remaining",
        `$${terms.amount_usd} is above the $${remaining.toFixed(6)} left in the session`,
      );
    }
  }

  if (terms.asset.toLowerCase() !== chain.assetAddress.toLowerCase()) {
    return block(
      "offer_asset_mismatch",
      `the offer asks for ${terms.asset}, not ${chain.assetSymbol} (${chain.assetAddress})`,
    );
  }
  if (terms.network !== chain.network) {
    return block(
      "offer_network_mismatch",
      `the offer settles on ${terms.network}, not ${chain.network}`,
    );
  }

  if (!ADDRESS.test(terms.pay_to) || ZERO_ADDRESS.test(terms.pay_to)) {
    return block(
      "offer_payto_invalid",
      `the offer's payTo is not a usable address: ${terms.pay_to || "(missing)"}`,
    );
  }
  const payTo = terms.pay_to.toLowerCase();
  if (BURN_ADDRESSES.has(payTo)) {
    return block(
      "offer_payto_invalid",
      `the offer's payTo ${terms.pay_to} is a burn address; money sent there cannot be recovered`,
    );
  }
  if (PRECOMPILE_ADDRESS.test(payTo)) {
    return block(
      "offer_payto_invalid",
      `the offer's payTo ${terms.pay_to} is a precompile address, not a merchant`,
    );
  }
  if (payTo === chain.assetAddress.toLowerCase()) {
    return block(
      "offer_payto_invalid",
      `the offer's payTo is the ${chain.assetSymbol} contract itself; money sent there cannot be recovered`,
    );
  }
  if (expectations.pinnedPayTo && expectations.pinnedHost) {
    const host = safeHost(terms.resource_url);
    if (
      host === expectations.pinnedHost.toLowerCase() &&
      terms.pay_to.toLowerCase() !== expectations.pinnedPayTo.toLowerCase()
    ) {
      return block(
        "offer_payto_invalid",
        `the offer names payTo ${terms.pay_to}, not the merchant's pinned ${expectations.pinnedPayTo}`,
      );
    }
  }

  if (
    !Number.isInteger(terms.max_timeout_seconds) ||
    terms.max_timeout_seconds < 1 ||
    terms.max_timeout_seconds > MAX_OFFER_TIMEOUT_SECONDS
  ) {
    return block(
      "offer_timeout_invalid",
      `the offer's timeout is ${terms.max_timeout_seconds}s, outside 1-${MAX_OFFER_TIMEOUT_SECONDS}`,
    );
  }

  if (!resourceMatches(terms.probed_url, terms.resource_url)) {
    return block(
      "offer_resource_mismatch",
      `the 402 names ${terms.resource_url}, not the ${terms.probed_url} that was probed`,
    );
  }

  if (chain.eip712Name) {
    const name = typeof terms.extra?.name === "string" ? terms.extra.name : null;
    if (name !== chain.eip712Name) {
      return block(
        "offer_extra_mismatch",
        `the offer's EIP-712 domain is ${name ?? "(missing)"}, not ${chain.eip712Name}`,
      );
    }
  }
  if (chain.eip712Version) {
    const version =
      typeof terms.extra?.version === "string" ? terms.extra.version : null;
    if (version !== chain.eip712Version) {
      return block(
        "offer_extra_mismatch",
        `the offer's EIP-712 version is ${version ?? "(missing)"}, not ${chain.eip712Version}`,
      );
    }
  }

  return allow("the offer's price, asset, network, payTo and timeout pass every money rule");
}

function safeHost(value: string): string | null {
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The probed URL and the 402's own resource must describe the same call.
 * `probeOffer` stores the probed URL on the terms, so this comparison is
 * between the merchant's claim and the URL the buyer actually called.
 *
 * Origin and path must match exactly. A merchant may state its resource at
 * path level (`/api/price`, no query) and sell every query on that path, which
 * live catalog merchants do; that offer covers the probed query. A merchant
 * that does state a query is making a narrower claim, and the probed query must
 * carry the same parameters, in any order. A different origin or path is a
 * different resource, and so is a stated query the call does not match.
 */
export function resourceMatches(probedUrl: string, offeredUrl: string): boolean {
  const left = parseUrl(probedUrl);
  const right = parseUrl(offeredUrl);
  if (!left || !right) return false;
  if (left.origin !== right.origin || left.path !== right.path) return false;
  if (right.params.length === 0) return true;
  return left.params.join("&") === right.params.join("&");
}

function parseUrl(
  value: string,
): { origin: string; path: string; params: string[] } | null {
  try {
    const url = new URL(value);
    const params = [...url.searchParams.entries()]
      .map(([key, val]) => `${key}=${val}`)
      .sort();
    return {
      origin: url.origin,
      path: url.pathname.replace(/\/+$/, "") || "/",
      params,
    };
  } catch {
    return null;
  }
}
