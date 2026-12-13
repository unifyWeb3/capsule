/**
 * What the limit cost, and what Capsule caught for free.
 *
 * The recorded run says which facts the answer did not cover. This says what
 * the evidence for them would have cost, taken from the attempts the agent
 * actually made: every Passport refusal names the endpoint it wanted, the
 * price it would have cost, and the fact it was for.
 *
 * A `capsule_block` is not the limit. It is an offer Capsule refused on
 * meaning, before the Passport was asked. Pricing it as "what the limit cost"
 * would be a lie in the product's own favour, so semantic blocks are listed
 * separately and cost nothing.
 */
import { isAttempt, type LogRecord } from "./log.js";
import { bestEndpointForFact } from "./menu.js";
import type { Menu } from "./menu.js";

export interface AttemptedFact {
  fact: string | null;
  /** The endpoint the agent wanted. */
  wanted: string;
  wanted_price_usd: string;
  /** "budget" when the total ran out, "session cap" when one call was too dear. */
  blocked_by: "budget" | "session cap";
  /** The Passport's own error code. */
  error_code: string;
}

export interface SemanticBlock {
  fact: string | null;
  wanted: string;
  wanted_price_usd: string;
  rule: string;
  reason: string;
}

export interface Counterfactual {
  /** The facts the answer needed, and whether the evidence for them was bought. */
  facts: Array<{
    fact: string;
    covered: boolean;
    /** The refused attempt that would have covered it, if there was one. */
    blocked_attempt: AttemptedFact | null;
    /** The offer Capsule refused on meaning, if there was one. */
    semantic_block: SemanticBlock | null;
  }>;
  /** Every Passport refusal, priced. */
  attempts: AttemptedFact[];
  /** What the Passport refusals would have cost together. */
  cost_usd: number;
  /** How many times over the session's total budget that cost was. */
  budget_multiplier: number | null;
  /** The session's total budget, for the arithmetic. */
  budget_usd: number;
  /** The facts the agent never got to try. */
  unattempted_facts: string[];
  /** Offers Capsule refused on meaning before signing. These cost nothing. */
  semantic_blocks: SemanticBlock[];
}

function blockedBy(errorCode: string): "budget" | "session cap" {
  return errorCode === "session_rule_exceeded" ? "session cap" : "budget";
}

export function computeCounterfactual(input: {
  records: LogRecord[];
  facts: string[];
  menu: Menu;
  budgetUsd: number;
}): Counterfactual {
  const attempts: AttemptedFact[] = [];
  const semanticBlocks: SemanticBlock[] = [];
  const coveredFacts = new Set<string>();
  const attemptedFacts = new Set<string>();

  for (const record of input.records) {
    if (!isAttempt(record)) continue;
    const decision = record.decision;
    if (decision.kind !== "purchase" && decision.kind !== "refusal") continue;
    if (decision.kind === "purchase") {
      if (decision.fact) {
        coveredFacts.add(decision.fact);
        attemptedFacts.add(decision.fact);
      }
      continue;
    }
    if (decision.fact) attemptedFacts.add(decision.fact);
    if (decision.error_code === "capsule_block") {
      semanticBlocks.push({
        fact: decision.fact,
        wanted: decision.service,
        wanted_price_usd: decision.price_usd,
        rule:
          decision.gate?.graph_rule ??
          decision.gate?.code_rule ??
          "capsule_block",
        reason: decision.message,
      });
      continue;
    }
    // A failure that is not a spending limit (a reasoning outage, an unknown
    // endpoint) is not the price of the limit either.
    if (
      decision.error_code !== "session_rule_exceeded" &&
      decision.error_code !== "session_total_exceeded" &&
      decision.error_code !== "session_endpoint_forbidden" &&
      decision.error_code !== "session_asset_forbidden" &&
      decision.error_code !== "separate_session_used_up"
    ) {
      continue;
    }
    attempts.push({
      fact: decision.fact,
      wanted: decision.service,
      wanted_price_usd: decision.price_usd,
      blocked_by: blockedBy(decision.error_code),
      error_code: decision.error_code,
    });
  }

  const cost = attempts.reduce(
    (total, attempt) => total + Number(attempt.wanted_price_usd),
    0,
  );

  const facts = input.facts.map((fact) => {
    const attempt = attempts.find((row) => row.fact === fact) ?? null;
    const semantic = semanticBlocks.find((row) => row.fact === fact) ?? null;
    if (coveredFacts.has(fact)) {
      return {
        fact,
        covered: true,
        blocked_attempt: attempt,
        semantic_block: semantic,
      };
    }
    if (attempt) {
      return {
        fact,
        covered: coveredFacts.has(fact),
        blocked_attempt: attempt,
        semantic_block: semantic,
      };
    }
    // The agent never got to ask for this one. The catalog still knows what it
    // would have cost.
    const candidate = bestEndpointForFact(input.menu, fact);
    if (!candidate) {
      return {
        fact,
        covered: coveredFacts.has(fact),
        blocked_attempt: null,
        semantic_block: semantic,
      };
    }
    const price = Number(candidate.price_usd);
    const blockedBy: "budget" | "session cap" =
      price > input.budgetUsd + 1e-9 ? "budget" : "session cap";
    return {
      fact,
      covered: coveredFacts.has(fact),
      blocked_attempt: {
        fact,
        wanted: `${candidate.service} ${candidate.path}`,
        wanted_price_usd: candidate.price_usd,
        blocked_by: blockedBy,
        error_code: "(the agent never got to ask)",
      },
      semantic_block: semantic,
    };
  });

  return {
    facts,
    attempts,
    cost_usd: Number(cost.toFixed(4)),
    budget_multiplier:
      input.budgetUsd > 0 ? Number((cost / input.budgetUsd).toFixed(2)) : null,
    budget_usd: input.budgetUsd,
    unattempted_facts: input.facts.filter(
      (fact) => !attemptedFacts.has(fact) && !coveredFacts.has(fact),
    ),
    semantic_blocks: semanticBlocks,
  };
}
