/**
 * The three Expansion Round scenarios, as executable evidence.
 *
 *   ALLOW  a real $0.02 offer passes the code gate and the offer graph, settles,
 *          and the delivery graph confirms the paid body.
 *   BLOCK  an affordable offer that cannot answer the fact is refused by the
 *          offer graph before any signature exists.
 *   HALT   a paid offer that returns no data is caught by the delivery graph,
 *          and the run stops spending.
 *
 * Nothing here is a mock. The offers are live 402 challenges, the payments are
 * real USDC through the Kite Passport, the graph calls are real, and the proof
 * re-reads Base. The only scripted part is the merchant's `/v1/partial` route,
 * which is labeled as a fault injection in its catalog entry and README.
 *
 * `check` runs the same probes and graph stages without paying, so the graph
 * contracts can be tested before the demo spends anything.
 */
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Agent, mergeIntentFacts, type AgentRun, type PinnedCandidate } from "../src/agent.js";
import { Kpass } from "../src/kpass.js";
import { ServClient, type ServCallRecord } from "../src/serv.js";
import { DecisionLog, type LogRecord } from "../src/log.js";
import { GraphClient } from "../src/graphs.js";
import { buildArtifact } from "../src/artifact.js";
import { buildProof } from "../src/build-proof.js";
import { chainByName, DEFAULT_CHAIN_ID, type SettlementChain } from "../src/chains.js";
import { REPO_ROOT } from "../src/paths.js";
import { CATALOG } from "../src/catalog.js";
import {
  evaluateOfferCode,
  probeOffer,
  type OfferExpectations,
  type ProbeResult,
} from "../src/offer.js";
import { toBaseUnits } from "../src/units.js";
import { fetchPublishedKeys, signLog } from "../src/attest.js";
import type {
  ChainCheck,
  Receipts,
} from "../src/proof.js";
import type {
  GraphStage,
  GraphTrace,
  IntentFact,
  OfferTerms,
  Posture,
} from "../src/lifecycle.js";
import type { Menu } from "../src/menu.js";

const EVIDENCE_ROOT = path.join(REPO_ROOT, "docs", "runs", "expansion");
const DEFAULT_SELLER = "https://capsule-phi-blond.vercel.app";
const DID = process.env.KPASS_AGENT_DID ?? "did:kite:ind-akoladefatoki108:capsule-agent";
const CHECK_FILE = path.join(EVIDENCE_ROOT, "check.json");
const EVIDENCE_FILES = [
  "decision-log.jsonl",
  "receipts.json",
  "proof.json",
  "manifest.json",
];

type ScenarioId = "allow" | "block" | "halt";

interface Scenario {
  id: ScenarioId;
  label: string;
  task: string;
  fact: string;
  /** The paid path on the merchant. */
  path: string;
  price_usd: string;
  expects: {
    gate: "allow" | "block";
    paid: boolean;
    delivery: "delivered" | "not_delivered" | null;
    halted: boolean;
  };
}

const SCENARIOS: Scenario[] = [
  {
    id: "allow",
    label: "ALLOW — the offer covers the fact, the payment settles, the body delivers",
    task: "What is ETH trading at right now?",
    fact: "ETH spot price",
    path: "/v1/snapshot",
    price_usd: "0.02",
    expects: { gate: "allow", paid: true, delivery: "delivered", halted: false },
  },
  {
    id: "block",
    label: "BLOCK — the offer is affordable but cannot answer the fact",
    task: "What was ETH's realized volatility over the last 30 days, and what method produced it?",
    fact: "30-day realized volatility, with its method",
    path: "/v1/snapshot",
    price_usd: "0.02",
    expects: { gate: "block", paid: false, delivery: null, halted: false },
  },
  {
    id: "halt",
    label: "HALT — the merchant was paid and returned no data",
    task: "Give me a cautious read of what ETH is trading at right now.",
    fact: "ETH spot price",
    path: "/v1/partial",
    price_usd: "0.001",
    expects: { gate: "allow", paid: true, delivery: "not_delivered", halted: true },
  },
];

interface SessionSnapshot {
  session_id: string | null;
  max_amount_per_tx: string | null;
  max_total_amount: string | null;
  spent_total: string | null;
}

interface RunContext {
  chain: SettlementChain;
  base_url: string;
  host: string;
  kpass: Kpass;
  session: SessionSnapshot;
  payer: string | null;
  pinned_pay_to: string | null;
  require_real_graphs: boolean;
}

interface CheckRow {
  name: string;
  ok: boolean;
  detail: string;
}

class Checks {
  readonly rows: CheckRow[] = [];

  add(name: string, ok: boolean, detail: string): void {
    this.rows.push({ name, ok, detail });
  }

  get ok(): boolean {
    return this.rows.every((row) => row.ok);
  }

  get failures(): CheckRow[] {
    return this.rows.filter((row) => !row.ok);
  }
}

interface ScenarioResult {
  scenario: Scenario;
  checks: Checks;
  dir: string;
  receipts: Receipts | null;
  proof: Record<string, unknown> | null;
  run: AgentRun | null;
}

