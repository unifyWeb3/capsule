/**
 * Closing an open payment attempt.
 *
 * The attempts here are made by the real `Kpass` against a stub CLI, so every
 * test can count how often the CLI was asked to pay. The chain is a plain object.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { idempotencyKeyFor, issueApproval, type PaymentApproval } from "../src/approval.js";
import { Kpass } from "../src/kpass.js";
import { parsePaymentRequired } from "../src/offer.js";
import { PaymentLedger } from "../src/payment-ledger.js";
import { resolveAttempt, type Resolution, type ResolutionReader, type TransferOut } from "../src/payment-resolution.js";
import { ChainReader } from "../src/proof.js";
import { BASE, paymentRequired } from "./lifecycle-fixtures.js";
import { OTHER_TOKEN, PAYER, STRANGER, TX, fakeChain, stubCli, type Cli, type CliReply } from "./payment-fixtures.js";

const MINUTE = 60_000;
const REASON = "checked on basescan and in kpass activity";
const URL_ = "https://merchant.test/v1/snapshot?topic=ETH";

function approve(url = URL_, now?: number): PaymentApproval {
  const parsed = parsePaymentRequired(paymentRequired({ url }), { probedUrl: url, headerHash: "0xhash", chain: BASE });
  if (!parsed.ok) throw new Error(parsed.reason);
  const issued = issueApproval({
    judged: parsed.terms,
    terms: parsed.terms,
    method: "GET",
    fact: "ETH spot price",
    gate: { decision: "allow", actor: "code+graph", code_rule: null, graph_rule: "offer_covers_fact", graph_verdict: "allow", reason: "" },
    payer: PAYER,
    session: { session_id: "sess_dedicated", kind: "session", spent_total: "0", expires_at: "2099-01-01T00:00:00Z" },
    expectations: { chain: BASE, maxAmountPerTx: "0.05", maxTotalAmount: "0.10", spentTotal: "0", pinnedPayTo: null, pinnedHost: null },
    now,
  });
  if (!issued.ok) throw new Error(issued.reason);
  return issued.approval;
}

const UNKNOWN: CliReply = { body: { error_code: "payment_outcome_pending" }, exit: 7 };

/** An attempt whose outcome is open, made by a CLI that would not say. */
async function openAttempt(reply: CliReply = UNKNOWN) {
  const cli = await stubCli({ reply });
  const approval = approve();
  const kpass = new Kpass({ paymentDir: cli.paymentDir });
  await kpass.pay(approval);
  return { cli, approval, kpass, ledger: new PaymentLedger(cli.paymentDir) };
}

function reader(input: { chain?: ReturnType<typeof fakeChain>; paidAt?: number; out?: TransferOut[] | "down" } = {}) {
  const scans: number[][] = [];
  const value: ResolutionReader = {
    ...(input.chain ?? fakeChain()),
    blockTime: async () => input.paidAt ?? Date.now(),
    transfersOut: async (_wallet, from, to) => {
      scans.push([from, to]);
      if (input.out === "down") throw new Error("connect ECONNREFUSED");
      return input.out ?? [];
    },
  };
  return { scans, of: () => value };
}

type Args = Partial<Parameters<typeof resolveAttempt>[0]>;
const later = (approval: PaymentApproval, minutes = 120) => Date.parse(approval.issued_at) + minutes * MINUTE;
const resolve = (made: Awaited<ReturnType<typeof openAttempt>>, args: Args) =>
  resolveAttempt({
    ledger: made.ledger,
    attemptId: made.approval.id,
    outcome: "settlement-unknown",
    reason: REASON,
    operator: "tester",
    reader: reader().of,
    now: later(made.approval),
    ...args,
  });
const ruleOf = (result: Awaited<ReturnType<typeof resolveAttempt>>) => (result.ok ? "resolved" : result.rule);
/** Presents a fresh approval for a purchase, and says what stopped it. */
const buyAgain = async (made: Awaited<ReturnType<typeof openAttempt>>, url = URL_) => {
  const result = await made.kpass.pay(approve(url));
  return result.ok ? "paid" : result.error_code;
};
const files = async (cli: Cli) => (await readdir(cli.paymentDir)).sort();
const decision = (approval: PaymentApproval, patch: Record<string, unknown> = {}) =>
  JSON.stringify({ status: "decided", updates: [{ payment_id: "pay_1", key: idempotencyKeyFor(approval), outcome: "not_charged_released", ...patch }] });

