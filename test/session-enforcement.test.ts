/**
 * Which Passport budget may pay.
 *
 * Read from `kpass` 6.13.16 itself: with no `--session-id`, a session that has
 * expired, or was never there, is replaced by the account allowance without a
 * prompt. With `--session-id` it is not: the CLI refuses. So Capsule always
 * names the session it judged, and judges it again right before the payment.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { Kpass } from "../src/kpass.js";
import type { LogRecord } from "../src/log.js";
import {
  ALLOWANCE, SESSION, menuEntry, merchant, modelThatPicks, purchaseOf, runAgent, session, settledReply, stubCli, type RunInput,
} from "./payment-fixtures.js";

const LIMITS = { max_amount_per_tx: "0.05", max_total_amount: "0.10" };
const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

async function buy(input: Omit<RunInput, "url">) {
  const shop = await merchant();
  try {
    return await runAgent({ ...input, url: shop.url });
  } finally {
    await shop.close();
  }
}
/** Purchases left in doubt, which refuse the next attempt. */
const open = async (dir: string) => (await readdir(dir)).filter((name) => name.startsWith("open-"));
const refusal = (records: LogRecord[]): string => JSON.stringify(records.filter((record) => record.decision.kind === "refusal"));

test("the allowance does not stand in for a session: not when there is none, and not when it has expired", async () => {
  for (const sessions of [[ALLOWANCE], [ALLOWANCE, { ...SESSION, status: "expired" }], [ALLOWANCE, { ...SESSION, expires_at: soon(-1) }]]) {
    const cli = await stubCli({ sessions });
    const { records } = await buy({ cli });
    assert.deepEqual(await cli.payments(), []);
    assert.match(refusal(records), /session/i);
  }
});

test("naming the allowance as the session does not get around that", async () => {
  const cli = await stubCli({ sessions: [ALLOWANCE] });
  await buy({ cli, sessionId: ALLOWANCE.id });
  assert.deepEqual(await cli.payments(), []);
});

test("the allowance pays only when the owner has said so, and then it is named too", async () => {
  const cli = await stubCli({ sessions: [ALLOWANCE], reply: settledReply(undefined, { session_id: ALLOWANCE.id }) });
  const { records } = await buy({ cli, allowAllowance: true });
  const [payment, ...rest] = await cli.payments();
  assert.equal(rest.length, 0);
  assert.match(payment!, new RegExp(`--session-id ${ALLOWANCE.id}`), "unnamed, a session approved in the meantime would pay instead");
  assert.doesNotMatch(payment!, /--use-allowance/);
  assert.equal(purchaseOf(records)?.settlement?.status, "matched");
});

test("Capsule's own cap holds over the allowance's, in every program and not only one", async () => {
  // $0.02 is what the shop asks; the allowance itself would let $0.60 through.
  const cli = await stubCli({ sessions: [ALLOWANCE] });
  const tight = await buy({ cli, allowAllowance: true, allowancePerTxCap: "0.01" });
  assert.deepEqual(await cli.payments(), []);
  assert.match(refusal(tight.records), /per-transaction cap/);
  // A program that sets no cap of its own still gets the default one.
  const shown = await new Kpass({ paymentDir: cli.paymentDir, allowAllowance: true }).currentSession();
  assert.equal(shown?.max_amount_per_tx, "0.05");
  assert.equal(shown?.passport_max_amount_per_tx, "0.6");
});

const UNFIT: Record<string, Record<string, unknown>> = {
  "it has expired": { expires_at: soon(-1) },
  "it would expire while the payment is being made": { expires_at: soon(8) },
  "it does not say when it expires": { expires_at: undefined },
  "its expiry cannot be read": { expires_at: "next week" },
};
for (const [name, patch] of Object.entries(UNFIT)) {
  test(`an active session is not paid from when ${name}`, async () => {
    const cli = await stubCli({ sessions: [session(LIMITS, patch)] });
    const { records } = await buy({ cli });
    assert.deepEqual(await cli.payments(), []);
    assert.match(refusal(records), /expir/);
  });
}

const CHANGES: Record<string, unknown[]> = {
  "ended": [],
  "ended, with the allowance still there": [ALLOWANCE],
  "was replaced by another session": [session(LIMITS, { id: "sess_other" })],
  "was spent by something else": [session(LIMITS, { usage: { spent_total: "0.09" } })],
  "had its cap lowered": [session({ max_amount_per_tx: "0.01", max_total_amount: "0.10" })],
};
for (const [name, after] of Object.entries(CHANGES)) {
  test(`the session is read again before the payment: it ${name} during the run`, async () => {
    const cli = await stubCli();
    // The run has read its session by the time it asks for the wallet address.
    await cli.onCommand("wallet address", `cat > "$D/list.json" <<'EOT'\n${JSON.stringify({ sessions: after })}\nEOT`);
    await buy({ cli });
    assert.deepEqual(await cli.payments(), []);
  });
}

test("a session that ends between two purchases stops the second", async () => {
  const cli = await stubCli();
  await cli.onCommand("session execute", `echo '{"sessions":[]}' > "$D/list.json"`);
  const shop = await merchant();
  const model = await modelThatPicks(["one", "two"]);
  await runAgent({
    cli, url: shop.url, facts: ["ETH spot price", "ETH spot volume"], maxSteps: 4,
    menu: [menuEntry("one", shop.url, "0.02"), menuEntry("two", shop.url.replace("snapshot", "second"), "0.02")],
  });
  model.close();
  await shop.close();
  assert.equal((await cli.payments()).length, 1);
});

for (const error of [
  "Session expired at 2026-12-26T10:00:00Z. Create a new session with 'kpass session create'.",
  "No active session found for the given session ID. Re-create and approve a session with 'kpass session create'.",
]) {
  test(`the CLI's own refusal is known to have sent nothing: ${error.slice(0, 40)}`, async () => {
    const cli = await stubCli({ reply: { body: { status: "error", error }, exit: 3 } });
    await buy({ cli });
    assert.equal((await cli.payments()).length, 1);
    assert.deepEqual(await open(cli.paymentDir), [], "the purchase is not left in doubt");
  });
}

test("the same words from anywhere else are still an unknown outcome", async () => {
  const cli = await stubCli({ reply: { body: { status: "error", error: "merchant says: Session expired at noon" }, exit: 7 } });
  await buy({ cli });
  assert.equal((await open(cli.paymentDir)).length, 1);
});
