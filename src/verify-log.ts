/**
 * Verifying a log somebody else published.
 *
 * This is the third-party path: an agent owner writes their agent's spending
 * decisions down, publishes the file, and hands anyone a link. Capsule checks
 * the file and answers one of three things:
 *
 *   VERIFIED      every check that applies was made, and held
 *   INVALID       something in the record is contradicted
 *   UNVERIFIABLE  nothing contradicts it, but it could not be fully checked
 *
 * Two questions are answered on their own, and the answer is the worst of them.
 *
 * The decision: is this the record the agent made?
 *   log        the records are in Capsule's format and their hash chain is
 *              intact. This shows the file agrees with itself, not who wrote it.
 *   signature  an active key Kite publishes for the agent signed this log.
 *
 * The settlement: did the money move as the record says?
 *   payments   each purchase is its own transfer on chain, of the right asset
 *              and amount, from the paying wallet, to the payee when one is named.
 *
 * A log that only refused has no settlement. That is NOT_APPLICABLE, which is not
 * a failure and not a confirmation: the decision alone settles the answer.
 *
 * What VERIFIED does not say: that a merchant's data was true, that a refusal
 * happened (a refusal leaves nothing to read), or that the paying wallet
 * belongs to the agent. Nobody publishes that last link; the answer names the
 * wallet so a reader can judge it.
 */
import { keccak256, toHex } from "viem";
import { checkLogSignature } from "./attest.js";
import { fetchText, isTimeoutError, withTimeoutRetry } from "./net.js";
import { expectedBaseUnits, readerFor, type ChainCheck } from "./proof.js";
import { chainByName, type SettlementChain } from "./chains.js";
import { addDollars, fromBaseUnits } from "./units.js";
import {
  normaliseDecision,
  normaliseSession,
  type CanonicalDecision,
} from "./normalize.js";

export type Verdict = "VERIFIED" | "INVALID" | "UNVERIFIABLE";

/** The settlement can also have nothing to answer: the log paid for nothing. */
export type Settlement = Verdict | "NOT_APPLICABLE";

export interface PartVerdict<Status = Verdict> {
  status: Status;
  detail: string;
}

/** Longer logs are refused rather than partly checked: a partial check is not a yes. */
export const MAX_RECORDS = 1_000;
export const MAX_PAYMENTS = 50;

/** How old a payment has to be before "the chain has never seen it" is a contradiction. */
const SETTLED_BY_NOW_MS = 60 * 60 * 1000;

/** Chain reads that may fail before the rest are not attempted. */
const MAX_FAILED_READS = 4;

/**
 * Resolves a chain the way the step needs it, or null when this verifier
 * does not read it. A log naming an unsupported chain is not an error: its
 * payments are unverifiable, and everything else is still checked.
 */
function resolveChain(name: string | undefined | null): SettlementChain | null {
  if (!name) return null;
  try {
    return chainByName(name);
  } catch {
    return null;
  }
}

/** Maps over items with bounded parallelism, preserving order. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await work(items[index]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export interface PublishedDecision {
  kind?: string;
  service?: string;
  url?: string;
  price_usd?: string;
  asset?: string;
  chain?: string;
  tx_hash?: string | null;
  reason?: string;
  error_code?: string;
  message?: string;
  fact?: string | null;
}

export interface PublishedRecord {
  seq?: number;
  at?: string;
  decision?: PublishedDecision;
  session?: { id?: string | null; max_amount_per_tx?: string | null; max_total_amount?: string | null };
  hash?: string;
  prev?: string;
}

/** One step of the check, so a reader can watch it happen. */
export interface TraceStep {
  n: number;
  /** What was checked. */
  label: string;
  /** What the check found. */
  detail: string;
  /**
   * ok    - the check passed
   * warn  - the check could not be made, and that is not a failure
   * fail  - the check failed
   * info  - a fact, not a check
   */
  state: "ok" | "warn" | "fail" | "info";
}

