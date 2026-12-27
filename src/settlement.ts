/**
 * Approved, against paid.
 *
 * The Passport asks the merchant for its price again when it pays, so what it
 * paid is a separate fact from what Capsule approved. This reads the payment
 * from the chain and compares the two: network, payer, payee, asset, amount.
 *
 * It runs after the money has moved. A difference is detected, recorded and
 * stops the run; it is never prevented here. And a payment that cannot be read
 * is `unverified`, which is not a kind of `matched`.
 */
import type { PaymentApproval } from "./approval.js";

/** keccak256("Transfer(address,address,uint256)") */
const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

/** The two reads the comparison needs. `ChainReader` is the real one. */
export interface SettlementReader {
  chainId(): Promise<number>;
  receipt(hash: string): Promise<{
    blockNumber: string;
    status: string;
    logs: Array<{ address?: string; topics: string[]; data: string }>;
  } | null>;
}

export interface SettlementDifference {
  field: "status" | "payer" | "payee" | "asset" | "amount" | "transfers" | "session";
  approved: string;
  paid: string;
}

export interface SettlementRecord {
  status: "matched" | "mismatched" | "unverified";
  tx_hash: string | null;
  differences: SettlementDifference[];
  /** What the chain shows left the paying wallet. Null when it could not be read. */
  observed: {
    chain_id: number;
    block_number: number;
    from: string;
    to: string;
    asset: string;
    amount_atomic: string;
  } | null;
  reason: string;
  checked_at: string;
}

interface Transfer {
  asset: string;
  from: string;
  to: string;
  amount: bigint;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The ERC-20 transfers in a receipt. Anything that is not one is skipped, not guessed at. */
function transfersIn(logs: Array<{ address?: string; topics: string[]; data: string }>): Transfer[] {
  const found: Transfer[] = [];
  for (const log of logs) {
    if (log.topics?.[0]?.toLowerCase() !== TRANSFER_TOPIC || log.topics.length !== 3 || !log.address) continue;
    if (!/^0x[0-9a-fA-F]{64}$/.test(log.data)) continue;
    found.push({
      asset: log.address,
      from: `0x${log.topics[1]!.slice(-40)}`,
      to: `0x${log.topics[2]!.slice(-40)}`,
      amount: BigInt(log.data),
    });
  }
  return found;
}

export async function verifySettlement(input: {
  approval: PaymentApproval;
  txHash: string | null;
  reader: SettlementReader;
  /** Something already known to be wrong with the hash, such as an earlier use of it. */
  doubt?: string | null;
  /** The session the Passport says it paid from, when it says. */
  paidFromSession?: string | null;
  attempts?: number;
  delayMs?: number;
}): Promise<SettlementRecord> {
  const { approval, txHash, reader } = input;
  const { terms } = approval;
  const base = { tx_hash: txHash, checked_at: new Date().toISOString() };
  const unverified = (reason: string): SettlementRecord => ({
    ...base,
    status: "unverified",
    differences: [],
    observed: null,
    reason,
  });

  if (!txHash) return unverified("the Passport gave no transaction to check");
  if (!TX_HASH.test(txHash)) return unverified("the settlement reference is not a transaction hash on this network");
  if (input.doubt) return unverified(input.doubt);

  let receipt: Awaited<ReturnType<SettlementReader["receipt"]>> = null;
  try {
    const chainId = await reader.chainId();
    if (chainId !== terms.chain_id) {
      return unverified(`the chain that was read is ${chainId}, not the approved ${terms.chain_id}`);
    }
    const attempts = Math.max(1, input.attempts ?? 6);
    for (let attempt = 1; attempt <= attempts && !receipt; attempt += 1) {
      if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, input.delayMs ?? 2_000));
      receipt = await reader.receipt(txHash);
    }
  } catch (error) {
    return unverified(`the chain could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!receipt) {
    return unverified(`${txHash} was not found on ${terms.network}; it may be pending, or on another network`);
  }

  const mismatch = (
    differences: SettlementDifference[],
    paid: Transfer | null,
  ): SettlementRecord => ({
    ...base,
    status: differences.length ? "mismatched" : "matched",
    differences,
    observed: paid
      ? {
          chain_id: terms.chain_id,
          block_number: Number.parseInt(receipt!.blockNumber, 16),
          from: paid.from,
          to: paid.to,
          asset: paid.asset,
          amount_atomic: paid.amount.toString(),
        }
      : null,
    reason: differences.length
      ? `the payment differs from its approval: ${differences
          .map((row) => `${row.field} was ${row.paid}, approved ${row.approved}`)
          .join("; ")}`
      : "payer, payee, asset, amount and network are the ones that were approved",
  });

  if (receipt.status !== "0x1") {
    return mismatch([{ field: "status", approved: "a successful transfer", paid: "a reverted transaction" }], null);
  }

  const all = transfersIn(receipt.logs ?? []);
  const sent = all.filter((transfer) => same(transfer.from, approval.payer));
  if (sent.length === 0) {
    return mismatch(
      [{ field: "payer", approved: approval.payer, paid: all.map((row) => row.from).join(", ") || "no transfer" }],
      null,
    );
  }

  const isApproved = (row: Transfer): boolean =>
    same(row.to, terms.pay_to) && same(row.asset, terms.asset) && row.amount.toString() === terms.amount_atomic;
  const paid = sent.find(isApproved) ?? sent[0]!;
  const differences: SettlementDifference[] = [];
  if (!same(paid.to, terms.pay_to)) differences.push({ field: "payee", approved: terms.pay_to, paid: paid.to });
  if (!same(paid.asset, terms.asset)) differences.push({ field: "asset", approved: terms.asset, paid: paid.asset });
  if (paid.amount.toString() !== terms.amount_atomic) {
    differences.push({ field: "amount", approved: terms.amount_atomic, paid: paid.amount.toString() });
  }
  if (sent.length > 1) {
    differences.push({ field: "transfers", approved: "1", paid: String(sent.length) });
  }
  if (
    approval.session.kind === "session" &&
    input.paidFromSession &&
    input.paidFromSession !== approval.session.id
  ) {
    differences.push({ field: "session", approved: approval.session.id, paid: input.paidFromSession });
  }
  return mismatch(differences, paid);
}
