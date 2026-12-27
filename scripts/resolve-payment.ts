/**
 * Closes a payment attempt that was left open.
 *
 *   npm run payments:resolve                          lists what is open
 *   npm run payments:resolve -- <attempt-id> --outcome paid --tx 0x... --reason "..."
 *   npm run payments:resolve -- <attempt-id> --outcome unpaid --passport-result decision.json --reason "..."
 *   npm run payments:resolve -- <attempt-id> --outcome settlement-unknown --reason "..."
 *
 * It reads the chain, and writes one record beside the attempt. It never pays,
 * never calls the Passport, and never deletes an attempt.
 */
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { PaymentLedger } from "../src/payment-ledger.js";
import { OUTCOMES, resolveAttempt } from "../src/payment-resolution.js";
import { chainByName } from "../src/chains.js";
import { readerFor } from "../src/proof.js";

const USAGE = `usage: npm run payments:resolve -- <attempt-id> --outcome <${OUTCOMES.join("|")}> --reason "<why>"

  --outcome paid                needs --tx <hash>; it is read from the chain and compared with the approval
  --outcome unpaid              needs --passport-result <file> with Kite's decision, and a clean scan of the chain
  --outcome settlement-unknown  no evidence; final, and the same purchase is refused from then on
  --operator <name>             who is closing it (default: the user running this)

With no attempt id, it lists the open attempts.`;

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        outcome: { type: "string" },
        reason: { type: "string" },
        operator: { type: "string" },
        tx: { type: "string" },
        "passport-result": { type: "string" },
        help: { type: "boolean" },
      },
    });
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const ledger = new PaymentLedger();
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length === 0) {
    const open = ledger.openAttempts();
    const unreadable = ledger.unreadableAttempts();
    for (const file of unreadable) console.log(`(damaged, and still blocking a purchase)  ${file}`);
    if (!open.length && !unreadable.length) console.log(`no open payment attempts in ${ledger.dir}`);
    const line = ({ approval }: (typeof open)[number], state: string): string =>
      `${approval.id}  ${state}  $${approval.terms.amount_usd} ${approval.terms.asset_symbol}  ${approval.issued_at}  ${approval.terms.url}`;
    for (const attempt of open) console.log(line(attempt, attempt.state));
    for (const attempt of ledger.settlementUnknown()) console.log(line(attempt, "closed: settlement unknown, never bought again"));
    return 0;
  }
  if (positionals.length > 1 || !values.outcome) {
    console.error(USAGE);
    return 2;
  }

  let passportResult: string | null = null;
  if (values["passport-result"]) {
    try {
      passportResult = await readFile(values["passport-result"], "utf8");
    } catch (error) {
      console.error(`the Passport result could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  const result = await resolveAttempt({
    ledger,
    attemptId: positionals[0]!,
    outcome: values.outcome,
    reason: values.reason ?? "",
    operator: values.operator ?? userInfo().username,
    txHash: values.tx ?? null,
    passportResult,
    reader: (network) => readerFor(chainByName(network)),
  });
  if (!result.ok) {
    console.error(`not resolved (${result.rule}): ${result.reason}`);
    return ["reason_missing", "operator_missing", "outcome_invalid", "attempt_id_invalid"].includes(result.rule) ? 2 : 1;
  }
  const { resolution } = result;
  console.log(`${resolution.resolution_of} is closed as ${resolution.classification}${resolution.verified ? "" : " (not verified)"}`);
  console.log(
    resolution.classification === "settlement_unknown"
      ? "The attempt is kept, and this purchase will not be bought again."
      : "The attempt is kept. Buying this again needs a new check of the offer and a new approval.",
  );
  if (resolution.classification === "confirmed_paid_differently") {
    console.log("The seller stays refused: what it was paid is not what was approved.");
  }
  return 0;
}

process.exitCode = await main();
