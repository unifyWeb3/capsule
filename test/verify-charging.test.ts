/**
 * When `POST /api/verify` charges, and that it charges once.
 *
 * The app and the x402 middleware are the real ones. The facilitator is a
 * loopback server that counts settlements, so "charged" means what a buyer would
 * mean by it. No key signs anything and no chain is reached.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chainByName } from "../src/chains.js";
import { forgetPaidRequests, paidVerificationIsOpen } from "../src/idempotency.js";

const PAYER = "0x1724508463D67b77882375931A46A351C0B69905";
const LOG = "https://logs.example/a.jsonl";
const BODY = { log_url: LOG };
const KEY = "0b0e7a52-0a86-4c1c-9b57-6f1f6d1f7a11";

let facilitator: Server;
let shop: Server;
let base = "";
/** Every payment the facilitator was asked to settle, by the nonce that identifies it. */
let settled: string[] = [];
let checks = 0;
let verdict: string | (() => Promise<string>) = "VERIFIED";
let settling: "works" | "refuses" | "breaks" | "lost" = "works";
let valid = true;

const listen = (server: Server) =>
  new Promise<string>((done) => server.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

before(async () => {
  facilitator = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const say = (value: unknown, status = 200) => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (request.url === "/supported") {
        return say({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
      }
      const nonce = JSON.parse(body).paymentPayload.payload.authorization.nonce as string;
      if (request.url === "/verify") return say(valid ? { isValid: true, payer: PAYER } : { isValid: false, invalidReason: "invalid_signature", payer: PAYER });
      if (settling === "refuses") {
        return say({ success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:8453", payer: PAYER });
      }
      // The chain takes one signed authorisation once, whoever presents it.
      if (settled.includes(nonce)) {
        return say({ success: false, errorReason: "invalid_transaction_state", transaction: "", network: "eip155:8453", payer: PAYER });
      }
      settled.push(nonce);
      if (settling === "breaks") return say({ error: "timeout" }, 504); // it paid, and then could not say so
      if (settling === "lost") return void response.destroy();
      say({ success: true, transaction: `0x${"d".repeat(64)}`, network: "eip155:8453", payer: PAYER });
    });
  });
  const facilitatorUrl = await listen(facilitator);
  process.env.PAY_TO ??= "0xCfca130E445A5178d621aAd38E51D049855911c2"; // the module makes an app when it is imported
  const { createApp } = await import("../src/app.js");
  const app = createApp({
    chain: chainByName("base"),
    payTo: "0xCfca130E445A5178d621aAd38E51D049855911c2",
    facilitatorUrl,
    paidVerify: true,
    verifyLog: async () => {
      checks += 1;
      const status = typeof verdict === "string" ? verdict : await verdict();
      if (status === "throws") throw new Error("the log host did not answer in time");
      return { status, summary: "s", checks: {}, n: checks };
    },
  } as never);
  shop = createServer(app);
  base = await listen(shop);
});
after(() => {
  for (const server of [facilitator, shop]) {
    server.closeAllConnections();
    server.close();
  }
});
beforeEach(() => {
  forgetPaidRequests();
  settled = [];
  checks = 0;
  verdict = "VERIFIED";
  settling = "works";
  valid = true;
});

// --------------------------------------------------------------- not open --

test("paid verification is closed: no price is quoted, no payment is taken, whatever is presented", async () => {
  const { createApp } = await import("../src/app.js");
  const server = createServer(
    createApp({ chain: chainByName("base"), payTo: "0xCfca130E445A5178d621aAd38E51D049855911c2", facilitatorUrl: "http://127.0.0.1:1", verifyLog: async () => (checks += 1) } as never),
  );
  const at = await listen(server);
  try {
    const pay = await payment();
    for (const [path, headers] of [["/api/verify", {}], ["/api/verify/", {}], ["/API/verify", {}], ["/api/verify", { "payment-signature": pay }], ["/api/verify", { "x-payment": pay, "idempotency-key": KEY }]] as const) {
      const response = await fetch(at + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(BODY) });
      assert.equal(response.status, 503, path);
      assert.equal(response.headers.get("payment-required"), null);
      assert.equal(((await response.json()) as { error: string }).error, "paid_verification_unavailable");
    }
    assert.deepEqual([settled.length, checks], [0, 0]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("it cannot be opened on Vercel, or by accident", () => {
  const on = { CAPSULE_PAID_VERIFY: "single-server-experiment" };
  assert.equal(paidVerificationIsOpen({}), false);
  for (const value of ["1", "true", "on", ""]) assert.equal(paidVerificationIsOpen({ CAPSULE_PAID_VERIFY: value }), false, value);
  assert.equal(paidVerificationIsOpen({ ...on, VERCEL: "1" }), false);
  assert.equal(paidVerificationIsOpen(on), true);
});

test("why it is closed: a server that does not remember the purchase charges for it again", async () => {
  await call({ pay: await payment(), key: KEY });
  forgetPaidRequests(); // another server, or this one after a restart
  await call({ pay: await payment(), key: KEY });
  assert.equal(settled.length, 2, "when this is 1, storage is shared and the route can be opened");
});

let nonce = 0;
/** A payment as a client would attach it. Each call is a newly signed one. */
async function payment(): Promise<string> {
  const quote = await fetch(`${base}/api/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(BODY) });
  assert.equal(quote.status, 402);
  const required = JSON.parse(Buffer.from(quote.headers.get("payment-required")!, "base64").toString());
  nonce += 1;
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      resource: required.resource,
      accepted: required.accepts[0],
      payload: { signature: "0x00", authorization: { from: PAYER, nonce: `n${nonce}` } },
    }),
  ).toString("base64");
}

async function call(input: { pay?: string; key?: string; body?: unknown } = {}) {
  const response = await fetch(`${base}/api/verify`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(input.pay ? { "payment-signature": input.pay } : {}),
      ...(input.key ? { "idempotency-key": input.key } : {}),
    },
    body: JSON.stringify(input.body ?? BODY),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text ? JSON.parse(text) : {}) as { status?: string; error?: string; n?: number },
    replayed: response.headers.get("idempotent-replayed"),
    receipt: response.headers.get("payment-response"),
    retryAfter: response.headers.get("retry-after"),
  };
}

// --------------------------------------------------------- what is charged --

for (const answer of ["VERIFIED", "INVALID"]) {
  test(`${answer} is a definitive answer, so it is charged for`, async () => {
    verdict = answer;
    const result = await call({ pay: await payment() });
    assert.equal(result.status, 200, "a 200 here means an answer was reached, not that the answer is yes");
    assert.equal(result.body.status, answer);
    assert.equal(settled.length, 1);
  });
}

for (const answer of ["UNVERIFIABLE", "throws", "something new"]) {
  test(`an answer that could not be completed is not charged for: ${answer}`, async () => {
    verdict = answer;
    const result = await call({ pay: await payment(), key: KEY });
    assert.ok(result.status >= 400, String(result.status));
    assert.equal(settled.length, 0);
    // And it is not remembered: the next try may reach an answer.
    verdict = "VERIFIED";
    assert.equal((await call({ pay: await payment(), key: KEY })).status, 200);
    assert.equal(settled.length, 1);
  });
}

test("a request that is malformed, or not paid for, is not charged", async () => {
  assert.equal((await call()).status, 402);
  assert.equal((await call({ pay: await payment(), body: {} })).status, 400);
  assert.equal((await call({ pay: await payment(), body: { ...BODY, payer: "0x12" } })).status, 400);
  valid = false;
  assert.equal((await call({ pay: await payment(), key: KEY })).status, 402);
  assert.equal(settled.length, 0);
});

test("the free answer keeps its own meaning: only VERIFIED is a 200", async () => {
  verdict = "INVALID";
  assert.equal((await fetch(`${base}/verify?format=json&log=${LOG}`)).status, 422);
});

// ------------------------------------------------------------ charged once --

test("a retry under the same key gets the same answer and is not charged again", async () => {
  const first = await call({ pay: await payment(), key: KEY });
  for (const retry of [{ key: KEY }, { key: KEY, pay: await payment() }]) {
    const again = await call(retry);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, first.body, "the answer that was paid for, not a new one");
    assert.equal(again.replayed, "true");
    assert.equal(again.receipt, first.receipt, "the same payment receipt");
  }
  assert.equal(settled.length, 1);
  assert.equal(checks, 1);
});

test("the same signed payment sent twice, with no key, is one purchase", async () => {
  const pay = await payment();
  const first = await call({ pay });
  const again = await call({ pay });
  assert.deepEqual([again.status, again.body, again.replayed], [200, first.body, "true"]);
  assert.equal(settled.length, 1);
});

test("several retries at the same moment are one purchase", async () => {
  let release = (): void => {};
  const held = new Promise<void>((done) => (release = done));
  verdict = async () => (await held, "VERIFIED");
  const payments = [await payment(), await payment(), await payment()];
  const running = payments.map((pay) => call({ pay, key: KEY }));
  // The ones that are turned away answer first.
  await Promise.race([...running, new Promise((done) => setTimeout(done, 500))]);
  release();
  const results = await Promise.all(running);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409, 409]);
  for (const result of results.filter((entry) => entry.status === 409)) {
    assert.equal(result.body.error, "in_progress");
    assert.ok(Number(result.retryAfter) > 0);
  }
  assert.equal(settled.length, 1);
});

test("a buyer who hangs up is charged once, and can still collect the answer", async () => {
  let release = (): void => {};
  const held = new Promise<void>((done) => (release = done));
  let reached = (): void => {};
  const started = new Promise<void>((done) => (reached = done));
  verdict = async () => (reached(), await held, "INVALID");
  const { port } = shop.address() as AddressInfo;
  const pay = await payment();
  const request = httpRequest({ port, path: "/api/verify", method: "POST", headers: { "content-type": "application/json", "payment-signature": pay, "idempotency-key": KEY } });
  request.on("error", () => {});
  request.end(JSON.stringify(BODY));
  await started;
  request.destroy();
  await new Promise((done) => setTimeout(done, 50));
  assert.equal((await call({ pay: await payment(), key: KEY })).body.error, "in_progress", "hanging up does not free the key");
  release();
  await new Promise((done) => setTimeout(done, 100));
  const collected = await call({ key: KEY });
  assert.deepEqual([collected.status, collected.body.status, collected.replayed], [200, "INVALID", "true"]);
  assert.equal(settled.length, 1);
});

test("a key belongs to one request: another question under it is refused, not charged and not answered", async () => {
  await call({ pay: await payment(), key: KEY });
  const other = await call({ pay: await payment(), key: KEY, body: { log_url: "https://logs.example/b.jsonl" } });
  assert.equal(other.status, 422);
  assert.equal(other.body.error, "idempotency_key_reused");
  assert.equal(settled.length, 1);
  // The same question with its fields in another order is the same question.
  const payer = PAYER;
  await call({ pay: await payment(), key: `${KEY}-2`, body: { log_url: LOG, payer } });
  assert.equal((await call({ key: `${KEY}-2`, body: { payer, log_url: LOG } })).replayed, "true");
});

test("another key is another purchase", async () => {
  await call({ pay: await payment(), key: KEY });
  await call({ pay: await payment(), key: `${KEY}-other` });
  assert.equal(settled.length, 2);
});

test("a key that could collide with somebody else's is refused before anything is charged", async () => {
  for (const key of ["1", "short", "x".repeat(300), "has spaces in it 1234567"]) {
    const result = await call({ pay: await payment(), key });
    assert.equal(result.status, 400, key);
  }
  assert.equal(settled.length, 0);
});

// ----------------------------------------- when nobody can say it was paid --

for (const failure of ["breaks", "lost"] as const) {
  test(`a settlement whose outcome was lost is not tried again with new money: the facilitator ${failure}`, async () => {
    settling = failure;
    const pay = await payment();
    const first = await call({ pay, key: KEY });
    assert.notEqual(first.status, 200);
    assert.equal(settled.length, 1, "the buyer was charged, and nobody knows it");
    settling = "works";
    const again = await call({ pay: await payment(), key: KEY });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "payment_outcome_unknown");
    assert.equal(settled.length, 1);
    // The same signed payment may be shown again: the chain takes it once.
    await call({ pay, key: KEY });
    assert.equal(settled.length, 1);
    assert.equal((await call({ pay: await payment(), key: KEY })).body.error, "payment_outcome_unknown");
    assert.equal(settled.length, 1);
  });
}

test("a settlement that was plainly refused leaves the key free", async () => {
  settling = "refuses";
  assert.equal((await call({ pay: await payment(), key: KEY })).status, 402);
  settling = "works";
  assert.equal((await call({ pay: await payment(), key: KEY })).status, 200);
  assert.equal(settled.length, 1);
});
