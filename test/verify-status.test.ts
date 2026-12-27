/**
 * What `/verify` is allowed to say.
 *
 * VERIFIED      every check that applies was made and held
 * INVALID       something in the record is contradicted
 * UNVERIFIABLE  nothing contradicts it, but it could not be fully checked
 *
 * It answers twice before it answers once: `decision` is about the record and its
 * signature, `settlement` is about the money. A log that paid for nothing has no
 * settlement to check, and says NOT_APPLICABLE instead of failing.
 *
 * The chain is a loopback RPC and the key directory is a stubbed fetch. Keys
 * made here are throwaway and sign only logs made here. The recorded logs are
 * checked with the signatures they were published with.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { keccak256, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const PAYER = "0x1724508463D67b77882375931A46A351C0B69905";
const SHOP = `0x${"ab".repeat(20)}`;
const STRANGER = `0x${"cd".repeat(20)}`;
const DID = "did:kite:test:agent";
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

type Verified = Awaited<ReturnType<typeof import("../src/verify-log.js").verifyLogBody>>;
let verifyLogBody: (body: string, options?: Record<string, unknown>) => Promise<Verified & Record<string, any>>;
let attest: typeof import("../src/attest.js");

// ------------------------------------------------------------- the stubs --

interface Paid { from?: string; to?: string; amount?: string; asset?: string }
let ledger = new Map<string, { status?: string; transfers: Paid[] }>();
let directoryStatus = 200;
let chainDown = false;
let headAt = Date.now();
let nodeChain = "0x2105";
let reads = 0;
let directory: (did: string) => unknown[] | "down" = () => [];
let rpc: Server;
const realFetch = globalThis.fetch;

before(async () => {
  rpc = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (chainDown) return void response.writeHead(503).end();
      const call = JSON.parse(body) as { id: number; method: string; params: string[] };
      let result: unknown = "0x2000000";
      if (call.method === "eth_chainId") result = nodeChain;
      if (call.method === "eth_getBlockByNumber") {
        result = { number: "0x2000000", timestamp: `0x${Math.floor(headAt / 1000).toString(16)}` };
      }
      if (call.method === "eth_getTransactionReceipt") {
        reads += 1;
        const found = ledger.get(String(call.params[0]).toLowerCase());
        const word = (address: string) => `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
        result = found
          ? {
              blockNumber: "0x1000000",
              status: found.status ?? "0x1",
              logs: found.transfers.map((t) => ({
                address: t.asset ?? USDC,
                topics: [TRANSFER, word(t.from ?? PAYER), word(t.to ?? SHOP)],
                data: `0x${BigInt(t.amount ?? "1000").toString(16).padStart(64, "0")}`,
              })),
            }
          : null;
      }
      response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
    });
  });
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  rpc.unref();
  // The chain registry reads this once, when it is first imported.
  process.env.BASE_RPC_URL = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://passport.prod.gokite.ai/")) return realFetch(input, init);
    const did = decodeURIComponent(/agents\/([^/]+)\//.exec(url)?.[1] ?? "");
    const keys = directory(did);
    if (keys === "down") throw new Error("the directory is down");
    return new Response(JSON.stringify({ data: { keys } }), { status: directoryStatus });
  }) as typeof fetch;
  verifyLogBody = (await import("../src/verify-log.js")).verifyLogBody as never;
  attest = await import("../src/attest.js");
});
after(() => {
  globalThis.fetch = realFetch;
  rpc.closeAllConnections();
  rpc.close();
});

const agent = privateKeyToAccount(generatePrivateKey());
const keyFor = (account = agent, patch: Record<string, unknown> = {}) => ({
  key_id: "k1", pub_key: "", address: account.address, active: true, ...patch,
});
let next = 1;
beforeEach(() => {
  ledger = new Map();
  directoryStatus = 200;
  chainDown = false;
  headAt = Date.now();
  nodeChain = "0x2105";
  reads = 0;
  directory = (did) => (did === DID ? [keyFor()] : []);
});

// ------------------------------------------------------- making a record --

type Rec = { seq: number; at: string; decision: Record<string, unknown>; session?: Record<string, unknown>; hash: string; prev: string };
const SESSION = { id: "s1", max_amount_per_tx: "0.05", max_total_amount: "0.10" };
const OLD = "2026-11-12T05:50:00.000Z";

function chain(shared: Array<Omit<Rec, "hash" | "prev" | "seq">>): Rec[] {
  const records = structuredClone(shared); // tests edit what they are given
  let prev = `0x${"0".repeat(64)}`;
  return records.map(({ at, decision, session }, seq) => {
    const payload = session ? { seq, at, decision, prev, session } : { seq, at, decision, prev };
    const record = { seq, at, decision, ...(session ? { session } : {}), hash: keccak256(toHex(JSON.stringify(payload))), prev };
    prev = record.hash;
    return record;
  });
}
const rehash = (records: Rec[]) => chain(records.map(({ at, decision, session }) => ({ at, decision, ...(session ? { session } : {}) })));

/** A purchase, and the transfer that really paid for it. */
function bought(patch: Record<string, unknown> = {}, paid: Paid | null = {}) {
  const hash = tx(0xabc000 + next++);
  if (paid) ledger.set(hash, { transfers: [paid] });
  return {
    at: OLD,
    session: SESSION,
    decision: { kind: "purchase", service: "S", url: "https://shop.test/x", price_usd: "0.001", asset: "USDC", chain: "eip155:8453", tx_hash: hash, reason: "r", fact: "f", ...patch },
  };
}
const refused = { at: OLD, session: SESSION, decision: { kind: "refusal", service: "S", url: "https://shop.test/y", price_usd: "0.05", asset: "USDC", chain: "eip155:8453", error_code: "session_rule_exceeded", message: "m", reason: "r", fact: "f" } };

