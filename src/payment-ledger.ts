/**
 * What was attempted, written down before the money moves.
 *
 * The decision log is written after a payment, so a crash in between used to
 * leave a payment nobody had recorded, and a rerun paid again. This is the
 * record that exists first: one file per open purchase, created exclusively,
 * so two runs cannot both hold the same one.
 *
 *   open-<purchase>.json        attempted, and not known to be settled as approved
 *   done-<approval>.json        finished: nothing was sent, or it settled as approved
 *   resolution-<approval>.json  what a person found out about an open attempt
 *   resolved-<approval>.json    an open attempt whose outcome is now certain, byte for byte
 *   seller-<origin>.json        a seller whose payment did not match its approval
 *
 * An open purchase or a blocked seller refuses the next payment. Only certainty
 * lets a purchase go: a person can record what happened with
 * `npm run payments:resolve` (`payment-resolution.ts`), and an attempt closed as
 * "settlement unknown" stays `open-`, so it refuses that purchase for good. No
 * file is ever deleted.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "./paths.js";
import { normalizeUrl } from "./offer.js";
import { idempotencyKeyFor, type PaymentApproval, type Refusal } from "./approval.js";
import type { SettlementRecord } from "./settlement.js";
import type { Resolution } from "./payment-resolution.js";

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

/** One attempt as it stands on disk. */
export interface OpenAttempt {
  approval: PaymentApproval;
  state: string;
  file: string;
  /** The file's exact text. */
  text: string;
}

/** Nothing else is ever joined to a path, so an id cannot point outside the directory. */
const ATTEMPT_ID = /^ap_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const short = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 24);

export class PaymentLedger {
  readonly dir: string;

  constructor(dir?: string | null) {
    this.dir = dir ?? (process.env.CAPSULE_PAYMENT_DIR || path.join(REPO_ROOT, ".capsule", "payments"));
  }

  /**
   * What makes two purchases the same one: the method and the address, however
   * the address is written. The network is left out, because an attempt may have
   * been paid on another one than was approved.
   */
  private openFile(approval: PaymentApproval): string {
    const { method, url } = approval.terms;
    const address = new URL(normalizeUrl(url) ?? url);
    address.searchParams.sort();
    return path.join(this.dir, `open-${short(`${method} ${address.href}`)}.json`);
  }