test("resolving adds a record with the reason, the time and the operator, and leaves the attempt byte for byte", async () => {
  const made = await openAttempt();
  const [openName] = await files(made.cli);
  const before = await readFile(path.join(made.cli.paymentDir, openName!), "utf8");
  const now = later(made.approval);
  const result = await resolve(made, { now });
  assert.equal(result.ok, true);
  assert.deepEqual(await files(made.cli), [openName, `resolution-${made.approval.id}.json`]);
  assert.equal(await readFile(path.join(made.cli.paymentDir, openName!), "utf8"), before);
  const record = JSON.parse(await readFile(path.join(made.cli.paymentDir, `resolution-${made.approval.id}.json`), "utf8"));
  assert.equal(record.reason, REASON);
  assert.equal(record.operator, "tester");
  assert.equal(record.resolved_at, new Date(now).toISOString());
  assert.equal(record.previous_state, "outcome_unknown");
  assert.equal(record.classification, "settlement_unknown");
  assert.equal(record.verified, false);
});

test("an attempt can be resolved once, and the first resolution is not changed", async () => {
  const made = await openAttempt();
  assert.equal((await resolve(made, {})).ok, true);
  const file = path.join(made.cli.paymentDir, `resolution-${made.approval.id}.json`);
  const first = await readFile(file, "utf8");
  assert.equal(ruleOf(await resolve(made, { reason: "a different story" })), "already_resolved");
  assert.equal(await readFile(file, "utf8"), first);
});

test("two people closing one attempt at once: one succeeds", async () => {
  const made = await openAttempt();
  const results = await Promise.all([1, 2, 3].map((n) => resolve(made, { ledger: new PaymentLedger(made.cli.paymentDir), operator: `person ${n}` })));
  assert.equal(results.filter((result) => result.ok).length, 1);

  // The file itself refuses a second writer, whatever was checked before it.
  const other = await openAttempt();
  const record = (operator: string) => ({ operator }) as unknown as Resolution;
  assert.equal(other.ledger.recordResolution(other.approval, record("first")).ok, true);
  assert.equal(other.ledger.recordResolution(other.approval, record("second")).ok, false);
  assert.match(await readFile(path.join(other.cli.paymentDir, `resolution-${other.approval.id}.json`), "utf8"), /first/);
});

test("an interrupted resolution is finished, not repeated", async () => {
  const made = await openAttempt();
  await writeFile(path.join(made.cli.paymentDir, `resolution-${made.approval.id}.json`), '{"classification":"confirmed_unpaid"}');
  assert.equal(await buyAgain(made), "payment_unresolved", "half a resolution allows nothing");
  assert.equal(ruleOf(await resolve(made, {})), "already_resolved");
  assert.ok((await files(made.cli)).includes(`resolved-${made.approval.id}.json`));
});

test("a resolution that cannot be read releases nothing", async () => {
  for (const text of ["", "{}", '{"classification":"assumed_paid"}', '{"classification":"SETTLEMENT_UNKNOWN"}']) {
    const made = await openAttempt();
    await writeFile(path.join(made.cli.paymentDir, `resolution-${made.approval.id}.json`), text);
    assert.equal(ruleOf(await resolve(made, {})), "already_resolved");
    assert.notEqual(await buyAgain(made), "paid", text);
    assert.equal((await made.cli.payments()).length, 1, text);
  }
});

test("ids that are wrong, unknown or finished are refused, and nothing is written", async () => {
  const made = await openAttempt();
  const before = await files(made.cli);
  for (const id of ["", "ap_", "ap_1", "../../etc/passwd", `${made.approval.id}/../x`, `${made.approval.id}.json`, made.approval.id.toUpperCase()]) {
    assert.equal(ruleOf(await resolve(made, { attemptId: id })), "attempt_id_invalid", id);
  }
  assert.equal(ruleOf(await resolve(made, { attemptId: "ap_00000000-0000-0000-0000-000000000000" })), "attempt_unknown");
  assert.deepEqual(await files(made.cli), before);

  const refused = await openAttempt({ body: { error_code: "wallet_empty" }, exit: 6 });
  assert.equal(ruleOf(await resolve(refused, {})), "attempt_not_open");
});

