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
import { capInBaseUnits, fromBaseUnits, toBaseUnits } from "./units.js";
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

/** The same JSON, whatever order its keys were written in. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? "null";
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
}

/** Everything about one option that decides who is paid, how much, where and how. */
function paymentIn(option: unknown, version: unknown, chain: SettlementChain): string {
  if (!isObject(option)) return stable(option);
  const lower = (value: unknown): unknown => (typeof value === "string" && ADDRESS.test(value) ? value.toLowerCase() : value);
  return stable({
    scheme: option.scheme,
    // x402 v1 writes `base` where v2 writes `eip155:8453`.
    network: option.network === chain.id ? chain.network : option.network,
    asset: lower(option.asset),
    pay_to: lower(option.payTo),
    amount: version === 2 ? option.amount : option.maxAmountRequired,
    timeout: option.maxTimeoutSeconds,
    extra: option.extra ?? null,
  });
}

/** The options of a 402 document that are not the payment that was judged. */
function otherPayments(document: unknown, judged: string, chain: SettlementChain): unknown[] {
  if (!isObject(document) || !Array.isArray(document.accepts)) return [];
  return document.accepts.filter((option) => paymentIn(option, document.x402Version, chain) !== judged);
}

function describe(option: unknown): string {
  if (!isObject(option)) return "one that cannot be read";
  const text = (value: unknown): string => String(value).slice(0, 50);
  return `${text(option.amount ?? option.maxAmountRequired)} of ${text(option.asset)} on ${text(option.network)} by ${text(option.scheme)}`;
}

/**
 * Request headers that say nothing about who is paying or what they are quoted.
 * An answer that depends on any other one may differ for the Passport.
 */
const HARMLESS_VARY =
  /^(accept-encoding|origin|access-control-request-(method|headers)|x-payment|payment-signature|rsc|next-[a-z-]+)$/;

/** The largest 402 body that is read. A real one is about 14 KB. */
const MAX_BODY_BYTES = 256 * 1024;

