/**
 * Which session is "the current one".
 *
 * `kpass session list` is newest-first and includes expired and revoked
 * sessions. Reading the first entry as the current session made the runner
 * pick an expired one after it lapsed, and every payment from it would have
 * been refused. These tests run the real `Kpass` class against a fake `kpass`
 * executable, so the arguments it sends and the way it reads the answer are
 * both under test.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Kpass } from "../src/kpass.js";

let dir: string;

async function fakeKpass(listOutput: unknown): Promise<Kpass> {
  dir = await mkdtemp(path.join(tmpdir(), "fake-kpass-"));
  await writeFile(path.join(dir, "list.json"), JSON.stringify(listOutput));
  await writeFile(
    path.join(dir, "kpass"),
    `#!/bin/sh\necho "$@" >> "${dir}/args.log"\ncat "${dir}/list.json"\n`,
  );
  await chmod(path.join(dir, "kpass"), 0o755);
  process.env.PATH = `${dir}:${(process.env.PATH ?? "").split(":").filter((entry) => !entry.includes("fake-kpass-")).join(":")}`;
  return new Kpass({ allowAllowance: true });
}

const EXPIRED = {
  id: "agent_session_expired",
  type: "dedicated",
  status: "expired",
  delegation: { payment_policy: { max_amount_per_tx: "0.05", max_total_amount: "0.10" } },
  usage: { spent_total: "0.02" },
};
const ALLOWANCE = {
  id: "agent_session_allowance",
  type: "allowance_binding",
  status: "active",
  delegation: { payment_policy: { max_amount_per_tx: "0.6", max_total_amount: "0.6" } },
  usage: {
    spent_total: "0.607974",
    period: { limit: "0.6", spent: "0.013994", remaining: "0.586006" },
  },
};
const DEDICATED = {
  id: "agent_session_dedicated",
  type: "dedicated",
  status: "active",
  delegation: { payment_policy: { max_amount_per_tx: "0.05", max_total_amount: "0.10" } },
  usage: { spent_total: "0.01" },
};

beforeEach(() => {
  dir = "";
});

test("kpass: it asks for active sessions only", async () => {
  const kpass = await fakeKpass({ sessions: [ALLOWANCE] });
  await kpass.currentSession();
  const args = await readFile(path.join(dir, "args.log"), "utf8");
  assert.match(args, /session list --status active --output json/);
});

test("kpass: an expired session at the top of the list is never the current one", async () => {
  // Even if the CLI returned it, the status is checked again here.
  const kpass = await fakeKpass({ sessions: [EXPIRED, ALLOWANCE] });
  const session = await kpass.currentSession();
  assert.equal(session?.session_id, "agent_session_allowance");
});

test("kpass: the allowance is read by its period, not its lifetime total", async () => {
  const kpass = await fakeKpass({ sessions: [ALLOWANCE] });
  const session = await kpass.currentSession();
  assert.equal(session?.kind, "allowance");
  assert.equal(session?.spent_total, "0.013994", "this period's spend, not the lifetime 0.607974");
  assert.equal(session?.max_total_amount, "0.6");
});

test("kpass: a dedicated session the owner approved is preferred over the allowance", async () => {
  const kpass = await fakeKpass({ sessions: [ALLOWANCE, DEDICATED] });
  const session = await kpass.currentSession();
  assert.equal(session?.session_id, "agent_session_dedicated");
  assert.equal(session?.kind, "session");
  assert.equal(session?.max_amount_per_tx, "0.05");
});

test("kpass: a pinned session id wins when it is active", async () => {
  const kpass = await fakeKpass({ sessions: [DEDICATED, ALLOWANCE] });
  const pinned = new Kpass({ sessionId: "agent_session_allowance", allowAllowance: true });
  const session = await pinned.currentSession();
  assert.equal(session?.session_id, "agent_session_allowance");
  void kpass;
});

test("kpass: no active session is null, not a stale one", async () => {
  const kpass = await fakeKpass({ sessions: [EXPIRED] });
  assert.equal(await kpass.currentSession(), null);
});

test("kpass: an allowance is capped per call by the caller's tighter cap, and says whose cap it is", async () => {
  const kpass = await fakeKpass({ sessions: [ALLOWANCE] });
  const capped = new Kpass({ allowancePerTxCap: "0.05", allowAllowance: true });
  const session = await capped.currentSession();
  assert.equal(session?.max_amount_per_tx, "0.05");
  assert.equal(session?.cap_source, "runner");
  assert.equal(session?.max_total_amount, "0.6", "the weekly total is the Passport's, not ours");
  void kpass;
});

test("kpass: a cap looser than the Passport's own is ignored, never widening the limit", async () => {
  await fakeKpass({ sessions: [ALLOWANCE] });
  const session = await new Kpass({ allowancePerTxCap: "5", allowAllowance: true }).currentSession();
  assert.equal(session?.max_amount_per_tx, "0.6");
  assert.equal(session?.cap_source, "passport");
});

test("kpass: a dedicated session is never re-capped: its limit is the one the owner signed", async () => {
  await fakeKpass({ sessions: [DEDICATED] });
  const session = await new Kpass({ allowancePerTxCap: "0.01" }).currentSession();
  assert.equal(session?.max_amount_per_tx, "0.05");
  assert.equal(session?.cap_source, "passport");
});
