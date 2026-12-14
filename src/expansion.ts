/**
 * The Expansion Round record, as the site shows it.
 *
 * Each scenario (ALLOW, BLOCK, HALT) writes a manifest and a receipts file
 * under `docs/runs/expansion/<id>/`. This module reads them and returns the
 * fields a reader needs, and nothing else: no session id, no key path, no raw
 * log. A scenario that has not been run is reported as `not_run`, never
 * invented, and a scenario that was tried and failed is reported as `failed`
 * with the reason the run itself recorded.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { REPO_ROOT } from "./paths.js";

export const EXPANSION_DIR = path.join(REPO_ROOT, "docs", "runs", "expansion");

export const SCENARIO_IDS = ["allow", "block", "halt"] as const;
export type ScenarioId = (typeof SCENARIO_IDS)[number];

const TITLES: Record<ScenarioId, string> = {
  allow: "ALLOW",
  block: "BLOCK",
  halt: "HALT",
};

const MEANINGS: Record<ScenarioId, string> = {
  allow: "The offer covers the fact, the payment settles, the body delivers.",
  block: "The offer is affordable but is the wrong product. Refused before payment.",
  halt: "Paid, but the body did not deliver. The run stops after payment.",
};

export type ScenarioStatus = "recorded" | "failed" | "not_run";

export interface GraphTraceView {
  stage: string;
  graph_id: string | null;
  request_id: string | null;
  fallback: boolean;
  latency_ms: number | null;
  error: string | null;
}

export interface ScenarioView {
  id: ScenarioId;
  title: string;
  meaning: string;
  status: ScenarioStatus;
  generated_at: string | null;
  task: string | null;
  fact: string | null;
  offer: {
    resource_url: string | null;
    description: string | null;
    amount_usd: string | null;
    asset_symbol: string | null;
    network: string | null;
  } | null;
  gate: {
    decision: string | null;
    actor: string | null;
    code_rule: string | null;
    graph_rule: string | null;
    reason: string | null;
    /** What screened the offer's own text; null for a run recorded before the guard existed. */
    guard: { layer: string | null; serv_mode: string | null; serv_verdict: string | null; local_hits: number } | null;
  } | null;
  graphs: GraphTraceView[];
  payment: {
    outcome: string | null;
    price_usd: string | null;
    tx_hash: string | null;
  } | null;
  delivery: { verdict: string | null; reason: string | null; body_sha256: string | null } | null;
  halted: boolean;
  spent_usd: string | null;
  checks: { passed: number; total: number } | null;
  /** Why the run did not complete, in the run's own words. */
  failure: string | null;
  chain: { explorer: string | null } | null;
}

export interface ExpansionView {
  status: "ok";
  scenarios: ScenarioView[];
  recorded: number;
}

type Json = Record<string, unknown>;

const asObject = (value: unknown): Json | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
const asString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;
const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