export interface PublishedProof {
  status: Verdict;
  /** The verdict in one sentence, with its reasons. */
  summary: string;
  /** Whether this is the record the agent made: the log and its signature. */
  decision: Verdict;
  /** Whether the money moved as the record says. */
  settlement: Settlement;
  /** What each part came to, and why. */
  checks: { log: PartVerdict; signature: PartVerdict; payments: PartVerdict<Settlement> };
  /** The agent whose key signed the decisions. Null when no genuine signature was given. */
  signed_by: string | null;
  /** The wallet the payments were checked against. */
  payer: string | null;
  source: string;
  fetched_from: string;
  /** When the chain was read for this answer. */
  checked_at: string;
  records: number;
  /** The chain the record settled on, so a reader can follow the hashes. */
  chain: {
    network: string;
    chain_id: number;
    asset: string;
    symbol: string;
    explorer: string;
  };
  /** "verified", "broken", or "not_a_capsule_log". The hash chain alone, not the verdict. */
  log_chain: "verified" | "broken" | "not_a_capsule_log";
  log_chain_detail: string | null;
  session: {
    id: string | null;
    max_amount_per_tx: string | null;
    max_total_amount: string | null;
  };
  totals: {
    purchases: number;
    refusals: number;
    spent_usd: string;
    /** What the refusals would have cost together. */
    refused_usd: string;
    /** How many times over the budget that was. */
    budget_multiplier: number | null;
  };
  steps: Array<{
    n: number;
    endpoint: string;
    url: string;
    price_usd: string;
    outcome: "paid" | "refused" | "other";
    error_code: string | null;
    tx_hash: string | null;
  }>;
  chain_checks: ChainCheck[];
  /**
   * True when the log records at least one payment and every one of them was
   * read off the chain and confirmed. The payments alone, not the verdict.
   */
  all_payments_verified_on_chain: boolean;
  /** The check, step by step. */
  trace: TraceStep[];
  notes: string[];
}

export interface VerifyOptions {
  budgetUsd?: number;
  /** The wallet the reader expects to have paid. */
  payer?: string | null;
  /** The agent the reader expects to have signed. */
  did?: string | null;
  now?: number;
}

/** The fields of a Capsule record that its hash covers, plus the hashes. */
const RECORD_FIELDS = new Set(["seq", "at", "decision", "prev", "session", "hash"]);

/**
 * Is any part of this written in Capsule's format?
 *
 * One such record is enough. It used to take all of them, so removing a single
 * `hash` turned a tampered log into "another format", which skipped the check.
 */
function claimsCapsuleFormat(records: PublishedRecord[]): boolean {
  return records.some(
    (record) =>
      typeof record.prev === "string" ||
      (typeof record.hash === "string" && typeof record.decision === "object"),
  );
}

/**
 * Verifies the hash chain of a Capsule-format log.
 *
 * The payload rule has to match the one the log was written with, so this
 * re-derives the hash the same way `src/log.ts` does.
 */
export async function verifyLogChain(records: PublishedRecord[]): Promise<{
  ok: boolean;
  detail: string | null;
}> {
  let prev = `0x${"0".repeat(64)}`;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const missing = ["seq", "decision", "prev", "hash"].filter(
      (field) => (record as Record<string, unknown>)[field] === undefined,
    );
    if (missing.length) {
      return { ok: false, detail: `record ${index} has no ${missing.join(", ")}, which every record of this format carries` };
    }
    const extra = Object.keys(record).filter((field) => !RECORD_FIELDS.has(field));
    if (extra.length) {
      return { ok: false, detail: `record ${index} carries ${extra.slice(0, 5).join(", ")}, which is not covered by its hash` };
    }
    if (record.seq !== index) {
      return {
        ok: false,
        detail: `record ${index} carries seq ${record.seq}, which is not its position`,
      };
    }
    const hash = hashOf(record, index, prev, true);
    if (record.prev !== prev) {
      return { ok: false, detail: `record ${index} does not link to the record before it` };
    }
    if (record.hash !== hash) {
      return { ok: false, detail: `record ${index} does not match its own contents` };
    }
    prev = record.hash;
  }
  return { ok: true, detail: null };
}

function hashOf(record: PublishedRecord, seq: number, prev: string, withSession: boolean): string {
  const { at, decision, session } = record;
  return keccak256(
    toHex(JSON.stringify(withSession && session ? { seq, at, decision, prev, session } : { seq, at, decision, prev })),
  );
}

