/**
 * The offer that was judged is the offer that is approved.
 *
 * Capsule reads a merchant's 402 twice: once for the money rules and the offer
 * graph, and once more right before it approves. The merchant here changes its
 * mind in between. Amount, network, asset and payee stay the same, so nothing
 * but the comparison of the two reads can notice.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { idempotencyKeyFor, issueApproval, type ApprovalRequest } from "../src/approval.js";
import { offerChanged, parsePaymentRequired, type SemanticTerms } from "../src/offer.js";
import { PaymentLedger } from "../src/payment-ledger.js";
import type { OfferTerms } from "../src/lifecycle.js";
import { BASE, fakeGraphs, paymentRequired } from "./lifecycle-fixtures.js";
import { PAYER, TX, merchant, purchaseOf, runAgent, stubCli } from "./payment-fixtures.js";

type Json = Record<string, unknown>;
type Offer = Json & { resource: Json; accepts: Json[] };
const DOMAIN = { name: BASE.eip712Name, version: BASE.eip712Version };

const offer = (url: string, edit: (document: Offer) => void = () => {}): Json => {
  const document = structuredClone(paymentRequired({ url })) as Offer;
  edit(document);
  return document;
};
const option = (patch: Json) => (document: Offer) => void Object.assign(document.accepts[0]!, patch);
const resource = (patch: Json) => (document: Offer) => void Object.assign(document.resource, patch);

/** One purchase from a merchant that answers the first read and the second one differently. */
async function buy(second: (document: Offer) => void, first: (document: Offer) => void = () => {}) {
  const cli = await stubCli();
  const shop = await merchant([(url) => offer(url, first), (url) => offer(url, second)]);
  let judged = 0;
  const { records } = await runAgent({
    cli,
    url: shop.url,
    graphs: { offer: async (input) => ((judged += 1), fakeGraphs().offer(input)) },
  });
  await shop.close();
  assert.equal(judged, 1, "the first read passed the money rules and the graph");
  assert.equal(shop.requests.length, 2, "and the offer was read again");
  return { records, payments: await cli.payments(), attempted: existsSync(cli.paymentDir) };
}

const MATERIAL: Record<string, [field: string, second: (document: Offer) => void, first?: (document: Offer) => void]> = {
  "the transfer method that is signed": ["extra", option({ extra: { ...DOMAIN, assetTransferMethod: "permit2" } })],
  "the contract that is signed for": ["extra", option({ extra: { ...DOMAIN, verifyingContract: `0x${"cd".repeat(20)}` } })],
  "the name in the signing domain": ["extra", option({ extra: { ...DOMAIN, name: "GatewayWalletBatched" } })],
  "the version in the signing domain": ["extra", option({ extra: { ...DOMAIN, version: "1" } })],
  "a signing term that is gone": ["extra", option({ extra: DOMAIN }), option({ extra: { ...DOMAIN, assetTransferMethod: "eip3009" } })],
  "a signing term inside another": ["extra", option({ extra: { ...DOMAIN, terms: { fee: "2" } } }), option({ extra: { ...DOMAIN, terms: { fee: "1" } } })],
  "a longer time to use the signature": ["max_timeout_seconds", option({ maxTimeoutSeconds: 300 })],
  "a shorter time to use the signature": ["max_timeout_seconds", option({ maxTimeoutSeconds: 5 })],
  "the protocol version, which decides what is signed": ["x402_version", (document) => {
    const { amount, ...rest } = document.accepts[0]!;
    Object.assign(document, { x402Version: 1, accepts: [{ ...rest, maxAmountRequired: amount }] });
  }],
  "the type of the goods": ["mime_type", resource({ mimeType: "text/html" })],
  "the promise": ["description", resource({ description: "Current price for one topic." })],
  "only the case of the promise": ["description", resource({ description: "Current price, 24H change and 24H volume for one topic." })],
  "the service": ["service_name", resource({ serviceName: "scout" })],
  "tags that look the same when joined": ["tags", resource({ tags: ["market-data,agent-paid"] })],
};
for (const [name, [field, second, first]] of Object.entries(MATERIAL)) {
  test(`a change after the offer was judged is refused before anything is paid: ${name}`, async () => {
    const { records, payments, attempted } = await buy(second, first);
    assert.deepEqual(payments, [], "the CLI was asked to pay");
    assert.equal(attempted, false, "no attempt was even written down");
    const refusal = records.find((record) => record.decision.kind === "refusal")?.decision;
    assert.match(JSON.stringify(refusal), new RegExp(`the offer changed after it was judged: ${field}`));
  });
}

test("what a merchant may vary is not a change: nonces and ids outside the terms, key order, the case of an address", async () => {
  const noise = (n: number) => (document: Offer) => {
    Object.assign(document, {
      error: `payment required, request ${n}`,
      nonce: `n-${n}`,
      requestId: n,
      extensions: { "sign-in-with-x": { info: { nonce: `s-${n}`, issuedAt: `2026-12-27T00:00:0${n}Z` } } },
    });
    document.resource.iconUrl = `https://shop.test/icon?v=${n}`;
    if (n === 1) return;
    const [only] = document.accepts;
    only!.payTo = String(only!.payTo).toLowerCase();
    only!.extra = Object.fromEntries(Object.entries(only!.extra as Json).reverse());
    document.accepts = [Object.fromEntries(Object.entries(only!).reverse())];
  };
  const { records, payments } = await buy(noise(2), noise(1));
  assert.equal(payments.length, 1);
  const approval = purchaseOf(records)?.approval;
  assert.notEqual(approval?.offer.evaluated_hash, approval?.terms.offer_hash, "the two documents did differ");
});