test("a reason, an operator and a known outcome are all required", async () => {
  const made = await openAttempt();
  assert.equal(ruleOf(await resolve(made, { reason: "  " })), "reason_missing");
  assert.equal(ruleOf(await resolve(made, { operator: "" })), "operator_missing");
  for (const outcome of ["refunded", "assumed-paid", "assumed_paid", ""]) {
    assert.equal(ruleOf(await resolve(made, { outcome })), "outcome_invalid", outcome);
  }
  assert.equal(made.ledger.openAttempts().length, 1);
});

test("an attempt that may still be running cannot be closed", async () => {
  const made = await openAttempt();
  assert.equal(ruleOf(await resolve(made, { now: later(made.approval, 9) })), "attempt_may_be_running");
});

// ------------------------------------------------------ settlement unknown --

test("settlement-unknown is final: the purchase is never bought again, whatever is presented", async () => {
  const made = await openAttempt();
  assert.equal(ruleOf(await resolve(made, {})), "resolved");
  await made.cli.reply({ body: { status: "success", payment: { payment_response: { reference: TX } } } });
  for (const [name, url] of [
    ["the same address", URL_],
    ["the same address written differently", "https://MERCHANT.test/v1/snapshot/?topic=ETH#now"],
  ] as const) assert.equal(await buyAgain(made, url), "payment_settlement_unknown", name);
  // A later run, on a new object, reads the same files.
  const later_ = await new Kpass({ paymentDir: made.cli.paymentDir }).pay(approve());
  assert.equal(later_.ok ? "paid" : later_.error_code, "payment_settlement_unknown");
  // Evidence that turns up afterwards does not reopen it.
  const passportResult = decision(made.approval);
  assert.equal(ruleOf(await resolve(made, { outcome: "unpaid", passportResult })), "already_resolved");
  assert.equal(ruleOf(await resolve(made, { outcome: "paid", txHash: TX })), "already_resolved");
  assert.equal(await buyAgain(made), "payment_settlement_unknown");
  assert.equal((await made.cli.payments()).length, 1, "only the original attempt ever reached the CLI");
});

test("settlement-unknown says neither paid, nor unpaid, nor verified", async () => {
  const made = await openAttempt();
  const result = await resolve(made, {});
  assert.ok(result.ok);
  const { reason, ...said } = result.ok ? result.resolution : ({} as Resolution);
  assert.equal(said.verified, false);
  assert.deepEqual(said.evidence, {});
  assert.doesNotMatch(JSON.stringify(said), /unpaid|confirmed|assumed|refund/i);
});

test("settlement-unknown holds the purchase and not the shop: another purchase there is still possible", async () => {
  const made = await openAttempt();
  await resolve(made, {});
  await made.cli.reply({ body: { status: "success", payment: { payment_response: { reference: TX } } } });
  assert.equal(await buyAgain(made, "https://merchant.test/v1/other"), "paid");
});

test("the same purchase is recognised with its parameters in another order", async () => {
  const cli = await stubCli({ reply: UNKNOWN });
  const kpass = new Kpass({ paymentDir: cli.paymentDir });
  await kpass.pay(approve("https://merchant.test/p?a=1&b=2"));
  const again = await kpass.pay(approve("https://merchant.test/p?b=2&a=1"));
  assert.equal(again.ok ? "paid" : again.error_code, "payment_unresolved");
});

test("an answer that arrives after settlement-unknown changes nothing", async () => {
  const made = await openAttempt();
  await resolve(made, {});
  const [openName] = await files(made.cli);
  const before = await readFile(path.join(made.cli.paymentDir, openName!), "utf8");
  for (const state of ["not_sent", "settled_as_approved", "outcome_unknown"] as const) made.ledger.update(made.approval, state);
  assert.equal(await readFile(path.join(made.cli.paymentDir, openName!), "utf8"), before);
  assert.equal(await buyAgain(made), "payment_settlement_unknown");
});

// ------------------------------------------------------------------ unpaid --

test("unknown outcome: the operator's word alone never makes it unpaid", async () => {
  const made = await openAttempt();
  assert.equal(ruleOf(await resolve(made, { outcome: "unpaid" })), "evidence_missing");
  assert.equal(made.ledger.openAttempts().length, 1, "it still blocks");
});

