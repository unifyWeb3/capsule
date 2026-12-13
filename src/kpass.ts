/**
 * A thin, typed wrapper over the `kpass` CLI.
 *
 * The CLI is the only supported way to talk to the Passport, and it is the
 * component that holds the agent's key. Everything it returns is recorded
 * verbatim, because the receipt has to survive to the proof page unchanged.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface KpassOptions {
  /** Project directory holding .kite-passport/ state. Defaults to the cwd. */
  cwd?: string;
  /** The session to pay from. Defaults to the CLI's current session. */
  sessionId?: string | null;
  timeoutMs?: number;
  /**
   * A tighter per-call cap to enforce when the account allowance pays. The
   * allowance's own per-call limit is its whole period, which is far looser
   * than a small purchase deserves. Applied here so that every reader of the
   * session, the agent's gate and the runner's report alike, sees one cap.
   */
  allowancePerTxCap?: string | null;
}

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

export class Kpass {
  constructor(private readonly options: KpassOptions = {}) {}

  private async run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    try {
      const { stdout, stderr } = await exec("kpass", args, {
        cwd: this.options.cwd,
        timeout: this.options.timeoutMs ?? 120_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env },
      });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      return {
        code: typeof failure.code === "number" ? failure.code : 1,
        stdout: failure.stdout ?? "",
        stderr: failure.stderr ?? String(error),
      };
    }
  }

  /** Executes one paid call. Never throws for a refused payment. */
  async pay(url: string, idempotencyKey: string, method = "GET"): Promise<KpassResult> {
    const args = [
      "session",
      "execute",
      "--url",
      url,
      "--method",
      method,
      "--idempotency-key",
      idempotencyKey,
      "--output",
      "json",
    ];
    if (this.options.sessionId) {
      args.push("--session-id", this.options.sessionId);
    }
    const { code, stdout, stderr } = await this.run(args);
    const parsed = parseJson(stdout) ?? parseJson(stderr);
    if (code === 0 && parsed && (parsed as { status?: string }).status === "success") {
      return { ok: true, ...(parsed as Omit<KpassSuccess, "ok" | "raw">), raw: parsed };
    }
    const failure = (parsed ?? {}) as Record<string, unknown>;
    return {
      ok: false,
      error_code: typeof failure.error_code === "string" ? failure.error_code : null,
      error: typeof failure.error === "string" ? failure.error : stderr.slice(0, 500),
      hint: typeof failure.hint === "string" ? failure.hint : null,
      exit_code: code,
      delegation: (failure.delegation as KpassSuccess["delegation"]) ?? null,
      usage: (failure.usage as KpassSuccess["usage"]) ?? null,
      raw: parsed ?? { stderr },
    };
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
    /** `allowance` for the account allowance's binding, `session` for a dedicated one. */
    kind?: "session" | "allowance";
    /** Whose per-call cap `max_amount_per_tx` is: the Passport's, or the caller's tighter one. */
    cap_source?: "passport" | "runner";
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
    // A session the owner approved for this task is preferred over the
    // allowance, which is the fallback and pays without a passkey.
    const session =
      (this.options.sessionId
        ? active.find((entry) => entry.id === this.options.sessionId)
        : undefined) ??
      active.find((entry) => entry.type !== "allowance_binding") ??
      active[0];
    if (!session) return null;
    const policy = session.delegation?.payment_policy;
    if (session.type === "allowance_binding") {
      // The allowance renews: what counts is what this period has spent, not
      // the lifetime total the session object also carries.
      const passportCap = policy?.max_amount_per_tx ?? null;
      const wanted = this.options.allowancePerTxCap ?? null;
      const tighter =
        wanted !== null &&
        Number.isFinite(Number(wanted)) &&
        Number(wanted) > 0 &&
        (passportCap === null || Number(wanted) < Number(passportCap));
      return {
        session_id: session.id ?? null,
        kind: "allowance",
        max_total_amount: session.usage?.period?.limit ?? policy?.max_total_amount ?? null,
        max_amount_per_tx: tighter ? wanted : passportCap,
        cap_source: tighter ? "runner" : "passport",
        spent_total: session.usage?.period?.spent ?? "0",
      };
    }
    return {
      session_id: session.id ?? null,
      kind: "session",
      cap_source: "passport",
      max_total_amount: policy?.max_total_amount ?? null,
      max_amount_per_tx: policy?.max_amount_per_tx ?? null,
      spent_total: session.usage?.spent_total ?? null,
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
    const payments: Array<{
      url: string;
      txHash: string;
      chain: string;
      asset: string;
      amountRaw: string;
      routingKind: string | null;
      routingOverheadMicros: number | null;
    }> = [];
    for (const event of parsed?.events ?? []) {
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