async function sign(records: Rec[], patch: { head?: string; did?: string; account?: typeof agent; domain?: string } = {}) {
  const account = patch.account ?? agent;
  const head = patch.head ?? records.at(-1)!.hash;
  const did = patch.did ?? DID;
  const message = attest
    .attestationMessage({ head, did, records: records.length, chain: "eip155:8453" })
    .replace("capsule.decision-log.v1", patch.domain ?? "capsule.decision-log.v1");
  return {
    domain: patch.domain ?? "capsule.decision-log.v1", message, head, did, key_id: null, address: account.address,
    algorithm: "EIP-191 secp256k1 (personal_sign)", signature: await account.signMessage({ message }), signed_at: OLD,
  };
}
const text = (records: unknown[]) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";

async function check(records: Rec[], options: Record<string, unknown> = {}) {
  return verifyLogBody(text(records), { payer: PAYER, attestation: await sign(records), ...options });
}
const recorded = async (file: string) =>
  (await readFile(new URL(`../${file}`, import.meta.url), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Rec);
const receipts = async (file: string) => JSON.parse(await readFile(new URL(`../${file}`, import.meta.url), "utf8"));

/** Puts the transfers a recorded log claims onto the stub chain. */
function settle(records: Rec[]) {
  for (const { decision } of records) {
    if (decision.kind !== "purchase") continue;
    ledger.set(String(decision.tx_hash), {
      transfers: [{
        to: (decision.offer as { pay_to?: string } | undefined)?.pay_to ?? SHOP,
        amount: String(Math.round(Number(decision.price_usd) * 1e6)),
      }],
    });
  }
}

// --------------------------------------------------------------- VERIFIED --

test("VERIFIED: an intact log, signed by a published key, whose payments are on chain", async () => {
  const proof = await check(chain([bought(), refused]));
  assert.equal(proof.status, "VERIFIED", JSON.stringify(proof.checks));
  assert.equal(proof.checks.signature.status, "VERIFIED");
  assert.equal(proof.signed_by, DID);
  assert.equal(proof.payer, PAYER);
});

test("VERIFIED: the recorded November run, with the signature it was published with", async () => {
  const log = await recorded("docs/decision-log.jsonl");
  const { attestation, published_key } = await receipts("docs/receipts.json");
  settle(log);
  directory = () => [published_key];
  const proof = await verifyLogBody(text(log), { payer: PAYER, attestation });
  assert.equal(proof.status, "VERIFIED", JSON.stringify(proof.checks));
  assert.match(attestation.message, /^did:did:/m, "this is the older message form, and it is still accepted");
});

for (const run of ["allow", "halt"]) {
  test(`VERIFIED: the recorded ${run.toUpperCase()} run, counting its one payment once`, async () => {
    const log = await recorded(`docs/runs/expansion/${run}/decision-log.jsonl`);
    const { attestation, published_key } = await receipts(`docs/runs/expansion/${run}/receipts.json`);
    settle(log);
    directory = () => [published_key];
    const proof = await verifyLogBody(text(log), { payer: PAYER, attestation });
    assert.equal(proof.status, "VERIFIED", JSON.stringify(proof.checks));
    assert.equal(proof.totals.purchases, 1);
    assert.equal(proof.totals.spent_usd, "0.001");
  });
}

// ---------------------------------------------------------------- INVALID --

const invalid = async (records: Rec[] | unknown[], options: Record<string, unknown>, pattern: RegExp) => {
  const proof = await verifyLogBody(text(records), { payer: PAYER, ...options });
  assert.equal(proof.status, "INVALID", JSON.stringify(proof.checks ?? proof.status));
  assert.match(proof.summary, pattern);
};

test("INVALID: an edited record", async () => {
  const log = chain([bought(), refused]);
  const attestation = await sign(log);
  log[1]!.decision.price_usd = "0.0002";
  await invalid(log, { attestation }, /record 1/);
});

test("INVALID: an edited record whose hashes were all recomputed, under the original signature", async () => {
  const log = chain([bought(), refused]);
  const attestation = await sign(log);
  log[1]!.decision.price_usd = "0.0002";
  await invalid(rehash(log), { attestation }, /signature/i);
});

test("INVALID: a transaction reference swapped for another real payment", async () => {
  const log = chain([bought()]);
  const attestation = await sign(log);
  log[0]!.decision.tx_hash = bought().decision.tx_hash;
  await invalid(log, { attestation }, /record 0/);
  await invalid(rehash(log), { attestation }, /signature/i);
});

test("INVALID: a log with its last records cut off", async () => {
  const log = chain([bought(), refused]);
  await invalid(log.slice(0, 1), { attestation: await sign(log) }, /signature/i);
});

for (const fields of [["hash"], ["prev"], ["prev", "hash"]] as const) {
  test(`INVALID: deleting ${fields.join(" and ")} from one record does not turn a Capsule log into a format that skips the check`, async () => {
    const log = chain([bought(), refused]) as Array<Partial<Rec>>;
    for (const field of fields) delete log[1]![field];
    await invalid(log, {}, new RegExp(`record 1 has no ${fields.join(", ")}`));
  });
}

test("INVALID: a field outside the hash that contradicts the hashed decision", async () => {
  const log = chain([bought(), refused]);
  const other = bought().decision;
  await invalid([{ ...log[0], price_usd: "0.001", tx_hash: other.tx_hash }, log[1]], { attestation: await sign(log) }, /not covered by its hash/);
});

test("INVALID: a signature made by a key Kite does not publish for the agent", async () => {
  const log = chain([bought()]);
  const stranger = privateKeyToAccount(generatePrivateKey());
  await invalid(log, { attestation: await sign(log, { account: stranger }) }, /signature/i);
  const forged = { ...(await sign(log, { account: stranger })), address: agent.address };
  await invalid(log, { attestation: forged }, /signature/i);
});

test("INVALID: a signature that is not one, or whose message says something else", async () => {
  const log = chain([bought()]);
  const good = await sign(log);
  await invalid(log, { attestation: { ...good, signature: `0x${"00".repeat(65)}` } }, /signature/i);
  await invalid(log, { attestation: { ...good, message: good.message.replace("records:1", "records:2") } }, /signature/i);
  await invalid(log, { attestation: { ...good, head: `0x${"1".repeat(64)}` } }, /signature/i);
});

test("INVALID: a good signature by somebody other than the agent the reader expects", async () => {
  const log = chain([bought()]);
  await invalid(log, { attestation: await sign(log), did: "did:kite:test:someone-else" }, /did:kite:test:someone-else/);
});

test("INVALID: session limits changed after they were signed", async () => {
  const log = chain([bought()]);
  const attestation = await sign(log);
  log[0]!.session = { ...SESSION, max_total_amount: "100" };
  await invalid(rehash(log), { attestation }, /signature/i);
});

const WRONG: Record<string, [Record<string, unknown>, Paid]> = {
  "paid by another wallet": [{}, { from: STRANGER }],
  "a different amount": [{}, { amount: "999" }],
  "another token": [{}, { asset: STRANGER }],
  "a payee the offer did not name": [{ offer: { pay_to: SHOP } }, { to: STRANGER }],
  "a price finer than the token can hold": [{ price_usd: "900.0000001" }, {}],
  "a price that is not a number": [{ price_usd: "lots" }, {}],
};
for (const [name, [decision, paid]] of Object.entries(WRONG)) {
  test(`INVALID: a payment the chain contradicts: ${name}`, async () => {
    const log = chain([bought(decision, paid)]);
    await invalid(log, { attestation: await sign(log) }, /payment/i);
  });
}

test("INVALID: a reverted transaction", async () => {
  const item = bought();
  ledger.get(item.decision.tx_hash)!.status = "0x0";
  const log = chain([item]);
  await invalid(log, { attestation: await sign(log) }, /revert/);
});

test("INVALID: one transfer claimed by two purchases", async () => {
  const one = bought();
  const log = chain([one, { ...one, decision: { ...one.decision, service: "T" } }]);
  await invalid(log, { attestation: await sign(log) }, /already/);
});

test("two purchases settled by two transfers in one transaction are both good", async () => {
  const one = bought();
  ledger.set(one.decision.tx_hash, { transfers: [{}, {}] });
  const log = chain([one, one]);
  assert.equal((await check(log)).status, "VERIFIED");
});

test("INVALID: a reference that is not a transaction hash, or that the chain has never seen", async () => {
  const bad = chain([bought({ tx_hash: "0x1234" })]);
  await invalid(bad, { attestation: await sign(bad) }, /payment/i);
  const missing = chain([bought({}, null)]);
  await invalid(missing, { attestation: await sign(missing) }, /not on/);
});

test("INVALID: the log and the reader name different paying wallets", async () => {
  const log = chain([{ ...bought(), session: { ...SESSION, payer: STRANGER } }]);
  await invalid(log, { attestation: await sign(log) }, /wallet/);
});

// ----------------------------------------------------------- UNVERIFIABLE --

const unverifiable = async (records: unknown[], options: Record<string, unknown>, pattern: RegExp) => {
  const proof = await verifyLogBody(text(records), { payer: PAYER, ...options });
  assert.equal(proof.status, "UNVERIFIABLE", JSON.stringify(proof.checks ?? proof.status));
  assert.match(proof.summary, pattern);
  return proof;
};

test("UNVERIFIABLE: no signature. Anyone can write an intact log about somebody's real payments", async () => {
  const proof = await unverifiable(chain([bought(), refused]), {}, /no signature/i);
  assert.equal(proof.checks.log.status, "VERIFIED");
  assert.equal(proof.checks.payments.status, "VERIFIED", "what did hold is still said");
});

test("UNVERIFIABLE: a signing format this verifier does not know", async () => {
  const log = chain([bought()]);
  await unverifiable(log, { attestation: await sign(log, { domain: "capsule.decision-log.v2" }) }, /capsule\.decision-log\.v2/);
  await unverifiable(log, { attestation: { ...(await sign(log)), algorithm: "ed25519" } }, /ed25519/);
});

test("UNVERIFIABLE: something that is not a signature at all", async () => {
  const log = chain([bought()]);
  for (const attestation of [{}, [], "0xabc", 7, { signature: 1 }, { ...(await sign(log)), did: "not a did" }]) {
    await unverifiable(log, { attestation }, /signature/i);
  }
});

test("UNVERIFIABLE: the key directory cannot be read, or has no usable key", async () => {
  const log = chain([bought()]);
  const attestation = await sign(log);
  for (const keys of ["down", [], [keyFor(agent, { active: false })], [keyFor(agent, { address: "" })]] as const) {
    directory = () => keys as never;
    await unverifiable(log, { attestation }, /key/i);
  }
});

test("UNVERIFIABLE: a key revoked during an outage. Yesterday's yes is not repeated", async () => {
  const log = chain([bought()]);
  const attestation = await sign(log);
  assert.equal((await verifyLogBody(text(log), { payer: PAYER, attestation })).status, "VERIFIED");
  directory = () => "down";
  await unverifiable(log, { attestation }, /key/i);
});

test("UNVERIFIABLE: a directory error whose body holds a valid key list. The body does not make it an answer", async () => {
  const log = chain([bought()]);
  const attestation = await sign(log);
  const answered = async () => verifyLogBody(text(log), { payer: PAYER, attestation });
  assert.equal((await answered()).status, "VERIFIED", "with a 200, this very list is enough");
  for (const status of [302, 400, 401, 403, 404, 410, 429, 500, 502, 503]) {
    directoryStatus = status;
    const proof = await answered();
    assert.equal(proof.status, "UNVERIFIABLE", `HTTP ${status}`);
    assert.equal(proof.checks.signature.status, "UNVERIFIABLE", `HTTP ${status}`);
    assert.match(proof.checks.signature.detail, new RegExp(`HTTP ${status}`));
    assert.equal(proof.signed_by, null, "the key in the body vouches for nobody");
  }
});

test("UNVERIFIABLE: a key that was retired or revoked. The log may be older than that, or not", async () => {
  const log = chain([bought()]);
  const attestation = await sign(log);
  const successor = keyFor(privateKeyToAccount(generatePrivateKey()), { key_id: "k2" });
  const past = "2026-11-20T00:00:00Z";
  for (const retired of [{ active: false }, { active: undefined, status: "revoked" }, { status: "revoked" }, { valid_to: past }]) {
    directory = () => [keyFor(agent, retired), successor];
    const proof = await unverifiable(log, { attestation }, /no longer active/);
    assert.equal(proof.signed_by, null, "it is not vouched for");
  }
  // A key nobody ever published for this agent is still a contradiction.
  directory = () => [successor];
  await invalid(log, { attestation }, /signature/i);
});

test("a transaction a lagging node has not reached yet is not called missing", async () => {
  const log = chain([bought({}, null)]);
  headAt = Date.parse(OLD) - 60_000;
  await unverifiable(log, { attestation: await sign(log) }, /has not reached/);
  headAt = Date.now();
  await invalid(log, { attestation: await sign(log) }, /not on/);
});

test("a node that answers for another chain is not believed", async () => {
  const log = chain([bought({}, null)]);
  nodeChain = "0x14a34";
  await unverifiable(log, { attestation: await sign(log) }, /another chain|chain 84532/);
});

test("UNVERIFIABLE: the recorded contrast run. Its signature is real, and older than its session limits", async () => {
  const log = await recorded("docs/runs/contrast/decision-log.jsonl");
  const { contrast } = await receipts("docs/receipts.json");
  settle(log);
  directory = () => [contrast.published_key];
  const proof = await unverifiable(log, { attestation: contrast.attestation }, /limits/);
  assert.equal(proof.checks.signature.status, "UNVERIFIABLE");
  assert.match(proof.checks.signature.detail, /signed every decision/i);
  // The same signature must not vouch for a decision that was changed.
  log[0]!.decision.price_usd = "0.002";
  await invalid(rehash(log), { attestation: contrast.attestation }, /signature/i);
});

test("UNVERIFIABLE: the chain cannot be read", async () => {
  const log = chain([bought()]);
  const attestation = await sign(log);
  chainDown = true;
  await unverifiable(log, { attestation }, /could not be read/);
});

test("UNVERIFIABLE: a payment too recent to be sure it is missing", async () => {
  const log = chain([{ ...bought({}, null), at: new Date().toISOString() }]);
  await unverifiable(log, { attestation: await sign(log) }, /may not/);
});

const GAPS: Record<string, [Record<string, unknown>, RegExp]> = {
  "a chain this verifier does not read": [{ chain: "eip155:1" }, /eip155:1/],
  "a payment with no transaction": [{ tx_hash: null }, /no transaction/],
  "a payment with no price": [{ price_usd: null }, /price/],
  "an asset this verifier does not check": [{ asset: "EURC" }, /EURC/],
};
for (const [name, [decision, pattern]] of Object.entries(GAPS)) {
  test(`UNVERIFIABLE: ${name}`, async () => {
    const log = chain([bought(decision)]);
    await unverifiable(log, { attestation: await sign(log) }, pattern);
  });
}

test("UNVERIFIABLE: nobody says which wallet should have paid", async () => {
  const log = chain([bought()]);
  await unverifiable(log, { attestation: await sign(log), payer: undefined }, /wallet/);
});

// -------------------------------------------- the decision and the settlement --

test("VERIFIED: a refusal with a real signature. It paid for nothing, so there is no settlement to check", async () => {
  const log = chain([refused]);
  const proof = await verifyLogBody(text(log), { attestation: await sign(log) }); // no payer: nobody paid
  assert.equal(proof.status, "VERIFIED", proof.summary);
  assert.equal(proof.decision, "VERIFIED");
  assert.equal(proof.settlement, "NOT_APPLICABLE");
  assert.match(proof.summary, /records no payment/);
  assert.equal(proof.all_payments_verified_on_chain, false, "nothing was paid, so nothing was confirmed as paid");
  assert.equal(reads, 0);
});

test("VERIFIED: the recorded BLOCK run, with the signature it was published with", async () => {
  const log = await recorded("docs/runs/expansion/block/decision-log.jsonl");
  const { attestation, published_key } = await receipts("docs/runs/expansion/block/receipts.json");
  directory = () => [published_key];
  const proof = await verifyLogBody(text(log), { attestation });
  assert.deepEqual([proof.status, proof.decision, proof.settlement], ["VERIFIED", "VERIFIED", "NOT_APPLICABLE"], proof.summary);
});

test("a refusal is only as good as its own evidence", async () => {
  const log = chain([refused]);
  const attestation = await sign(log);
  const unsigned = await unverifiable(log, {}, /no signature/i);
  assert.deepEqual([unsigned.decision, unsigned.settlement], ["UNVERIFIABLE", "NOT_APPLICABLE"]);
  log[0]!.decision.price_usd = "0.0002";
  await invalid(log, { attestation }, /record 0/);
  await invalid(rehash(log), { attestation }, /signature/i);
});

test("the decision and the settlement fail separately", async () => {
  const log = chain([bought(), refused]);
  chainDown = true;
  const unread = await check(log);
  assert.deepEqual([unread.status, unread.decision, unread.settlement], ["UNVERIFIABLE", "VERIFIED", "UNVERIFIABLE"]);
  chainDown = false;
  const unsigned = await check(log, { attestation: undefined });
  assert.deepEqual([unsigned.status, unsigned.decision, unsigned.settlement], ["UNVERIFIABLE", "UNVERIFIABLE", "VERIFIED"]);
  const stranger = chain([bought({}, { from: STRANGER })]);
  const wrong = await check(stranger);
  assert.deepEqual([wrong.status, wrong.decision, wrong.settlement], ["INVALID", "VERIFIED", "INVALID"]);
});

test("UNVERIFIABLE: a payment the log itself says may have been made", async () => {
  const unknown = { at: OLD, session: SESSION, decision: { kind: "halt", paid_seq: null, tx_hash: null, rule: "payment_outcome_unknown", reason: "may have been made", delivery: null } };
  for (const log of [chain([refused, unknown]), chain([bought(), unknown])]) {
    const proof = await unverifiable(log, { attestation: await sign(log) }, /may have been made/);
    assert.deepEqual([proof.decision, proof.settlement], ["VERIFIED", "UNVERIFIABLE"]);
  }
});

test("UNVERIFIABLE: a log that records no purchase and no refusal has nothing to vouch for", async () => {
  const log = chain([{ at: OLD, decision: { kind: "note", message: "hello" } }]);
  await unverifiable(log, { attestation: await sign(log) }, /no purchase and no refusal/);
});

test("UNVERIFIABLE: a log in another format, even when its payments are real", async () => {
  const lines = (await recorded("public/examples/foreign-log.jsonl")) as unknown as Array<{ settlement?: { tx?: string } }>;
  for (const line of lines) if (line.settlement?.tx) ledger.set(line.settlement.tx, { transfers: [{}] });
  const proof = await unverifiable(lines, {}, /format/);
  assert.equal(proof.checks.payments.status, "VERIFIED");
});

test("UNVERIFIABLE: a log too long to check in full, without reading the chain at all", async () => {
  const many = chain(Array.from({ length: 60 }, () => bought()));
  await unverifiable(many, { attestation: await sign(many) }, /60 payments/);
  assert.equal(reads, 0);
  await unverifiable(Array.from({ length: 5000 }, () => ({})), {}, /5000 records/);
});

test("malformed input is refused with a reason, not answered", async () => {
  for (const body of ["", "\n\n", "not json", "[]", "null", "7", '"x"', "{}\nnull", "\u0000\u0001"]) {
    await assert.rejects(verifyLogBody(body, { payer: PAYER }), Error, JSON.stringify(body));
  }
});

// ------------------------------------------------------- the key itself --

test("verifyAttestation: a key that names nobody binds nobody, and an inactive key does not count", async () => {
  const log = chain([bought()]);
  const good = (await sign(log)) as never;
  assert.equal((await attest.verifyAttestation(good, [keyFor()])).ok, true);
  assert.equal((await attest.verifyAttestation(good, [keyFor(agent, { address: "" })])).ok, false);
  assert.equal((await attest.verifyAttestation(good, [keyFor(agent, { active: false })])).ok, false);
  // The address and the public key of one entry have to be the same signer.
  const { published_key } = await receipts("docs/receipts.json");
  assert.equal((await attest.verifyAttestation(good, [keyFor(agent, { pub_key: published_key.pub_key })])).ok, false);
  assert.equal((await attest.verifyAttestation(good, [{ ...published_key, address: "" }])).ok, false);
});

// ------------------------------------------------------------- over HTTP --

test("HTTP: only VERIFIED is a 200, and an answer that could not be completed is never cached", async () => {
  process.env.PAY_TO ??= "0xCfca130E445A5178d621aAd38E51D049855911c2";
  const { createApp } = await import("../src/app.js");
  const { chainByName } = await import("../src/chains.js");
  const { resetRateLimits } = await import("../src/rate-limit.js");
  resetRateLimits();
  let status = "";
  const seen: unknown[][] = [];
  const app = createApp({
    chain: chainByName("base"),
    payTo: process.env.PAY_TO!,
    facilitatorUrl: "http://127.0.0.1:1",
    verifyLog: async (...args: unknown[]) => {
      seen.push(args);
      if (status === "throws") throw new Error("the log is not one JSON object per line");
      return { status, checks: {} };
    },
  } as never);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/verify?format=json&log=https://logs.example/a.jsonl`;
  try {
    for (const [value, code, cached] of [
      ["VERIFIED", 200, false], ["INVALID", 422, true], ["UNVERIFIABLE", 422, false], ["throws", 422, false],
    ] as const) {
      status = value;
      const response = await realFetch(`${base}&attestation=https://logs.example/a.json&payer=${PAYER}&did=${DID}`);
      const body = (await response.json()) as { status?: string };
      assert.equal(response.status, code, value);
      assert.equal(body.status, value === "throws" ? "UNVERIFIABLE" : value);
      assert.equal(/max-age/.test(response.headers.get("cache-control") ?? ""), cached, value);
    }
    assert.deepEqual(seen[0], [
      "https://logs.example/a.jsonl",
      { budgetUsd: undefined, attestationUrl: "https://logs.example/a.json", payer: PAYER, did: DID },
    ]);
    resetRateLimits();
    const bad = await realFetch(`${base}&payer=0x12`);
    assert.equal(bad.status, 400);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
