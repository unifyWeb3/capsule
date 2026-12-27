/**
 * The gate, over HTTP.
 *
 * The rules are covered in gate-check.test.ts. This is about the route: it
 * answers a pasted document, refuses input that is not one, moves no money,
 * and is rate limited like the other open endpoints.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

process.env.PAY_TO ??= "0xCfca130E445A5178d621aAd38E51D049855911c2";
process.env.SETTLEMENT_CHAIN ??= "base";

const { createApp } = await import("../src/app.js");
const { BASE_MAINNET } = await import("../src/chains.js");
const { resetRateLimits } = await import("../src/rate-limit.js");
const { paymentRequired } = await import("./lifecycle-fixtures.js");

let server: Server;
let base: string;
const URL = "https://merchant.test/v1/snapshot?topic=ETH";

before(async () => {
  const app = createApp({
    chain: BASE_MAINNET,
    payTo: process.env.PAY_TO!,
    facilitatorUrl: "https://facilitator.pieverse.io/v2",
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function post(body: unknown): Promise<Response> {
  return fetch(`${base}/api/gate-check`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("POST /api/gate-check: a valid offer is allowed, and the answer is never cached", async () => {
  resetRateLimits();
  const response = await post({
    document: paymentRequired({ url: URL }),
    probed_url: URL,
    per_tx_usd: "0.05",
    total_usd: "0.10",
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const answer = (await response.json()) as { decision: string; rule: string | null };
  assert.equal(answer.decision, "allow");
  assert.equal(answer.rule, null);
});

test("POST /api/gate-check: an offer over the cap is blocked, with the rule named", async () => {
  resetRateLimits();
  const response = await post({
    document: paymentRequired({ url: URL, amount: "600000" }),
    probed_url: URL,
    per_tx_usd: "0.05",
    total_usd: "10",
  });
  assert.equal(response.status, 200);
  const answer = (await response.json()) as { decision: string; rule: string };
  assert.equal(answer.decision, "block");
  assert.equal(answer.rule, "offer_amount_exceeds_per_tx");
});

test("POST /api/gate-check: input that is not a document is a 400, not a verdict", async () => {
  resetRateLimits();
  for (const body of [{}, { document: "{nope" }, { document: paymentRequired({ url: URL }), per_tx_usd: "lots" }]) {
    const response = await post(body);
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 60));
    const payload = (await response.json()) as { error: string };
    assert.equal(payload.error, "invalid_request");
  }
});

test("POST /api/gate-check: a metadata-service URL in the document is judged as text", async () => {
  resetRateLimits();
  const hostile = paymentRequired({ url: "http://169.254.169.254/latest/meta-data" });
  const response = await post({ document: hostile, probed_url: "http://169.254.169.254/latest/meta-data" });
  assert.equal(response.status, 200);
  const answer = (await response.json()) as { decision: string };
  // It is judged on its terms like any other offer. That nothing is requested
  // is pinned separately, on the module's imports, in gate-check.test.ts.
  assert.ok(["allow", "block"].includes(answer.decision));
});

test("POST /api/gate-check: a caller is limited to 60 a minute", async () => {
  resetRateLimits();
  const doc = { document: paymentRequired({ url: URL }), probed_url: URL };
  let limited = 0;
  for (let i = 0; i < 62; i += 1) {
    const response = await post(doc);
    if (response.status === 429) limited += 1;
  }
  assert.ok(limited >= 1, "no request was limited");
  resetRateLimits();
});
