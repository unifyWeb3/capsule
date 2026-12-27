/**
 * What was attempted, written down before the money moves.
 *
 * The decision log is written after a payment, so a crash in between used to
 * leave a payment nobody had recorded, and a rerun paid again. This is the
 * record that exists first: one file per open purchase, created exclusively,
 * so two runs cannot both hold the same one.
 *
 *   open-<purchase>.json    attempted, and not yet known to be settled as approved
 *   done-<approval>.json    finished: nothing was sent, or it settled as approved
 *   seller-<origin>.json    a seller whose payment did not match its approval
 *
 * An open purchase or a blocked seller refuses the next payment, and nothing
 * here clears one.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "./paths.js";
import { normalizeUrl } from "./offer.js";
import { idempotencyKeyFor, type PaymentApproval, type Refusal } from "./approval.js";
import type { SettlementRecord } from "./settlement.js";

export type AttemptState =
  /** Reserved. The CLI may or may not have been reached. */
  | "attempted"
  /** The CLI answered, or failed to, in a way that does not rule out a payment. */
  | "outcome_unknown"
  /** The Passport says it settled; the chain has not been compared yet, or could not be. */
  | "settled_unverified"
  | "settled_as_approved"
  | "settled_differently"
  /** The Passport refused before sending anything. */
  | "not_sent";

const short = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 24);

export class PaymentLedger {
  readonly dir: string;

  constructor(dir?: string | null) {
    this.dir = dir ?? (process.env.CAPSULE_PAYMENT_DIR || path.join(REPO_ROOT, ".capsule", "payments"));
  }

  private openFile(approval: PaymentApproval): string {
    const { network, method, url } = approval.terms;
    return path.join(this.dir, `open-${short(`${network} ${method} ${normalizeUrl(url) ?? url}`)}.json`);
  }

  private sellerFile(approval: PaymentApproval): string {
    return path.join(this.dir, `seller-${short(new URL(approval.terms.url).origin)}.json`);
  }

  /** Claims the purchase, or says what stands in its way. Fails closed on any I/O error. */
  reserve(approval: PaymentApproval): { ok: true } | Refusal {
    const file = this.openFile(approval);
    const unwritable = (error: unknown): Refusal => ({
      ok: false,
      rule: "payment_record_unwritable",
      reason: `the attempt could not be written down, so nothing was paid: ${error instanceof Error ? error.message : String(error)}`,
    });
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      return unwritable(error);
    }
    try {
      const seller = this.sellerFile(approval);
      if (existsSync(seller)) {
        return {
          ok: false,
          rule: "seller_blocked",
          reason: `an earlier payment to ${new URL(approval.terms.url).origin} did not match its approval, so nothing more is bought there (${seller})`,
        };
      }
      writeFileSync(file, this.render(approval, "attempted", {}), { flag: "wx", mode: 0o600 });
      return { ok: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return {
          ok: false,
          rule: "payment_unresolved",
          reason: `an earlier attempt at this purchase may have been paid, so it is not bought again (${file})`,
        };
      }
      return unwritable(error);
    }
  }

  /**
   * Records what became of an attempt. Only a certain outcome closes it.
   *
   * It never throws: the payment has been made or refused by now, and a full
   * disk must not hide that from the caller. If the write fails the reservation
   * is still there, so the purchase stays open, which is the safe way to fail.
   */
  update(approval: PaymentApproval, state: AttemptState, detail: Record<string, unknown> = {}): void {
    try {
      const file = this.openFile(approval);
      const text = this.render(approval, state, detail);
      if (state === "settled_differently") writeFileSync(this.sellerFile(approval), text, { mode: 0o600 });
      writeFileSync(file, text, { mode: 0o600 });
      if (state === "not_sent" || state === "settled_as_approved") {
        renameSync(file, path.join(this.dir, `done-${approval.id}.json`));
      }
    } catch (error) {
      console.error(`warning: the payment record for ${approval.id} could not be updated: ${String(error)}`);
    }
  }

  /** Records the comparison with the chain. */
  settle(approval: PaymentApproval, settlement: SettlementRecord): void {
    const state: AttemptState =
      settlement.status === "matched"
        ? "settled_as_approved"
        : settlement.status === "mismatched"
          ? "settled_differently"
          : "settled_unverified";
    this.update(approval, state, { settlement });
  }

  /** Whether a transaction has already been counted for another approval. */
  hasSeen(txHash: string, except: PaymentApproval): boolean {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return false; // no directory: nothing has been paid from here
    }
    return names.some((name) => {
      if (!name.endsWith(".json")) return false;
      const text = readFileSync(path.join(this.dir, name), "utf8");
      return text.toLowerCase().includes(txHash.toLowerCase()) && !text.includes(except.id);
    });
  }

  private render(approval: PaymentApproval, state: AttemptState, detail: Record<string, unknown>): string {
    return `${JSON.stringify(
      { state, at: new Date().toISOString(), idempotency_key: idempotencyKeyFor(approval), approval, ...detail },
      null,
      2,
    )}\n`;
  }
}
