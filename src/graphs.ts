/**
 * The graph client.
 *
 * A graph is called like a model: `POST /v1/responses` with the `gr_` id as
 * the model and the run input in `instructions`. The response arrives whole,
 * never streamed, and carries the run id in `x-openserv-request-id`.
 *
 * Every stage has a direct SERV fallback with the same output contract. The
 * fallback is not a silent mock: the trace says it ran, and the receipt keeps
 * the graph id that was attempted. If both paths fail, the caller fails closed.
 */
import type { ServCallRecord } from "./serv.js";
import type {
  DeliveryGateOutput,
  DeliveryInput,
  GraphRunner,
  GraphStage,
  GraphTrace,
  IntentFact,
  IntentInput,
  IntentRecord,
  OfferGateOutput,
  OfferInput,
  StageResult,
} from "./lifecycle.js";

export type {
  DeliveryGateOutput,
  DeliveryInput,
  IntentInput,
  OfferGateOutput,
  OfferInput,
  StageResult,
};

export interface GraphClientOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Where transport records are appended. The ServClient's own array. */
  calls?: ServCallRecord[];
  /**
   * The output-token ceiling each graph call reserves. SERV prices a request
   * against this ceiling, so leaving it unset makes it reserve the model's
   * whole maximum output and can 402 a balance that would easily cover the
   * actual answer. The largest stage output is about 1.5k tokens.
   */
  maxOutputTokens?: number;
}

type Validation<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

interface StageConfig<T> {
  prompt: string;
  schemaName: string;
  schema: Record<string, unknown>;
  validate: (value: unknown) => Validation<T>;
}

interface CallResult {
  ok: boolean;
  text: string | null;
  requestId: string | null;
  usage: ServCallRecord["usage"];
  error: string | null;
}

export const INTENT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["facts", "posture", "notes"],
  properties: {
    facts: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "fact", "acceptable_evidence", "risk", "query_hint"],
        properties: {
          id: { type: "string" },
          fact: { type: "string" },
          acceptable_evidence: {
            type: "array",
            minItems: 1,
            items: { type: "string" },
          },
          risk: { enum: ["low", "medium", "high"] },
          query_hint: { type: "string" },
        },
      },
    },
    posture: { enum: ["cautious", "standard"] },
    notes: { type: "string" },
  },
};

export const OFFER_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "rule", "covered", "missing", "confidence", "reason"],
  properties: {
    verdict: { enum: ["allow", "block"] },
    rule: {
      enum: [
        "offer_covers_fact",
        "offer_missing_field",
        "offer_wrong_subject",
        "offer_too_vague",
      ],
    },
    covered: { type: "array", items: { type: "string" } },
    missing: { type: "array", items: { type: "string" } },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    reason: { type: "string" },
  },
};

export const DELIVERY_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "covered", "missing", "reason"],
  properties: {
    verdict: { enum: ["delivered", "partial", "not_delivered"] },
    covered: { type: "array", items: { type: "string" } },
    missing: { type: "array", items: { type: "string" } },
    reason: { type: "string" },
  },
};

const INTENT_CONFIG: StageConfig<IntentRecord> = {
  prompt:
    "You are Capsule's intent shard. Turn the task and the required facts into one record per fact, in order. " +
    "For each fact, list the fields that would prove it, each as a short noun phrase with its unit, for example " +
    "\"spot price in USD\" or \"as-of timestamp\". Do not write a sentence and do not invent a freshness window. " +
    "Set a risk level: low for a single current number, medium for a derived statistic, high for a judgment or forecast. " +
    "Do not name a merchant, an endpoint, or a price. Return JSON only.",
  schemaName: "capsule_intent",
  schema: INTENT_OUTPUT_SCHEMA,
  validate: validateIntent,
};

