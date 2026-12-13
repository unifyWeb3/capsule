import { test } from "node:test";
import assert from "node:assert/strict";
import { GraphClient } from "../src/graphs.js";
import { parsePaymentRequired } from "../src/offer.js";
import type { IntentFact, OfferTerms } from "../src/lifecycle.js";
import { BASE, PAY_TO, paymentRequired } from "./lifecycle-fixtures.js";

const URL = "https://capsule-phi-blond.vercel.app/v1/snapshot?topic=ETH";

const FACT: IntentFact = {
  id: "f1",
  fact: "ETH spot price",
  acceptable_evidence: ["current price in USD", "as-of timestamp"],
  risk: "low",
  query_hint: "ETH",
};

const OFFER_OUTPUT = {
  verdict: "allow",
  rule: "offer_covers_fact",
  covered: ["current price in USD", "as-of timestamp"],
  missing: [],
  confidence: 0.93,
  reason: "the snapshot promises the current price and the as-of time",
};

function terms(): OfferTerms {
  const parsed = parsePaymentRequired(paymentRequired({ url: URL }), {
    probedUrl: URL,
    headerHash: `0x${"c".repeat(64)}`,
    chain: BASE,
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.terms;
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("graphs: the offer stage calls the graph id and never sends the money fields", async () => {
  const previous = process.env.SERV_GRAPH_OFFER;
  process.env.SERV_GRAPH_OFFER = "gr_offer_test";
  const seen: Array<{ url: string; body: string }> = [];
  const calls: Array<{ purpose: string }> = [];
  try {
    const client = new GraphClient({
      apiKey: "test-key",
      baseUrl: "https://graph.test/v1",
      calls: calls as never,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(url), body: String(init?.body ?? "") });
        return jsonResponse(
          {
            output_text: JSON.stringify(OFFER_OUTPUT),
            usage: { input_tokens: 10, output_tokens: 5 },
          },
          200,
          { "x-openserv-request-id": "req_123" },
        );
      }) as typeof fetch,
    });

    const result = await client.offer({ fact: FACT, offer: terms() });
    assert.equal(result.ok, true);
    assert.equal(result.value?.verdict, "allow");
    assert.equal(result.trace.graph_id, "gr_offer_test");
    assert.equal(result.trace.request_id, "req_123");
    assert.equal(result.trace.fallback, false);
    assert.equal(result.trace.model, "gr_offer_test");

    assert.equal(seen.length, 1);
    assert.match(seen[0]!.url, /\/responses$/);
    const body = JSON.parse(seen[0]!.body) as {
      model: string;
      instructions: string;
      max_output_tokens: number;
    };
    assert.equal(body.model, "gr_offer_test");
    assert.equal(
      body.max_output_tokens,
      3000,
      "the graph call reserves a bounded output, not the model's whole maximum",
    );
    const input = JSON.parse(body.instructions) as Record<string, unknown>;
    const offer = input.offer as Record<string, unknown>;
    assert.equal(offer.description, "Current price, 24h change and 24h volume for one topic.");
    assert.equal(offer.amount, undefined);
    assert.equal(offer.pay_to, undefined);
    assert.ok(!body.instructions.includes("20000"), "the amount never reaches the offer shard");
    assert.ok(!body.instructions.includes(PAY_TO), "the payTo never reaches the offer shard");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.purpose, "graph:offer");
  } finally {
    if (previous === undefined) delete process.env.SERV_GRAPH_OFFER;
    else process.env.SERV_GRAPH_OFFER = previous;
  }
});

