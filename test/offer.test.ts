import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateOfferCode,
  parsePaymentRequired,
  probeOffer,
  resourceMatches,
  type OfferExpectations,
} from "../src/offer.js";
import type { OfferTerms } from "../src/lifecycle.js";
import { BASE, PAY_TO, offerServer, paymentRequired } from "./lifecycle-fixtures.js";

const HASH = `0x${"b".repeat(64)}`;
const URL = "https://capsule-phi-blond.vercel.app/v1/snapshot?topic=ETH";

function expectations(overrides: Partial<OfferExpectations> = {}): OfferExpectations {
  return {
    chain: BASE,
    maxAmountPerTx: "0.05",
    maxTotalAmount: "0.10",
    spentTotal: "0",
    pinnedPayTo: null,
    pinnedHost: null,
    ...overrides,
  };
}

function termsOf(document: unknown): OfferTerms {
  const parsed = parsePaymentRequired(document, {
    probedUrl: URL,
    headerHash: HASH,
    chain: BASE,
  });
  assert.ok(parsed.ok);
  return parsed.terms;
}

test("offer: a v2 402 document becomes one selected offer", () => {
  const terms = termsOf(paymentRequired({ url: URL }));
  assert.equal(terms.x402_version, 2);
  assert.equal(terms.resource_url, URL);
  assert.equal(terms.probed_url, URL);
  assert.equal(terms.amount_atomic, "20000");
  assert.equal(terms.amount_usd, "0.02");
  assert.equal(terms.asset_symbol, "USDC");
  assert.equal(terms.network, "eip155:8453");
  assert.equal(terms.pay_to, PAY_TO);
  assert.equal(terms.max_timeout_seconds, 60);
  assert.equal(terms.header_hash, HASH);
  assert.deepEqual(terms.tags, ["market-data", "agent-paid"]);
});

test("offer: a v1 402 document is read with the same contract", () => {
  const document = {
    x402Version: 1,
    accepts: [
      {
        scheme: "exact",
        network: BASE.network,
        maxAmountRequired: "20000",
        resource: URL,
        description: "Current price for one topic.",
        mimeType: "application/json",
        payTo: PAY_TO,
        maxTimeoutSeconds: 60,
        asset: BASE.assetAddress,
        extra: { name: BASE.eip712Name, version: BASE.eip712Version },
      },
    ],
  };
  const terms = termsOf(document);
  assert.equal(terms.x402_version, 1);
  assert.equal(terms.amount_atomic, "20000");
  assert.equal(terms.description, "Current price for one topic.");
  assert.equal(terms.resource_url, URL);
});

test("offer: an unrelated network is a block at parse time", () => {
  const parsed = parsePaymentRequired(
    paymentRequired({ url: URL, network: "eip155:1" }),
    { probedUrl: URL, headerHash: HASH, chain: BASE },
  );
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.equal(parsed.rule, "offer_network_mismatch");
});

test("offer: an unrelated asset is a block at parse time", () => {
  const parsed = parsePaymentRequired(
    paymentRequired({ url: URL, asset: `0x${"1".repeat(40)}` }),
    { probedUrl: URL, headerHash: HASH, chain: BASE },
  );
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.equal(parsed.rule, "offer_asset_mismatch");
});

test("offer: no `exact` scheme is a block", () => {
  const document = paymentRequired({ url: URL });
  (document.accepts as Array<Record<string, unknown>>)[0]!.scheme = "upto";
  const parsed = parsePaymentRequired(document, {
    probedUrl: URL,
    headerHash: HASH,
    chain: BASE,
  });
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.equal(parsed.rule, "offer_no_matching_accept");
});

test("offer: a non-integer amount is a block", () => {
  const parsed = parsePaymentRequired(
    paymentRequired({ url: URL, amount: "0.02" }),
    { probedUrl: URL, headerHash: HASH, chain: BASE },
  );
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.equal(parsed.rule, "offer_amount_invalid");
});

test("offer: the money rules allow an affordable, well-formed offer", () => {
  const result = evaluateOfferCode(termsOf(paymentRequired({ url: URL })), expectations());
  assert.equal(result.decision, "allow");
  assert.equal(result.rule, null);
});

test("offer: the per-transaction cap blocks before anything is signed", () => {
  const result = evaluateOfferCode(
    termsOf(paymentRequired({ url: URL })),
    expectations({ maxAmountPerTx: "0.01" }),
  );
  assert.equal(result.decision, "block");
  assert.equal(result.rule, "offer_amount_exceeds_per_tx");
});

test("offer: the session's remaining total blocks", () => {
  const result = evaluateOfferCode(
    termsOf(paymentRequired({ url: URL })),
    expectations({ maxTotalAmount: "0.10", spentTotal: "0.095" }),
  );
  assert.equal(result.decision, "block");
  assert.equal(result.rule, "offer_amount_exceeds_remaining");
});