/** A body's text, or null when it is longer than anyone should have to read. */
async function boundedText(response: Response): Promise<string | null> {
  if (!response.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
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
  // Capsule cannot choose between options: `kpass` sends Kite a URL, and Kite's
  // backend reads the 402 again and picks. It pays on seven networks, bridges
  // between them, and may learn new ones without anything changing here. So the
  // options are not filtered by what it is believed to support. Every one of
  // them has to be the same payment, or none can be approved.
  const others = otherPayments(document, paymentIn(accept, version, input.chain), input.chain);
  if (others.length > 0) {
    return {
      ok: false,
      rule: "offer_ambiguous",
      reason:
        `the offer has ${document.accepts.length} options and ${others.length} of them are not the ${input.chain.assetSymbol} payment that would be approved ` +
        `(${describe(others[0])}). The Passport picks one itself, so which would be paid is not known`,
    };
  }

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
  /** The method the call will be paid with: a merchant may price them apart. */
  method = "GET",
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
        method,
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
  const refuse = (rule: string, reason: string, hash: string | null = null): ProbeResult => ({
    ok: false,
    terms: null,
    rule,
    reason,
    http_status: status,
    source: header ? "header" : hash ? "body" : null,
    header_hash: hash,
  });

  // The Passport may read either place, so both are read here.
  let body: string | null;
  try {
    body = await boundedText(response);
  } catch {
    return refuse("offer_unreadable", "the 402's body could not be read to the end");
  }
  if (body === null) {
    return refuse("offer_unreadable", `the 402's body is too large to read (over ${MAX_BODY_BYTES / 1024} KB)`);
  }
  let bodyDocument: unknown = null;
  try {
    bodyDocument = JSON.parse(body);
  } catch {
    // A page for people, or nothing at all.
  }

  let text = body;
  let document = bodyDocument;
  if (header) {
    const decoded = decodeBase64(header);
    if (!decoded) return refuse("offer_unreadable", "the payment-required header is not valid base64");
    text = decoded;
    try {
      document = JSON.parse(decoded);
    } catch {
      return refuse("offer_unreadable", "the payment-required header is not JSON", keccak256(toHex(decoded)));
    }
  } else if (document === null) {
    return refuse("offer_unreadable", "the 402 carried no payment-required header and no parsable body");
  }

  // The hash covers the exact text that was parsed.
  const hash = keccak256(toHex(text));
  const { chain } = expectations;
  const parsed = parsePaymentRequired(document, { probedUrl: url, headerHash: hash, chain });
  if (!parsed.ok) return refuse(parsed.rule, parsed.reason, hash);

  // The document is one way to be paid. These are the others a 402 can carry.
  const ambiguous = (reason: string): ProbeResult => refuse("offer_ambiguous", reason, hash);
  const judged = paymentIn(
    { ...parsed.terms, amount: parsed.terms.amount_atomic, payTo: parsed.terms.pay_to, maxTimeoutSeconds: parsed.terms.max_timeout_seconds },
    2,
    chain,
  );
  const inBody = otherPayments(bodyDocument, judged, chain);
  if (inBody.length > 0) {
    return ambiguous(`the 402's body quotes a payment its header does not (${describe(inBody[0])}), and the Passport may read either`);
  }
  const challenge = response.headers.get("www-authenticate");
  if (challenge) {
    const schemes = [...new Set([...challenge.matchAll(/(?:^|,\s*)([A-Za-z][\w-]*)(?=\s+\w+=|\s*$)/g)].map((match) => match[1]))];
    return ambiguous(
      `the 402 also asks to be paid through WWW-Authenticate (${schemes.join(", ") || "unnamed"}), a protocol the Passport may use and Capsule does not read`,
    );
  }
  const vary = (response.headers.get("vary") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name && !HARMLESS_VARY.test(name));
  if (vary.length > 0) {
    return ambiguous(`the merchant says its answer depends on who asks (Vary: ${vary.join(", ")}), so the Passport may be quoted other terms`);
  }

  return {
    ok: true,
    terms: parsed.terms,
    rule: null,
    reason: `the 402 challenge was read ${header ? "" : "from the body "}without paying`,
    http_status: status,
    source: header ? "header" : "body",
    header_hash: hash,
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
  const amount = BigInt(terms.amount_atomic);

  // A limit that is missing, zero or unreadable is not "no limit".
  const perTx = capInBaseUnits(expectations.maxAmountPerTx, chain.assetDecimals);
  const total = capInBaseUnits(expectations.maxTotalAmount, chain.assetDecimals);
  if (perTx === null || total === null) {
    return block(
      "offer_cap_invalid",
      `the session does not state a usable ${perTx === null ? "per-transaction" : "total"} cap, so nothing can be approved against it`,
    );
  }
  if (amount > perTx) {
    return block(
      "offer_amount_exceeds_per_tx",
      `$${terms.amount_usd} is above the session's $${expectations.maxAmountPerTx} per-transaction cap`,
    );
  }

  let spent: bigint;
  try {
    spent = BigInt(toBaseUnits(expectations.spentTotal ?? "0", chain.assetDecimals));
  } catch {
    return block("offer_cap_invalid", `what the session has spent could not be read: ${expectations.spentTotal}`);
  }
  const remaining = total > spent ? total - spent : 0n;
  if (amount > remaining) {
    return block(
      "offer_amount_exceeds_remaining",
      `$${terms.amount_usd} is above the $${fromBaseUnits(remaining, chain.assetDecimals)} left in the session`,
    );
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

/**
 * The parts of an offer that are not terms: the document it was read from, and
 * what is worked out from other parts. `accepts_count` is here because an offer
 * is only read when all its options are the same payment.
 */
type NotATerm = "header_hash" | "accepts_count" | "amount_usd" | "asset_symbol";

/** What an offer says, without the document it said it in. */
export type SemanticTerms = Omit<OfferTerms, NotATerm>;

/**
 * An offer reduced to its terms: what is paid, to whom, what is signed, for how
 * long, and what is promised for it.
 *
 * A merchant may put a nonce or a request id in the document, and those are not
 * here. `extra` is here whole: it is what the payment scheme signs with, and
 * nothing in it can be called harmless without knowing the scheme. The type
 * lists every field of `OfferTerms`, so a new one does not compile until
 * somebody has decided which kind it is.
 */
export function semanticTerms(terms: OfferTerms): SemanticTerms {
  const address = (value: string): string => (ADDRESS.test(value) ? value.toLowerCase() : value);
  return structuredClone({
    x402_version: terms.x402_version,
    scheme: terms.scheme,
    network: terms.network,
    asset: address(terms.asset),
    pay_to: address(terms.pay_to),
    amount_atomic: terms.amount_atomic,
    max_timeout_seconds: terms.max_timeout_seconds,
    extra: terms.extra,
    probed_url: terms.probed_url,
    resource_url: terms.resource_url,
    description: terms.description,
    mime_type: terms.mime_type,
    service_name: terms.service_name,
    tags: terms.tags,
  });
}

/** One hash for the terms, the same whatever order the merchant wrote them in. */
export function termsFingerprint(terms: SemanticTerms): string {
  return keccak256(toHex(stable(terms)));
}

/** Which terms differ between two reads of the same offer, or null. */
export function offerChanged(judged: OfferTerms, now: OfferTerms): string | null {
  const before = semanticTerms(judged);
  const after = semanticTerms(now);
  const changed = (Object.keys(before) as Array<keyof SemanticTerms>).filter(
    (field) => stable(before[field]) !== stable(after[field]),
  );
  return changed.length ? changed.join(", ") : null;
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
