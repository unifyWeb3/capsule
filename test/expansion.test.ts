import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import SUMMARY from "../docs/expansion.json" with { type: "json" };
import { describeScenario, readExpansion } from "../src/expansion.js";

const MANIFEST = {
  status: "passed",
  generated_at: "2026-12-13T06:11:49.838Z",
  task: "A task.",
  required_facts: ["a fact"],
  session: { session_id: "agent_session_secret", max_amount_per_tx: "0.05" },
  payer_address: "0x0000000000000000000000000000000000000001",
  chain: { explorer: "https://basescan.org" },
  offer: {
    description: "Spot price in USD.",
    amount_usd: "0.02",
    asset_symbol: "USDC",
    network: "eip155:8453",
  },
  outcome: { spent_usd: "0" },
  assertions: [
    { name: "a", ok: true },
    { name: "b", ok: true },
    { name: "c", ok: false },
  ],
  graphs: {
    ids: { intent: "gr_a" },
    traces: [
      {
        stage: "intent",
        graph_id: "gr_a",
        request_id: "req-1",
        fallback: false,
        latency_ms: 5000,
        error: null,
      },
      {
        stage: "offer",
        graph_id: "gr_b",
        request_id: null,
        fallback: true,
        latency_ms: 900,
        error: "graph HTTP 402",
      },
    ],
  },
};

const RECEIPTS = {
  steps: [
    {
      outcome: "refused",
      price_usd: "0.02",
      tx_hash: null,
      halted: false,
      fact: { fact: "a fact" },
      offer: { resource_url: "https://example.test/v1" },
      gate: {
        decision: "block",
        actor: "graph",
        code_rule: null,
        graph_rule: "offer_missing_field",
        reason: "missing",
      },
    },
  ],
};

test("expansion: a scenario with no files is not_run, with nothing filled in", () => {
  const view = describeScenario("halt", null, null);
  assert.equal(view.status, "not_run");
  assert.equal(view.gate, null);
  assert.deepEqual(view.graphs, []);
  assert.equal(view.spent_usd, null);
});

test("expansion: a passed manifest is recorded, and the checks are counted, not assumed", () => {
  const view = describeScenario("block", MANIFEST, RECEIPTS);
  assert.equal(view.status, "recorded");
  assert.deepEqual(view.checks, { passed: 2, total: 3 });
  assert.equal(view.gate?.graph_rule, "offer_missing_field");
  assert.equal(view.graphs.length, 2);
  assert.equal(view.graphs[1]?.fallback, true);
  assert.equal(view.payment?.tx_hash, null);
});

test("expansion: a failed run names the codes it recorded, never the model's prose", () => {
  const view = describeScenario(
    "allow",
    {
      ...MANIFEST,
      status: "failed",
      outcome: {
        answer: "I cannot say.\nIt was blocked with `payment_target_forbidden` (`host_not_in_executable_catalog`).",
      },
    },
    { steps: [] },
  );
  assert.equal(view.status, "failed");
  assert.equal(
    view.failure,
    "Refused at the payment layer: payment_target_forbidden, host_not_in_executable_catalog.",
  );
  assert.ok(!view.failure?.includes("I cannot say"));
});

test("expansion: a refused step's own error code is the failure when there is one", () => {
  const view = describeScenario(
    "allow",
    { ...MANIFEST, status: "failed", outcome: { answer: "ignored" } },
    { steps: [{ outcome: "refused", error_code: "wallet_empty" }] },
  );
  assert.equal(view.failure, "Refused at the payment layer: wallet_empty.");
});

test("expansion: a failed run with no code says only that it did not pass its checks", () => {
  const view = describeScenario(
    "halt",
    { ...MANIFEST, status: "failed", outcome: { answer: "plain prose, no codes" } },
    { steps: [] },
  );
  assert.equal(view.failure, "The run did not pass its checks.");
});

test("expansion: the summary carries no session id, no payer address and no key path", () => {
  const text = JSON.stringify(describeScenario("block", MANIFEST, RECEIPTS));
  assert.ok(!text.includes("agent_session_secret"));
  assert.ok(!text.includes("0x0000000000000000000000000000000000000001"));
  assert.ok(!text.includes("session_id"));
});

test("expansion: readExpansion reads a directory and reports the missing scenarios", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "expansion-"));
  await mkdir(path.join(dir, "block"));
  await writeFile(path.join(dir, "block", "manifest.json"), JSON.stringify(MANIFEST));
  await writeFile(path.join(dir, "block", "receipts.json"), JSON.stringify(RECEIPTS));
  const view = await readExpansion(dir);
  assert.deepEqual(
    view.scenarios.map((entry) => [entry.id, entry.status]),
    [
      ["allow", "not_run"],
      ["block", "recorded"],
      ["halt", "not_run"],
    ],
  );
  assert.equal(view.recorded, 1);
});

test("expansion: the committed summary matches the committed runs (run `npm run expansion:build`)", async () => {
  const live = await readExpansion();
  assert.deepEqual(JSON.parse(JSON.stringify(SUMMARY)), JSON.parse(JSON.stringify(live)));
});

test("expansion: a delivered record is described by what it delivered, not by a stray sentence about a missing field", () => {
  const view = describeScenario(
    "allow",
    MANIFEST,
    {
      steps: [
        {
          outcome: "paid",
          tx_hash: "0xabc",
          delivery: {
            verdict: "delivered",
            covered: ["ETH price in USD", "evidence the price is current"],
            missing: [],
            reason: "The first missing or unusable promised field is gap to second source.",
          },
        },
      ],
    },
  );
  assert.equal(
    view.delivery?.reason,
    "the body delivered: ETH price in USD; evidence the price is current",
  );
});
