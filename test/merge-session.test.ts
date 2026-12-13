/**
 * How the agent keeps its running view of a session after a payment.
 *
 * A dedicated session's payment reply carries the session's own spend. The
 * account allowance's reply carries its LIFETIME spend, which is not what the
 * weekly cap is measured against. Reading it as if it were made the agent tell
 * its user that a purchase had put the allowance "over its cap", and would
 * have made the gate refuse a second purchase in the same run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeSession } from "../src/agent.js";
import type { KpassResult } from "../src/kpass.js";

const ok = (usage: { spent_total?: string } | null, delegationTotal = "0.6"): KpassResult =>
  ({
    ok: true,
    session_id: "agent_session_x",
    session_status: "active",
    delegation: { payment_policy: { max_amount_per_tx: "0.6", max_total_amount: delegationTotal } },
    usage,
    payment_requirement: null,
    x402: null,
    raw: {},
  }) as KpassResult;

const refused = { ok: false, error_code: "x", error: "x", hint: null, exit_code: 6, delegation: null, usage: null, raw: {} } as KpassResult;

const ALLOWANCE = {
  session_id: "agent_session_x",
  max_amount_per_tx: "0.05",
  max_total_amount: "0.6",
  spent_total: "0.013994",
  kind: "allowance" as const,
};

test("mergeSession: an allowance is accounted by period, not by the reply's lifetime total", () => {
  const next = mergeSession(ALLOWANCE, ok({ spent_total: "0.608974" }), 0.001);
  assert.equal(next.spent_total, "0.014994", "this week's spend plus this payment");
  assert.ok(Number(next.spent_total) < Number(next.max_total_amount), "never over the weekly cap");
});

test("mergeSession: the gate's own tighter cap survives a payment reply that states the Passport's", () => {
  const next = mergeSession(ALLOWANCE, ok({ spent_total: "0.608974" }), 0.001);
  assert.equal(next.max_amount_per_tx, "0.05");
  assert.equal(next.max_total_amount, "0.6");
});

test("mergeSession: a refused payment adds nothing to an allowance's spend", () => {
  const next = mergeSession(ALLOWANCE, refused, 0.001);
  assert.equal(next.spent_total, "0.013994");
});

test("mergeSession: a dedicated session still takes its spend from the Passport's reply", () => {
  const dedicated = { ...ALLOWANCE, kind: "session" as const, max_amount_per_tx: "0.05", max_total_amount: "0.10", spent_total: "0.01" };
  const next = mergeSession(dedicated, ok({ spent_total: "0.03" }, "0.10"), 0.02);
  assert.equal(next.spent_total, "0.03");
  assert.equal(next.max_total_amount, "0.10");
});

import { findSettlement, paymentsOfThisRun } from "../src/agent.js";

const URL_BOUGHT = "https://agent402.tools/api/crypto-price?coins=ETH&currency=usd";
const payment = (txHash: string) => ({ url: URL_BOUGHT, txHash, amountRaw: "1000" });

test("settlement: the same URL bought twice is ambiguous on its own, and the matcher refuses to guess", () => {
  const both = [payment("0xnew"), payment("0xold")];
  assert.equal(findSettlement(URL_BOUGHT, "0.001", both, new Set(), 6), null);
});

test("settlement: scoped to this run, the new payment is the match and the old one is not", () => {
  const both = [payment("0xnew"), payment("0xold")];
  const scoped = paymentsOfThisRun(both, new Set(["0xold"]));
  assert.deepEqual(scoped.map((p) => p.txHash), ["0xnew"]);
  assert.equal(findSettlement(URL_BOUGHT, "0.001", scoped, new Set(), 6), "0xnew");
});

test("settlement: with no baseline there is no scoping, so an ambiguous match still fails closed", () => {
  const both = [payment("0xnew"), payment("0xold")];
  assert.equal(paymentsOfThisRun(both, null).length, 2);
  assert.equal(findSettlement(URL_BOUGHT, "0.001", paymentsOfThisRun(both, null), new Set(), 6), null);
});

test("settlement: a run that paid nothing new matches nothing, even if the URL was bought before", () => {
  const scoped = paymentsOfThisRun([payment("0xold")], new Set(["0xold"]));
  assert.equal(findSettlement(URL_BOUGHT, "0.001", scoped, new Set(), 6), null);
});