test("unpaid needs the chain and the Passport to agree, over a window that has closed", async () => {
  const made = await openAttempt();
  const passportResult = decision(made.approval);
  assert.equal(ruleOf(await resolve(made, { outcome: "unpaid", passportResult, now: later(made.approval, 30) })), "evidence_too_early");
  const chain = reader();
  const result = await resolve(made, { outcome: "unpaid", passportResult, reader: chain.of });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.resolution.classification, "confirmed_unpaid");
  assert.equal(result.resolution.verified, true);
  const [from, to] = chain.scans[0]!;
  assert.ok(from! < Date.parse(made.approval.issued_at) && to! >= Date.parse(made.approval.issued_at) + 60 * MINUTE);
});

test("unpaid is refused when the Passport's result is for another payment, says otherwise, or is not a result", async () => {
  const made = await openAttempt();
  for (const passportResult of [
    decision(made.approval, { key: "another" }),
    decision(made.approval, { outcome: "charged" }),
    decision(made.approval, { outcome: "under_review" }),
    "{}",
    "null",
    "not json",
  ]) {
    assert.equal(ruleOf(await resolve(made, { outcome: "unpaid", passportResult })), "evidence_unverified", passportResult);
  }
});

test("unpaid is refused when money left the wallet, in any token, and nothing explains it", async () => {
  const made = await openAttempt();
  const passportResult = decision(made.approval);
  const out = [{ tx_hash: TX, asset: OTHER_TOKEN, to: STRANGER, amount_atomic: "5" }];
  assert.equal(ruleOf(await resolve(made, { outcome: "unpaid", passportResult, reader: reader({ out }).of })), "evidence_contradicts");
  // The same transfer, once another attempt accounts for it, is not evidence against this one.
  const other = approve("https://merchant.test/v1/other");
  await made.cli.reply({ body: { status: "success", payment: { payment_response: { reference: TX } } } });
  await made.kpass.pay(other);
  assert.equal(ruleOf(await resolve(made, { outcome: "unpaid", passportResult, reader: reader({ out }).of })), "resolved");
});

test("unpaid is refused when the chain cannot be scanned, or is another chain", async () => {
  const made = await openAttempt();
  const passportResult = decision(made.approval);
  assert.equal(ruleOf(await resolve(made, { outcome: "unpaid", passportResult, reader: reader({ out: "down" }).of })), "evidence_unverified");
  const elsewhere = reader({ chain: fakeChain({ chainId: 84532 }) });
  assert.equal(ruleOf(await resolve(made, { outcome: "unpaid", passportResult, reader: elsewhere.of })), "evidence_unverified");
});

// -------------------------------------------------------------------- paid --

test("paid: the transaction is compared with the approval", async () => {
  const made = await openAttempt();
  assert.equal(ruleOf(await resolve(made, { outcome: "paid" })), "evidence_missing");
  const paidAt = Date.parse(made.approval.issued_at) + MINUTE;
  const result = await resolve(made, { outcome: "paid", txHash: TX, reader: reader({ paidAt }).of });
  assert.equal(result.ok && result.resolution.classification, "confirmed_paid");
});

test("paid, but not what was approved, is recorded as that", async () => {
  const made = await openAttempt();
  const chain = reader({ paidAt: Date.parse(made.approval.issued_at) + MINUTE, chain: fakeChain({ transfers: [{ to: STRANGER }] }) });
  const result = await resolve(made, { outcome: "paid", txHash: TX, reader: chain.of });
  assert.equal(result.ok && result.resolution.classification, "confirmed_paid_differently");
  // Nobody knew this until now, so this is where the seller is refused.
  assert.equal(await buyAgain(made, "https://merchant.test/v1/other"), "seller_blocked");
});