test("graphs: a missing or failed graph falls back to direct SERV with the same contract", async () => {
  const previous = process.env.SERV_GRAPH_OFFER;
  process.env.SERV_GRAPH_OFFER = "gr_offer_gone";
  const urls: string[] = [];
  const calls: Array<{ purpose: string; error: string | null }> = [];
  try {
    const client = new GraphClient({
      apiKey: "test-key",
      baseUrl: "https://graph.test/v1",
      calls: calls as never,
      fetchImpl: (async (url: string | URL | Request) => {
        urls.push(String(url));
        if (String(url).endsWith("/responses")) {
          return new Response("graph not found", { status: 404 });
        }
        return jsonResponse({
          choices: [{ message: { content: JSON.stringify(OFFER_OUTPUT) } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      }) as typeof fetch,
    });

    const result = await client.offer({ fact: FACT, offer: terms() });
    assert.equal(result.ok, true);
    assert.equal(result.value?.verdict, "allow");
    assert.equal(result.trace.fallback, true);
    assert.equal(result.trace.graph_id, "gr_offer_gone");
    assert.match(result.trace.error ?? "", /404/);
    assert.deepEqual(urls.map((url) => url.replace("https://graph.test/v1", "")), [
      "/responses",
      "/chat/completions",
    ]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.purpose, "graph:offer");
    assert.equal(calls[1]!.purpose, "fallback:offer");
  } finally {
    if (previous === undefined) delete process.env.SERV_GRAPH_OFFER;
    else process.env.SERV_GRAPH_OFFER = previous;
  }
});

test("graphs: a 402 from the graph falls back to direct SERV instead of failing the stage", async () => {
  const previous = process.env.SERV_GRAPH_OFFER;
  process.env.SERV_GRAPH_OFFER = "gr_offer_unfunded";
  const urls: string[] = [];
  const calls: Array<{ purpose: string; error: string | null }> = [];
  try {
    const client = new GraphClient({
      apiKey: "test-key",
      baseUrl: "https://graph.test/v1",
      calls: calls as never,
      fetchImpl: (async (url: string | URL | Request) => {
        urls.push(String(url));
        if (String(url).endsWith("/responses")) {
          return new Response(
            JSON.stringify({ error: "graph reservation exceeds balance" }),
            { status: 402, headers: { "content-type": "application/json" } },
          );
        }
        return jsonResponse({
          choices: [{ message: { content: JSON.stringify(OFFER_OUTPUT) } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      }) as typeof fetch,
    });

    const result = await client.offer({ fact: FACT, offer: terms() });
    assert.equal(result.ok, true);
    assert.equal(result.value?.verdict, "allow");
    assert.equal(result.trace.fallback, true);
    assert.equal(result.trace.graph_id, "gr_offer_unfunded");
    assert.match(result.trace.error ?? "", /402/);
    assert.deepEqual(urls.map((url) => url.replace("https://graph.test/v1", "")), [
      "/responses",
      "/chat/completions",
    ]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.purpose, "graph:offer");
    assert.match(calls[0]!.error ?? "", /402/);
    assert.equal(calls[1]!.purpose, "fallback:offer");
  } finally {
    if (previous === undefined) delete process.env.SERV_GRAPH_OFFER;
    else process.env.SERV_GRAPH_OFFER = previous;
  }
});

test("graphs: invalid output fails closed, never a silent allow", async () => {
  const previous = process.env.SERV_GRAPH_OFFER;
  process.env.SERV_GRAPH_OFFER = "gr_offer_bad";
  try {
    const client = new GraphClient({
      apiKey: "test-key",
      baseUrl: "https://graph.test/v1",
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).endsWith("/responses")) {
          return jsonResponse({ output_text: "this is not json" });
        }
        return jsonResponse({
          choices: [{ message: { content: "this is still not json" } }],
        });
      }) as typeof fetch,
    });
    const result = await client.offer({ fact: FACT, offer: terms() });
    assert.equal(result.ok, false);
    assert.equal(result.value, null);
    assert.ok(result.trace.error);
  } finally {
    if (previous === undefined) delete process.env.SERV_GRAPH_OFFER;
    else process.env.SERV_GRAPH_OFFER = previous;
  }
});

test("graphs: with no id configured the trace says fallback, not a pretend graph call", async () => {
  const previous = process.env.SERV_GRAPH_OFFER;
  delete process.env.SERV_GRAPH_OFFER;
  const urls: string[] = [];
  try {
    const client = new GraphClient({
      apiKey: "test-key",
      baseUrl: "https://graph.test/v1",
      fetchImpl: (async (url: string | URL | Request) => {
        urls.push(String(url));
        return jsonResponse({
          choices: [{ message: { content: JSON.stringify(OFFER_OUTPUT) } }],
        });
      }) as typeof fetch,
    });
    const result = await client.offer({ fact: FACT, offer: terms() });
    assert.equal(result.ok, true);
    assert.equal(result.trace.fallback, true);
    assert.equal(result.trace.graph_id, null);
    assert.deepEqual(urls.map((url) => url.replace("https://graph.test/v1", "")), [
      "/chat/completions",
    ]);
  } finally {
    if (previous === undefined) delete process.env.SERV_GRAPH_OFFER;
    else process.env.SERV_GRAPH_OFFER = previous;
  }
});

test("graphs: the delivery stage sends the body as a string, matching the live graph's input schema", async () => {
  const previous = process.env.SERV_GRAPH_DELIVERY;
  process.env.SERV_GRAPH_DELIVERY = "gr_delivery_test";
  const seen: string[] = [];
  try {
    const client = new GraphClient({
      apiKey: "test-key",
      baseUrl: "https://graph.test/v1",
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        seen.push(String(init?.body ?? ""));
        return jsonResponse({
          output_text: JSON.stringify({
            verdict: "delivered",
            covered: ["current price in USD"],
            missing: [],
            reason: "the body carries the price",
          }),
        });
      }) as typeof fetch,
    });
    const result = await client.delivery({
      fact: FACT,
      offer: terms(),
      delivery: {
        http_status: 200,
        content_type: "application/json",
        body: { spot_usd: 3200, as_of: "2026-12-13T00:00:00Z" },
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.trace.fallback, false);
    const input = JSON.parse(
      (JSON.parse(seen[0]!) as { instructions: string }).instructions,
    ) as {
      fact: Record<string, unknown>;
      offer: Record<string, unknown>;
      delivery: Record<string, unknown>;
    };
    // The schema published by the live graph: additionalProperties false.
    assert.deepEqual(Object.keys(input.fact).sort(), ["acceptable_evidence", "fact", "id"]);
    assert.deepEqual(Object.keys(input.offer), ["description"]);
    assert.deepEqual(Object.keys(input.delivery).sort(), ["body", "content_type", "http_status"]);
    assert.equal(typeof input.delivery.body, "string");
    assert.deepEqual(JSON.parse(input.delivery.body as string), {
      spot_usd: 3200,
      as_of: "2026-12-13T00:00:00Z",
    });
  } finally {
    if (previous === undefined) delete process.env.SERV_GRAPH_DELIVERY;
    else process.env.SERV_GRAPH_DELIVERY = previous;
  }
});

test("graphs: the offer shard is shown the URL the buyer called, so a path-level resource does not hide the subject", async () => {
  const previous = process.env.SERV_GRAPH_OFFER;
  process.env.SERV_GRAPH_OFFER = "gr_offer_test";
  const called = "https://agent402.tools/api/crypto-price?coins=ETH&currency=usd";
  const seen: string[] = [];
  try {
    const parsed = parsePaymentRequired(
      // The merchant states its resource without the query, as live catalog merchants do.
      paymentRequired({ url: "https://agent402.tools/api/crypto-price" }),
      { probedUrl: called, headerHash: `0x${"c".repeat(64)}`, chain: BASE },
    );
    if (!parsed.ok) throw new Error(parsed.reason);
    assert.equal(parsed.terms.resource_url, "https://agent402.tools/api/crypto-price");

    const client = new GraphClient({
      apiKey: "test-key",
      baseUrl: "https://graph.test/v1",
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        seen.push(String(init?.body ?? ""));
        return jsonResponse({ output_text: JSON.stringify(OFFER_OUTPUT) });
      }) as typeof fetch,
    });
    const result = await client.offer({ fact: FACT, offer: parsed.terms });
    assert.equal(result.ok, true);
    const input = JSON.parse((JSON.parse(seen[0]!) as { instructions: string }).instructions) as {
      offer: { resource_url: string };
    };
    assert.equal(input.offer.resource_url, called);
    assert.ok(input.offer.resource_url.includes("coins=ETH"));
    // The money and the limits still never reach the graph.
    assert.ok(!seen[0]!.includes(PAY_TO));
    assert.ok(!seen[0]!.includes("20000"));
  } finally {
    if (previous === undefined) delete process.env.SERV_GRAPH_OFFER;
    else process.env.SERV_GRAPH_OFFER = previous;
  }
});
