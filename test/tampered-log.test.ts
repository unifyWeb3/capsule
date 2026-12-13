import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { verifyLogChain } from "../src/verify-log.js";

const EXAMPLES = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "public", "examples");

async function records(name: string) {
  const raw = await readFile(path.join(EXAMPLES, name), "utf8");
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

test("the untouched BLOCK log verifies, so the tampered one has a control", async () => {
  const result = await verifyLogChain(await records("block-log.jsonl"));
  assert.equal(result.ok, true);
});

test("the tampered log differs from the control by one number and fails at that record", async () => {
  const control = await readFile(path.join(EXAMPLES, "block-log.jsonl"), "utf8");
  const tampered = await readFile(path.join(EXAMPLES, "tampered-log.jsonl"), "utf8");
  const a = control.split("\n");
  const b = tampered.split("\n");
  const changed = a.map((line, i) => (line === b[i] ? -1 : i)).filter((i) => i >= 0);
  assert.deepEqual(changed, [1]);
  assert.ok(a[1]!.includes('"price_usd":"0.02"') && b[1]!.includes('"price_usd":"0.0002"'));
  const result = await verifyLogChain(await records("tampered-log.jsonl"));
  assert.equal(result.ok, false);
  assert.match(result.detail ?? "", /record 1 does not match its own contents/);
});