test("paid is refused for a transaction that cannot be this payment", async () => {
  const made = await openAttempt();
  const paidAt = Date.parse(made.approval.issued_at) + MINUTE;
  // The reason is checked too: a transaction nobody could read must not be
  // reported as one that was read and belongs to somebody else.
  const cases: Array<[string, ReturnType<typeof reader>, RegExp]> = [
    ["one the chain does not have", reader({ paidAt, chain: fakeChain({ missing: true }) }), /^(?!that transaction is not a payment).+/],
    ["one nobody can read", reader({ paidAt, chain: fakeChain({ down: true }) }), /^(?!that transaction is not a payment).+/],
    ["one from another wallet", reader({ paidAt, chain: fakeChain({ transfers: [{ from: STRANGER }] }) }), /^that transaction is not a payment from/],
    ["one from last month", reader({ paidAt: paidAt - 30 * 24 * 60 * MINUTE }), /does not fit an attempt/],
    ["one from the next day", reader({ paidAt: paidAt + 24 * 60 * MINUTE }), /does not fit an attempt/],
  ];
  for (const [name, chain, reason] of cases) {
    const result = await resolve(made, { outcome: "paid", txHash: TX, reader: chain.of });
    assert.equal(ruleOf(result), "evidence_unverified", name);
    assert.match(result.ok ? "" : result.reason, reason, name);
  }
  assert.equal(made.ledger.openAttempts().length, 1);
});

test("one transaction cannot close two attempts", async () => {
  const made = await openAttempt();
  const paidAt = Date.parse(made.approval.issued_at) + MINUTE;
  assert.equal(ruleOf(await resolve(made, { outcome: "paid", txHash: TX, reader: reader({ paidAt }).of })), "resolved");
  const second = approve("https://merchant.test/v1/other");
  await made.kpass.pay(second);
  assert.equal(ruleOf(await resolve(made, { attemptId: second.id, outcome: "paid", txHash: TX, reader: reader({ paidAt }).of, now: later(second) })), "evidence_unverified");
});

// ------------------------------------------------- what resolving does not do --

test("resolving never pays or calls the CLI, and after a certain outcome a new purchase needs a new approval", async () => {
  const made = await openAttempt();
  assert.equal((await made.cli.payments()).length, 1, "the attempt itself");
  assert.equal(ruleOf(await resolve(made, { outcome: "unpaid", passportResult: decision(made.approval) })), "resolved");
  assert.equal((await made.cli.payments()).length, 1, "resolving made no payment");
  assert.doesNotMatch(await readFile(new URL("../src/payment-resolution.ts", import.meta.url), "utf8"), /from "\.\/kpass\.js"|child_process/);

  const old = await made.kpass.pay(made.approval);
  assert.equal(old.ok ? null : old.error_code, "approval_reused");
  assert.equal((await made.cli.payments()).length, 1);

  const fresh = approve();
  await made.cli.reply({ body: { status: "success", payment: { payment_response: { reference: TX } } } });
  assert.equal((await made.kpass.pay(fresh)).ok, true);
  const [first, second] = await made.cli.payments();
  assert.notEqual(/--idempotency-key (\S+)/.exec(first!)![1], /--idempotency-key (\S+)/.exec(second!)![1]);
});

test("until it is resolved, the refusal names the attempt and the command", async () => {
  const made = await openAttempt();
  const again = await made.kpass.pay(approve());
  assert.equal(again.ok ? null : again.error_code, "payment_unresolved");
  assert.ok(!again.ok && again.error!.includes(made.approval.id) && again.error!.includes("payments:resolve"));
});

test("a payment that differed keeps its seller refused after the attempt is closed", async () => {
  const made = await openAttempt();
  made.ledger.settle(made.approval, {
    status: "mismatched", tx_hash: TX, differences: [], observed: null, reason: "x", checked_at: "",
  });
  assert.equal(ruleOf(await resolve(made, {})), "resolved");
  assert.equal(await buyAgain(made), "seller_blocked");
});

test("a late answer cannot overwrite the attempt that took its place", async () => {
  const made = await openAttempt();
  await resolve(made, { outcome: "unpaid", passportResult: decision(made.approval) });
  const fresh = approve();
  await made.cli.reply(UNKNOWN);
  await made.kpass.pay(fresh);
  made.ledger.update(made.approval, "not_sent");
  assert.deepEqual(made.ledger.openAttempts().map((entry) => entry.approval.id), [fresh.id]);

  // The same when the first one had finished on its own, and nobody closed it.
  const other = await openAttempt();
  other.ledger.update(other.approval, "not_sent");
  const next = approve();
  await other.kpass.pay(next);
  other.ledger.update(other.approval, "not_sent");
  assert.deepEqual(other.ledger.openAttempts().map((entry) => entry.approval.id), [next.id]);
});

// --------------------------------------------------------------- the command --