async function readJson(file: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function notRun(id: ScenarioId): ScenarioView {
  return {
    id,
    title: TITLES[id],
    meaning: MEANINGS[id],
    status: "not_run",
    generated_at: null,
    task: null,
    fact: null,
    offer: null,
    gate: null,
    graphs: [],
    payment: null,
    delivery: null,
    halted: false,
    spent_usd: null,
    checks: null,
    failure: null,
    chain: null,
  };
}

/**
 * Why a run did not complete, from the run's own record.
 *
 * A step that was refused names its error code. A run that never got to a step
 * says so in its answer, and the codes it names (backticked snake_case) are
 * the reason; the prose around them is the model's, so it is not quoted.
 */
function failureReason(step: Json | null, answer: string | null): string {
  const code = asString(step?.error_code);
  if (code) return `Refused at the payment layer: ${code}.`;
  const named = [...(answer ?? "").matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map(
    (match) => match[1] as string,
  );
  const unique = [...new Set(named)];
  if (unique.length) return `Refused at the payment layer: ${unique.join(", ")}.`;
  return "The run did not pass its checks.";
}

/**
 * The reason a delivery record gives. A graph that called a body delivered may
 * still have written a sentence about a missing field; for a delivered verdict
 * with nothing missing, the record's own covered list is the better witness.
 */
function deliveredReason(delivery: Json): string | null {
  const covered = Array.isArray(delivery.covered) ? (delivery.covered as unknown[]) : [];
  const missing = Array.isArray(delivery.missing) ? (delivery.missing as unknown[]) : [];
  if (delivery.verdict === "delivered" && missing.length === 0 && covered.length) {
    return `the body delivered: ${covered.filter((c) => typeof c === "string").join("; ")}`;
  }
  return asString(delivery.reason);
}

/** One scenario from its manifest and receipts. */
export function describeScenario(
  id: ScenarioId,
  manifestRaw: unknown,
  receiptsRaw: unknown,
): ScenarioView {
  const manifest = asObject(manifestRaw);
  if (!manifest) return notRun(id);
  const receipts = asObject(receiptsRaw);
  const steps = Array.isArray(receipts?.steps) ? (receipts.steps as unknown[]) : [];
  const step = asObject(steps[0]);

  const assertions = Array.isArray(manifest.assertions)
    ? (manifest.assertions as unknown[])
    : [];
  const checks = assertions.length
    ? {
        passed: assertions.filter((entry) => asObject(entry)?.ok === true).length,
        total: assertions.length,
      }
    : null;

  const outcome = asObject(manifest.outcome);
  const offer = asObject(manifest.offer);
  const gate = asObject(step?.gate);
  const stepOffer = asObject(step?.offer);
  const delivery = asObject(step?.delivery);
  const traces = asObject(manifest.graphs)?.traces;

  const status: ScenarioStatus = manifest.status === "passed" ? "recorded" : "failed";
  const paid = step?.outcome === "paid";

  // A failed run says why in the answer it produced; the reader sees that,
  // and the runner's own assertions are counted, never hidden.
  const failure =
    status === "failed"
      ? failureReason(step, asString(outcome?.answer))
      : null;

  return {
    id,
    title: TITLES[id],
    meaning: MEANINGS[id],
    status,
    generated_at: asString(manifest.generated_at),
    task: asString(manifest.task),
    fact: asString(asObject(step?.fact)?.fact) ?? asString((manifest.required_facts as unknown[])?.[0]),
    offer: offer
      ? {
          resource_url: asString(stepOffer?.resource_url),
          description: asString(offer.description),
          amount_usd: asString(offer.amount_usd),
          asset_symbol: asString(offer.asset_symbol),
          network: asString(offer.network),
        }
      : null,
    gate: gate
      ? {
          decision: asString(gate.decision),
          actor: asString(gate.actor),
          code_rule: asString(gate.code_rule),
          graph_rule: asString(gate.graph_rule),
          reason: asString(gate.reason),
          guard: (() => {
            const guard = asObject(gate.guard);
            if (!guard) return null;
            return {
              layer: asString(guard.layer),
              serv_mode: asString(guard.serv_guard_mode),
              serv_verdict: asString(guard.serv_guard_verdict),
              local_hits: Array.isArray(guard.local_hits) ? guard.local_hits.length : 0,
            };
          })(),
        }
      : null,
    graphs: Array.isArray(traces)
      ? (traces as unknown[]).flatMap((entry) => {
          const trace = asObject(entry);
          if (!trace) return [];
          return [
            {
              stage: asString(trace.stage) ?? "?",
              graph_id: asString(trace.graph_id),
              request_id: asString(trace.request_id),
              fallback: trace.fallback === true,
              latency_ms: asNumber(trace.latency_ms),
              error: asString(trace.error),
            },
          ];
        })
      : [],
    payment: step
      ? {
          outcome: asString(step.outcome),
          price_usd: asString(step.price_usd),
          tx_hash: paid ? asString(step.tx_hash) : null,
        }
      : null,
    delivery: delivery
      ? {
          verdict: asString(delivery.verdict),
          reason: deliveredReason(delivery),
          body_sha256: asString(delivery.body_sha256),
        }
      : null,
    halted: step?.halted === true || asObject(step?.halted) !== null,
    spent_usd: asString(outcome?.spent_usd),
    checks,
    failure,
    chain: { explorer: asString(asObject(manifest.chain)?.explorer) },
  };
}

/** Every scenario, in lifecycle order. A missing scenario is `not_run`. */
export async function readExpansion(
  dir: string = EXPANSION_DIR,
): Promise<ExpansionView> {
  const scenarios: ScenarioView[] = [];
  for (const id of SCENARIO_IDS) {
    const manifest = await readJson(path.join(dir, id, "manifest.json"));
    const receipts = await readJson(path.join(dir, id, "receipts.json"));
    scenarios.push(describeScenario(id, manifest, receipts));
  }
  return {
    status: "ok",
    scenarios,
    recorded: scenarios.filter((entry) => entry.status === "recorded").length,
  };
}