  private resolutionFile(attemptId: string): string {
    return path.join(this.dir, `resolution-${attemptId}.json`);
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
        const id = this.read(file)?.approval.id;
        if (id && this.classification(id) === "settlement_unknown") {
          return {
            ok: false,
            rule: "payment_settlement_unknown",
            reason: `an earlier attempt at this purchase (${id}) was closed as settlement unknown. It may have been paid, so it is not bought again`,
          };
        }
        return {
          ok: false,
          rule: "payment_unresolved",
          reason: `an earlier attempt at this purchase${this.idIn(file)} may have been paid. Check what happened, then close it with \`npm run payments:resolve\``,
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
      // Only the attempt that holds the file may write to it. Another one may
      // have taken its place since, if this one was closed by hand.
      if (this.read(file)?.approval.id !== approval.id) throw new Error("it is no longer the open attempt");
      if (existsSync(this.resolutionFile(approval.id))) throw new Error("it was already closed by hand");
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

  /**
   * Whether a transaction has already been counted for another approval.
   *
   * The approval inside an attempt is not searched. It repeats the merchant's own
   * words, and a merchant that names a transaction there has not been paid by it.
   */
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
      if (text.includes(except.id)) return false;
      let counted = text;
      try {
        counted = JSON.stringify({ ...(JSON.parse(text) as object), approval: null });
      } catch {
        // Damaged: the whole text is searched.
      }
      return counted.toLowerCase().includes(txHash.toLowerCase());
    });
  }

  private read(file: string): OpenAttempt | null {
    try {
      const text = readFileSync(file, "utf8");
      const { approval, state } = JSON.parse(text) as { approval?: PaymentApproval; state?: string };
      return approval?.id && approval.terms ? { approval, state: state ?? "unknown", file, text } : null;
    } catch {
      return null;
    }
  }

  private idIn(file: string): string {
    const id = this.read(file)?.approval.id;
    return id ? ` (${id})` : "";
  }

  private openFiles(): string[] {
    try {
      return readdirSync(this.dir)
        .filter((name) => name.startsWith("open-") && name.endsWith(".json"))
        .map((name) => path.join(this.dir, name));
    } catch {
      return [];
    }
  }

  /** Every attempt that still refuses its purchase. */
  private holding(): OpenAttempt[] {
    return this.openFiles().flatMap((file) => this.read(file) ?? []);
  }

  /** The attempts nobody has closed. */
  openAttempts(): OpenAttempt[] {
    return this.holding().filter((attempt) => !existsSync(this.resolutionFile(attempt.approval.id)));
  }

  /** The attempts somebody has closed without anyone knowing what happened. */
  settlementUnknown(): OpenAttempt[] {
    return this.holding().filter((attempt) => existsSync(this.resolutionFile(attempt.approval.id)));
  }

  /** What an attempt was closed as, or null when that cannot be read. */
  private classification(attemptId: string): string | null {
    try {
      const { classification } = JSON.parse(readFileSync(this.resolutionFile(attemptId), "utf8")) as Partial<Resolution>;
      return typeof classification === "string" ? classification : null;
    } catch {
      return null;
    }
  }

  /** Attempts that still block a purchase and can no longer be read. */
  unreadableAttempts(): string[] {
    return this.openFiles().filter((file) => this.read(file) === null);
  }

  /** The open attempt with this id, or why there is none. */
  find(attemptId: string): { ok: true; attempt: OpenAttempt } | Refusal {
    if (!ATTEMPT_ID.test(attemptId)) {
      return { ok: false, rule: "attempt_id_invalid", reason: "that is not a payment attempt id: it looks like ap_ followed by a UUID" };
    }
    if (existsSync(this.resolutionFile(attemptId))) {
      this.carryOut(attemptId); // finish a resolution that was interrupted half way
      return { ok: false, rule: "already_resolved", reason: `${attemptId} was already closed. Its resolution is kept and is not changed` };
    }
    const attempt = this.openAttempts().find((entry) => entry.approval.id === attemptId);
    if (attempt) return { ok: true, attempt };
    return existsSync(path.join(this.dir, `done-${attemptId}.json`))
      ? { ok: false, rule: "attempt_not_open", reason: `${attemptId} finished on its own, so there is nothing to resolve` }
      : { ok: false, rule: "attempt_unknown", reason: `there is no payment attempt ${attemptId} in ${this.dir}` };
  }

  /**
   * Writes the resolution beside the attempt, then does what it says.
   *
   * The record is created exclusively and first, so two people cannot both close
   * one attempt, and an interruption leaves it closed on paper and still
   * refusing the purchase.
   */
  recordResolution(approval: PaymentApproval, resolution: Resolution): { ok: true } | Refusal {
    try {
      writeFileSync(
        this.resolutionFile(approval.id),
        `${JSON.stringify(resolution, null, 2)}\n`,
        { flag: "wx", mode: 0o600 },
      );
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EEXIST"
        ? { ok: false, rule: "already_resolved", reason: `${approval.id} was already closed. Its resolution is kept and is not changed` }
        : { ok: false, rule: "resolution_unwritable", reason: `the resolution could not be written, so the attempt stays open: ${String(error)}` };
    }
    this.carryOut(approval.id);
    return { ok: true };
  }

  /**
   * Lets the purchase go, only when the outcome is certain. "Settlement unknown"
   * is not in this list, and neither is anything that cannot be read, so both
   * keep refusing it.
   */
  private carryOut(attemptId: string): void {
    const attempt = this.holding().find((entry) => entry.approval.id === attemptId);
    const outcome = this.classification(attemptId);
    if (!attempt || !outcome || !["confirmed_paid", "confirmed_paid_differently", "confirmed_unpaid"].includes(outcome)) return;
    if (outcome === "confirmed_paid_differently") writeFileSync(this.sellerFile(attempt.approval), attempt.text, { mode: 0o600 });
    renameSync(attempt.file, path.join(this.dir, `resolved-${attemptId}.json`));
  }

  private render(approval: PaymentApproval, state: AttemptState, detail: Record<string, unknown>): string {
    return `${JSON.stringify(
      { state, at: new Date().toISOString(), idempotency_key: idempotencyKeyFor(approval), approval, ...detail },
      null,
      2,
    )}\n`;
  }
}