const SCRIPT = fileURLToPath(new URL("../scripts/resolve-payment.ts", import.meta.url));
function command(dir: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      ["--import", "tsx", SCRIPT, ...args],
      { env: { PATH: process.env.PATH, CAPSULE_PAYMENT_DIR: dir, BASE_RPC_URL: "http://127.0.0.1:9" } },
      (error, stdout, stderr) => done({ code: typeof error?.code === "number" ? error.code : 0, out: stdout + stderr }),
    );
  });
}

test("the command lists open attempts, and refuses what it is not told", async () => {
  const made = await openAttempt();
  const dir = made.cli.paymentDir;
  const list = await command(dir, []);
  assert.equal(list.code, 0);
  assert.match(list.out, new RegExp(made.approval.id));
  const usage: string[][] = [
    [made.approval.id],
    [made.approval.id, "--outcome", "settlement-unknown"],
    ["nonsense", "--outcome", "settlement-unknown", "--reason", "x"],
    [made.approval.id, "--outcome", "settlement-unknown", "--reason", "x", "--force"],
    [made.approval.id, "--outcome", "assumed-paid", "--reason", "x"],
  ];
  // Together: each one starts a process, which is slow on a busy machine.
  const codes = await Promise.all(usage.map(async (args) => (await command(dir, args)).code));
  assert.deepEqual(codes, usage.map(() => 2));
  const young = await command(dir, [made.approval.id, "--outcome", "settlement-unknown", "--reason", "x"]);
  assert.equal(young.code, 1);
  assert.match(young.out, /still be running/);
  assert.equal(made.ledger.openAttempts().length, 1);
});

test("the command closes an attempt and says what that does not mean", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "resolve-"));
  const approval = approve(URL_, Date.now() - 3 * 60 * MINUTE);
  assert.equal(new PaymentLedger(dir).reserve(approval).ok, true);
  const done = await command(dir, [approval.id, "--outcome", "settlement-unknown", "--reason", REASON, "--operator", "tester"]);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /not verified/);
  assert.match(done.out, /will not be bought again/);
  assert.doesNotMatch(done.out, /new approval/);
  assert.equal((await command(dir, [approval.id, "--outcome", "settlement-unknown", "--reason", REASON])).code, 1);
  const list = await command(dir, []);
  assert.match(list.out, new RegExp(`${approval.id}.*settlement unknown`));
});

// ---------------------------------------------------------- reading the chain --

test("the scan covers the whole window, asks for every token, and fails rather than return part of it", async () => {
  const GENESIS = 1_700_000_000;
  const HEAD = 5_000_000;
  let asked: { fromBlock: string; toBlock: string; topics: string[]; address?: string } | null = null;
  let logs: unknown = [{ transactionHash: TX, address: OTHER_TOKEN, topics: ["0x", "0x", `0x${"0".repeat(24)}${STRANGER.slice(2)}`], data: "0x5" }];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const call = JSON.parse(body) as { id: number; method: string; params: never[] };
      let result: unknown = logs;
      if (call.method === "eth_getBlockByNumber") {
        const number = call.params[0] === "latest" ? HEAD : Number.parseInt(call.params[0]!, 16);
        result = { number: `0x${number.toString(16)}`, timestamp: `0x${(GENESIS + number * 2).toString(16)}` };
      } else {
        asked = call.params[0]!;
      }
      response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  server.unref();
  const chain = new ChainReader({ ...BASE, rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const at = (block: number) => (GENESIS + block * 2) * 1000;
  try {
    const found = await chain.transfersOut(PAYER, at(4_900_000), at(4_901_800));
    assert.deepEqual(found, [{ tx_hash: TX, asset: OTHER_TOKEN, to: STRANGER.toLowerCase(), amount_atomic: "5" }].map((row) => ({ ...row, to: `0x${STRANGER.slice(2)}` })));
    assert.equal(Number(asked!.fromBlock), 4_900_000);
    assert.equal(Number(asked!.toBlock), 4_901_800);
    assert.equal(asked!.address, undefined, "every token, not only USDC");
    assert.equal(asked!.topics[1], `0x${"0".repeat(24)}${PAYER.slice(2).toLowerCase()}`);
    await assert.rejects(chain.transfersOut(PAYER, at(HEAD - 10), at(HEAD + 10)), /not reached/);
    logs = null;
    await assert.rejects(chain.transfersOut(PAYER, at(4_900_000), at(4_901_800)), /list of transfers/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
