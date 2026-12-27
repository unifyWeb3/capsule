/**
 * One purchase, however often it is asked for.
 *
 * A buyer whose connection dropped does not know whether it paid. Asking again
 * must not cost it a second time. This stands in front of the x402 middleware
 * and recognises a purchase by the buyer's `Idempotency-Key`, or, without one,
 * by the signed payment itself:
 *
 *   working   the same purchase is being answered now: 409, nothing charged
 *   paid      it was answered and paid for: the same answer and receipt again
 *   unknown   the settlement was started and its outcome was lost: 409. The
 *             buyer may show the same signed payment again, because the chain
 *             takes one signature once. A newly signed one could pay twice
 *
 * A purchase that was not charged is forgotten, so it can be tried again.
 *
 * What this cannot do: it remembers in this process, for an hour. A retry that
 * is signed anew and reaches another server, or this one after a restart, is a
 * new purchase to it. The same signed payment is safe everywhere, because that
 * is the chain's rule and not this file's.
 */
import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

interface Purchase {
  state: "working" | "paid" | "unknown";
  /** The question. A key belongs to one. */
  question: string;
  /** The signed payment it was first shown with. */
  payment: string;
  at: number;
  answer?: { body: Buffer; headers: Record<string, string> };
}

const REMEMBER_MS = 60 * 60_000;
/** Longer than a request can run. After it, nobody is still working on the answer. */
const WORKING_MS = 2 * 60_000;
const MAX_PURCHASES = 500;
/** Long enough that two buyers do not pick the same one. A UUID fits. */
const KEY = /^[\x21-\x7e]{16,200}$/;
/** The facilitator said no before it sent anything. Any other failure may have paid. */
const NOT_CHARGED = new Set(["insufficient_funds", "invalid_exact_evm_insufficient_balance", "invalid_exact_evm_signature"]);
const KEPT_HEADERS = ["content-type", "payment-response", "x-payment-response"];

const purchases = new Map<string, Purchase>();

/** Drops everything that is remembered. For tests. */
export function forgetPaidRequests(): void {
  purchases.clear();
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** The same question, whatever order its fields were written in. */
function questionOf(request: Request): string {
  const body = (request.body ?? {}) as Record<string, unknown>;
  return sha256(JSON.stringify([request.method, request.path, Object.entries(body).sort(([a], [b]) => (a < b ? -1 : 1))]));
}

function find(id: string, now: number): Purchase | undefined {
  const found = purchases.get(id);
  if (!found) return undefined;
  if (now - found.at > REMEMBER_MS) {
    purchases.delete(id);
    return undefined;
  }
  if (found.state === "working" && now - found.at > WORKING_MS) found.state = "unknown";
  return found;
}

/** Whether a payment receipt says that nothing was charged. */
function wasRefused(receipt: string): boolean {
  try {
    const said = JSON.parse(Buffer.from(receipt, "base64").toString()) as { success?: unknown; errorReason?: unknown; transaction?: unknown };
    return said.success === false && !said.transaction && NOT_CHARGED.has(String(said.errorReason));
  } catch {
    return false;
  }
}

/**
 * Marks an answer as one the buyer pays for. The route calls it right before
 * answering, so that this file knows a settlement was about to be tried.
 */
export function markCharged(response: Response): void {
  response.locals.charged = true;
}

/**
 * Whether paid verification may be sold at all.
 *
 * The memory below belongs to one process, so on a host that runs several a
 * retry can be charged twice. Until purchases are kept in storage that every
 * server shares, the route is closed: always on Vercel, whatever is configured,
 * and elsewhere unless somebody turns it on to try it with one server.
 */
export function paidVerificationIsOpen(env: Record<string, string | undefined> = process.env): boolean {
  return !env.VERCEL && env.CAPSULE_PAID_VERIFY === "single-server-experiment";
}

/** Answers before a price is quoted, so there is nothing to pay. */
export function closed(_request: Request, response: Response): unknown {
  response.set("Cache-Control", "no-store");
  return response.status(503).json({
    error: "paid_verification_unavailable",
    message: "Paid verification is not offered yet, and nothing was charged. GET /verify gives the same answer free of charge",
  });
}

/** Has to be installed before the payment middleware. */
export function chargeOnce(request: Request, response: Response, next: NextFunction): unknown {
  const refuse = (status: number, error: string, message: string): unknown => {
    response.set("Cache-Control", "no-store");
    return response.status(status).json({ error, message });
  };
  const payment = request.get("payment-signature") ?? request.get("x-payment") ?? "";
  const key = request.get("idempotency-key");
  if (key !== undefined && !KEY.test(key)) {
    return refuse(400, "invalid_idempotency_key", "Idempotency-Key must be 16 to 200 visible characters, such as a new UUID for each purchase");
  }
  if (key === undefined && !payment) return next(); // asking for the price

  const id = key === undefined ? `payment ${sha256(payment)}` : `key ${key}`;
  const question = questionOf(request);
  const shown = sha256(payment);
  const now = Date.now();
  const earlier = find(id, now);
  if (earlier && earlier.question !== question) {
    return refuse(422, "idempotency_key_reused", "that Idempotency-Key was used for another request. Nothing was charged; use a new key for a new purchase");
  }
  if (earlier?.state === "paid") {
    for (const [name, value] of Object.entries(earlier.answer!.headers)) response.setHeader(name, value);
    response.set("Cache-Control", "private, no-store").set("Idempotent-Replayed", "true");
    return response.status(200).end(earlier.answer!.body);
  }
  if (earlier?.state === "working") {
    response.set("Retry-After", "5");
    return refuse(409, "in_progress", "this purchase is being answered now. Nothing more was charged; ask again in a few seconds");
  }
  if (earlier?.state === "unknown" && earlier.payment !== shown) {
    return refuse(
      409,
      "payment_outcome_unknown",
      "an earlier payment under this Idempotency-Key may have gone through, so no other one is taken. Send the same signed payment again, or read the answer free of charge from GET /verify",
    );
  }
  if (!payment) return next();

  const purchase: Purchase = { state: "working", question, payment: shown, at: now };
  purchases.set(id, purchase);
  if (purchases.size > MAX_PURCHASES) purchases.delete(purchases.keys().next().value!);

  // The payment middleware holds the answer back until it has settled, then
  // calls these. They run even when the buyer has hung up, which is when it
  // matters most.
  const chunks: Buffer[] = [];
  const keep = (chunk: unknown): void => {
    if (typeof chunk === "string" || chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk as string));
  };
  const write = response.write.bind(response);
  const end = response.end.bind(response);
  response.write = ((chunk: unknown, ...rest: never[]) => {
    keep(chunk);
    return write(chunk as never, ...rest);
  }) as typeof response.write;
  response.end = ((chunk: unknown, ...rest: never[]) => {
    keep(chunk);
    const receipt = String(response.getHeader("payment-response") ?? "");
    if (response.locals.charged === true && response.statusCode === 200 && receipt) {
      const headers = Object.fromEntries(
        KEPT_HEADERS.flatMap((name) => (response.hasHeader(name) ? [[name, String(response.getHeader(name))]] : [])),
      );
      Object.assign(purchase, { state: "paid", answer: { body: Buffer.concat(chunks), headers } });
    } else if (earlier || (response.locals.charged === true && !wasRefused(receipt))) {
      purchase.state = "unknown";
      if (earlier) purchase.payment = earlier.payment;
    } else if (purchases.get(id) === purchase) {
      purchases.delete(id);
    }
    return end(chunk as never, ...rest);
  }) as typeof response.end;
  return next();
}