function graphIds(): Record<GraphStage, string | null> {
  return {
    intent: (process.env.SERV_GRAPH_INTENT ?? "").trim() || null,
    offer: (process.env.SERV_GRAPH_OFFER ?? "").trim() || null,
    delivery: (process.env.SERV_GRAPH_DELIVERY ?? "").trim() || null,
  };
}

function scenarioUrl(baseUrl: string, scenario: Scenario): string {
  return `${baseUrl}${scenario.path}?topic=ETH`;
}

function expectationsFor(ctx: RunContext): OfferExpectations {
  return {
    chain: ctx.chain,
    maxAmountPerTx: ctx.session.max_amount_per_tx,
    maxTotalAmount: ctx.session.max_total_amount,
    spentTotal: ctx.session.spent_total,
    pinnedPayTo: ctx.pinned_pay_to,
    pinnedHost: ctx.pinned_pay_to ? ctx.host : null,
  };
}

function scenarioMenu(ctx: RunContext): Menu {
  return {
    generated_at: new Date().toISOString(),
    source: "expansion runner scenario menu (prices from the merchant catalog)",
    asset: ctx.chain.assetAddress,
    chain: ctx.chain.network,
    endpoints: CATALOG.map((entry) => ({
      id: `scout-${entry.path.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`,
      service: "Scout",
      method: entry.method,
      path: entry.path,
      url: `${ctx.base_url}${entry.path}?topic=ETH`,
      price_usd: entry.priceUsd,
      chain: ctx.chain.network,
      asset: ctx.chain.assetAddress,
      probe_status: "402",
      summary: entry.summary,
      query_params: ["topic"],
      returns: entry.returns,
      tags: entry.faultInjection
        ? ["fault-injection", "agent-paid"]
        : ["market-data", "agent-paid"],
    })),
  };
}

