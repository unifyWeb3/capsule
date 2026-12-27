/**
 * The approval itself: who can make one, how long it lasts, how often it can be
 * used, and what the comparison with the chain will and will not accept.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { allowsOffer, issueApproval, redeemApproval, type ApprovalRequest, type PaymentApproval } from "../src/approval.js";
import { Kpass, nothingWasSent } from "../src/kpass.js";
import { verifySettlement } from "../src/settlement.js";
import { parsePaymentRequired } from "../src/offer.js";
import type { OfferTerms } from "../src/lifecycle.js";
import { BASE, PAY_TO, paymentRequired } from "./lifecycle-fixtures.js";
import { OTHER_TOKEN, PAYER, STRANGER, TX, fakeChain, stubCli } from "./payment-fixtures.js";

const URL_ = "https://merchant.test/v1/snapshot?topic=ETH";

function terms(patch: Partial<OfferTerms> = {}): OfferTerms {
  const parsed = parsePaymentRequired(paymentRequired({ url: URL_ }), { probedUrl: URL_, headerHash: "0xhash", chain: BASE });
  if (!parsed.ok) throw new Error(parsed.reason);
  return { ...parsed.terms, ...patch };
}

function request(patch: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    judged: patch.terms ?? terms(),
    terms: terms(),
    method: "get",
    fact: "ETH spot price",
    gate: { decision: "allow", actor: "code+graph", code_rule: null, graph_rule: "offer_covers_fact", graph_verdict: "allow", reason: "" },
    payer: PAYER,
    session: { session_id: "sess_dedicated", kind: "session", spent_total: "0", passport_max_amount_per_tx: "0.05", expires_at: "2099-01-01T00:00:00Z" },
    expectations: { chain: BASE, maxAmountPerTx: "0.05", maxTotalAmount: "0.10", spentTotal: "0", pinnedPayTo: null, pinnedHost: null },
    ...patch,
  };
}

function approve(patch: Partial<ApprovalRequest> = {}): PaymentApproval {
  const issued = issueApproval(request(patch));
  if (!issued.ok) throw new Error(issued.reason);
  return issued.approval;
}

test("an approval names the network, asset, payee, amount, offer, session, payer, expiry and itself", () => {
  const approval = approve();
  assert.match(approval.id, /^ap_[0-9a-f-]{36}$/);
  assert.equal(approval.payer, PAYER);
  assert.equal(approval.session.id, "sess_dedicated");
  assert.ok(Date.parse(approval.expires_at) > Date.parse(approval.issued_at));
  assert.deepEqual(approval.terms, {
    url: URL_, method: "GET", scheme: "exact", network: "eip155:8453", chain_id: 8453,
    asset: BASE.assetAddress, asset_symbol: "USDC", pay_to: PAY_TO,
    amount_atomic: "20000", amount_usd: "0.02", offer_hash: "0xhash",
  });
});

test("no approval is issued unless every part of the decision is there", () => {
  const gate = request().gate;
  const refused: Array<[string, Partial<ApprovalRequest>]> = [
    ["a blocked gate", { gate: { ...gate, decision: "block" } }],
    ["a gate no graph decided", { gate: { ...gate, actor: "code", graph_verdict: null, graph_rule: null } }],
    ["a blocking rule", { gate: { ...gate, graph_rule: "offer_missing_field" } }],
    ["no fact", { fact: null }],
    ["no payer", { payer: null }],
    ["a payer that is not an address", { payer: "0x1234" }],
    ["no session", { session: { session_id: null, spent_total: "0" } }],
    ["an unreadable spend", { session: { ...request().session, spent_total: null } }],
    ["a session that does not say when it ends", { session: { ...request().session, expires_at: null } }],
    ["a session about to end", { session: { ...request().session, expires_at: new Date(Date.now() + 9 * 60_000).toISOString() } }],
    ["a price over the cap", { terms: terms({ amount_atomic: "50001" }) }],
    ["another network", { terms: terms({ network: "eip155:1" }) }],
    ["another asset", { terms: terms({ asset: OTHER_TOKEN }) }],
    ["a zero cap", { expectations: { ...request().expectations, maxAmountPerTx: "0" } }],
  ];
  for (const [name, patch] of refused) assert.equal(issueApproval(request(patch)).ok, false, name);
});

test("an approval works once", () => {
  const approval = approve();
  assert.equal(redeemApproval(approval).ok, true);
  const again = redeemApproval(approval);
  assert.equal(again.ok ? null : again.rule, "approval_reused");
});

test("a copy, a clone or an edited approval is not an approval", () => {
  const approval = approve();
  for (const forged of [{ ...approval }, JSON.parse(JSON.stringify(approval)), structuredClone(approval), "ap_x", 7]) {
    const result = redeemApproval(forged);
    assert.equal(result.ok ? null : result.rule, "approval_missing");
  }
  assert.throws(() => ((approval.terms as { amount_atomic: string }).amount_atomic = "1"), TypeError);
  assert.throws(() => ((approval as { expires_at: string }).expires_at = "2099-01-01"), TypeError);
});

test("an expired approval is refused, and presenting it uses it up", () => {
  const approval = approve({ now: 1_000_000, ttlMs: 60_000 });
  const late = redeemApproval(approval, 1_060_000);
  assert.equal(late.ok ? null : late.rule, "approval_expired");
  assert.equal(redeemApproval(approval, 1_000_001).ok, false, "winding the clock back does not revive it");
});

test("Kpass.pay: used, expired and copied approvals never start the CLI", async () => {
  const cli = await stubCli();
  const kpass = new Kpass({ paymentDir: cli.paymentDir });
  const approval = approve();
  assert.equal((await kpass.pay(approval)).ok, true);
  assert.equal((await kpass.pay(approval)).ok, false);
  assert.equal((await kpass.pay({ ...approve() })).ok, false);
  assert.equal((await kpass.pay(approve({ now: Date.now() - 120_000 }))).ok, false);
  assert.equal((await cli.payments()).length, 1);
});

test("Kpass.pay: two approvals for one purchase at the same moment make one payment", async () => {
  const cli = await stubCli();
  const results = await Promise.all([1, 2, 3].map(() => new Kpass({ paymentDir: cli.paymentDir }).pay(approve())));
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal((await cli.payments()).length, 1);
});

test("Kpass.pay: an attempt that cannot be written down is not made", async () => {
  const cli = await stubCli();
  await writeFile(cli.paymentDir, "a file where the directory should be");
  const result = await new Kpass({ paymentDir: cli.paymentDir }).pay(approve());
  assert.equal(result.ok ? null : result.error_code, "payment_record_unwritable");
  assert.equal(nothingWasSent(result), true);
  assert.deepEqual(await cli.payments(), []);
});

test("Kpass.pay: the attempt, its key and its terms are on disk before the CLI answers", async () => {
  const cli = await stubCli({ reply: { hang: true } });
  const approval = approve();
  const paying = new Kpass({ paymentDir: cli.paymentDir, timeoutMs: 1_500 }).pay(approval);
  while ((await cli.payments()).length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
  const names = await readdir(cli.paymentDir);
  assert.equal(names.length, 1);
  const record = JSON.parse(await readFile(path.join(cli.paymentDir, names[0]!), "utf8"));
  assert.equal(record.state, "attempted");
  assert.equal(record.approval.id, approval.id);
  assert.ok((await cli.payments())[0]!.includes(record.idempotency_key));
  const result = await paying;
  assert.equal(nothingWasSent(result), false, "a timeout is not a refusal");
});

test("only a full, consistent yes from the graph is a yes", () => {
  const yes = { verdict: "allow", rule: "offer_covers_fact", covered: ["price"], missing: [], confidence: 1, reason: "" } as const;
  const value = { ...yes, covered: ["price"], missing: [] as string[] };
  assert.equal(allowsOffer(value).ok, true);
  assert.equal(allowsOffer({ ...value, verdict: "block" }).ok, false);
  assert.equal(allowsOffer({ ...value, rule: "offer_too_vague" }).ok, false);
  assert.equal(allowsOffer({ ...value, missing: ["x"] }).ok, false);
  assert.equal(allowsOffer({ ...value, covered: [] }).ok, false);
});

// -------------------------------------------------------- the comparison --

const compare = (chain: ReturnType<typeof fakeChain>, patch: Partial<Parameters<typeof verifySettlement>[0]> = {}) =>
  verifySettlement({ approval: approve(), txHash: TX, reader: chain, attempts: 1, delayMs: 0, ...patch });

test("comparison: the approved payment matches, whatever the case of the addresses", async () => {
  const result = await compare(fakeChain({ transfers: [{ to: PAY_TO.toLowerCase(), asset: BASE.assetAddress.toLowerCase() }] }));
  assert.equal(result.status, "matched");
  assert.equal(result.observed?.amount_atomic, "20000");
});

test("comparison: an underpayment is a difference too", async () => {
  assert.equal((await compare(fakeChain({ transfers: [{ amount: "19999" }] }))).status, "mismatched");
});

test("comparison: another network never matches, even with an identical transfer on it", async () => {
  const result = await compare(fakeChain({ chainId: 84532 }));
  assert.equal(result.status, "unverified");
  assert.match(result.reason, /84532/);
});

test("comparison: a stranger's identical transfer in the same transaction does not stand in for ours", async () => {
  const result = await compare(fakeChain({ transfers: [{ from: STRANGER }, { to: STRANGER }] }));
  assert.equal(result.status, "mismatched");
  assert.deepEqual(result.differences.map((row) => row.field), ["payee"]);
});

test("comparison: a reverted transaction is a mismatch, not a payment", async () => {
  assert.equal((await compare(fakeChain({ status: "0x0" }))).status, "mismatched");
});

test("comparison: the Passport paying from another session is a difference", async () => {
  const result = await compare(fakeChain(), { paidFromSession: "sess_other" });
  assert.deepEqual(result.differences.map((row) => row.field), ["session"]);
});

test("comparison: nothing unreadable is ever matched", async () => {
  for (const result of [
    await compare(fakeChain({ down: true })),
    await compare(fakeChain({ missing: true })),
    await compare(fakeChain(), { txHash: null }),
    await compare(fakeChain(), { txHash: "5Kd3solanaSignature" }),
    await compare(fakeChain(), { doubt: "seen before" }),
  ]) {
    assert.equal(result.status, "unverified");
    assert.equal(result.observed, null);
  }
});
