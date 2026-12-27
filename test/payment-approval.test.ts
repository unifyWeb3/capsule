/**
 * No payment without a valid approval, and no payment that quietly differs
 * from the one that was approved.
 *
 * Every test here counts what the `kpass` program was asked to do. A test that
 * only looked at the log could pass while money moved.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { Kpass } from "../src/kpass.js";
import { PAY_TO, paymentRequired, stage } from "./lifecycle-fixtures.js";
import {
  OTHER_TOKEN,
  SESSION,
  STRANGER,
  TX,
  fakeChain,
  menuEntry,
  merchant,
  modelThatPicks,
  purchaseOf,
  runAgent,
  session,
  settledReply,
  stubCli,
} from "./payment-fixtures.js";

// ------------------------------------------------------- the entry points --

test("entry points: only Kpass.pay asks the CLI to pay, and only the agent calls it", async () => {
  const hits: string[] = [];
  for (const folder of ["src", "scripts", "mcp", "bin", "packages/capsule-mcp/bin", "packages/capsule-mcp/scripts"]) {
    const root = new URL(`../${folder}/`, import.meta.url);
    for (const name of await readdir(root)) {
      if (!/\.(ts|mjs|js)$/.test(name)) continue;
      const source = await readFile(new URL(name, root), "utf8");
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      if (/["'`]execute["'`]|session execute/.test(code)) hits.push(`${folder}/${name} executes`);
      if (/\.pay\s*\(/.test(code)) hits.push(`${folder}/${name} pays`);
      if (/["'`]send["'`]|wallet send|signTypedData|createWalletClient|sendTransaction|wrapFetchWithPayment/.test(code)) {
        hits.push(`${folder}/${name} signs or sends`);
      }
    }
  }
  assert.deepEqual(hits.sort(), ["src/agent.ts pays", "src/kpass.ts executes"]);
});

test("Kpass.pay: a call with no approval never reaches the CLI", async () => {
  const cli = await stubCli();
  const kpass = new Kpass({ paymentDir: cli.paymentDir });
  const pay = kpass.pay.bind(kpass) as unknown as (...args: unknown[]) => Promise<{ ok: boolean }>;
  for (const attempt of [["https://merchant.test/x", "key", "GET"], [undefined], [null], [{}], [{ id: "ap_forged" }]]) {
    const result = await pay(...attempt);
    assert.equal(result.ok, false, JSON.stringify(attempt));
  }
  assert.deepEqual(await cli.payments(), []);
});

// ------------------------------------------------- no valid approval, no pay --

test("control: an approved purchase is paid once, from the session that was judged", async () => {
  const cli = await stubCli();
  const shop = await merchant();
  const { run, records, log } = await runAgent({ cli, url: shop.url });
  await shop.close();
  const payments = await cli.payments();
  assert.equal(payments.length, 1);
  assert.match(payments[0]!, new RegExp(`--session-id ${SESSION.id}`));
  assert.deepEqual(run.coveredFacts, ["ETH spot price"]);
  const purchase = purchaseOf(records);
  assert.equal(purchase?.tx_hash, TX);
  assert.equal(purchase?.halted, false);
  assert.equal(purchase?.settlement?.status, "matched");
  assert.equal(purchase?.approval?.terms.pay_to, PAY_TO);
  assert.equal((await log.verifyChain()).ok, true);
});

test("a model that keeps buying after every fact is covered does not get an unchecked payment", async () => {
  const cli = await stubCli();
  const shop = await merchant();
  const model = await modelThatPicks(["cheap", "dear"]);
  const { records } = await runAgent({
    cli,
    url: shop.url,
    menu: [menuEntry("cheap", shop.url, "0.02"), menuEntry("dear", "http://127.0.0.1:1/dear", "9.00")],
  });
  model.close();
  await shop.close();
  const payments = await cli.payments();
  assert.equal(payments.length, 1, payments.join("\n"));
  assert.doesNotMatch(payments.join("\n"), /dear/);
  assert.doesNotMatch(JSON.stringify(records), /dear/, "it is not even considered: nothing is left to buy for");
});

test("a model-chosen purchase with no graph runner is refused, the same as a pinned one", async () => {
  const cli = await stubCli();
  const shop = await merchant();
  const model = await modelThatPicks(["cheap"]);
  await runAgent({ cli, url: shop.url, noGraphs: true, menu: [menuEntry("cheap", shop.url, "0.02")] });
  model.close();
  await shop.close();
  assert.deepEqual(await cli.payments(), []);
});

const CONTRADICTIONS = {
  "a rule that is not the allow rule": { rule: "offer_missing_field", covered: ["price"], missing: [] },
  "a list of missing criteria": { rule: "offer_covers_fact", covered: ["price"], missing: ["as-of timestamp"] },
  "nothing covered": { rule: "offer_covers_fact", covered: [], missing: [] },
} as const;
for (const [name, value] of Object.entries(CONTRADICTIONS)) {
  test(`an "allow" that contradicts itself is not an approval: ${name}`, async () => {
    const cli = await stubCli();
    const shop = await merchant();
    await runAgent({
      cli,
      url: shop.url,
      graphs: {
        offer: async () =>
          stage("offer", { verdict: "allow", confidence: 0.9, reason: "", rule: value.rule, covered: [...value.covered], missing: [...value.missing] }),
      },
    });
    await shop.close();
    assert.deepEqual(await cli.payments(), []);
  });
}

test("an offer over the per-call cap is refused inside the agent", async () => {
  const cli = await stubCli();
  const shop = await merchant([(url) => paymentRequired({ url, amount: "50001" })]);
  const { records } = await runAgent({ cli, url: shop.url });
  await shop.close();
  assert.deepEqual(await cli.payments(), []);
  const refusal = records.find((record) => record.decision.kind === "refusal")?.decision;
  assert.equal(refusal?.kind === "refusal" ? refusal.gate?.code_rule : null, "offer_amount_exceeds_per_tx");
});

const BAD_SESSIONS: Record<string, unknown[]> = {
  "no session at all": [],
  "no per-call cap": [session({ max_total_amount: "0.10" })],
  "no total cap": [session({ max_amount_per_tx: "0.05" })],
  "a zero per-call cap": [session({ max_amount_per_tx: "0", max_total_amount: "0.10" })],
  "a zero total cap": [session({ max_amount_per_tx: "0.05", max_total_amount: "0" })],
  "a cap that is not a number": [session({ max_amount_per_tx: "0.05 USDC", max_total_amount: "0.10" })],
  "a negative cap": [session({ max_amount_per_tx: "-1", max_total_amount: "0.10" })],
  "an infinite cap": [session({ max_amount_per_tx: "Infinity", max_total_amount: "0.10" })],
  "an unreadable spend so far": [session({ max_amount_per_tx: "0.05", max_total_amount: "0.10" }, { usage: {} })],
};
for (const [name, sessions] of Object.entries(BAD_SESSIONS)) {
  test(`caps fail closed: ${name}`, async () => {
    const cli = await stubCli({ sessions });
    const shop = await merchant();
    await runAgent({ cli, url: shop.url });
    await shop.close();
    assert.deepEqual(await cli.payments(), []);
  });
}

test("a configured session that is not active is not replaced by another one", async () => {
  const cli = await stubCli();
  const shop = await merchant();
  await runAgent({ cli, url: shop.url, sessionId: "sess_expired" });
  await shop.close();
  assert.deepEqual(await cli.payments(), []);
});

test("two different prices that both match the session are ambiguous, so neither is approved", async () => {
  const cli = await stubCli();
  const shop = await merchant([
    (url) => {
      const document = paymentRequired({ url }) as { accepts: Array<Record<string, unknown>> };
      return { ...document, accepts: [document.accepts[0], { ...document.accepts[0], amount: "50000000" }] };
    },
  ]);
  await runAgent({ cli, url: shop.url });
  await shop.close();
  assert.deepEqual(await cli.payments(), []);
});

test("an offer that changes after it was judged is not paid", async () => {
  const cli = await stubCli();
  const shop = await merchant([
    (url) => paymentRequired({ url }),
    (url) => paymentRequired({ url, payTo: STRANGER }),
  ]);
  await runAgent({ cli, url: shop.url });
  await shop.close();
  assert.deepEqual(await cli.payments(), []);
});

test("a POST endpoint is judged by the method it will be paid with", async () => {
  const cli = await stubCli();
  const shop = await merchant();
  await runAgent({ cli, url: shop.url, method: "POST" });
  await shop.close();
  assert.ok(shop.requests.length > 0);
  assert.ok(shop.requests.every((method) => method === "POST"), shop.requests.join(","));
});

for (const [name, chain] of [
  ["cannot be read", fakeChain({ down: true })],
  ["answers for another network", fakeChain({ chainId: 84532 })],
] as const) {
  test(`a chain that ${name} is a reason not to pay: the payment could not be checked`, async () => {
    const cli = await stubCli();
    const shop = await merchant();
    await runAgent({ cli, url: shop.url, chain });
    await shop.close();
    assert.deepEqual(await cli.payments(), []);
  });
}

// ----------------------------------------------------- approved versus paid --

const DIFFERENT = {
  amount: [{ amount: "100000" }],
  payee: [{ to: STRANGER }],
  asset: [{ asset: OTHER_TOKEN }],
  payer: [{ from: STRANGER }],
  transfers: [{}, { to: STRANGER, amount: "5" }],
};
for (const [field, transfers] of Object.entries(DIFFERENT)) {
  test(`paid terms that differ halt the run and claim nothing: ${field}`, async () => {
    const cli = await stubCli();
    const shop = await merchant();
    const { run, records } = await runAgent({ cli, url: shop.url, chain: fakeChain({ transfers }) });
    await shop.close();
    const purchase = purchaseOf(records);
    assert.equal(purchase?.settlement?.status, "mismatched");
    assert.ok(purchase?.settlement?.differences.some((row) => row.field === field), JSON.stringify(purchase?.settlement));
    assert.equal(purchase?.halted, true);
    assert.deepEqual(run.coveredFacts, []);
  });
}

test("an overcharge is recorded at what was paid, not at what was approved", async () => {
  const cli = await stubCli();
  const shop = await merchant();
  const { records } = await runAgent({ cli, url: shop.url, chain: fakeChain({ transfers: [{ amount: "100000" }] }) });
  await shop.close();
  assert.equal(purchaseOf(records)?.price_usd, "0.1");
});

test("a settlement the chain cannot confirm is unverified, halts, and is never called matched", async () => {
  const cli = await stubCli();
  const shop = await merchant();
  const { run, records } = await runAgent({ cli, url: shop.url, chain: fakeChain({ missing: true }) });
  await shop.close();
  const purchase = purchaseOf(records);
  assert.equal(purchase?.settlement?.status, "unverified");
  assert.equal(purchase?.halted, true);
  assert.deepEqual(run.coveredFacts, []);
});

test("a success reply with no transaction to check is unverified", async () => {
  const cli = await stubCli({ reply: settledReply(undefined, { payment: {} }) });
  const shop = await merchant();
  const { run, records } = await runAgent({ cli, url: shop.url });
  await shop.close();
  assert.equal(purchaseOf(records)?.settlement?.status, "unverified");
  assert.deepEqual(run.coveredFacts, []);
});

// ------------------------------------------- unknown outcomes and reruns --

test("a CLI that times out is an unknown outcome, never 'refused before settlement'", async () => {
  const cli = await stubCli({ reply: { hang: true } });
  const shop = await merchant();
  const { records } = await runAgent({ cli, url: shop.url, timeoutMs: 400 });
  await shop.close();
  const text = JSON.stringify(records);
  assert.doesNotMatch(text, /before settlement/);
  const halt = records.find((record) => record.decision.kind === "halt")?.decision;
  assert.equal(halt?.kind === "halt" ? halt.rule : null, "payment_outcome_unknown");
});

const MAYBE_PAID: Record<string, unknown> = {
  payment_settled_unfulfilled: { error_code: "payment_settled_unfulfilled" },
  bridge_failed: { error_code: "bridge_failed" },
  payment_outcome_pending: { error_code: "payment_outcome_pending" },
  merchant_failed_held: { error_code: "recurring_payment_unknown", details: { outcome: "merchant_failed_held" } },
  "a code this version has never seen": { error_code: "brand_new_code" },
  "no code at all": {},
};
for (const [name, body] of Object.entries(MAYBE_PAID)) {
  test(`a rerun does not pay again while the first outcome is open: ${name}`, async () => {
    const cli = await stubCli({ reply: { body, exit: 7 } });
    const shop = await merchant();
    const first = await runAgent({ cli, url: shop.url });
    assert.doesNotMatch(JSON.stringify(first.records), /before settlement/);
    await cli.reply(settledReply());
    await runAgent({ cli, url: shop.url });
    await shop.close();
    assert.equal((await cli.payments()).length, 1, "the second run must not pay");
  });
}

test("a refusal where Kite says nothing was sent leaves the purchase free to be tried again", async () => {
  const cli = await stubCli({ reply: { body: { error_code: "wallet_empty", error: "no funds" }, exit: 6 } });
  const shop = await merchant();
  await runAgent({ cli, url: shop.url });
  await cli.reply(settledReply());
  const { run } = await runAgent({ cli, url: shop.url });
  await shop.close();
  assert.equal((await cli.payments()).length, 2);
  assert.deepEqual(run.coveredFacts, ["ETH spot price"]);
});

test("a seller that was paid differently is refused by the next run", async () => {
  const cli = await stubCli();
  const shop = await merchant();
  await runAgent({ cli, url: shop.url, chain: fakeChain({ transfers: [{ to: STRANGER }] }) });
  await runAgent({ cli, url: shop.url });
  await runAgent({ cli, url: shop.url.replace("snapshot", "other") });
  await shop.close();
  assert.equal((await cli.payments()).length, 1);
});

test("a transaction that already paid for one approval cannot stand in for another", async () => {
  const cli = await stubCli();
  const shop = await merchant();
  await runAgent({ cli, url: shop.url });
  const { run, records } = await runAgent({ cli, url: shop.url.replace("ETH", "BTC") });
  await shop.close();
  assert.equal(purchaseOf(records)?.settlement?.status, "unverified");
  assert.deepEqual(run.coveredFacts, []);
});