/** The head this log has when its session blocks are left out: what an older signature covers. */
export function decisionsHead(records: readonly PublishedRecord[]): string {
  let prev = `0x${"0".repeat(64)}`;
  records.forEach((record, index) => {
    prev = hashOf(record, index, prev, false);
  });
  return prev;
}

function parseRecords(body: string): PublishedRecord[] {
  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.map((line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error("the log is not one JSON object per line");
    }
    // A line that parses to null, an array or a string is not a record:
    // fail here with the message the reader can act on, not a TypeError
    // from deep in the verifier.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("the log is not one JSON object per line");
    }
    return parsed as PublishedRecord;
  });
}

/**
 * Are every one of the log's payments confirmed on the chain?
 *
 * A log with no payments is not a verified log: there is nothing to confirm,
 * so the answer is false and the reader is told so in words. An unreadable
 * payment (the chain could not be read) is not a confirmation either.
 */
export function allPaymentsConfirmed(checks: ChainCheck[]): boolean {
  return checks.length > 0 && checks.every((check) => check.outcome === "confirmed");
}

// ----------------------------------------------------------- the payments --

interface Payment {
  index: number;
  at: string | null;
  decision: CanonicalDecision;
  chain: SettlementChain | null;
  /** The payee the record names, when it kept the offer or the settlement. */
  payTo: string | null;
}

interface Transfer {
  from: string;
  to: string;
  value: string;
  /** Claimed by one purchase, so it cannot settle a second. */
  used: boolean;
}

type Receipt = Awaited<ReturnType<ReturnType<typeof readerFor>["receipt"]>>;

const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The transfers of the chain's settlement asset in a receipt. */
function transfersOf(receipt: NonNullable<Receipt>, chain: SettlementChain): Transfer[] {
  const found: Transfer[] = [];
  for (const log of receipt.logs ?? []) {
    if (log.topics?.[0]?.toLowerCase() !== TRANSFER_TOPIC || log.topics.length !== 3) continue;
    if (!log.address || !same(log.address, chain.assetAddress) || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) continue;
    found.push({
      from: `0x${log.topics[1]!.slice(-40)}`,
      to: `0x${log.topics[2]!.slice(-40)}`,
      value: BigInt(log.data).toString(),
      used: false,
    });
  }
  return found;
}

/** What is already wrong, or already unknowable, before the chain is asked. */
function beforeReading(payment: Payment): PartVerdict | null {
  const { decision, chain } = payment;
  const cannot = (detail: string): PartVerdict => ({ status: "UNVERIFIABLE", detail });
  const wrong = (detail: string): PartVerdict => ({ status: "INVALID", detail });
  if (!chain) return cannot(`the chain "${decision.chain}" is not one this verifier reads`);
  if (!decision.tx_hash) return cannot("no transaction is recorded for it");
  if (!TX_HASH.test(decision.tx_hash)) return wrong("its reference is not a transaction hash");
  if (decision.price_usd === null) return cannot("no price is recorded for it");
  if (expectedBaseUnits(decision.price_usd, chain) === null) {
    return wrong(`its price, ${decision.price_usd.slice(0, 40)}, is not an amount of ${chain.assetSymbol}`);
  }
  const asset = decision.asset;
  if (asset && ![chain.assetSymbol, chain.assetAddress, "USD", "USDC"].some((known) => same(known, asset))) {
    return cannot(`it was paid in ${asset.slice(0, 40)}, which this verifier does not check`);
  }
  return null;
}

