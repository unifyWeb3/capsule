/**
 * Shared fixtures for the lifecycle tests.
 *
 * These are deliberately plain objects: the tests are about Capsule's rules,
 * not about the merchant or the Passport. A live run is the only place the
 * real chain is touched.
 */
import type { GraphRunner, GraphStage, GraphTrace, StageResult } from "../src/lifecycle.js";
import type { Kpass } from "../src/kpass.js";
import type { PaymentApproval } from "../src/approval.js";
import type { KpassResult } from "../src/kpass.js";
import type { ServClient } from "../src/serv.js";
import { chainByName } from "../src/chains.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const BASE = chainByName("base");
export const PAY_TO = "0xCfca130E445A5178d621aAd38E51D049855911c2";
const PAYER = "0x1724508463D67b77882375931A46A351C0B69905";

export function paymentRequired(input: {
  url: string;
  amount?: string;
  description?: string;
  payTo?: string;
  network?: string;
  asset?: string;
  timeout?: number;
  extra?: Record<string, unknown> | null;
}): Record<string, unknown> {
  return {
    x402Version: 2,
    resource: {
      url: input.url,
      description:
        input.description ??
        "Current price, 24h change and 24h volume for one topic.",
      mimeType: "application/json",
      serviceName: "Scout",
      tags: ["market-data", "agent-paid"],
    },
    accepts: [
      {
        scheme: "exact",
        network: input.network ?? BASE.network,
        amount: input.amount ?? "20000",
        asset: input.asset ?? BASE.assetAddress,
        payTo: input.payTo ?? PAY_TO,
        maxTimeoutSeconds: input.timeout ?? 60,
        extra:
          input.extra === undefined
            ? { name: BASE.eip712Name, version: BASE.eip712Version }
            : input.extra,
      },
    ],
  };
}

export function trace(stage: GraphStage, error: string | null = null): GraphTrace {
  return {
    stage,
    graph_id: `gr_${stage}`,
    request_id: `req_${stage}`,
    model: `gr_${stage}`,
    fallback: false,
    latency_ms: 1,
    error,
  };
}

export function stage<T>(stageName: GraphStage, value: T): StageResult<T> {
  return { ok: true, value, trace: trace(stageName), error: null };
}

export function fakeGraphs(overrides: Partial<GraphRunner> = {}): GraphRunner {
  return {
    intent: async () =>
      stage("intent", {
        facts: [
          {
            id: "f1",
            fact: "ETH spot price",
            acceptable_evidence: ["current price in USD", "as-of timestamp"],
            risk: "low",
            query_hint: "ETH",
          },
        ],
        posture: "cautious",
        notes: "",
      }),
    offer: async () =>
      stage("offer", {
        verdict: "allow",
        rule: "offer_covers_fact",
        covered: ["current price in USD", "as-of timestamp"],
        missing: [],
        confidence: 0.93,
        reason: "the snapshot promises the current price and the as-of time",
      }),
    delivery: async () =>
      stage("delivery", {
        verdict: "delivered",
        covered: ["current price in USD", "as-of timestamp"],
        missing: [],
        reason: "the body contains a usable price and timestamp",
      }),
    ...overrides,
  };
}

export interface FakeKpass {
  kpass: Kpass;
  calls: string[];
}

export function fakeKpass(
  payments: Array<{ url: string; txHash: string; amountRaw: string }>,
  results: KpassResult[],
): FakeKpass {
  const calls: string[] = [];
  const kpass = {
    currentSession: async () => ({
      session_id: "sess_test",
      kind: "session",
      max_amount_per_tx: "0.05",
      max_total_amount: "0.10",
      spent_total: "0",
      expires_at: "2099-01-01T00:00:00Z",
    }),
    pay: async (approval: PaymentApproval) => {
      calls.push(approval.terms.url);
      const next = results.shift();
      if (!next) throw new Error("the test ran out of Kpass results");
      return next;
    },
    // A real activity log has no payment from this run before the run pays, and
    // has it afterwards; a list that is there all along would look, to the
    // agent's before-and-after comparison, like payments from an earlier run.
    payments: async () => (calls.length ? payments : []),
    walletAddress: async () => PAYER,
    recordSettlement: () => {},
    alreadyCounted: () => false,
  } as unknown as Kpass;
  return { kpass, calls };
}

export function fakeServ(): ServClient {
  return {
    calls: [],
    answer: async () => ({ text: "The answer, grounded in the evidence above." }),
  } as unknown as ServClient;
}

export function paid(body: unknown, amount = "20000"): KpassResult {
  return {
    ok: true,
    session_id: "sess_test",
    session_status: "active",
    delegation: {
      payment_policy: { max_amount_per_tx: "0.05", max_total_amount: "0.10" },
    },
    usage: { spent_total: "0.02" },
    payment_requirement: { asset: BASE.assetAddress, amount },
    x402: { status_code: 200, parsed_response_body: body },
    raw: {
      payment: {
        payment_response: { reference: `0x${"d".repeat(64)}` },
      },
    },
  };
}

/** A chain on which the wallet paid the fixture's payee this much USDC. */
export function chainThatPaid(amount: string) {
  const word = (address: string) => `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
  return {
    chainId: async () => BASE.chainId,
    receipt: async () => ({
      blockNumber: "0x10",
      status: "0x1",
      logs: [
        {
          address: BASE.assetAddress,
          topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", word(PAYER), word(PAY_TO)],
          data: `0x${BigInt(amount).toString(16).padStart(64, "0")}`,
        },
      ],
    }),
  };
}

export interface OfferServer {
  url: string;
  server: Server;
  close: () => Promise<void>;
}

/** A free 402 challenge on loopback, with the exact header the merchant sends. */
export async function offerServer(input: {
  amount?: string;
  description?: string;
} = {}): Promise<OfferServer> {
  let url = "";
  const server = createServer((request, response) => {
    const host = request.headers.host ?? "127.0.0.1";
    const resource = `http://${host}${request.url ?? "/"}`;
    url = resource;
    const document = paymentRequired({
      url: resource,
      amount: input.amount,
      description: input.description,
    });
    response.writeHead(402, {
      "content-type": "application/json",
      "payment-required": Buffer.from(JSON.stringify(document)).toString("base64"),
    });
    response.end(JSON.stringify(document));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/v1/snapshot?topic=ETH`,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
