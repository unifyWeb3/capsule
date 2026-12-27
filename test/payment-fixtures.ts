/**
 * A payment that never happens.
 *
 * The real `Kpass` class runs here against a stub `kpass` program, so the
 * boundary under test is the one that would move money: the arguments the CLI
 * is given, how often it is asked to pay, and how its answers are read. The
 * merchant is a loopback server and the chain is a plain object. Nothing leaves
 * the machine.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent, type AgentOptions, type AgentRun } from "../src/agent.js";
import { DecisionLog, type LogRecord } from "../src/log.js";
import { Kpass } from "../src/kpass.js";
import type { GraphRunner } from "../src/lifecycle.js";
import { BASE, PAY_TO, fakeGraphs, fakeServ, paymentRequired } from "./lifecycle-fixtures.js";

export const PAYER = "0x1724508463D67b77882375931A46A351C0B69905";
export const STRANGER = "0x0e84ddedaaE6a779C462c22a59F301EC31B6b808";
export const OTHER_TOKEN = `0x${"11".repeat(20)}`;
export const TX = `0x${"d".repeat(64)}`;
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export const GOOD_BODY = { topic: "ETH", spot_usd: 3100, as_of: "2026-12-12T18:00:00.000Z" };

export interface Transfer {
  asset?: string;
  from?: string;
  to?: string;
  amount?: string;
}

export function transferLog(t: Transfer = {}) {
  const word = (address: string) => `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
  return {
    address: t.asset ?? BASE.assetAddress,
    topics: [TRANSFER, word(t.from ?? PAYER), word(t.to ?? PAY_TO)],
    data: `0x${BigInt(t.amount ?? "20000").toString(16).padStart(64, "0")}`,
  };
}

/** A chain that answers from memory. `null` is a transaction nobody has mined. */
export function fakeChain(input: {
  transfers?: Transfer[];
  status?: string;
  chainId?: number;
  missing?: boolean;
  down?: boolean;
} = {}) {
  return {
    async chainId(): Promise<number> {
      if (input.down) throw new Error("connect ECONNREFUSED");
      return input.chainId ?? BASE.chainId;
    },
    async receipt() {
      if (input.down) throw new Error("connect ECONNREFUSED");
      if (input.missing) return null;
      return {
        blockNumber: "0x42f7e0c",
        status: input.status ?? "0x1",
        logs: (input.transfers ?? [{}]).map(transferLog),
      };
    },
  };
}

export interface Merchant {
  url: string;
  requests: string[];
  close: () => Promise<void>;
}