/** Judges one payment against the transaction it names. */
function judge(
  payment: Payment,
  receipt: Receipt,
  transfers: Transfer[],
  payer: string | null,
  now: number,
  blindSpot: string | null,
): PartVerdict & { transfer: Transfer | null } {
  const chain = payment.chain!;
  const say = (status: Verdict, detail: string, transfer: Transfer | null = null) => ({ status, detail, transfer });
  if (!receipt) {
    const age = now - Date.parse(payment.at ?? "");
    if (!(age > SETTLED_BY_NOW_MS)) {
      return say("UNVERIFIABLE", `its transaction is not on ${chain.network}, and may not have been mined yet`);
    }
    if (blindSpot) return say("UNVERIFIABLE", `its transaction was not found, but ${blindSpot}`);
    return say("INVALID", `its transaction is not on ${chain.network}`);
  }
  if (receipt.status !== "0x1") return say("INVALID", "its transaction reverted, so nothing was paid");

  const amount = expectedBaseUnits(payment.decision.price_usd!, chain)!;
  const right = transfers.filter(
    (transfer) =>
      transfer.value === amount &&
      (!payer || same(transfer.from, payer)) &&
      (!payment.payTo || same(transfer.to, payment.payTo)),
  );
  if (!right.length) {
    const seen = transfers
      .slice(0, 3)
      .map((t) => `${fromBaseUnits(t.value, chain.assetDecimals)} from ${t.from} to ${t.to}`)
      .join("; ");
    return say(
      "INVALID",
      `no transfer in its transaction matches: expected ${payment.decision.price_usd} ${chain.assetSymbol}` +
        `${payer ? ` from ${payer}` : ""}${payment.payTo ? ` to ${payment.payTo}` : ""}, found ${seen || `no ${chain.assetSymbol} transfer`}`,
      transfers[0] ?? null,
    );
  }
  const free = right.find((transfer) => !transfer.used);
  if (!free) return say("INVALID", "its transfer was already counted for another purchase in this log", right[0]!);
  free.used = true;
  if (!payer) {
    return say("UNVERIFIABLE", "a matching transfer exists, but neither the log nor the request says which wallet should have paid", free);
  }
  return say("VERIFIED", `${payment.decision.price_usd} ${chain.assetSymbol} from ${free.from} to ${free.to}`, free);
}

const OUTCOME = { VERIFIED: "confirmed", INVALID: "mismatch", UNVERIFIABLE: "unavailable" } as const;

