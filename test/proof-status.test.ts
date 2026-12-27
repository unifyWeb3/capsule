/**
 * What `/proof.json` and the proof page say when a check fails or cannot be
 * made. The recorded artifact is the real one; only the chain is a stub.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Receipts } from "../src/proof.js";
import RECORDS from "../docs/decision-log.json" with { type: "json" };
import CONTRAST_RECORDS from "../docs/runs/contrast/decision-log.json" with { type: "json" };

// Nothing here may import the chain registry: it reads BASE_RPC_URL once, when
// it is first loaded, and the stub's address has to be in place by then.
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const word = (address: string) => `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
const transferFrom = (from: string) => ({
  address: USDC,
  topics: [
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
    word(from),
    word(`0x${"ab".repeat(20)}`),
  ],
  data: `0x${(1000).toString(16).padStart(64, "0")}`,
});

let rpc: Server;
/** What the stub chain answers for each transaction, or "down" / "missing". */
let answer: "honest" | "missing" | "down" | "wrong-payer" = "honest";
/** The artifact as committed, and the copy the current test is working on. */
let original: Receipts;
let receipts: Receipts;
let buildProof: typeof import("../src/build-proof.js").buildProof;

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

before(async () => {
  rpc = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (answer === "down") return void response.writeHead(503).end();
      const call = JSON.parse(body) as { id: number; method: string; params: string[] };
      const step = receipts.steps.find((row) => row.tx_hash === call.params[0]);
      const result =
        call.method === "eth_getTransactionReceipt"
          ? answer === "missing" || !step
            ? null
            : {
                blockNumber: "0x10",
                status: "0x1",
                logs: [transferFrom(answer === "wrong-payer" ? `0x${"9".repeat(40)}` : receipts.payer_address!)],
              }
          : "0x20";
      response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
    });
  });
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  // Read when the chain registry is first imported, so it has to be set first.
  process.env.BASE_RPC_URL = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
  ({ buildProof } = await import("../src/build-proof.js"));
  const { readReceipts } = await import("../src/proof.js");
  original = (await readReceipts())!;
  receipts = original;
});
after(() => {
  rpc.closeAllConnections();
  rpc.close();
});

/** A hash the shared reader has not cached, so every test asks the stub. */
let salt = 0;
function fresh(): Receipts {
  const next = copy(original);
  salt += 1;
  for (const [index, step] of next.steps.entries()) {
    if (step.tx_hash) step.tx_hash = `0x${salt.toString(16).padStart(32, "0")}${index.toString(16).padStart(32, "0")}`;
  }
  receipts = next;
  return next;
}

const build = (value: Receipts, options: Record<string, unknown> = {}) =>
  buildProof(value, { records: RECORDS, ...options } as never) as Promise<Record<string, any>>;

test("proof status: verified only when every check really passed", async () => {
  answer = "honest";
  const proof = await build(fresh());
  assert.equal(proof.status, "verified", JSON.stringify(proof.checks));
  assert.equal(proof.all_payments_verified_on_chain, true);
});

test("proof status: a chain that cannot be read is unverified, not verified", async () => {
  answer = "down";
  assert.equal((await build(fresh())).status, "unverified");
});

test("proof status: a transaction the chain does not have is not verified", async () => {
  answer = "missing";
  assert.notEqual((await build(fresh())).status, "verified");
});

test("proof status: a payment from another wallet is a failure", async () => {
  answer = "wrong-payer";
  assert.equal((await build(fresh())).status, "failed");
});

test("proof status: a record with no payer cannot say its payments are verified", async () => {
  answer = "honest";
  assert.notEqual((await build({ ...fresh(), payer_address: null })).status, "verified");
});

test("proof status: a signature over another version of the log is a failure", async () => {
  answer = "honest";
  const value = fresh();
  value.attestation = { ...value.attestation!, head: `0x${"1".repeat(64)}` };
  const proof = await build(value);
  assert.equal(proof.status, "failed");
});

test("proof status: the recorded contrast run is not verified, because its real signature is older than its session limits", async () => {
  answer = "honest";
  const proof = await build((receipts = copy(original.contrast!)), { records: CONTRAST_RECORDS });
  assert.equal(proof.checks.log.result, "verified", "the log itself is intact");
  assert.equal(proof.checks.signature.result, "unavailable");
  assert.match(proof.checks.signature.detail, /signed every decision.*limits/);
  assert.notEqual(proof.status, "verified");
});

test("proof status: money that went to someone other than the payee the offer named is a failure", async () => {
  answer = "honest";
  const value = fresh();
  const paid = value.steps.find((step) => step.outcome === "paid")!;
  paid.offer = { pay_to: `0x${"cd".repeat(20)}` } as never;
  assert.equal((await build(value)).status, "failed");
  paid.offer = { pay_to: `0x${"AB".repeat(20)}` } as never;
  assert.equal((await build(value)).status, "verified", "the stub pays 0xabab...");
});

test("proof status: an edited log is a failure even when the receipts say it was intact", async () => {
  answer = "honest";
  const records = copy(RECORDS) as Array<{ decision: Record<string, unknown> }>;
  records[0]!.decision.price_usd = "0.5";
  const proof = await build(fresh(), { records });
  assert.equal(proof.status, "failed");
  assert.equal(proof.log.verified, false);
});

test("proof status: with no log to re-hash, the log is not claimed as verified", async () => {
  answer = "honest";
  assert.notEqual((await build(fresh(), { records: undefined })).status, "verified");
});

test("proof status: a payment that was recorded as different from its approval stays a failure", async () => {
  answer = "honest";
  const value = fresh();
  const paid = value.steps.find((step) => step.outcome === "paid")! as unknown as Record<string, unknown>;
  paid.settlement = { status: "mismatched", tx_hash: null, differences: [], observed: null, reason: "x", checked_at: "" };
  assert.equal((await build(value)).status, "failed");
});

test("the page shows a failed proof as a failed proof, not as a missing run", async () => {
  const { fetchOurProof } = await import("../public/lib/api.js" as string);
  const real = globalThis.fetch;
  try {
    for (const status of ["failed", "unverified"]) {
      globalThis.fetch = (async () => new Response(JSON.stringify({ status, steps: [] }))) as typeof fetch;
      assert.equal((await fetchOurProof()).status, status);
    }
    globalThis.fetch = (async () => new Response(JSON.stringify({ status: "no_run_recorded", message: "none" }))) as typeof fetch;
    await assert.rejects(fetchOurProof(), /none/);
  } finally {
    globalThis.fetch = real;
  }
});
