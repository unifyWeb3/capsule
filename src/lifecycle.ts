/**
 * The life of one purchase, in types.
 *
 * These are the fields a receipt needs to say what Capsule saw, what it
 * decided, and what happened next. They live in one file so the log, the
 * receipt builder, the graph client and the gates agree on a contract without
 * importing each other for a type.
 */

export type GraphStage = "intent" | "offer" | "delivery";

export interface OfferTerms {
  x402_version: number;
  /** The URL Capsule probed. */
  probed_url: string;
  resource_url: string;
  description: string | null;
  mime_type: string | null;
  service_name: string | null;
  tags: string[];
  scheme: string;
  network: string;
  /** The amount in the asset's base units, as a decimal integer string. */
  amount_atomic: string;
  /** The same amount in dollars, for the receipt. */
  amount_usd: string;
  asset: string;
  asset_symbol: string;
  pay_to: string;
  max_timeout_seconds: number;
  extra: Record<string, unknown> | null;
  /** keccak-256 of the exact payment-required document that was read. */
  header_hash: string;
  /** How many accepts the merchant offered; the selected one is above. */
  accepts_count: number;
}

export interface GateRecord {
  decision: "allow" | "block";
  /**
   * Who decided. `code+fallback` means the offer graph did not run and a direct
   * SERV call with the same contract gave the semantic verdict; it is never
   * recorded as a graph decision.
   */
  actor: "code" | "graph" | "code+graph" | "code+fallback";
  code_rule: string | null;
  graph_rule: string | null;
  graph_verdict: "allow" | "block" | null;
  reason: string;
  /** What screened the offer's own text before any graph read it. */
  guard?: import("./offer-guard.js").GuardRecord | null;
}

export interface DeliveryRecord {
  verdict: "delivered" | "partial" | "not_delivered";
  rule: string;
  covered: string[];
  missing: string[];
  reason: string;
  /** SHA-256 of the paid body as it was judged, so the verdict can be checked against it. */
  body_sha256?: string | null;
  /** The head of the body, so a reader can see what was paid for. Never set for a quarantined payload. */
  body_excerpt?: string | null;
}

export interface GraphTrace {
  stage: GraphStage;
  /** The graph id that was called, or null when the stage used the fallback. */
  graph_id: string | null;
  /** The run id the graph returned in x-openserv-request-id. */
  request_id: string | null;
  /** The graph id for a graph call; the fallback model for a fallback. */
  model: string | null;
  /** True when the value in the receipt came from the direct SERV fallback. */
  fallback: boolean;
  latency_ms: number;
  /** The graph's failure, when a fallback ran or the stage failed closed. */
  error: string | null;
}

export interface IntentFact {
  id: string;
  fact: string;
  acceptable_evidence: string[];
  risk: "low" | "medium" | "high";
  query_hint: string;
}

export interface IntentRecord {
  facts: IntentFact[];
  posture: "cautious" | "standard";
  notes: string;
}

export interface IntentInput {
  task: string;
  required_facts: string[];
  posture: "cautious" | "standard";
}

export interface OfferInput {
  fact: IntentFact;
  offer: OfferTerms;
}

export interface DeliveryEnvelope {
  http_status: number;
  content_type: string;
  body: unknown;
}

export interface DeliveryInput {
  fact: IntentFact;
  offer: OfferTerms;
  delivery: DeliveryEnvelope;
}

export interface OfferGateOutput {
  verdict: "allow" | "block";
  rule:
    | "offer_covers_fact"
    | "offer_missing_field"
    | "offer_wrong_subject"
    | "offer_too_vague";
  covered: string[];
  missing: string[];
  confidence: number;
  reason: string;
}

export interface DeliveryGateOutput {
  verdict: "delivered" | "partial" | "not_delivered";
  covered: string[];
  missing: string[];
  reason: string;
}

export interface StageResult<T> {
  ok: boolean;
  value: T | null;
  trace: GraphTrace;
  error: string | null;
}

/**
 * What the agent needs from a graph layer. The production implementation is
 * `GraphClient`; tests use a plain object with the same three methods.
 */
export interface GraphRunner {
  intent(input: IntentInput): Promise<StageResult<IntentRecord>>;
  offer(input: OfferInput): Promise<StageResult<OfferGateOutput>>;
  delivery(input: DeliveryInput): Promise<StageResult<DeliveryGateOutput>>;
}

export type Posture = "cautious" | "standard";