function pinnedCandidate(
  scenario: Scenario,
  ctx: RunContext,
): PinnedCandidate {
  return {
    id: `scenario-${scenario.id}`,
    service: "Scout",
    method: "GET",
    path: scenario.path,
    url: scenarioUrl(ctx.base_url, scenario),
    price_usd: scenario.price_usd,
  };
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function prepareEvidenceDir(dir: string, fresh: boolean): Promise<void> {
  await mkdir(dir, { recursive: true });
  const logPath = path.join(dir, "decision-log.jsonl");
  if (!fresh && (await exists(logPath))) {
    throw new Error(
      `evidence already exists at ${path.relative(REPO_ROOT, dir)}; ` +
        "pass --fresh to replace it (a rerun spends real USDC)",
    );
  }
  if (fresh) {
    await Promise.all(
      EVIDENCE_FILES.map((name) => rm(path.join(dir, name), { force: true })),
    );
  }
}

async function preflight(forSpend: boolean): Promise<RunContext> {
  if (!(process.env.SERV_API_KEY ?? "").trim()) {
    throw new Error(
      "SERV_API_KEY is not set. The intent, offer and delivery stages need the OpenServ API key.",
    );
  }
  const chain = chainByName(process.env.SETTLEMENT_CHAIN ?? DEFAULT_CHAIN_ID);
  const baseUrl = (
    process.env.EXPANSION_SELLER_BASE_URL ||
    process.env.SELLER_BASE_URL ||
    DEFAULT_SELLER
  ).replace(/\/$/, "");
  let host: string;
  try {
    host = new URL(baseUrl).host;
  } catch {
    throw new Error(`the seller base URL is not a URL: ${baseUrl}`);
  }

  const configured = new GraphClient().configured;
  const missing = (Object.entries(configured) as Array<[GraphStage, boolean]>)
    .filter(([, ok]) => !ok)
    .map(([stage]) => stage);
  const allowFallback = process.env.EXPANSION_ALLOW_FALLBACK === "1";
  if (missing.length && !allowFallback) {
    throw new Error(
      `no graph id is configured for: ${missing.join(", ")}. ` +
        "Set SERV_GRAPH_INTENT, SERV_GRAPH_OFFER and SERV_GRAPH_DELIVERY. " +
        "A run with the direct SERV fallback is not a Graph Sharding run; " +
        "to allow it deliberately, set EXPANSION_ALLOW_FALLBACK=1.",
    );
  }
  if (missing.length && allowFallback) {
    console.warn(
      `warning: ${missing.join(", ")} will use the direct SERV fallback; ` +
        "the trace and manifest will say fallback: true",
    );
  }

  const kpass = new Kpass({
    cwd: REPO_ROOT,
    sessionId: process.env.KPASS_SESSION_ID ?? null,
  });
  let session: SessionSnapshot | null;
  try {
    session = (await kpass.currentSession()) as SessionSnapshot | null;
  } catch (error) {
    throw new Error(
      `the Kite Passport could not be read: ${
        error instanceof Error ? error.message : String(error)
      }. Run \`kpass login\`, then approve a session.`,
    );
  }
  if (!session?.session_id) {
    throw new Error(
      "no active Kite Passport session. Run `kpass login`, then create/approve " +
        "a session with at least $0.05 per transaction and $0.10 total " +
        "(the three scenarios spend about $0.021).",
    );
  }

  if (forSpend) {
    const perTx = Number(session.max_amount_per_tx);
    const total = Number(session.max_total_amount);
    const spent = Number(session.spent_total ?? "0");
    if (!Number.isFinite(perTx) || perTx <= 0) {
      throw new Error(
        "the active session does not state a per-transaction cap; the money gate cannot prove its limit.",
      );
    }
    if (!Number.isFinite(total) || total <= 0) {
      throw new Error(
        "the active session does not state a total cap; the money gate cannot prove its limit.",
      );
    }
    const remaining = total - (Number.isFinite(spent) ? spent : 0);
    if (perTx < 0.02) {
      throw new Error(
        `the active session allows $${perTx} per transaction, but scenario A costs $0.02. ` +
          "Create/approve a session with at least $0.05 per transaction and $0.10 total.",
      );
    }
    if (remaining < 0.021) {
      throw new Error(
        `the active session has $${remaining.toFixed(6)} left, but the three scenarios need $0.021. ` +
          "Create/approve a fresh session with at least $0.05 per transaction and $0.10 total.",
      );
    }
  }

  const payer = await kpass
    .walletAddress(chain.id === "kite" ? "kite" : "base")
    .catch(() => null);
  if (forSpend && !payer) {
    throw new Error(
      "the Passport wallet address could not be read, so the chain check could not name the payer. " +
        "Run `kpass login` and confirm the wallet is active.",
    );
  }
  // A session can be approved while the payer wallet is empty: the delegation
  // promises spending power the settlement account does not have, and the run
  // only finds out after the graph calls. Check the balance before spending.
  let balance: string | null = null;
  if (forSpend) {
    balance = await kpass
      .walletBalance(chain.id, chain.assetSymbol)
      .catch(() => null);
    const have = Number(balance);
    if (balance === null || !Number.isFinite(have)) {
      throw new Error(
        `the Passport wallet balance could not be read for ${chain.id}, so the run cannot prove it can pay. ` +
          "Run `kpass wallet balance` and confirm the payer holds USDC.",
      );
    }
    if (have < 0.021) {
      throw new Error(
        `the Passport wallet holds ${balance} ${chain.assetSymbol} on ${chain.id}, but the three scenarios need $0.021. ` +
          "Top up the Passport wallet before running; nothing was spent.",
      );
    }
  }
  const pin = (process.env.SELLER_PAY_TO ?? "").trim() || null;
  if (pin && !/^0x[a-fA-F0-9]{40}$/.test(pin)) {
    throw new Error("SELLER_PAY_TO is not a 0x-prefixed 20-byte address.");
  }

  const ids = graphIds();
  console.log("preflight");
  console.log(`  chain      ${chain.network} (${chain.id}, ${chain.assetSymbol})`);
  console.log(`  merchant   ${baseUrl}`);
  console.log(
    `  session    ${session.session_id}  $${session.max_amount_per_tx ?? "?"}/tx  ` +
      `$${session.max_total_amount ?? "?"} total  $${session.spent_total ?? "0"} spent`,
  );
  console.log(`  payer      ${payer ?? "(unread)"}`);
  console.log(
    `  balance    ${balance === null ? "(read only for spends)" : `${balance} ${chain.assetSymbol}`}`,
  );
  console.log(
    `  graphs     intent ${ids.intent ?? "(fallback)"}  ` +
      `offer ${ids.offer ?? "(fallback)"}  ` +
      `delivery ${ids.delivery ?? "(fallback)"}`,
  );
  console.log(
    `  payTo pin  ${pin ?? "(not set; the code still rejects a malformed or zero address)"}\n`,
  );

  return {
    chain,
    base_url: baseUrl,
    host,
    kpass,
    session,
    payer,
    pinned_pay_to: pin,
    require_real_graphs: process.env.EXPANSION_REQUIRE_GRAPHS !== "0",
  };
}

async function refreshSession(ctx: RunContext): Promise<void> {
  const current = (await ctx.kpass.currentSession().catch(() => null)) as
    | SessionSnapshot
    | null;
  if (current) ctx.session = current;
}

/**
 * Reads the offer for free and checks the things the scenario's evidence will
 * claim. A price change, a different asset, or a different network stops the
 * run before any money moves.
 */
async function probeScenario(
  scenario: Scenario,
  ctx: RunContext,
): Promise<{ url: string; probe: ProbeResult; terms: OfferTerms }> {
  const url = scenarioUrl(ctx.base_url, scenario);
  const probe = await probeOffer(url, expectationsFor(ctx));
  if (!probe.ok || !probe.terms) {
    throw new Error(`the 402 probe failed: ${probe.reason}`);
  }
  const terms = probe.terms;
  const expectedAtomic = toBaseUnits(scenario.price_usd, ctx.chain.assetDecimals);
  const problems: string[] = [];
  if (terms.amount_atomic !== expectedAtomic) {
    problems.push(
      `the merchant asks ${terms.amount_atomic} base units, the scenario expects ${expectedAtomic} ($${scenario.price_usd})`,
    );
  }
  if (terms.network !== ctx.chain.network) {
    problems.push(`the offer settles on ${terms.network}, not ${ctx.chain.network}`);
  }
  if (terms.asset.toLowerCase() !== ctx.chain.assetAddress.toLowerCase()) {
    problems.push(`the offer asks for ${terms.asset}, not ${ctx.chain.assetAddress}`);
  }
  if (
    ctx.pinned_pay_to &&
    terms.pay_to.toLowerCase() !== ctx.pinned_pay_to.toLowerCase()
  ) {
    problems.push(
      `the offer names payTo ${terms.pay_to}, not the configured SELLER_PAY_TO ${ctx.pinned_pay_to}`,
    );
  }
  if (problems.length) {
    throw new Error(`the live offer does not match the scenario: ${problems.join("; ")}`);
  }
  return { url, probe, terms };
}

function flattenTraces(records: LogRecord[]): GraphTrace[] {
  const rows: GraphTrace[] = [];
  for (const record of records) {
    const decision = record.decision;
    if (decision.kind === "intent") {
      rows.push(...decision.graphs);
    } else if (
      decision.kind === "purchase" ||
      decision.kind === "refusal" ||
      decision.kind === "halt"
    ) {
      rows.push(...(decision.graphs ?? []));
    }
  }
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${row.stage}:${row.graph_id ?? "fallback"}:${row.request_id ?? "-"}:${row.fallback}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function graphBillingFallback(trace: GraphTrace | null): boolean {
  return Boolean(trace?.fallback && /\bHTTP 402\b/.test(trace.error ?? ""));
}

function checkGraphStage(
  checks: Checks,
  traces: GraphTrace[],
  stage: GraphStage,
  ctx: RunContext,
): GraphTrace | null {
  const trace = traces.find((row) => row.stage === stage) ?? null;
  checks.add(
    `${stage} graph was called`,
    trace !== null,
    trace?.graph_id ?? "no trace",
  );
  if (trace && ctx.require_real_graphs) {
    const billing = graphBillingFallback(trace);
    checks.add(
      `${stage} graph ran (or fell back only on HTTP 402)`,
      trace.fallback === false || billing,
      trace.fallback
        ? billing
          ? `HTTP 402 reservation; direct SERV fallback used: ${trace.error ?? ""}`
          : `fallback ${trace.model}: ${trace.error ?? "unknown error"}`
        : trace.graph_id ?? "no graph id",
    );
  }
  return trace;
}

async function runScenario(
  scenario: Scenario,
  ctx: RunContext,
  options: { fresh: boolean },
): Promise<ScenarioResult> {
  const dir = path.join(EVIDENCE_ROOT, scenario.id);
  await prepareEvidenceDir(dir, options.fresh);
  await refreshSession(ctx);

  const logPath = path.join(dir, "decision-log.jsonl");
  const log = new DecisionLog({ path: logPath });
  const serv = new ServClient();
  const graphs = new GraphClient({ calls: serv.calls });
  const candidate = pinnedCandidate(scenario, ctx);

  console.log(`\n=== ${scenario.id.toUpperCase()} ===`);
  console.log(`  task    ${scenario.task}`);
  console.log(`  fact    ${scenario.fact}`);

  const { url, probe, terms } = await probeScenario(scenario, ctx);
  console.log(
    `  402     HTTP ${probe.http_status}  ${terms.amount_atomic} atomic ($${terms.amount_usd})  ` +
      `${terms.asset_symbol}  ${terms.network}  payTo ${terms.pay_to}`,
  );
  console.log(`  offer   ${url}`);
  console.log(`  hash    ${terms.header_hash}`);

  const agent = new Agent(
    {
      task: scenario.task,
      requiredFacts: [scenario.fact],
      budgetUsd: Number(ctx.session.max_total_amount ?? "0"),
      maxSteps: 4,
      log,
      graphs,
      pinnedCandidate: candidate,
      pinnedPayTo: ctx.pinned_pay_to,
      pinnedHost: ctx.pinned_pay_to ? ctx.host : null,
    },
    ctx.kpass,
    serv,
  );

  const checks = new Checks();
  let run: AgentRun | null = null;
  let runError: string | null = null;
  try {
    run = await agent.run();
  } catch (error) {
    runError = error instanceof Error ? error.message : String(error);
  }
  checks.add(
    "the run reached its end",
    runError === null,
    runError ?? "the agent loop completed",
  );

  const records = await log.read().catch(() => [] as LogRecord[]);
  const chainCheck = await log.verifyChain().catch((error) => ({
    ok: false,
    checked: 0,
    head: null,
    brokenAt: null,
    reason: error instanceof Error ? error.message : String(error),
  }));
  checks.add(
    "the decision log hash chain is intact",
    chainCheck.ok,
    chainCheck.ok
      ? `${chainCheck.checked} records, head ${chainCheck.head?.slice(0, 14)}...`
      : `broken at ${String(chainCheck.brokenAt)}: ${String(chainCheck.reason)}`,
  );

  const intentRecord = records.find((record) => record.decision.kind === "intent");
  const purchaseRecord = records.find((record) => record.decision.kind === "purchase");
  const refusalRecord = records.find((record) => record.decision.kind === "refusal");
  const haltRecord = records.find((record) => record.decision.kind === "halt");
  const intentDecision =
    intentRecord?.decision.kind === "intent" ? intentRecord.decision : null;
  const purchase =
    purchaseRecord?.decision.kind === "purchase" ? purchaseRecord.decision : null;
  const refusal =
    refusalRecord?.decision.kind === "refusal" ? refusalRecord.decision : null;
  const halt = haltRecord?.decision.kind === "halt" ? haltRecord.decision : null;
  const traces = flattenTraces(records);

  checks.add(
    "the intent graph produced the facts",
    intentDecision !== null,
    intentDecision
      ? `${intentDecision.facts.length} fact(s), posture ${intentDecision.posture}`
      : "no intent record",
  );
  checkGraphStage(checks, traces, "intent", ctx);
  checkGraphStage(checks, traces, "offer", ctx);
  if (scenario.expects.delivery) {
    checkGraphStage(checks, traces, "delivery", ctx);
  }

  let receipts: Receipts | null = null;
  let proof: Record<string, unknown> | null = null;
  if (records.length) {
    try {
      const keys = await fetchPublishedKeys(DID).catch(() => []);
      const key = keys.find((row) => row.active) ?? keys[0] ?? null;
      const built = await buildArtifact({
        logPath,
        facts: [scenario.fact],
        menu: scenarioMenu(ctx),
        chain: ctx.chain,
        agent: {
          id: process.env.KPASS_AGENT_ID ?? "agent_01a1cbf8-be0f-70af-88a8-d82d7c85564c",
          address: process.env.KPASS_AGENT_ADDRESS ?? null,
        },
        payer: ctx.payer,
        seller: {
          name: "Scout (Capsule's x402 merchant)",
          pay_to: purchase?.offer?.pay_to ?? terms.pay_to,
        },
        task: scenario.task,
        claim:
          "Capsule decides before it pays: the offer must cover the fact, the money rules run in code, and a paid non-delivery stops the run.",
        publishedKey: key,
        serv: {
          model: run?.servCalls[0]?.model ?? null,
          calls: run?.servCalls ?? serv.calls,
          answer: run?.answer ?? null,
          note: "Every graph, fallback and final-answer call this scenario made, in order.",
        },
      });
      receipts = built.receipts;

      if (receipts.log.head) {
        try {
          receipts.attestation = await signLog({
            head: receipts.log.head,
            did: DID,
            keyId: key?.key_id ?? null,
            records: receipts.log.records,
            chain: ctx.chain.network,
          });
        } catch (error) {
          console.warn(
            `warning: the attestation could not be signed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      await writeJson(path.join(dir, "receipts.json"), receipts);

      const builtProof = (await buildProof(receipts, {
        run_id: `expansion-${scenario.id}`,
      })) as Record<string, unknown>;
      proof = builtProof;
      await writeJson(path.join(dir, "proof.json"), builtProof);
    } catch (error) {
      checks.add(
        "the receipts and proof were built",
        false,
        error instanceof Error ? error.message : String(error),
      );
    }
  } else {
    checks.add(
      "the receipts and proof were built",
      false,
      "the run wrote no decision records",
    );
  }

  // The scenario's own claims, checked against the signed records rather than
  // against the console output.
  if (scenario.id === "allow") {
    checks.add(
      "the gate allowed the offer",
      purchase?.gate?.decision === "allow",
      purchase?.gate?.decision ?? "no purchase",
    );
    checks.add(
      "the code and the offer graph both decided",
      purchase?.gate?.actor === "code+graph" &&
        purchase?.gate?.graph_verdict === "allow",
      purchase?.gate?.actor ?? "no gate",
    );
    checks.add(
      "the offer was read from the 402 before signing",
      Boolean(purchase?.offer?.header_hash),
      purchase?.offer?.header_hash ?? "no offer hash",
    );
    checks.add(
      "exactly one payment settled",
      receipts?.totals.payments === 1,
      `${receipts?.totals.payments ?? 0} payment(s)`,
    );
    checks.add(
      "the paid step carries a transaction hash",
      Boolean(purchase?.tx_hash),
      purchase?.tx_hash ?? "no tx hash",
    );
    checks.add(
      "the delivery check says the body delivered",
      purchase?.delivery?.verdict === "delivered",
      purchase?.delivery?.verdict ?? "no delivery record",
    );
    checks.add(
      "the run did not halt",
      purchase?.halted !== true && !halt,
      halt ? `halted: ${halt.reason}` : "no halt",
    );
    checks.add(
      "the fact is covered",
      run?.coveredFacts.includes(scenario.fact) ?? false,
      run?.coveredFacts.join(", ") || "no covered fact",
    );
    checks.add(
      `the run spent exactly $${scenario.price_usd}`,
      receipts?.totals.spent_usd === scenario.price_usd,
      receipts?.totals.spent_usd ?? "no receipts",
    );
  }

  if (scenario.id === "block") {
    checks.add(
      "no purchase record was written",
      purchase === null,
      purchase ? `paid ${purchase.service}` : "none",
    );
    checks.add(
      "no paid step exists",
      receipts?.totals.payments === 0,
      `${receipts?.totals.payments ?? 0} payment(s)`,
    );
    checks.add(
      "the refusal is Capsule's block, not the Passport's",
      refusal?.error_code === "capsule_block",
      refusal?.error_code ?? "no refusal",
    );
    checks.add(
      "the offer graph made the semantic block",
      refusal?.gate?.actor === "graph" && refusal?.gate?.graph_verdict === "block",
      refusal?.gate?.actor ?? "no gate",
    );
    checks.add(
      "the block names a semantic rule",
      [
        "offer_missing_field",
        "offer_wrong_subject",
        "offer_too_vague",
      ].includes(refusal?.gate?.graph_rule ?? ""),
      refusal?.gate?.graph_rule ?? "no graph rule",
    );
    checks.add(
      "the offer was read before the block",
      Boolean(refusal?.offer?.header_hash),
      refusal?.offer?.header_hash ?? "no offer hash",
    );
    checks.add(
      "no transaction hash exists in the receipt",
      receipts?.steps.every((step) => !step.tx_hash) ?? false,
      `${receipts?.steps.length ?? 0} step(s)`,
    );
    checks.add(
      "the semantic block costs nothing",
      receipts?.counterfactual.cost_usd === 0 &&
        receipts?.counterfactual.semantic_blocks.length === 1,
      `cost $${receipts?.counterfactual.cost_usd ?? "?"}, ` +
        `${receipts?.counterfactual.semantic_blocks.length ?? 0} semantic block(s)`,
    );
    checks.add(
      "nothing was spent",
      receipts?.totals.spent_usd === "0",
      receipts?.totals.spent_usd ?? "no receipts",
    );
  }

  if (scenario.id === "halt") {
    checks.add(
      "the gate allowed the offer",
      purchase?.gate?.decision === "allow",
      purchase?.gate?.decision ?? "no purchase",
    );
    checks.add(
      "the offer graph allowed the offer",
      purchase?.gate?.graph_verdict === "allow",
      purchase?.gate?.graph_verdict ?? "no graph verdict",
    );
    checks.add(
      "exactly one payment settled",
      receipts?.totals.payments === 1,
      `${receipts?.totals.payments ?? 0} payment(s)`,
    );
    checks.add(
      "the paid step carries a transaction hash",
      Boolean(purchase?.tx_hash),
      purchase?.tx_hash ?? "no tx hash",
    );
    checks.add(
      "the delivery check says the body did not deliver",
      purchase?.delivery?.verdict === "not_delivered",
      purchase?.delivery?.verdict ?? "no delivery record",
    );
    checks.add(
      "the purchase is marked halted",
      purchase?.halted === true,
      String(purchase?.halted ?? false),
    );
    checks.add(
      "a halt record names the paid step",
      halt?.paid_seq === purchaseRecord?.seq,
      `${String(halt?.paid_seq)} vs ${String(purchaseRecord?.seq)}`,
    );
    checks.add(
      "the halt carries the paid transaction hash",
      Boolean(halt?.tx_hash) && halt?.tx_hash === purchase?.tx_hash,
      halt?.tx_hash ?? "no halt tx hash",
    );
    checks.add(
      "the run stopped after the halted payment",
      receipts?.steps.length === 1,
      `${receipts?.steps.length ?? 0} step(s)`,
    );
    checks.add(
      "the fact is not claimed as covered",
      (run?.coveredFacts.length ?? 1) === 0,
      run?.coveredFacts.join(", ") || "none",
    );
    checks.add(
      `the run spent exactly $${scenario.price_usd}`,
      receipts?.totals.spent_usd === scenario.price_usd,
      receipts?.totals.spent_usd ?? "no receipts",
    );
  }

  // The chain is the independent check. A paid scenario has to confirm its
  // transfer; a block has no transfer to confirm and must not invent one.
  const chainChecks = (proof?.chain_checks ?? []) as ChainCheck[];
  const confirmed = chainChecks.filter((row) => row.outcome === "confirmed");
  if (scenario.expects.paid) {
    checks.add(
      "the chain confirmed the settlement",
      chainChecks.length === 1 &&
        confirmed.length === 1 &&
        proof?.all_payments_verified_on_chain === true,
      chainChecks.length
        ? chainChecks
            .map((row) => `${row.tx_hash.slice(0, 12)}… ${row.outcome}`)
            .join(", ")
        : "no chain check",
    );
  } else {
    checks.add(
      "the block has no payment to verify",
      chainChecks.length === 0,
      `${chainChecks.length} chain check(s)`,
    );
  }

  const manifest = {
    scenario: scenario.id,
    label: scenario.label,
    generated_at: new Date().toISOString(),
    status: checks.ok ? "passed" : "failed",
    task: scenario.task,
    required_facts: [scenario.fact],
    expected: scenario.expects,
    chain: {
      network: ctx.chain.network,
      chain_id: ctx.chain.chainId,
      asset: ctx.chain.assetAddress,
      symbol: ctx.chain.assetSymbol,
      explorer: ctx.chain.explorerUrl,
    },
    merchant: {
      base_url: ctx.base_url,
      pay_to: purchase?.offer?.pay_to ?? terms.pay_to,
      pay_to_pinned: ctx.pinned_pay_to !== null,
    },
    session: {
      session_id: ctx.session.session_id,
      max_amount_per_tx: ctx.session.max_amount_per_tx,
      max_total_amount: ctx.session.max_total_amount,
      spent_before_run: ctx.session.spent_total,
    },
    payer_address: ctx.payer,
    pinned_candidate: candidate,
    offer: {
      http_status: probe.http_status,
      source: probe.source,
      header_hash: terms.header_hash,
      amount_atomic: terms.amount_atomic,
      amount_usd: terms.amount_usd,
      asset: terms.asset,
      asset_symbol: terms.asset_symbol,
      network: terms.network,
      pay_to: terms.pay_to,
      max_timeout_seconds: terms.max_timeout_seconds,
      description: terms.description,
      service_name: terms.service_name,
      tags: terms.tags,
      x402_version: terms.x402_version,
    },
    graphs: {
      ids: graphIds(),
      traces,
    },
    outcome: {
      gate: purchase?.gate ?? refusal?.gate ?? null,
      paid: purchase !== null,
      tx_hash: purchase?.tx_hash ?? null,
      delivery: purchase?.delivery ?? null,
      halted: purchase?.halted ?? false,
      halt_rule: halt?.rule ?? null,
      spent_usd: receipts?.totals.spent_usd ?? null,
      covered_facts: run?.coveredFacts ?? [],
      missing_facts: run?.missingFacts ?? [scenario.fact],
      answer: run?.answer ?? null,
      refusals: run?.refusals ?? [],
    },
    log: receipts?.log ?? {
      records: records.length,
      head: chainCheck.head,
      verified: chainCheck.ok,
      algorithm: "keccak-256",
    },
    chain_checks: chainChecks,
    serv_calls: (run?.servCalls ?? serv.calls).map((call) => ({
      model: call.model,
      purpose: call.purpose,
      latency_ms: call.latency_ms,
      usage: call.usage,
      error: call.error,
    })),
    assertions: checks.rows,
    evidence: {
      decision_log: path.relative(REPO_ROOT, path.join(dir, "decision-log.jsonl")),
      receipts: path.relative(REPO_ROOT, path.join(dir, "receipts.json")),
      proof: path.relative(REPO_ROOT, path.join(dir, "proof.json")),
    },
  };
  await writeJson(path.join(dir, "manifest.json"), manifest);

  for (const row of checks.rows) {
    console.log(`  ${row.ok ? "ok  " : "FAIL"} ${row.name.padEnd(46)} ${row.detail}`);
  }
  const gate = purchase?.gate ?? refusal?.gate;
  console.log(
    `  result  ${checks.ok ? "PASS" : "FAIL"}  ` +
      `gate=${gate?.decision ?? "?"}  paid=${purchase ? `$${purchase.price_usd}` : "no"}  ` +
      `delivery=${purchase?.delivery?.verdict ?? "n/a"}  halted=${purchase?.halted ?? false}`,
  );
  if (!checks.ok) {
    const why =
      run?.refusals[0]?.message ??
      run?.answer?.split("\n")[0] ??
      "no refusal was recorded";
    console.error(`  why     ${why}`);
    console.error(
      `  evidence written to ${path.relative(REPO_ROOT, dir)} but the scenario did not meet its contract`,
    );
  }

  return { scenario, checks, dir, receipts, proof, run };
}

async function runCheck(ctx: RunContext): Promise<Checks> {
  const checks = new Checks();
  const calls: ServCallRecord[] = [];
  const graphs = new GraphClient({ calls });
  const ids = graphIds();

  console.log("check: probes and graph contracts, no payment\n");
  for (const scenario of SCENARIOS) {
    await refreshSession(ctx);
    const { url, probe, terms } = await probeScenario(scenario, ctx);
    console.log(`${scenario.id}: HTTP ${probe.http_status} $${terms.amount_usd} ${terms.asset_symbol} ${terms.network}`);
    console.log(`  ${url}`);
    console.log(`  offer hash ${terms.header_hash}`);
    checks.add(
      `${scenario.id}: the 402 amount is $${scenario.price_usd}`,
      terms.amount_atomic ===
        toBaseUnits(scenario.price_usd, ctx.chain.assetDecimals),
      `${terms.amount_atomic} atomic`,
    );

    const code = evaluateOfferCode(terms, expectationsFor(ctx));
    checks.add(
      `${scenario.id}: the code gate ${scenario.expects.gate === "block" ? "passes to the graph" : "allows"}`,
      scenario.expects.gate === "block"
        ? code.decision === "allow"
        : code.decision === "allow",
      `${code.decision}${code.rule ? ` (${code.rule})` : ""}: ${code.reason}`,
    );

    const intent = await graphs.intent({
      task: scenario.task,
      required_facts: [scenario.fact],
      posture: "cautious",
    });
    checks.add(
      `${scenario.id}: the intent graph answers its contract`,
      intent.ok && Boolean(intent.value),
      intent.trace.fallback
        ? `fallback ${intent.trace.model}: ${intent.trace.error ?? ""}`
        : `${intent.trace.graph_id} ${intent.trace.request_id ?? ""}`,
    );
    if (intent.trace.fallback && ctx.require_real_graphs) {
      checks.add(
        `${scenario.id}: the intent graph 402 used the documented fallback`,
        graphBillingFallback(intent.trace),
        intent.trace.error ?? "fallback",
      );
    }

    const fact: IntentFact = intent.ok && intent.value
      ? mergeIntentFacts([scenario.fact], intent.value.facts)[0]!
      : {
          id: "f1",
          fact: scenario.fact,
          acceptable_evidence: [scenario.fact],
          risk: "medium",
          query_hint: "",
        };
    console.log(
      `  intent  ${intent.ok ? "ok" : "FAIL"}  posture=${intent.value?.posture ?? "?"}  ` +
        `evidence=${fact.acceptable_evidence.join(" | ")}`,
    );

    const offer = await graphs.offer({ fact, offer: terms });
    const expectedVerdict = scenario.expects.gate;
    checks.add(
      `${scenario.id}: the offer graph returns ${expectedVerdict}`,
      offer.ok && offer.value?.verdict === expectedVerdict,
      offer.ok
        ? `${offer.value?.verdict} ${offer.value?.rule}: ${offer.value?.reason}`
        : offer.trace.error ?? "no output",
    );
    if (offer.trace.fallback && ctx.require_real_graphs) {
      checks.add(
        `${scenario.id}: the offer graph 402 used the documented fallback`,
        graphBillingFallback(offer.trace),
        offer.trace.error ?? "fallback",
      );
    }
    console.log(
      `  offer   ${offer.ok ? "ok" : "FAIL"}  ${offer.value?.verdict ?? "?"}  ` +
        `${offer.value?.rule ?? ""}  ${offer.value?.reason ?? offer.trace.error ?? ""}`,
    );
  }

  await writeJson(CHECK_FILE, {
    generated_at: new Date().toISOString(),
    status: checks.ok ? "passed" : "failed",
    chain: {
      network: ctx.chain.network,
      chain_id: ctx.chain.chainId,
      asset: ctx.chain.assetAddress,
      symbol: ctx.chain.assetSymbol,
    },
    merchant: ctx.base_url,
    graphs: {
      ids,
      calls: calls.map((call) => ({
        model: call.model,
        purpose: call.purpose,
        latency_ms: call.latency_ms,
        usage: call.usage,
        error: call.error,
      })),
    },
    assertions: checks.rows,
    note: "No payment was attempted. This checks the live 402 documents and the graph contracts before the demo spends anything.",
  });
  console.log(`\ncheck manifest written to ${path.relative(REPO_ROOT, CHECK_FILE)}`);
  return checks;
}

function usage(): string {
  return [
    "usage: npm run demo:expansion [all|allow|block|halt|check] [--fresh]",
    "",
    "  all     run the three live scenarios and write their evidence",
    "  allow   run scenario A only",
    "  block   run scenario B only",
    "  halt    run scenario C only",
    "  check   probe the live 402s and run the intent/offer graphs without paying",
    "",
    "  --fresh replace existing evidence for the selected scenario(s)",
  ].join("\n");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((arg) => arg.startsWith("--")));
  const target = argv.find((arg) => !arg.startsWith("--")) ?? "all";
  if (flags.has("--help") || flags.has("-h")) {
    console.log(usage());
    return;
  }
  const valid = new Set(["all", "allow", "block", "halt", "check"]);
  if (!valid.has(target)) {
    console.error(`unknown target: ${target}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }

  try {
    if (target === "check") {
      const ctx = await preflight(false);
      const checks = await runCheck(ctx);
      if (!checks.ok) {
        console.error(`\n${checks.failures.length} check(s) failed`);
        process.exitCode = 1;
      } else {
        console.log("\nall checks passed; no payment was attempted");
      }
      return;
    }

    const selected =
      target === "all"
        ? SCENARIOS
        : SCENARIOS.filter((scenario) => scenario.id === target);
    // The BLOCK scenario refuses before any payment, so it needs no funded
    // wallet; the balance and cap checks apply only when money can move.
    const ctx = await preflight(selected.some((scenario) => scenario.id !== "block"));
    const results: ScenarioResult[] = [];
    for (const scenario of selected) {
      const result = await runScenario(scenario, ctx, {
        fresh: flags.has("--fresh"),
      });
      results.push(result);
      if (!result.checks.ok) {
        console.error("\nstopping: a scenario failed its contract; later scenarios were not run");
        break;
      }
    }

    // Keep the site's summary of the runs in step with the evidence just written.
    const { buildExpansionSummary } = await import("./build-expansion.js");
    await buildExpansionSummary();

    console.log("\n--- summary ---");
    for (const result of results) {
      const paid = result.receipts?.steps.find((step) => step.outcome === "paid");
      const gate = result.receipts?.steps[0]?.gate;
      console.log(
        `  ${result.scenario.id.padEnd(6)} ${result.checks.ok ? "PASS" : "FAIL"}  ` +
          `gate=${gate?.decision ?? "?"}  ` +
          `paid=${paid ? `$${paid.price_usd}` : "no"}  ` +
          `delivery=${paid?.delivery?.verdict ?? "n/a"}  ` +
          `halted=${paid?.halted ?? false}`,
      );
    }
    const failed = results.filter((result) => !result.checks.ok);
    console.log(
      `\n${results.length - failed.length}/${results.length} scenario(s) passed; ` +
        `evidence in docs/runs/expansion/`,
    );
    if (failed.length || results.length !== selected.length) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`\nBLOCKED: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

await main();
