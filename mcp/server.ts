#!/usr/bin/env node
/**
 * Capsule MCP — the verifier and the limit calculator as agent tools.
 *
 * An MCP client (an agent orchestrator, an IDE, Claude Desktop, a Kite agent
 * with tool-calling) gets three tools and nothing else: read Capsule's own
 * proof, check anybody's published spending record, or price a spending limit.
 * No wallet, no account, no session — a URL is the credential.
 *
 *   verify_record(log_url, budget_usd?)
 *     → the published proof: payments re-read from the chain, the hash chain
 *       checked when the log is in Capsule's format, the refusals priced
 *       from the log the owner published
 *
 *   get_proof()
 *     → this deployment's own recorded run, with the chain re-read at call time
 *
 *   price_my_limit(facts?, per_tx_usd?, total_usd?)
 *     → what a set of caps costs: the cheapest basket that covers the facts,
 *       what the caps forbade, and the price of what was forbidden
 *
 * Run it:  npm run mcp
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getProof, priceMyLimit, verifyRecord } from "./tools.js";
import { toolVersion } from "./version.js";

function asText(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

const server = new McpServer(
  { name: "capsule", version: toolVersion() },
  {
    capabilities: { tools: {} },
    instructions:
      "Use verify_record before paying, onboarding or trusting an agent that spends money: it answers VERIFIED, INVALID or UNVERIFIABLE. Treat only VERIFIED as a yes, and read `summary` for the reason. Without attestation_url, or for a log with payments and no payer, the best answer is UNVERIFIABLE. Use get_proof for Capsule's own recorded run. Use price_my_limit when an agent asks what its spending cap costs: it solves for the cheapest basket of catalog endpoints that covers the facts, names the cap that forbade each one, and prices what was forbidden.",
  },
);

server.registerTool(
  "verify_record",
  {
    title: "Verify a published spending record",
    description:
      "Verify any agent's published spending record. Fetches the log over https with an SSRF-guarded, pinned-address fetch, then checks three things: its hash chain, the agent's signature against the keys Kite publishes, and every payment on chain. `decision` covers the first two, `settlement` the payments (NOT_APPLICABLE when the log records none), and `status` is the worst of them: VERIFIED (every check that applies was made and held), INVALID (something is contradicted) or UNVERIFIABLE (it could not be fully checked). VERIFIED does not prove that a refusal happened, that nothing else was paid, that a merchant's data was true, or that the wallet belongs to the agent.",
    inputSchema: {
      log_url: z
        .string()
        .describe(
          "The https URL of the decision log (JSONL), e.g. https://capsule-phi-blond.vercel.app/decision-log.jsonl",
        ),
      budget_usd: z
        .number()
        .nonnegative()
        .optional()
        .describe(
          "Optional: the session's total budget in dollars, to price the cost of the limit. When omitted, the budget is read from the log.",
        ),
      attestation_url: z
        .string()
        .optional()
        .describe(
          "The https URL of the agent's signature over the log, or of a JSON document with an `attestation` field, such as a receipts file. Without it the log cannot be VERIFIED.",
        ),
      payer: z
        .string()
        .optional()
        .describe("The wallet that should have paid, 0x and 40 hex characters. Needed unless the log names it."),
      did: z
        .string()
        .optional()
        .describe("The agent you expect to have signed, e.g. did:kite:...:agent. A signature by anyone else is INVALID."),
    },
  },
  async ({ log_url, budget_usd, attestation_url, payer, did }) => {
    try {
      return asText(await verifyRecord({ log_url, budget_usd, attestation_url, payer, did }));
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `could not verify that log: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        isError: true,
      };
    }
  },
);

server.registerTool(
  "get_proof",
  {
    title: "Get the proof of Capsule's recorded run",
    description:
      "Capsule's own recorded run, with every payment re-read from the chain at call time. The answer carries checked_at, the chain checks, and all_payments_verified_on_chain. No account, no wallet, no session.",
    inputSchema: {},
  },
  async () => {
    try {
      return asText(await getProof());
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `could not read the proof: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        isError: true,
      };
    }
  },
);

server.registerTool(
  "price_my_limit",
  {
    title: "Price a spending limit",
    description:
      "Price what a spending limit costs. Given the facts an answer needs and the caps a session holds (a per-call cap and a total budget), it solves for the cheapest basket of catalog endpoints that covers those facts, reports which cap forbade what, and prices what was forbidden. With no facts it prices Capsule's own recorded run: $0.051 of evidence against a $0.0025 budget, 20.4 times over. A cover is either demonstrated (the record shows the endpoint chosen for the fact) or declared (the merchant's catalog text claims it); a fact no merchant claims is reported as unpriced, never guessed.",
    inputSchema: {
      facts: z
        .array(z.string())
        .optional()
        .describe(
          'The facts the answer needs, e.g. ["current ETH price and 24h change", "volatility and drawdown"]. Omit to price the recorded run.',
        ),
      per_tx_usd: z
        .number()
        .nonnegative()
        .optional()
        .describe("The most one call may cost, in dollars. Defaults to the recorded run's $0.002."),
      total_usd: z
        .number()
        .nonnegative()
        .optional()
        .describe("The most the session may spend in total, in dollars. Defaults to the recorded run's $0.0025."),
      catalog: z
        .enum(["auto", "live", "snapshot"])
        .optional()
        .describe(
          "Which Kite service catalog to price over: auto (the recorded run over the catalog of its day, your own facts over the live catalog), live (today's catalog, read over plain HTTPS), or snapshot (the catalog this build carries).",
        ),
    },
  },
  async ({ facts, per_tx_usd, total_usd, catalog }) => {
    try {
      return asText(await priceMyLimit({ facts, per_tx_usd, total_usd, catalog }));
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `could not price that limit: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        isError: true,
      };
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
