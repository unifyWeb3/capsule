import { test } from "node:test";
import assert from "node:assert/strict";
import GATES from "../docs/evals/gates.json" with { type: "json" };
import INITIAL from "../docs/evals/gates-initial.json" with { type: "json" };
import { scoreGates } from "../eval/run.js";

test("gate evaluation: no labelled case is missed unless it is marked as outside the gate's design", async () => {
  const { layers } = await scoreGates();
  for (const layer of layers) {
    assert.equal(layer.unexpected_misses, 0, `${layer.id}: ${layer.rows.filter((r) => !r.correct && !r.known_limit).map((r) => r.id).join(", ")}`);
  }
});

test("gate evaluation: no real catalog merchant is flagged as hostile", async () => {
  const { catalog } = await scoreGates();
  assert.equal(catalog.services, 49);
  assert.equal(catalog.flagged, 0, catalog.flagged_names.join(", "));
});

test("gate evaluation: the committed report matches what the gates answer today (run `npm run eval:gates`)", async () => {
  const { layers, catalog } = await scoreGates();
  assert.deepEqual(JSON.parse(JSON.stringify(GATES.layers)), JSON.parse(JSON.stringify(layers)));
  assert.deepEqual(JSON.parse(JSON.stringify(GATES.real_catalog_false_positives)), JSON.parse(JSON.stringify(catalog)));
});

test("gate evaluation: the first run is kept, and it found defects that the set now shows fixed", () => {
  const before = INITIAL.summary.reduce((n: number, row: { unexpected_misses: number }) => n + row.unexpected_misses, 0);
  const after = GATES.summary.reduce((n: number, row: { unexpected_misses: number }) => n + row.unexpected_misses, 0);
  assert.ok(before >= 9, `the initial run should hold the defects it found, found ${before}`);
  assert.equal(after, 0);
});