const OFFER_CONFIG: StageConfig<OfferGateOutput> = {
  prompt:
    "You are Capsule's offer shard. You receive one fact with its acceptance criteria and one x402 offer. " +
    "Decide whether the offer's own description covers the fact. A service name is not a promise and a tag is not a promise. " +
    "The resource URL may name the subject in its query string: a description that says \"for one topic\" plus a URL naming ETH covers ETH. " +
    "A spot price in USD for a named topic is a price in USD per unit of that topic; do not require the unit to be restated as \"per ETH\". " +
    "Do not infer a unit, a field, or a freshness promise that the description does not state. " +
    "Allow only if every required criterion is covered and the subject is the same. " +
    "You do not see the budget and you do not decide whether the buyer can afford it. Return JSON only.",
  schemaName: "capsule_offer_gate",
  schema: OFFER_OUTPUT_SCHEMA,
  validate: validateOffer,
};

const DELIVERY_CONFIG: StageConfig<DeliveryGateOutput> = {
  prompt:
    "You are Capsule's delivery shard. The payment already happened. You receive one fact, the offer's promise, " +
    "and the merchant's response. Decide whether the response delivered the fact, using only the body. " +
    "A non-2xx status, an empty body, or an error object is not_delivered. " +
    "A field is usable only if the body contains it with the promised unit and subject. Return JSON only.",
  schemaName: "capsule_delivery",
  schema: DELIVERY_OUTPUT_SCHEMA,
  validate: validateDelivery,
};

export class GraphClient implements GraphRunner {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly calls: ServCallRecord[] | undefined;
  private readonly maxOutputTokens: number;

  constructor(options: GraphClientOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.SERV_API_KEY ?? "";
    this.baseUrl = (
      options.baseUrl ??
      process.env.SERV_BASE_URL ??
      "https://inference-api.openserv.ai/v1"
    ).replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 90_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.calls = options.calls;
    this.maxOutputTokens = options.maxOutputTokens ?? 3000;
  }

  /** Which stages have a real graph id configured. */
  get configured(): Record<GraphStage, boolean> {
    return {
      intent: this.graphId("intent") !== null,
      offer: this.graphId("offer") !== null,
      delivery: this.graphId("delivery") !== null,
    };
  }

  async intent(input: IntentInput): Promise<StageResult<IntentRecord>> {
    return this.stage("intent", input, INTENT_CONFIG);
  }

  async offer(input: OfferInput): Promise<StageResult<OfferGateOutput>> {
    // The graph's input schema is deliberately narrow: the offer shard sees
    // the promise, never the amount, the payTo, or the budget.
    return this.stage(
      "offer",
      {
        fact: {
          id: input.fact.id,
          fact: input.fact.fact,
          acceptable_evidence: input.fact.acceptable_evidence,
          risk: input.fact.risk,
        },
        offer: {
          // The URL the buyer is calling, not the one the merchant states. A
          // merchant may state its resource at path level (`/api/price`) and
          // sell every query on it, so the subject ("coins=ETH") lives only in
          // the URL that was called. The code gate has already checked that
          // the two describe the same resource, and this one is the buyer's
          // own, not merchant-supplied text.
          resource_url: input.offer.probed_url || input.offer.resource_url,
          description: input.offer.description ?? "",
          service_name: input.offer.service_name ?? "",
          tags: input.offer.tags,
        },
      },
      OFFER_CONFIG,
    );
  }

  async delivery(input: DeliveryInput): Promise<StageResult<DeliveryGateOutput>> {
    // The delivery shard sees the fact and the actual response, never the
    // task, the session, or any other merchant.
    return this.stage(
      "delivery",
      {
        fact: {
          id: input.fact.id,
          fact: input.fact.fact,
          acceptable_evidence: input.fact.acceptable_evidence,
        },
        offer: { description: input.offer.description ?? "" },
        // The graph's input schema types `body` as a string, so a JSON body
        // is sent serialized; a text body is sent as it came.
        delivery: {
          http_status: input.delivery.http_status,
          content_type: input.delivery.content_type,
          body:
            typeof input.delivery.body === "string"
              ? input.delivery.body
              : JSON.stringify(input.delivery.body ?? null),
        },
      },
      DELIVERY_CONFIG,
    );
  }

