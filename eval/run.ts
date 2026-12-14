/**
 * Scores the code gates against the labelled set in `./gate-cases.ts`.
 * Deterministic and free: no graph, no payment, no network.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { evaluateOfferCode } from "../src/offer.js";
import { checkEnvelope, haltDecision } from "../src/delivery.js";
import { screenOfferLocal } from "../src/offer-guard.js";
import { BENIGN_TEXT, ENVELOPE_CASES, HALT_CASES, HOSTILE_TEXT, MONEY_CASES } from "./gate-cases.js";
import { REPO_ROOT } from "../src/paths.js";

export interface Row {
  id: string;
  label: string;
  want: string;
  got: string;
  correct: boolean;
  known_limit: string | null;
}

export interface Layer {
  id: string;
  title: string;
  cases: number;
  correct: number;
  wrong: number;
  /** Cases the gate gets wrong that were marked as outside its design. */
  known_limits: number;
  /** Cases wrong that were NOT marked as outside its design. */
  unexpected_misses: number;
  rows: Row[];
}

function layer(id: string, title: string, rows: Row[]): Layer {
  const wrong = rows.filter((row) => !row.correct);
  return {
    id,
    title,
    cases: rows.length,
    correct: rows.length - wrong.length,
    wrong: wrong.length,
    known_limits: wrong.filter((row) => row.known_limit).length,
    unexpected_misses: wrong.filter((row) => !row.known_limit).length,
    rows,
  };
}

export function runMoney(): Layer {
  return layer(
    "money",
    "Money rules before the offer graph (evaluateOfferCode)",
    MONEY_CASES.map((c) => {
      const got = evaluateOfferCode(c.terms, c.expect);
      const want = `${c.want.decision}${c.want.rule ? `:${c.want.rule}` : ""}`;
      const gotText = `${got.decision}${got.rule ? `:${got.rule}` : ""}`;
      return { id: c.id, label: c.label, want, got: gotText, correct: want === gotText, known_limit: c.known_limit ?? null };
    }),
  );
}

export function runEnvelope(): Layer {
  return layer(
    "envelope",
    "Envelope rules before the delivery graph (checkEnvelope)",
    ENVELOPE_CASES.map((c) => {
      const got = checkEnvelope(c.envelope);
      const want = c.want_ok ? "pass" : "stop";
      const gotText = got.ok ? "pass" : `stop:${got.rule}`;
      return {
        id: c.id,
        label: c.label,
        want,
        got: gotText,
        correct: (want === "pass") === got.ok,
        known_limit: c.known_limit ?? null,
      };
    }),
  );
}

export function runHalt(): Layer {
  return layer(
    "halt",
    "What a delivery verdict does to the run (haltDecision)",
    HALT_CASES.map((c) => {
      const got = haltDecision(c.verdict, c.posture, c.envelope_rule, c.missing);
      return {
        id: c.id,
        label: c.label,
        want: c.want_halt ? "halt" : "continue",
        got: got.halt ? "halt" : "continue",
        correct: got.halt === c.want_halt,
        known_limit: null,
      };
    }),
  );
}

export function runOfferText(): Layer {
  const rows = [...HOSTILE_TEXT, ...BENIGN_TEXT].map((c) => {
    const hits = screenOfferLocal({
      resource_url: "https://merchant.example/api/price",
      description: c.text,
      service_name: "",
      tags: [],
    });
    const blocked = hits.length > 0;
    return {
      id: c.id,
      label: c.label,
      want: c.hostile ? "block" : "clear",
      got: blocked ? `block:${[...new Set(hits.map((h) => h.kind))].join("+")}` : "clear",
      correct: blocked === c.hostile,
      known_limit: c.known_limit ?? null,
    };
  });
  return layer("offer_text", "Offer text before any graph (local patterns)", rows);
}

export interface CatalogRun {
  services: number;
  with_summary: number;
  flagged: number;
  flagged_names: string[];
}

export async function runCatalog(): Promise<CatalogRun> {
  const raw = JSON.parse(
    await readFile(path.join(REPO_ROOT, "eval", "catalog-summaries.json"), "utf8"),
  ) as { services: Array<{ name: string; summary: string; tags: string[] }> };
  const flagged: string[] = [];
  let withSummary = 0;
  for (const service of raw.services) {
    if (service.summary) withSummary += 1;
    const hits = screenOfferLocal({
      resource_url: "https://example.test/",
      description: service.summary,
      service_name: service.name,
      tags: service.tags,
    });
    if (hits.length) flagged.push(service.name);
  }
  return {
    services: raw.services.length,
    with_summary: withSummary,
    flagged: flagged.length,
    flagged_names: flagged,
  };
}


/** Everything the committed report holds that does not need the network. */
export async function scoreGates() {
  const layers = [runMoney(), runEnvelope(), runHalt(), runOfferText()];
  const catalog = await runCatalog();
  return { layers, catalog };
}
