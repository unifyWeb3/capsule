/**
 * A thin, typed wrapper over the `kpass` CLI.
 *
 * The CLI is the only supported way to talk to the Passport, and it is the
 * component that holds the agent's key. Everything it returns is recorded
 * verbatim, because the receipt has to survive to the proof page unchanged.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { idempotencyKeyFor, redeemApproval, type PaymentApproval } from "./approval.js";
import { PaymentLedger } from "./payment-ledger.js";
import type { SettlementRecord } from "./settlement.js";

const exec = promisify(execFile);

export interface KpassOptions {
  /** Project directory holding .kite-passport/ state. Defaults to the cwd. */
  cwd?: string;
  /** The only session to pay from. Defaults to the active one the owner approved. */
  sessionId?: string | null;
  /**
   * Whether the account allowance may pay when there is no such session. Off
   * unless the owner sets CAPSULE_ALLOW_ALLOWANCE=1: the most Kite would let one
   * payment take from it is its whole period, whatever cap Capsule applies.
   */
  allowAllowance?: boolean;
  timeoutMs?: number;
  /**
   * Capsule's own per-call cap when the account allowance pays, $0.05 unless
   * set. The allowance's own per-call limit is its whole period. Applied here so
   * that every program and every reader of the session sees one cap.
   */
  allowancePerTxCap?: string | null;
  /** Where attempts are written down before they are made. */
  paymentDir?: string | null;
}

/**
 * How long a payment is given. Kite documents a five-minute limit for the
 * command; giving up earlier only turns slow payments into unknown ones.
 */
const PAY_TIMEOUT_MS = 330_000;

const DEFAULT_ALLOWANCE_CAP = "0.05";

/**
 * What the CLI says when it refuses the named session on this machine, before it
 * contacts Kite. Read from the 6.13.16 binary; both leave with exit code 3.
 */
const REFUSED_LOCALLY = /^(Session expired at |No active session found for the given session ID)/;

export interface KpassSuccess {
  ok: true;
  session_id: string | null;
  session_status: string | null;
  delegation: {
    task?: { summary?: string };
    payment_policy?: {
      max_amount_per_tx?: string;
      max_total_amount?: string;
      assets?: string[];
    };
  } | null;
  usage: { spent_total?: string; reserved_total?: string } | null;
  payment_requirement: { asset?: string; amount?: string } | null;
  x402: {
    status_code?: number;
    response_body?: string;
    parsed_response_body?: unknown;
    wallet_address?: string;
    chain_id?: number;
  } | null;
  raw: unknown;
}

export interface KpassFailure {
  ok: false;
  error_code: string | null;
  error: string | null;
  hint: string | null;
  exit_code: number;
  /** The session spending limits that were in force when this failed. */
  delegation: KpassSuccess["delegation"];
  usage: KpassSuccess["usage"];
  raw: unknown;
}

export type KpassResult = KpassSuccess | KpassFailure;

/** The refusals that make the demo. Everything else is a bug to investigate. */
export const CAP_REFUSALS = new Set([
  "session_rule_exceeded",
  "session_total_exceeded",
  "session_endpoint_forbidden",
  "session_asset_forbidden",
  "separate_session_used_up",
]);

export function isCapRefusal(result: KpassResult): boolean {
  return !result.ok && CAP_REFUSALS.has(result.error_code ?? "");
}

/**
 * The refusals after which Kite's reference says no payment was made. A code
 * that is not here, or no code at all, is an outcome nobody can state.
 */
const NOTHING_SENT = new Set([
  ...CAP_REFUSALS,
  "allowance_cancelled", "allowance_disabled", "allowance_too_small", "allowance_unavailable",
  "idempotency_key_required", "insufficient_balance", "kpass_not_found", "merchant_not_allowed",
  "merchant_unsupported", "no_payment_requirement", "payment_cap_exceeded", "payment_not_settled",
  "payment_redirect_not_allowed", "payment_target_forbidden", "provider_unavailable",
  "recurring_budget_exhausted", "route_unavailable", "route_uneconomical", "routing_cost_exceeded",
  "slippage_exceeded", "unsupported_asset", "wallet_empty",
  // Capsule's own: the CLI was never started.
  "approval_missing", "approval_reused", "approval_expired",
  "payment_unresolved", "payment_settlement_unknown", "seller_blocked", "payment_record_unwritable",
]);