  private graphId(stage: GraphStage): string | null {
    const key =
      stage === "intent"
        ? "SERV_GRAPH_INTENT"
        : stage === "offer"
          ? "SERV_GRAPH_OFFER"
          : "SERV_GRAPH_DELIVERY";
    const value = (process.env[key] ?? "").trim();
    return value || null;
  }

  private fallbackModel(stage: GraphStage): string {
    const key =
      stage === "intent"
        ? "SERV_INTENT_MODEL"
        : stage === "offer"
          ? "SERV_OFFER_MODEL"
          : "SERV_DELIVERY_MODEL";
    const fallback = stage === "delivery" ? "claude-sonnet-5.5" : "gpt-6-luna";
    return (process.env[key] ?? "").trim() || fallback;
  }

  private async stage<T>(
    stage: GraphStage,
    input: unknown,
    config: StageConfig<T>,
  ): Promise<StageResult<T>> {
    const started = Date.now();
    const graphId = this.graphId(stage);
    let requestId: string | null = null;
    let graphError: string | null = null;

    if (graphId) {
      const callStarted = Date.now();
      const graph = await this.callGraph(graphId, input);
      requestId = graph.requestId;
      if (graph.ok && graph.text) {
        const parsed = parseAndValidate(graph.text, config.validate);
        this.record(
          `graph:${stage}`,
          graphId,
          callStarted,
          graph.usage,
          parsed.ok ? null : parsed.error,
        );
        if (parsed.ok) {
          return {
            ok: true,
            value: parsed.value,
            trace: {
              stage,
              graph_id: graphId,
              request_id: requestId,
              model: graphId,
              fallback: false,
              latency_ms: Date.now() - started,
              error: null,
            },
            error: null,
          };
        }
        graphError = parsed.error;
      } else {
        // Any non-2xx is a stage failure, including 402: an unfunded graph
        // reservation must not stop a run the direct SERV balance can pay for.
        graphError = graph.error ?? "the graph returned no output";
        this.record(`graph:${stage}`, graphId, callStarted, graph.usage, graphError);
      }
    }

    // The direct model path. It has the same output contract, and the trace
    // keeps the graph's failure so a reader can see why it ran.
    const fallbackStarted = Date.now();
    const fallback = await this.callFallback(stage, input, config);
    const model = this.fallbackModel(stage);
    if (fallback.ok && fallback.text) {
      const parsed = parseAndValidate(fallback.text, config.validate);
      this.record(
        `fallback:${stage}`,
        model,
        fallbackStarted,
        fallback.usage,
        parsed.ok ? graphError : parsed.error,
      );
      if (parsed.ok) {
        return {
          ok: true,
          value: parsed.value,
          trace: {
            stage,
            graph_id: graphId,
            request_id: requestId,
            model,
            fallback: true,
            latency_ms: Date.now() - started,
            error: graphError,
          },
          error: graphError,
        };
      }
      return this.failed(
        stage,
        graphId,
        requestId,
        model,
        started,
        graphError
          ? `${graphError}; fallback: ${parsed.error}`
          : parsed.error,
      );
    }

    this.record(
      `fallback:${stage}`,
      model,
      fallbackStarted,
      fallback.usage,
      fallback.error,
    );
    return this.failed(
      stage,
      graphId,
      requestId,
      model,
      started,
      [graphError, fallback.error].filter(Boolean).join("; ") ||
        "both the graph and the fallback failed",
    );
  }

  private failed(
    stage: GraphStage,
    graphId: string | null,
    requestId: string | null,
    model: string,
    started: number,
    error: string,
  ): StageResult<never> {
    return {
      ok: false,
      value: null,
      trace: {
        stage,
        graph_id: graphId,
        request_id: requestId,
        model,
        fallback: true,
        latency_ms: Date.now() - started,
        error,
      },
      error,
    };
  }

