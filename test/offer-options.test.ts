/**
 * Which 402 answers Capsule may approve, when the Passport is the one that picks.
 *
 * `kpass` 6.13.16 sends Kite's backend a URL, a method and a session. It sends
 * no amount, payee, asset, network or option, so the backend reads the 402 again
 * and chooses. Kite documents seven networks, two protocols (x402 and MPP) and
 * bridging between networks. The only offer Capsule can approve is therefore one
 * where every choice is the same payment.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { probeOffer } from "../src/offer.js";
import { BASE, PAY_TO, paymentRequired } from "./lifecycle-fixtures.js";
import { OTHER_TOKEN, STRANGER, TX, fakeChain, purchaseOf, runAgent, stubCli } from "./payment-fixtures.js";

type Row = Record<string, unknown>;
interface Answer {
  accepts?: unknown[];
  headers?: Record<string, string | string[]>;
  body?: string;
}

const row = (patch: Row = {}): Row => ({
  ...((paymentRequired({ url: "" }).accepts as Row[])[0] as Row),
  ...patch,
});

async function shop(answer: (request: IncomingMessage) => Answer) {
  const server = createServer((request, response) => {
    const url = `http://${request.headers.host}${request.url ?? "/"}`;
    const { accepts = [row()], headers = {}, body = "" } = answer(request);
    response.writeHead(402, {
      "payment-required": Buffer.from(JSON.stringify({ ...paymentRequired({ url }), accepts })).toString("base64"),
      ...headers,
    });
    response.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  server.unref();
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/snapshot?topic=ETH`,
    close: () => void (server.close(), server.closeAllConnections()),
  };
}

async function read(answer: Answer) {
  const at = await shop(() => answer);
  try {
    return await probeOffer(at.url, {
      chain: BASE, maxAmountPerTx: "0.05", maxTotalAmount: "0.10", spentTotal: "0", pinnedPayTo: null, pinnedHost: null,
    });
  } finally {
    at.close();
  }
}

const accepted = async (answer: Answer) => {
  const result = await read(answer);
  assert.equal(result.ok, true, result.reason);
};
const refused = async (answer: Answer, pattern: RegExp) => {
  const result = await read(answer);
  assert.equal(result.ok, false, "it was accepted");
  assert.equal(result.rule, "offer_ambiguous", result.reason);
  assert.match(result.reason, pattern);
  assert.equal(result.terms, null, "a refused offer hands no terms to anyone");
};

// ------------------------------------------------------------- same terms --

test("several options with the same terms are one payment", async () => {
  const reordered = Object.fromEntries(Object.entries(row()).reverse());
  await accepted({ accepts: [row(), row(), reordered] });
  await accepted({ accepts: [row(), row({ payTo: PAY_TO.toLowerCase(), asset: BASE.assetAddress.toLowerCase() })] });
});

// ------------------------------------------------------- different options --

const DIFFERENT: Record<string, Row> = {
  "a higher price": { amount: "50000000" },
  "a lower price": { amount: "1" },
  "another payee": { payTo: STRANGER },
  "another network": { network: "eip155:137" },
  "a network Kite does not list": { network: "stellar:pubnet" },
  "another asset": { asset: OTHER_TOKEN },
  "another network, asset and payee": { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "J7aN3PLJnTCF5qpEnvJHJsnCjcGuqC2rYtEM8Gv3xwg" },
  "another scheme": { scheme: "batch-settlement" },
  "a scheme nobody has heard of": { scheme: "tomorrow" },
  "an authorisation that lasts a week": { maxTimeoutSeconds: 604900 },
  "another signing contract": { extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: STRANGER } },
  "an unexplained extra term": { extra: { name: BASE.eip712Name, version: BASE.eip712Version, deposit: "10000" } },
};
for (const [name, patch] of Object.entries(DIFFERENT)) {
  test(`one option with ${name} refuses the offer, wherever it stands in the list`, async () => {
    await refused({ accepts: [row(), row(patch)] }, /option/);
    await refused({ accepts: [row(patch), row()] }, /option/);
  });
}

test("an option that is not an object cannot be compared, so it refuses the offer", async () => {
  for (const odd of ["exact", null, 7, ["exact"]]) await refused({ accepts: [row(), odd] }, /option/);
});

// ------------------------------------------------------- the other channels --

const PROTOCOLS: Record<string, string | string[]> = {
  "MPP, which the Passport can pay": 'Payment id="a", realm="shop", method="tempo", intent="charge", request="e30"',
  "MPP after another challenge": ['Bearer realm="shop"', 'Payment id="a", method="evm", intent="charge", request="e30"'],
  "Lightning": 'L402 macaroon="a", invoice="lnbc1"',
  "a protocol nobody has heard of": "Tomorrow terms=hidden",
};
for (const [name, header] of Object.entries(PROTOCOLS)) {
  test(`a second way to pay in WWW-Authenticate refuses the offer: ${name}`, async () => {
    await refused({ headers: { "www-authenticate": header } }, /WWW-Authenticate/);
  });
}

test("a body that quotes other terms than the header refuses the offer", async () => {
  await accepted({ body: JSON.stringify({ x402Version: 2, accepts: [row()] }) });
  await accepted({ body: JSON.stringify({ error: "payment required" }) });
  await accepted({ body: "<html>pay here</html>" });
  await refused({ body: JSON.stringify({ x402Version: 2, accepts: [row({ amount: "50000000" })] }) }, /body/);
  await refused({ body: JSON.stringify({ x402Version: 2, accepts: [row(), row({ payTo: STRANGER })] }) }, /body/);
});

test("a body in x402 v1 says the same thing in other words", async () => {
  const { amount, ...rest } = row();
  const v1 = (patch: Row = {}) => JSON.stringify({ x402Version: 1, accepts: [{ ...rest, network: "base", maxAmountRequired: amount, resource: "x", ...patch }] });
  await accepted({ body: v1() });
  await refused({ body: v1({ maxAmountRequired: "50000000" }) }, /body/);
  await refused({ body: v1({ network: "polygon" }) }, /body/);
});

test("a body too large to read is not assumed to agree", async () => {
  const result = await read({ body: " ".repeat(300 * 1024) });
  assert.equal(result.ok, false);
  assert.match(result.reason, /too large/);
});

// ---------------------------------------------- answers that differ by caller --

for (const vary of ["User-Agent", "Accept-Encoding, X-Agent402-Network", "Authorization", "*", "Accept"]) {
  test(`a merchant that says its answer depends on the caller is refused: Vary: ${vary}`, async () => {
    await refused({ headers: { vary } }, /Vary/);
  });
}

test("a Vary header that says nothing about the caller is fine", async () => {
  await accepted({ headers: { vary: "Accept-Encoding, Origin, X-PAYMENT, PAYMENT-SIGNATURE, RSC, Next-Router-State-Tree" } });
});

test("a merchant that quietly quotes the Passport something else is caught only after it is paid", async () => {
  const cli = await stubCli();
  // Capsule is shown $0.02 to the usual payee. The Passport was shown, and paid, something else.
  const at = await shop((request) =>
    /Capsule/.test(String(request.headers["user-agent"])) ? {} : { accepts: [row({ amount: "40000", payTo: STRANGER })] },
  );
  const chain = fakeChain({ transfers: [{ amount: "40000", to: STRANGER }] });
  const { run, records } = await runAgent({ cli, url: at.url, chain });
  const purchase = purchaseOf(records);
  assert.equal(purchase?.tx_hash, TX);
  assert.equal(purchase?.settlement?.status, "mismatched");
  assert.equal(purchase?.halted, true);
  assert.deepEqual(run.coveredFacts, []);
  // It is not prevented the first time. It is prevented the second time.
  await runAgent({ cli, url: at.url, chain });
  at.close();
  assert.equal((await cli.payments()).length, 1);
});

// ---------------------------------------------------------- the real answer --

test("the real December merchant offers fourteen ways to pay, so it is refused, and nothing is paid", async () => {
  const real = JSON.parse(readFileSync(new URL("./fixtures/agent402-offer-2026-12-26.json", import.meta.url), "utf8")) as { accepts: Row[] };
  assert.equal(real.accepts.length, 14);
  await refused({ accepts: real.accepts }, /option/);
  // Its three Base USDC options agree on price and payee, and still are not one payment.
  const onBase = real.accepts.filter((option) => option.network === BASE.network);
  assert.equal(new Set(onBase.map((option) => `${String(option.amount)} ${String(option.payTo)}`)).size, 1);
  await refused({ accepts: onBase }, /option/);

  const cli = await stubCli();
  const at = await shop(() => ({ accepts: real.accepts }));
  await runAgent({ cli, url: at.url });
  at.close();
  assert.deepEqual(await cli.payments(), []);
});
