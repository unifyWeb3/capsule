/**
 * Writes `docs/expansion.json`, the summary the site imports.
 *
 * The deployed function bundles JSON that is imported statically; it cannot
 * count on reading `docs/runs/expansion/` at request time. So the runs are
 * summarised here, once, and the summary is committed beside them. A test
 * fails when the summary and the runs disagree.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { readExpansion } from "../src/expansion.js";
import { REPO_ROOT } from "../src/paths.js";

export const SUMMARY_PATH = path.join(REPO_ROOT, "docs", "expansion.json");

export async function buildExpansionSummary(): Promise<void> {
  const view = await readExpansion();
  await writeFile(SUMMARY_PATH, `${JSON.stringify(view, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await buildExpansionSummary();
  console.log(`wrote ${path.relative(REPO_ROOT, SUMMARY_PATH)}`);
}