async function checkPayments(
  payments: Payment[],
  payer: string | null,
  now: number,
): Promise<Array<{ verdict: PartVerdict; check: ChainCheck }>> {
  // The reads are independent, so they are made in parallel with a bound. The
  // judging is not: a transfer claimed by one purchase is not there for the next.
  let failed = 0;
  const read = await mapWithConcurrency(payments, 4, async (payment) => {
    const early = beforeReading(payment);
    if (early) return { early };
    if (failed >= MAX_FAILED_READS) return { error: "the chain stopped answering" };
    try {
      const reader = readerFor(payment.chain!);
      const receipt = await reader.receipt(payment.decision.tx_hash!);
      return { receipt, blindSpot: receipt ? null : await reader.blindSpot(Date.parse(payment.at ?? "")) };
    } catch (error) {
      failed += 1;
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  const transfers = new Map<string, Transfer[]>();
  return Promise.all(
    payments.map(async (payment, position) => {
      const { early, error, receipt = null, blindSpot = null } = read[position]! as {
        early?: PartVerdict; error?: string; receipt?: Receipt; blindSpot?: string | null;
      };
      let result: PartVerdict & { transfer?: Transfer | null };
      let inTransaction: Transfer[] = [];
      if (early) {
        result = early;
      } else if (error) {
        result = { status: "UNVERIFIABLE", detail: `the chain could not be read: ${error}` };
      } else {
        const chain = payment.chain!;
        const key = `${chain.network} ${payment.decision.tx_hash!.toLowerCase()}`;
        inTransaction = transfers.get(key) ?? (receipt ? transfersOf(receipt, chain) : []);
        transfers.set(key, inTransaction);
        result = judge(payment, receipt, inTransaction, payer, now, blindSpot);
      }
      const block = receipt ? Number.parseInt(receipt.blockNumber, 16) : null;
      const head = block === null ? null : await readerFor(payment.chain!).head().catch(() => null);
      let merchant: string | null = null;
      try {
        merchant = payment.decision.url ? new URL(payment.decision.url).host : null;
      } catch {
        merchant = null;
      }
      return {
        verdict: { status: result.status, detail: result.detail },
        check: {
          tx_hash: payment.decision.tx_hash ?? "",
          outcome: OUTCOME[result.status],
          found: receipt !== null,
          block_number: block,
          confirmations: block === null || head === null ? null : Math.max(0, head - block + 1),
          merchant,
          recipient: result.transfer?.to ?? null,
          sender: result.transfer?.from ?? null,
          transfers: inTransaction.map(({ from, to, value }) => ({ from, to, value_base_units: value })),
          note: result.detail,
        },
      };
    }),
  );
}

// ------------------------------------------------------------- the verdict --

const RANK: Record<Settlement, number> = { NOT_APPLICABLE: 0, VERIFIED: 0, UNVERIFIABLE: 1, INVALID: 2 };

function worst(parts: Array<PartVerdict<Settlement>>): Verdict {
  return parts.reduce<Verdict>(
    (so_far, part) => (RANK[part.status] > RANK[so_far] ? (part.status as Verdict) : so_far),
    "VERIFIED",
  );
}

const OPENING: Record<Verdict, string> = {
  VERIFIED: "Every check that applies was made and held",
  INVALID: "This record is contradicted",
  UNVERIFIABLE: "This record could not be fully verified",
};

/** Reads the decision of a record the way its format allows. */
function decisionOf(record: PublishedRecord, capsule: boolean): CanonicalDecision {
  if (!capsule) return normaliseDecision(record as Record<string, unknown>);
  // Only the hashed decision counts, under the format's own names. A field
  // beside it is not what was signed, and a guess at another spelling is not
  // needed for a format this project defines.
  const decision = (record.decision ?? {}) as Record<string, unknown>;
  const field = (name: string): string | null =>
    typeof decision[name] === "string" ? (decision[name] as string) : null;
  return {
    // An intent, a halt or a note is an annotation. A halt repeats the hash of
    // the payment it stopped after, which is not a second payment.
    kind: decision.kind === "purchase" || decision.kind === "refusal" ? decision.kind : "note",
    service: field("service"),
    url: field("url"),
    price_usd: field("price_usd"),
    asset: field("asset"),
    chain: field("chain"),
    tx_hash: field("tx_hash"),
    error_code: field("error_code"),
    message: field("message"),
    reason: field("reason"),
    fact: field("fact"),
    provenance: {},
  };
}

/**
 * Payments the log itself could not account for.
 *
 * When the Passport does not say whether it paid, Capsule writes a halt that
 * points at no purchase. It is not a purchase to check, and it must not be
 * passed over as a remark either.
 */
function inDoubt(records: PublishedRecord[]): number[] {
  return records.flatMap((record, index) => {
    const decision = (record.decision ?? {}) as { kind?: unknown; paid_seq?: unknown };
    return decision.kind === "halt" && typeof decision.paid_seq !== "number" ? [index] : [];
  });
}

/** The payee a Capsule purchase names: who was really paid when it says, who the offer asked for otherwise. */
function payeeOf(record: PublishedRecord): string | null {
  const decision = (record.decision ?? {}) as {
    settlement?: { observed?: { to?: unknown } | null } | null;
    offer?: { pay_to?: unknown } | null;
  };
  const named = decision.settlement?.observed?.to ?? decision.offer?.pay_to;
  return typeof named === "string" && ADDRESS.test(named) ? named : null;
}

/** The paying wallet a Capsule log names inside its hashed records. */
function payersNamedBy(records: PublishedRecord[]): string[] {
  const named = records.flatMap((record) => {
    const decision = (record.decision ?? {}) as { approval?: { payer?: unknown } | null };
    return [(record.session as { payer?: unknown } | undefined)?.payer, decision.approval?.payer];
  });
  return [...new Set(named.filter((value): value is string => typeof value === "string" && ADDRESS.test(value)).map((v) => v.toLowerCase()))];
}

/**
 * Checks a log that has already been fetched.
 *
 * Throws when the text is not a log at all. Everything else is an answer.
 */
export async function verifyLogBody(
  body: string,
  options: VerifyOptions & {
    source?: string;
    fetchedFrom?: string;
    /** The published signature, already parsed. Undefined when none was given. */
    attestation?: unknown;
    /** Why a signature that was asked for could not be read. */
    attestationError?: string | null;
  } = {},
): Promise<PublishedProof> {
  const now = options.now ?? Date.now();
  const lineCount = body.split("\n").filter((line) => line.trim()).length;
  const tooManyRecords = lineCount > MAX_RECORDS;
  // Past the limit only the first lines are read, to describe what this is. The
  // answer is already "not checked in full".
  const records = parseRecords(tooManyRecords ? body.split("\n").filter((line) => line.trim()).slice(0, 20).join("\n") : body);
  if (!records.length) throw new Error("the log is empty");

  const trace: TraceStep[] = [];
  const step = (label: string, detail: string, state: TraceStep["state"] = "ok"): void => {
    trace.push({ n: trace.length + 1, label, detail, state });
  };
  const stateOf = (status: Settlement): TraceStep["state"] =>
    ({ VERIFIED: "ok", INVALID: "fail", UNVERIFIABLE: "warn", NOT_APPLICABLE: "info" } as const)[status];
  if (options.fetchedFrom) step("fetched the log", `${options.fetchedFrom} — ${body.length} bytes`);
  step("parsed the records", `${lineCount} records`, "info");

  const capsule = claimsCapsuleFormat(records);
  const decisions = records.map((record) => decisionOf(record, capsule));
  const purchases = decisions.filter((decision) => decision.kind === "purchase").length;
  const tooLong = tooManyRecords
    ? `the log has ${lineCount} records and this verifier checks at most ${MAX_RECORDS}, so it was not checked`
    : purchases > MAX_PAYMENTS
      ? `the log has ${purchases} payments and this verifier reads at most ${MAX_PAYMENTS} from the chain, so none were checked`
      : null;

  // 1. The log.
  let logPart: PartVerdict;
  let logChain: PublishedProof["log_chain"] = "not_a_capsule_log";
  let logChainDetail: string | null = null;
  if (tooManyRecords) {
    logPart = { status: "UNVERIFIABLE", detail: tooLong! };
  } else if (!capsule) {
    logPart = {
      status: "UNVERIFIABLE",
      detail: "the log is not in Capsule's hash-chained format, so nothing shows whether it was edited",
    };
  } else {
    const chain = await verifyLogChain(records);
    logChain = chain.ok ? "verified" : "broken";
    logChainDetail = chain.detail;
    logPart = chain.ok
      ? { status: "VERIFIED", detail: `the hash chain is intact across all ${records.length} records` }
      : { status: "INVALID", detail: `the hash chain is broken: ${chain.detail}` };
  }
  step("checked the hash chain", logPart.detail, stateOf(logPart.status));

  // 2. The signature. An intact chain can be written by anyone, about anybody's
  //    real payments, so without this the log has no author.
  const networks = [...new Set(decisions.filter((d) => d.kind === "purchase").map((d) => resolveChain(d.chain)?.network))];
  let signature: PartVerdict;
  let signedBy: string | null = null;
  if (options.attestationError) {
    signature = { status: "UNVERIFIABLE", detail: `the signature could not be read: ${options.attestationError}` };
  } else if (options.attestation === undefined || options.attestation === null) {
    signature = { status: "UNVERIFIABLE", detail: "no signature was given, so nothing shows who wrote this log" };
  } else if (logChain !== "verified") {
    signature = { status: "UNVERIFIABLE", detail: "there is no intact hash chain for a signature to cover" };
  } else {
    const checked = await checkLogSignature({
      attestation: options.attestation,
      head: records.at(-1)!.hash ?? null,
      decisionsHead: records.some((record) => record.session) ? decisionsHead(records) : null,
      records: records.length,
      ...(networks.length === 1 && networks[0] ? { chain: networks[0] } : {}),
      expectedDid: options.did ?? null,
    });
    signature = { status: checked.status, detail: checked.detail };
    signedBy = checked.signed_by;
  }
  step("checked the signature", signature.detail, stateOf(signature.status));

  const sessionRecord = normaliseSession(records);
  const session = {
    id: sessionRecord?.id ?? null,
    max_amount_per_tx: sessionRecord?.max_amount_per_tx ?? null,
    max_total_amount: sessionRecord?.max_total_amount ?? null,
  };
  step(
    "read the session the log records",
    session.id
      ? `${session.id} — ${
          session.max_amount_per_tx ? `$${session.max_amount_per_tx} per call` : "no per-call cap"
        }, ${session.max_total_amount ? `$${session.max_total_amount} in total` : "no total budget"}`
      : "the log records no session, so the budget cannot be read from it",
    session.id ? "info" : "warn",
  );

  // 3. The payments.
  const steps: PublishedProof["steps"] = decisions.map((decision, index) => ({
    n: index,
    endpoint: decision.service ?? "(unnamed)",
    url: decision.url ?? "",
    price_usd: decision.price_usd ?? "0",
    outcome: decision.kind === "purchase" ? "paid" : decision.kind === "refusal" ? "refused" : "other",
    error_code: decision.error_code ?? null,
    tx_hash: decision.tx_hash ?? null,
  }));
  const named = capsule ? payersNamedBy(records) : [];
  const payer = options.payer ?? named[0] ?? null;
  const conflicting = named.find((wallet) => payer !== null && !same(wallet, payer));

  let paymentsPart: PartVerdict<Settlement>;
  let checks: ChainCheck[] = [];
  const doubts: PartVerdict[] = (capsule ? inDoubt(records) : []).map((index) => ({
    status: "UNVERIFIABLE",
    detail: `record ${index} says a payment may have been made, and nobody has confirmed what became of it`,
  }));
  for (const doubt of doubts) step("read a payment the log could not account for", doubt.detail, "warn");
  if (tooLong) {
    paymentsPart = { status: "UNVERIFIABLE", detail: tooLong };
  } else if (purchases === 0) {
    paymentsPart =
      doubts[0] ??
      (decisions.some((decision) => decision.kind === "refusal")
        ? { status: "NOT_APPLICABLE", detail: "the log records no payment, so there is nothing on chain to check" }
        : { status: "UNVERIFIABLE", detail: "the log records no purchase and no refusal, so there is nothing to check" });
    if (!doubts.length) step("looked for payments", paymentsPart.detail, stateOf(paymentsPart.status));
  } else if (conflicting) {
    paymentsPart = {
      status: "INVALID",
      detail: `the paying wallet is stated as both ${payer} and ${conflicting}`,
    };
  } else {
    const payments: Payment[] = decisions.flatMap((decision, index) =>
      decision.kind === "purchase"
        ? [{
            index,
            at: records[index]!.at ?? null,
            decision,
            chain: resolveChain(decision.chain),
            payTo: capsule ? payeeOf(records[index]!) : null,
          }]
        : [],
    );
    const results = await checkPayments(payments, payer, now);
    checks = results.map((result) => result.check);
    results.forEach(({ verdict }, position) => {
      const { decision, chain } = payments[position]!;
      step(
        `read the payment for ${decision.service ?? "(unnamed)"} from ${chain?.network ?? decision.chain ?? "unknown chain"}`,
        verdict.detail,
        stateOf(verdict.status),
      );
    });
    const found = [
      ...results.map(({ verdict }, position) => ({
        status: verdict.status,
        detail: `payment ${payments[position]!.index}: ${verdict.detail}`,
      })),
      ...doubts,
    ];
    const status = worst(found);
    paymentsPart = {
      status,
      detail:
        status === "VERIFIED"
          ? `${results.length} payment(s) confirmed on chain, each from ${payer}`
          : found
              .flatMap((entry) => (entry.status === status ? [entry.detail] : []))
              .slice(0, 5)
              .join("; "),
    };
  }

  const parts = { log: logPart, signature, payments: paymentsPart };
  const decision = worst([logPart, signature]);
  const status = worst(Object.values(parts));
  const summary = `${OPENING[status]}: ${Object.values(parts)
    .filter((part) => part.status === status || (status === "VERIFIED" && part.status === "NOT_APPLICABLE"))
    .map((part) => part.detail)
    .join(". ")}.`;

  // Prices are dollar strings; add them exactly, without routing through any
  // one chain's decimals — a log may carry records from several chains. A price
  // that is not a number has already made the log INVALID, and is left out.
  const sum = (outcome: "paid" | "refused"): string =>
    steps
      .filter((entry) => entry.outcome === outcome && /^\$?\d+(\.\d+)?$/.test(entry.price_usd.trim()))
      .reduce((total, entry) => addDollars(total, entry.price_usd), "0");
  const refusals = steps.filter((entry) => entry.outcome === "refused");
  const refused = sum("refused");
  const budgetRaw = options.budgetUsd ?? Number(session.max_total_amount ?? 0);
  const budget = Number.isFinite(budgetRaw) && budgetRaw > 0 ? budgetRaw : null;
  step(
    "read the refusals",
    refusals.length
      ? `${refusals.length} refused, priced at $${refused}. This is the log's own account: a refusal leaves nothing on chain`
      : "none",
    "info",
  );
  if (budget !== null && refusals.length) {
    step("priced the limit", `$${refused} refused against a $${budget} budget — ${(Number(refused) / budget).toFixed(1)}x the whole budget`, "info");
  }
  step(status, summary, stateOf(status));

  const firstChain =
    decisions.map((decision) => resolveChain(decision.chain)).find((chain): chain is SettlementChain => chain !== null) ??
    chainByName(undefined);
  return {
    status,
    summary,
    decision,
    settlement: paymentsPart.status,
    checks: parts,
    signed_by: signedBy,
    payer,
    source: options.source ?? "",
    fetched_from: options.fetchedFrom ?? "",
    // When the chain was read for this answer. A third party's log may be
    // days old; this says how old the *check* is, which is a different
    // question and the one a reader actually asks.
    checked_at: new Date(now).toISOString(),
    records: lineCount,
    chain: {
      network: firstChain.network,
      chain_id: firstChain.chainId,
      asset: firstChain.assetAddress,
      symbol: firstChain.assetSymbol,
      explorer: firstChain.explorerUrl,
    },
    log_chain: logChain,
    log_chain_detail: logChainDetail,
    session,
    totals: {
      purchases,
      refusals: refusals.length,
      spent_usd: sum("paid"),
      refused_usd: refused,
      budget_multiplier: budget !== null ? Number((Number(refused) / budget).toFixed(2)) : null,
    },
    steps,
    chain_checks: checks,
    all_payments_verified_on_chain: allPaymentsConfirmed(checks),
    trace,
    notes: [
      "`decision` is about the record: it is intact, and the agent it names signed it. `settlement` is about the money: the payments are on chain, from the wallet that is named. `status` is the worst of the two. None of them means that the merchant's data was true, that a refusal happened, that nothing else was paid, or that the wallet belongs to the agent.",
    ],
  };
}

// -------------------------------------------------------------- fetching --

/**
 * Fetches a document, trying a timeout once more.
 *
 * The agent version of the stranger test found this: the first call came back
 * with "the request timed out" and the second call, seconds later, verified the
 * same log. The fetch is the only part of the check that depends on somebody
 * else's server answering in time, so it is the only part that gets a second
 * try. A refusal or a 404 is not retried: that is the host's answer.
 */
async function fetchDocument(url: string): Promise<{ url: string; body: string }> {
  try {
    return await withTimeoutRetry(() => fetchText(url));
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new Error(`the log host did not answer in time (${url}); try again in a moment`);
    }
    throw error;
  }
}

/** The signature in a published document: the document itself, or its `attestation` field. */
function attestationIn(body: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("the document is not JSON");
  }
  const found = (parsed as { attestation?: unknown } | null)?.attestation ?? parsed;
  if (!found || typeof found !== "object") throw new Error("the document holds no signature");
  return found;
}

/**
 * Fetches a published log, and its signature when one is named, and checks them.
 *
 * Both URLs come from a stranger and go through the same guarded fetch. A
 * signature that cannot be fetched is a check that could not be made, so it
 * makes the answer UNVERIFIABLE rather than failing the request.
 */
export async function verifyPublishedLog(
  logUrl: string,
  options: VerifyOptions & { attestationUrl?: string | null } = {},
): Promise<PublishedProof> {
  const { attestationUrl, ...rest } = options;
  const [{ url: fetchedFrom, body }, signature] = await Promise.all([
    fetchDocument(logUrl),
    attestationUrl
      ? fetchDocument(attestationUrl)
          .then((document) => ({ attestation: attestationIn(document.body) }))
          .catch((error: unknown) => ({ attestationError: error instanceof Error ? error.message : String(error) }))
      : {},
  ]);
  return verifyLogBody(body, { ...rest, ...signature, source: logUrl, fetchedFrom });
}