test("offer: asset, network, payTo, timeout, resource and EIP-712 are each checked", () => {
  const base = termsOf(paymentRequired({ url: URL }));
  const cases: Array<[Partial<OfferTerms>, string]> = [
    [{ asset: `0x${"2".repeat(40)}` }, "offer_asset_mismatch"],
    [{ network: "eip155:1" }, "offer_network_mismatch"],
    [{ pay_to: `0x${"0".repeat(40)}` }, "offer_payto_invalid"],
    [{ pay_to: "not-an-address" }, "offer_payto_invalid"],
    [{ max_timeout_seconds: 0 }, "offer_timeout_invalid"],
    [{ max_timeout_seconds: 301 }, "offer_timeout_invalid"],
    [{ resource_url: "https://evil.example/v1/other" }, "offer_resource_mismatch"],
    [{ extra: { name: "Fake Coin", version: "2" } }, "offer_extra_mismatch"],
    [{ extra: { name: "USD Coin", version: "1" } }, "offer_extra_mismatch"],
  ];
  for (const [patch, rule] of cases) {
    const result = evaluateOfferCode({ ...base, ...patch }, expectations());
    assert.equal(result.decision, "block", `expected a block for ${rule}`);
    assert.equal(result.rule, rule);
  }
});

test("offer: the seller's payTo is pinned for the seller's own host", () => {
  const terms = termsOf(paymentRequired({ url: URL }));
  const result = evaluateOfferCode(
    terms,
    expectations({
      pinnedPayTo: PAY_TO,
      pinnedHost: "capsule-phi-blond.vercel.app",
    }),
  );
  assert.equal(result.decision, "allow");

  const substituted = evaluateOfferCode(
    { ...terms, pay_to: `0x${"3".repeat(40)}` },
    expectations({
      pinnedPayTo: PAY_TO,
      pinnedHost: "capsule-phi-blond.vercel.app",
    }),
  );
  assert.equal(substituted.decision, "block");
  assert.equal(substituted.rule, "offer_payto_invalid");
});

test("probe: the live 402 header is read without paying", async () => {
  const offer = await offerServer();
  try {
    const result = await probeOffer(offer.url, expectations());
    assert.equal(result.ok, true);
    assert.equal(result.http_status, 402);
    assert.equal(result.source, "header");
    assert.equal(result.terms?.amount_atomic, "20000");
    assert.match(result.header_hash ?? "", /^0x[0-9a-f]{64}$/);
  } finally {
    await offer.close();
  }
});

test("probe: a 200 is not an offer and blocks as unreadable", async () => {
  const server = await import("node:http").then(({ createServer }) =>
    createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"spot_usd":3100}');
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  try {
    const result = await probeOffer(
      `http://127.0.0.1:${address.port}/v1/snapshot`,
      expectations(),
    );
    assert.equal(result.ok, false);
    assert.equal(result.rule, "offer_unreadable");
    assert.equal(result.http_status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("offer: a path-level resource covers the query the buyer called (live catalog merchants state it this way)", () => {
  const called = "https://agent402.tools/api/crypto-price?coins=ETH&currency=usd";
  assert.equal(resourceMatches(called, "https://agent402.tools/api/crypto-price"), true);
  assert.equal(resourceMatches(called, "https://agent402.tools/api/crypto-price/"), true);
});

test("offer: a resource that states a query must match the probed query, in any order", () => {
  const called = "https://m.test/v1/snapshot?topic=ETH&unit=usd";
  assert.equal(resourceMatches(called, "https://m.test/v1/snapshot?unit=usd&topic=ETH"), true);
  assert.equal(resourceMatches(called, "https://m.test/v1/snapshot?topic=BTC&unit=usd"), false);
  assert.equal(resourceMatches(called, "https://m.test/v1/snapshot?topic=ETH"), false);
});

test("offer: a different origin or path is a different resource, whatever the query says", () => {
  const called = "https://agent402.tools/api/crypto-price?coins=ETH";
  assert.equal(resourceMatches(called, "https://agent402.tools/api/crypto-orderbook"), false);
  assert.equal(resourceMatches(called, "https://evil.example/api/crypto-price"), false);
  assert.equal(resourceMatches(called, "http://agent402.tools/api/crypto-price"), false);
  assert.equal(resourceMatches(called, "not a url"), false);
  assert.equal(resourceMatches("also not a url", "https://agent402.tools/api/crypto-price"), false);
});

test("probe: a transient network failure is retried, not reported as an unreadable offer", async () => {
  const document = paymentRequired({ url: URL });
  const header = Buffer.from(JSON.stringify(document), "utf8").toString("base64");
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) throw new TypeError("fetch failed");
    return new Response("", {
      status: 402,
      headers: { "payment-required": header },
    });
  }) as typeof fetch;
  const result = await probeOffer(URL, expectations(), fetchImpl);
  assert.equal(calls, 2, "the free 402 read was retried once");
  assert.equal(result.ok, true);
  assert.equal(result.source, "header");
  assert.equal(result.terms?.amount_atomic, "20000");
});