/** Whether a failed payment certainly moved no money. */
export function nothingWasSent(result: KpassResult): boolean {
  if (result.ok) return false;
  if (NOTHING_SENT.has(result.error_code ?? "")) return true;
  return result.exit_code === 3 && !result.error_code && REFUSED_LOCALLY.test(result.error ?? "");
}

export class Kpass {
  private readonly ledger: PaymentLedger;

  constructor(private readonly options: KpassOptions = {}) {
    this.ledger = new PaymentLedger(options.paymentDir);
  }

  private async run(
    args: string[],
    timeoutMs = 120_000,
  ): Promise<{ code: number; stdout: string; stderr: string; notFound?: boolean }> {
    try {
      const { stdout, stderr } = await exec("kpass", args, {
        cwd: this.options.cwd,
        timeout: this.options.timeoutMs ?? timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env },
      });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = error as { code?: number | string; stdout?: string; stderr?: string };
      return {
        notFound: failure.code === "ENOENT",
        code: typeof failure.code === "number" ? failure.code : 1,
        stdout: failure.stdout ?? "",
        stderr: failure.stderr ?? String(error),
      };
    }
  }

  /**
   * Makes the one payment an approval allows. This is the only place in the
   * project that asks for money to move, and it takes nothing but an approval.
   *
   * The URL, the method, the session and the key all come from the approval. The
   * amount, payee, asset and network cannot be passed: the CLI has no way to say
   * them, and reads them from the merchant again. The caller has to compare the
   * payment with the approval afterwards and report it with `recordSettlement`.
   *
   * Never throws for a refused payment.
   */
  async pay(presented: PaymentApproval): Promise<KpassResult> {
    const redeemed = redeemApproval(presented);
    if (!redeemed.ok) return refusedHere(redeemed.rule, redeemed.reason);
    const { approval } = redeemed;
    const reserved = this.ledger.reserve(approval);
    if (!reserved.ok) return refusedHere(reserved.rule, reserved.reason);

    const args = [
      "session",
      "execute",
      "--url",
      approval.terms.url,
      "--method",
      approval.terms.method,
      "--idempotency-key",
      idempotencyKeyFor(approval),
      // Always the session whose limits were judged. Left unnamed, one that has
      // expired is replaced by the account allowance without a word; named, the
      // CLI refuses instead.
      "--session-id",
      approval.session.id,
      "--output",
      "json",
    ];
    const { code, stdout, stderr, notFound } = await this.run(args, PAY_TIMEOUT_MS);
    const parsed = parseJson(stdout) ?? parseJson(stderr);
    if (code === 0 && parsed && (parsed as { status?: string }).status === "success") {
      this.ledger.update(approval, "settled_unverified", { tx_hash: transactionOf(parsed) });
      return { ok: true, ...(parsed as Omit<KpassSuccess, "ok" | "raw">), raw: parsed };
    }
    const failure = (parsed ?? {}) as Record<string, unknown>;
    const result: KpassFailure = {
      ok: false,
      error_code: notFound
        ? "kpass_not_found"
        : typeof failure.error_code === "string"
          ? failure.error_code
          : null,
      error: typeof failure.error === "string" ? failure.error : stderr.slice(0, 500),
      hint: typeof failure.hint === "string" ? failure.hint : null,
      exit_code: code,
      delegation: (failure.delegation as KpassSuccess["delegation"]) ?? null,
      usage: (failure.usage as KpassSuccess["usage"]) ?? null,
      raw: parsed ?? { stderr },
    };
    this.ledger.update(approval, nothingWasSent(result) ? "not_sent" : "outcome_unknown", {
      error_code: result.error_code,
      exit_code: code,
      tx_hash: transactionOf(parsed),
    });
    return result;
  }

  /** Writes down how the payment compared with its approval, which decides whether it is finished. */
  recordSettlement(approval: PaymentApproval, settlement: SettlementRecord): void {
    this.ledger.settle(approval, settlement);
  }

  /** Whether a transaction was already counted for a different approval. */
  alreadyCounted(txHash: string, approval: PaymentApproval): boolean {
    return this.ledger.hasSeen(txHash, approval);
  }

  /** Reads the session's own view of its limits and spend. */
  async sessionStatus(requestId: string): Promise<unknown> {
    const { stdout } = await this.run([
      "session",
      "status",
      "--request-id",
      requestId,
      "--output",
      "json",
    ]);
    return parseJson(stdout);
  }

  /**
   * The session this agent is bound to, with the limits the user signed.
   *
   * The agent is told the total budget. The per-transaction ceiling belongs to
   * the Passport and is deliberately not surfaced here: discovering it is part
   * of what the product demonstrates.
   */
  async currentSession(): Promise<{
    session_id: string | null;
    max_total_amount: string | null;
    max_amount_per_tx: string | null;
    spent_total: string | null;
    expires_at?: string | null;
    /** `allowance` for the account allowance's binding, `session` for a dedicated one. */
    kind?: "session" | "allowance";
    /** Whose per-call cap `max_amount_per_tx` is: the Passport's, or the caller's tighter one. */
    cap_source?: "passport" | "runner";
    /** The Passport's own per-call limit, whatever tighter cap the caller applies. */
    passport_max_amount_per_tx?: string | null;
  } | null> {
    // Only active sessions count: the list is newest-first and an expired
    // session at the top would be read as the current one, and every payment
    // from it would be refused.
    const { stdout } = await this.run([
      "session",
      "list",
      "--status",
      "active",
      "--output",
      "json",
    ]);
    const parsed = parseJson(stdout) as {
      sessions?: Array<{
        id?: string;
        type?: string;
        status?: string;
        expires_at?: string;
        delegation?: { payment_policy?: { max_amount_per_tx?: string; max_total_amount?: string } };
        usage?: {
          spent_total?: string;
          period?: { limit?: string; spent?: string };
        };
      }>;
    };
    const active = (parsed?.sessions ?? []).filter(
      (entry) => entry.status === undefined || entry.status === "active",
    );
    // A session the caller named is the only one that will do: judging a
    // purchase by another session's limits would approve it against nothing.
    const session = this.options.sessionId
      ? active.find((entry) => entry.id === this.options.sessionId)
      : active.find((entry) => entry.type !== "allowance_binding") ?? active[0];
    if (!session) return null;
    const allowance = this.options.allowAllowance ?? process.env.CAPSULE_ALLOW_ALLOWANCE === "1";
    if (session.type === "allowance_binding" && !allowance) return null;
    const policy = session.delegation?.payment_policy;
    if (session.type === "allowance_binding") {
      // The allowance renews: what counts is what this period has spent, not
      // the lifetime total the session object also carries.
      const passportCap = policy?.max_amount_per_tx ?? null;
      // A cap that is not a number is kept, so that the money rules refuse it.
      const wanted = this.options.allowancePerTxCap ?? DEFAULT_ALLOWANCE_CAP;
      const tighter = !(passportCap !== null && Number(passportCap) <= Number(wanted));
      return {
        session_id: session.id ?? null,
        kind: "allowance",
        max_total_amount: session.usage?.period?.limit ?? policy?.max_total_amount ?? null,
        max_amount_per_tx: tighter ? wanted : passportCap,
        cap_source: tighter ? "runner" : "passport",
        passport_max_amount_per_tx: passportCap,
        spent_total: session.usage?.period?.spent ?? null,
        expires_at: session.expires_at ?? null,
      };
    }
    return {
      session_id: session.id ?? null,
      kind: "session",
      cap_source: "passport",
      max_total_amount: policy?.max_total_amount ?? null,
      max_amount_per_tx: policy?.max_amount_per_tx ?? null,
      passport_max_amount_per_tx: policy?.max_amount_per_tx ?? null,
      spent_total: session.usage?.spent_total ?? null,
      expires_at: session.expires_at ?? null,
    };
  }

  /** The Passport wallet's address on a chain. */
  async walletAddress(chain = "base"): Promise<string | null> {
    const { stdout } = await this.run([
      "wallet",
      "address",
      "--chain",
      chain,
      "--output",
      "json",
    ]);
    const parsed = parseJson(stdout) as {
      wallets?: Array<{ chain?: string; address?: string }>;
    };
    const wallet = (parsed?.wallets ?? []).find(
      (candidate) => candidate.chain === chain,
    );
    return wallet?.address ?? parsed?.wallets?.[0]?.address ?? null;
  }

  /** The on-chain balance of one asset on one chain, as a decimal string. */
  async walletBalance(chain = "base", asset = "USDC"): Promise<string | null> {
    const { stdout } = await this.run(["wallet", "balance", "--output", "json"]);
    const parsed = parseJson(stdout) as {
      assets?: Array<{
        asset?: string;
        total?: string;
        chains?: Array<{ chain?: string; amount?: string }>;
      }>;
    };
    const row = (parsed?.assets ?? []).find((item) => item.asset === asset);
    const onChain = (row?.chains ?? []).find((item) => item.chain === chain);
    return onChain?.amount ?? null;
  }

  /**
   * The payments this account has made, read from the CLI's own activity log.
   *
   * The settlement reference is not in the execute reply; it is here, next to
   * the merchant URL it belongs to.
   */
  async payments(): Promise<
    Array<{
      url: string;
      txHash: string;
      chain: string;
      asset: string;
      amountRaw: string;
      routingKind: string | null;
      routingOverheadMicros: number | null;
    }>
  > {
    const { stdout } = await this.run(["activity", "--limit", "30", "--output", "json"]);
    const parsed = parseJson(stdout) as {
      events?: Array<{
        details?: {
          transaction?: {
            tx_hash?: string;
            chain_name?: string;
            asset_symbol?: string;
            amount_raw?: string;
            x402?: { request_url?: string };
          };
          routing?: {
            merchant_url?: string;
            merchant_tx_hash?: string;
            legs?: Array<{ kind?: string }>;
            routing_overhead_usd_micros?: number;
          };
        };
      }>;
    };
    // An activity log that could not be read is not an empty one.
    if (!Array.isArray(parsed?.events)) throw new Error("the Passport's activity could not be read");
    const payments: Array<{
      url: string;
      txHash: string;
      chain: string;
      asset: string;
      amountRaw: string;
      routingKind: string | null;
      routingOverheadMicros: number | null;
    }> = [];
    for (const event of parsed.events) {
      const details = event.details ?? {};
      const transaction = details.transaction ?? {};
      const routing = details.routing ?? {};
      const url = routing.merchant_url ?? transaction.x402?.request_url ?? "";
      const txHash = transaction.tx_hash ?? routing.merchant_tx_hash ?? "";
      if (!url || !txHash) continue;
      payments.push({
        url,
        txHash,
        chain: transaction.chain_name ?? "",
        asset: transaction.asset_symbol ?? "",
        amountRaw: transaction.amount_raw ?? "",
        routingKind: routing.legs?.[0]?.kind ?? null,
        routingOverheadMicros: routing.routing_overhead_usd_micros ?? null,
      });
    }
    return payments;
  }
}

/** A refusal Capsule made itself. The CLI was not started. */
function refusedHere(rule: string, reason: string): KpassFailure {
  return { ok: false, error_code: rule, error: reason, hint: null, exit_code: -1, delegation: null, usage: null, raw: null };
}

/** The settlement transaction, wherever the CLI put it, or null. */
export function transactionOf(raw: unknown): string | null {
  const at = (value: unknown, key: string): unknown =>
    value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  const response = at(at(raw, "payment"), "payment_response");
  const candidates = [
    at(response, "reference"),
    at(at(response, "transaction"), "hash"),
    at(at(raw, "payment_receipt"), "transaction_hash"),
    at(at(raw, "details"), "tx_hash"),
  ];
  const found = candidates.find((value) => typeof value === "string" && value.length > 0);
  return typeof found === "string" ? found : null;
}

function parseJson(text: string): unknown {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}