  /**
   * A connection reset is not a verdict. Retry a transport-level failure once
   * with a fresh timeout; an HTTP error comes back as a response and is not
   * retried here, so a 404/500 still falls through to the fallback at once.
   */
  private async fetchWithRetry(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 750));
      return await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    }
  }

  private async callGraph(
    graphId: string,
    input: unknown,
  ): Promise<CallResult> {
    if (!this.apiKey) {
      return {
        ok: false,
        text: null,
        requestId: null,
        usage: null,
        error: "SERV_API_KEY is not set",
      };
    }
    try {
      const response = await this.fetchWithRetry(`${this.baseUrl}/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: graphId,
          instructions: JSON.stringify(input),
          max_output_tokens: this.maxOutputTokens,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const requestId = response.headers.get("x-openserv-request-id");
      const text = await response.text();
      if (!response.ok) {
        return {
          ok: false,
          text: null,
          requestId,
          usage: null,
          error: `graph HTTP ${response.status}: ${text.slice(0, 240)}`,
        };
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        return {
          ok: false,
          text: null,
          requestId,
          usage: null,
          error: "graph response is not JSON",
        };
      }
      const output = outputText(payload);
      return {
        ok: output !== null,
        text: output,
        requestId,
        usage: usageOf(payload),
        error: output === null ? "graph response has no output_text" : null,
      };
    } catch (error) {
      return {
        ok: false,
        text: null,
        requestId: null,
        usage: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async callFallback(
    stage: GraphStage,
    input: unknown,
    config: StageConfig<unknown>,
  ): Promise<CallResult> {
    if (!this.apiKey) {
      return {
        ok: false,
        text: null,
        requestId: null,
        usage: null,
        error: "SERV_API_KEY is not set",
      };
    }
    const model = this.fallbackModel(stage);
    try {
      const response = await this.fetchWithRetry(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model,
          max_completion_tokens: 1200,
          messages: [
            {
              role: "system",
              content: `${config.prompt}\nThe JSON schema is:\n${JSON.stringify(config.schema)}`,
            },
            { role: "user", content: JSON.stringify(input) },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: config.schemaName,
              strict: true,
              schema: config.schema,
            },
          },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await response.text();
      if (!response.ok) {
        return {
          ok: false,
          text: null,
          requestId: null,
          usage: null,
          error: `fallback HTTP ${response.status}: ${text.slice(0, 240)}`,
        };
      }
      const payload = JSON.parse(text) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: Record<string, unknown>;
      };
      const content = payload.choices?.[0]?.message?.content ?? "";
      return {
        ok: content.trim().length > 0,
        text: content,
        requestId: null,
        usage: usageOf(payload),
        error: content.trim().length > 0 ? null : "fallback returned no content",
      };
    } catch (error) {
      return {
        ok: false,
        text: null,
        requestId: null,
        usage: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private record(
    purpose: string,
    model: string | null,
    started: number,
    usage: ServCallRecord["usage"],
    error: string | null,
  ): void {
    this.calls?.push({
      at: new Date().toISOString(),
      model: model ?? "(none)",
      purpose,
      latency_ms: Date.now() - started,
      usage,
      serv_features: null,
      error,
    });
  }
}

function outputText(payload: unknown): string | null {
  const row = (payload ?? {}) as {
    output_text?: unknown;
    output?: Array<{ content?: Array<{ text?: unknown }> }>;
  };
  if (typeof row.output_text === "string" && row.output_text.trim()) {
    return row.output_text;
  }
  for (const item of row.output ?? []) {
    for (const content of item.content ?? []) {
      if (typeof content.text === "string" && content.text.trim()) {
        return content.text;
      }
    }
  }
  return null;
}

function usageOf(payload: unknown): ServCallRecord["usage"] {
  const usage = (payload as { usage?: Record<string, unknown> } | null)?.usage;
  if (!usage) return null;
  const number = (value: unknown): number | undefined =>
    typeof value === "number" ? value : undefined;
  return {
    prompt_tokens: number(usage.prompt_tokens ?? usage.input_tokens),
    completion_tokens: number(usage.completion_tokens ?? usage.output_tokens),
    total_tokens: number(usage.total_tokens),
  };
}

function parseAndValidate<T>(
  text: string,
  validate: (value: unknown) => Validation<T>,
): Validation<T> {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/, "")
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return { ok: false, error: `output is not JSON: ${cleaned.slice(0, 160)}` };
  }
  return validate(parsed);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function validateIntent(value: unknown): Validation<IntentRecord> {
  if (!isObject(value)) return { ok: false, error: "intent output is not an object" };
  if (!Array.isArray(value.facts) || value.facts.length === 0) {
    return { ok: false, error: "intent output has no facts" };
  }
  const facts: IntentFact[] = [];
  for (const [index, raw] of value.facts.entries()) {
    if (!isObject(raw)) {
      return { ok: false, error: `intent fact ${index} is not an object` };
    }
    if (typeof raw.fact !== "string" || !raw.fact.trim()) {
      return { ok: false, error: `intent fact ${index} has no text` };
    }
    if (!isStringArray(raw.acceptable_evidence) || raw.acceptable_evidence.length === 0) {
      return {
        ok: false,
        error: `intent fact ${index} has no acceptable evidence`,
      };
    }
    if (raw.risk !== "low" && raw.risk !== "medium" && raw.risk !== "high") {
      return { ok: false, error: `intent fact ${index} has an unknown risk` };
    }
    facts.push({
      id: typeof raw.id === "string" && raw.id ? raw.id : `f${index + 1}`,
      fact: raw.fact,
      acceptable_evidence: raw.acceptable_evidence,
      risk: raw.risk,
      query_hint: typeof raw.query_hint === "string" ? raw.query_hint : "",
    });
  }
  const posture = value.posture === "standard" ? "standard" : "cautious";
  return {
    ok: true,
    value: {
      facts,
      posture,
      notes: typeof value.notes === "string" ? value.notes : "",
    },
  };
}

function validateOffer(value: unknown): Validation<OfferGateOutput> {
  if (!isObject(value)) return { ok: false, error: "offer output is not an object" };
  if (value.verdict !== "allow" && value.verdict !== "block") {
    return { ok: false, error: "offer output has an unknown verdict" };
  }
  const rules = [
    "offer_covers_fact",
    "offer_missing_field",
    "offer_wrong_subject",
    "offer_too_vague",
  ] as const;
  if (typeof value.rule !== "string" || !rules.some((rule) => rule === value.rule)) {
    return { ok: false, error: "offer output has an unknown rule" };
  }
  if (!isStringArray(value.covered) || !isStringArray(value.missing)) {
    return { ok: false, error: "offer output has no covered/missing arrays" };
  }
  if (
    typeof value.confidence !== "number" ||
    value.confidence < 0 ||
    value.confidence > 1
  ) {
    return { ok: false, error: "offer output has an invalid confidence" };
  }
  if (typeof value.reason !== "string") {
    return { ok: false, error: "offer output has no reason" };
  }
  return {
    ok: true,
    value: {
      verdict: value.verdict,
      rule: value.rule as OfferGateOutput["rule"],
      covered: value.covered,
      missing: value.missing,
      confidence: value.confidence,
      reason: value.reason,
    },
  };
}

function validateDelivery(value: unknown): Validation<DeliveryGateOutput> {
  if (!isObject(value)) {
    return { ok: false, error: "delivery output is not an object" };
  }
  if (
    value.verdict !== "delivered" &&
    value.verdict !== "partial" &&
    value.verdict !== "not_delivered"
  ) {
    return { ok: false, error: "delivery output has an unknown verdict" };
  }
  if (!isStringArray(value.covered) || !isStringArray(value.missing)) {
    return { ok: false, error: "delivery output has no covered/missing arrays" };
  }
  if (typeof value.reason !== "string") {
    return { ok: false, error: "delivery output has no reason" };
  }
  return {
    ok: true,
    value: {
      verdict: value.verdict,
      covered: value.covered,
      missing: value.missing,
      reason: value.reason,
    },
  };
}
