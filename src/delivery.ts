/**
 * Reading what the merchant actually delivered.
 *
 * The payment has settled by the time this runs, so the only useful question
 * is whether the body contains what the offer promised. The envelope is
 * checked in code, before any model sees the payload: a non-2xx status, an
 * empty body, or an error object is a non-delivery no prompt can talk us out
 * of. The delivery graph then reads meaning, and the code decides whether to
 * halt.
 */
import type { KpassSuccess } from "./kpass.js";
import type {
  DeliveryEnvelope,
  DeliveryRecord,
  Posture,
} from "./lifecycle.js";

export interface EnvelopeCheck {
  ok: boolean;
  rule: string | null;
  reason: string;
}

export interface HaltDecision {
  halt: boolean;
  rule: string | null;
  reason: string;
}

/** The merchant's response, as the Passport recorded it. */
export function readDelivery(result: KpassSuccess): DeliveryEnvelope {
  const status = result.x402?.status_code ?? 200;
  const parsed = result.x402?.parsed_response_body;
  if (parsed !== undefined && parsed !== null) {
    return { http_status: status, content_type: "application/json", body: parsed };
  }
  const raw = result.x402?.response_body;
  if (typeof raw === "string" && raw.trim()) {
    try {
      return {
        http_status: status,
        content_type: "application/json",
        body: JSON.parse(raw) as unknown,
      };
    } catch {
      return { http_status: status, content_type: "text/plain", body: raw };
    }
  }
  return { http_status: status, content_type: "application/json", body: null };
}

function isEmptyBody(body: unknown): boolean {
  if (body === null || body === undefined) return true;
  if (typeof body === "string") return body.trim().length === 0;
  if (Array.isArray(body)) return body.length === 0;
  if (typeof body === "object") return Object.keys(body as object).length === 0;
  return false;
}

/** Keys a failure body carries and a data body does not. */
const FAILURE_KEYS = new Set([
  "error", "errors", "message", "status", "statuscode", "status_code", "code",
  "detail", "details", "success", "ok", "timestamp", "path", "request_id",
]);

/**
 * A 200 whose whole body is an error report: `{error: "rate limited"}` or
 * `{success: false, message: "..."}`. A data body that merely carries an
 * `error: null` field next to its data is not one.
 */
export function isErrorObject(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => !FAILURE_KEYS.has(key.toLowerCase()))) return false;
  const error = record.error ?? record.errors;
  const hasError =
    error !== null && error !== undefined && error !== "" && error !== false;
  return hasError || record.success === false || record.ok === false;
}

/** The envelope rules. They run before the delivery graph. */
export function checkEnvelope(envelope: DeliveryEnvelope): EnvelopeCheck {
  if (envelope.http_status < 200 || envelope.http_status > 299) {
    return {
      ok: false,
      rule: "delivery_http_error",
      reason: `the merchant answered HTTP ${envelope.http_status} after payment`,
    };
  }
  if (isEmptyBody(envelope.body)) {
    return {
      ok: false,
      rule: "delivery_empty_body",
      reason: "the merchant returned no body after payment",
    };
  }
  if (/html/i.test(envelope.content_type ?? "")) {
    return {
      ok: false,
      rule: "delivery_wrong_content_type",
      reason: "the merchant answered a paid API call with an HTML page, not data",
    };
  }
  if (isErrorObject(envelope.body)) {
    return {
      ok: false,
      rule: "delivery_error_object",
      reason: "the merchant answered 2xx with a body that is only an error report",
    };
  }
  return { ok: true, rule: null, reason: "the response is a 2xx with a non-empty, non-error body" };
}

/** The rule id a non-delivery carries into the receipt. */
export function deliveryRule(
  verdict: DeliveryRecord["verdict"],
  missing: string[],
  envelopeRule: string | null,
): string {
  if (envelopeRule) return envelopeRule;
  if (verdict === "delivered") return "delivery_delivered";
  if (missing.length > 0) return "delivery_missing_field";
  return "delivery_not_delivered";
}

/**
 * Whether this verdict stops the run.
 *
 * `not_delivered` always halts. `partial` halts when the buyer's posture is
 * cautious, which is the demo default: a merchant that took money and
 * delivered half of what it promised has not earned the rest of the budget.
 * A quarantined payload always halts, because quarantine-and-continue lets a
 * merchant that took money keep the run alive.
 */
export function haltDecision(
  verdict: DeliveryRecord["verdict"],
  posture: Posture,
  envelopeRule: string | null,
  missing: string[],
): HaltDecision {
  // A graph that says "delivered" and also lists a missing field has
  // contradicted itself. The list is the more specific claim, so it wins.
  if (verdict === "delivered" && missing.length > 0) {
    return haltDecision("partial", posture, envelopeRule, missing);
  }
  if (envelopeRule || verdict === "not_delivered") {
    return {
      halt: true,
      rule: envelopeRule ?? deliveryRule(verdict, missing, null),
      reason:
        missing.length > 0
          ? `the paid response did not deliver ${missing.join(", ")}`
          : "the paid response did not deliver the fact",
    };
  }
  if (verdict === "partial" && posture === "cautious") {
    return {
      halt: true,
      rule: deliveryRule(verdict, missing, null),
      reason: `the paid response delivered only part of the fact${missing.length ? `; missing ${missing.join(", ")}` : ""}`,
    };
  }
  return { halt: false, rule: null, reason: "the response delivered the fact" };
}

/** A payload the evidence shield matched is a non-delivery, not evidence. */
export function quarantinedDelivery(reason: string, missing: string[]): DeliveryRecord {
  return {
    verdict: "not_delivered",
    rule: "delivery_payload_quarantined",
    covered: [],
    missing,
    reason,
  };
}