test("a nonce inside the signing terms is a change: nobody here can say it is harmless", async () => {
  const { payments } = await buy(option({ extra: { ...DOMAIN, nonce: "2" } }), option({ extra: { ...DOMAIN, nonce: "1" } }));
  assert.deepEqual(payments, []);
});

// ------------------------------------------------------------ the approval --

const URL_ = "https://merchant.test/v1/snapshot?topic=ETH";
function terms(edit?: (document: Offer) => void, hash = "0xfirst"): OfferTerms {
  const parsed = parsePaymentRequired(offer(URL_, edit), { probedUrl: URL_, headerHash: hash, chain: BASE });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.terms;
}
const request = (judged: OfferTerms, now: OfferTerms): ApprovalRequest => ({
  judged,
  terms: now,
  method: "GET",
  fact: "ETH spot price",
  gate: { decision: "allow", actor: "code+graph", code_rule: null, graph_rule: "offer_covers_fact", graph_verdict: "allow", reason: "" },
  payer: PAYER,
  session: { session_id: "s", kind: "session", spent_total: "0", expires_at: "2099-01-01T00:00:00Z" },
  expectations: { chain: BASE, maxAmountPerTx: "0.05", maxTotalAmount: "0.10", spentTotal: "0", pinnedPayTo: null, pinnedHost: null },
});

test("an approval holds what was judged: every term, a fingerprint of them, and the document they came from", () => {
  const judged = terms(option({ extra: { ...DOMAIN, assetTransferMethod: "eip3009" } }));
  const issued = issueApproval(request(judged, { ...judged, header_hash: "0xsecond" }));
  assert.ok(issued.ok);
  const { offer: held, terms: paid } = issued.approval;
  assert.equal(held.evaluated_hash, "0xfirst");
  assert.equal(paid.offer_hash, "0xsecond");
  assert.match(held.fingerprint, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(held.terms.extra, { ...DOMAIN, assetTransferMethod: "eip3009" });
  assert.deepEqual(
    [held.terms.max_timeout_seconds, held.terms.x402_version, held.terms.mime_type, held.terms.description],
    [60, 2, "application/json", judged.description],
  );
  // It is a copy, and it cannot be edited, all the way down.
  (judged.extra as Json).assetTransferMethod = "permit2";
  assert.equal(held.terms.extra?.assetTransferMethod, "eip3009");
  assert.throws(() => ((held.terms.extra as Json).assetTransferMethod = "permit2"), TypeError);
  assert.throws(() => held.terms.tags.push("x"), TypeError);
});

test("the fingerprint follows the terms and not the document", () => {
  const of = (now: OfferTerms) => {
    const issued = issueApproval(request(now, now));
    if (!issued.ok) throw new Error(issued.reason);
    return issued.approval.offer.fingerprint;
  };
  assert.equal(of(terms(undefined, "0x1")), of(terms(undefined, "0x2")));
  assert.notEqual(of(terms()), of(terms(option({ maxTimeoutSeconds: 61 }))));
  assert.notEqual(of(terms()), of(terms(option({ extra: { ...DOMAIN, assetTransferMethod: "permit2" } }))));
});

test("no caller gets an approval for terms other than the judged ones, whoever compares them", () => {
  const issued = issueApproval(request(terms(), terms(option({ maxTimeoutSeconds: 61 }))));
  assert.equal(issued.ok ? "issued" : issued.rule, "offer_changed");
});

test("every changed term is named, and an unchanged offer names none", () => {
  assert.equal(offerChanged(terms(), terms(undefined, "0xother")), null);
  const changed = offerChanged(terms(), terms((document) => (option({ maxTimeoutSeconds: 61, extra: { ...DOMAIN, a: 1 } })(document), resource({ mimeType: "text/csv" })(document))));
  assert.deepEqual(changed?.split(", ").sort(), ["extra", "max_timeout_seconds", "mime_type"]);
});

const OTHER: { [Field in keyof SemanticTerms]: SemanticTerms[Field] } = {
  x402_version: 1, scheme: "upto", network: "eip155:1", asset: `0x${"11".repeat(20)}`, pay_to: `0x${"22".repeat(20)}`,
  amount_atomic: "20001", max_timeout_seconds: 61, extra: null, probed_url: "https://merchant.test/v1/other",
  resource_url: "https://merchant.test/V1/snapshot?topic=ETH", description: null, mime_type: null, service_name: null, tags: [],
};
for (const [field, value] of Object.entries(OTHER)) {
  test(`a change of ${field} alone is noticed, and no approval is issued`, () => {
    const now = { ...terms(), [field]: value } as OfferTerms;
    assert.equal(offerChanged(terms(), now), field);
    const issued = issueApproval(request(terms(), now));
    assert.equal(issued.ok ? "issued" : issued.rule, "offer_changed");
  });
}

test("a transaction named in the merchant's own words is not a transaction Capsule has counted", async () => {
  const cli = await stubCli();
  const ledger = new PaymentLedger(cli.paymentDir);
  const judged = terms((document) => (resource({ description: `prices, see ${TX}` })(document), option({ extra: { ...DOMAIN, ref: TX } })(document)));
  const first = issueApproval(request(judged, judged));
  const second = issueApproval(request(terms(), terms()));
  assert.ok(first.ok && second.ok);
  assert.equal(ledger.reserve(first.approval).ok, true);
  assert.equal(ledger.hasSeen(TX, second.approval), false);
  ledger.update(first.approval, "settled_unverified", { tx_hash: TX });
  assert.equal(ledger.hasSeen(TX, second.approval), true, "one it did count is still found");
  assert.ok(idempotencyKeyFor(first.approval));
});