/** Each request gets the next document; the last one repeats. */
export async function merchant(
  documents: Array<(url: string) => Record<string, unknown>> = [(url) => paymentRequired({ url })],
): Promise<Merchant> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = `http://${request.headers.host}${request.url ?? "/"}`;
    const make = documents[Math.min(requests.length, documents.length - 1)]!;
    requests.push(request.method ?? "GET");
    response.writeHead(402, {
      "payment-required": Buffer.from(JSON.stringify(make(url))).toString("base64"),
    });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref(); // a failed test must not keep the suite alive
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/snapshot?topic=ETH`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export const SESSION = {
  id: "sess_dedicated",
  type: "dedicated",
  status: "active",
  expires_at: "2099-01-01T00:00:00Z",
  delegation: { payment_policy: { max_amount_per_tx: "0.05", max_total_amount: "0.10" } },
  usage: { spent_total: "0" },
};

export function session(policy: Record<string, unknown>, patch: Record<string, unknown> = {}) {
  return { ...SESSION, delegation: { payment_policy: policy }, ...patch };
}

/** The account allowance, the way Kite lists it: $0.60 in one payment. */
export const ALLOWANCE = {
  ...SESSION,
  id: "sess_allowance",
  type: "allowance_binding",
  delegation: { payment_policy: { max_amount_per_tx: "0.6", max_total_amount: "0.6" } },
  usage: { spent_total: "0.3", period: { limit: "0.6", spent: "0.02" } },
};

export interface CliReply {
  body?: unknown;
  exit?: number;
  hang?: boolean;
}

/** What `kpass session execute` prints when a payment settled. */
export function settledReply(body: unknown = GOOD_BODY, patch: Record<string, unknown> = {}): CliReply {
  return {
    body: {
      status: "success",
      session_id: SESSION.id,
      session_status: "active",
      delegation: SESSION.delegation,
      usage: { spent_total: "0.02" },
      payment_requirement: { asset: "USDC", amount: "0.02" },
      x402: { status_code: 200, parsed_response_body: body, wallet_address: PAYER, chain_id: 8453 },
      payment: { payment_response: { reference: TX } },
      ...patch,
    },
  };
}

export interface Cli {
  dir: string;
  paymentDir: string;
  /** Runs a shell line at the start of every later command that matches, e.g. "wallet address". */
  onCommand: (command: string, shell: string) => Promise<void>;
  /** The argument lines of every `session execute` the CLI was asked to run. */
  payments: () => Promise<string[]>;
  reply: (reply: CliReply) => Promise<void>;
  sessions: (sessions: unknown[]) => Promise<void>;
}

export async function stubCli(input: { reply?: CliReply; sessions?: unknown[] } = {}): Promise<Cli> {
  const dir = await mkdtemp(path.join(tmpdir(), "stub-kpass-"));
  const paymentDir = path.join(dir, "payments");
  const write = (name: string, value: unknown) => writeFile(path.join(dir, name), JSON.stringify(value));
  await write("wallet.json", { wallets: [{ chain: "base", address: PAYER }] });
  await write("activity.json", { events: [] });
  await writeFile(
    path.join(dir, "kpass"),
    [
      "#!/bin/sh",
      `D="${dir}"`,
      'echo "$@" >> "$D/args.log"',
      'if [ -f "$D/hook $1 $2" ]; then . "$D/hook $1 $2"; fi',
      'case "$1 $2" in',
      '  "session list") cat "$D/list.json" ;;',
      '  "wallet address") cat "$D/wallet.json" ;;',
      '  "session execute") if [ -f "$D/hang" ]; then exec sleep 5; fi; cat "$D/execute.json"; exit "$(cat "$D/exit")" ;;',
      '  *) cat "$D/activity.json" ;;',
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(path.join(dir, "kpass"), 0o755);
  process.env.PATH = `${dir}:${(process.env.PATH ?? "").split(":").filter((entry) => !entry.includes("stub-kpass-")).join(":")}`;
  const cli: Cli = {
    dir,
    paymentDir,
    onCommand: (command, shell) => writeFile(path.join(dir, `hook ${command}`), `${shell}\n`),
    payments: async () => {
      const file = path.join(dir, "args.log");
      if (!existsSync(file)) return [];
      return (await readFile(file, "utf8")).split("\n").filter((line) => line.startsWith("session execute"));
    },
    reply: async (reply) => {
      await write("execute.json", reply.body ?? {});
      await writeFile(path.join(dir, "exit"), String(reply.exit ?? 0));
      if (reply.hang) await writeFile(path.join(dir, "hang"), "");
      else await rm(path.join(dir, "hang"), { force: true });
    },
    sessions: (sessions) => write("list.json", { sessions }),
  };
  await cli.reply(input.reply ?? settledReply());
  await cli.sessions(input.sessions ?? [SESSION]);
  return cli;
}

export interface RunInput {
  cli: Cli;
  url: string;
  chain?: ReturnType<typeof fakeChain>;
  graphs?: Partial<GraphRunner>;
  noGraphs?: boolean;
  sessionId?: string;
  timeoutMs?: number;
  /** Leave the merchant to the model instead of pinning it. */
  menu?: unknown[];
  maxSteps?: number;
  facts?: string[];
  method?: string;
  allowAllowance?: boolean;
  allowancePerTxCap?: string;
}

export async function runAgent(input: RunInput): Promise<{ run: AgentRun; records: LogRecord[]; log: DecisionLog }> {
  const log = new DecisionLog({
    path: path.join(await mkdtemp(path.join(tmpdir(), "approval-log-")), "log.jsonl"),
  });
  const kpass = new Kpass({
    sessionId: input.sessionId ?? null,
    timeoutMs: input.timeoutMs ?? 20_000,
    paymentDir: input.cli.paymentDir,
    allowAllowance: input.allowAllowance,
    allowancePerTxCap: input.allowancePerTxCap,
  });
  const options: AgentOptions = {
    task: "What is ETH trading at right now?",
    requiredFacts: input.facts ?? ["ETH spot price"],
    budgetUsd: 0.1,
    maxSteps: input.maxSteps ?? 4,
    log,
    graphs: input.noGraphs ? null : fakeGraphs(input.graphs ?? {}),
    settlementReader: input.chain ?? fakeChain(),
    settlementWait: { attempts: 1, delayMs: 0 },
    pinnedCandidate: input.menu
      ? null
      : { id: "pinned", service: "Scout", method: input.method ?? "GET", path: "/v1/snapshot", url: input.url, price_usd: "0.02" },
  };
  const agent = new Agent(options, kpass, fakeServ());
  if (input.menu) (agent as unknown as { menu: unknown }).menu = { endpoints: input.menu };
  const run = await agent.run();
  return { run, records: await log.read(), log };
}

export function purchaseOf(records: LogRecord[]) {
  const found = records.find((record) => record.decision.kind === "purchase")?.decision;
  return found?.kind === "purchase" ? found : null;
}

export function menuEntry(id: string, url: string, price: string) {
  return { id, service: id, method: "GET", path: "/v1/snapshot", url, price_usd: price, summary: "spot", returns: [], tags: [], query_params: [] };
}

/** A reasoning layer that makes the choices it is told to, in order, then stops. */
export async function modelThatPicks(ids: string[]): Promise<{ close: () => void }> {
  const queue = [...ids];
  const server = createServer((request, response) => {
    request.resume();
    const id = queue.shift() ?? null;
    const content = JSON.stringify({ action: id ? "buy" : "answer", id, reason: "the model chose it" });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref(); // a failed test must not keep the suite alive
  process.env.SERV_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    close: () => {
      delete process.env.SERV_BASE_URL;
      server.close();
      server.closeAllConnections();
    },
  };
}
