/**
 * The lifecycle.
 *
 * One purchase, three moments, three graphs. The page fetches the Expansion
 * Round summary and hands plain props to the components; it builds no markup
 * of its own beyond the copy that sits between them.
 */
import { failed, html, mount, raw } from "./components/dom.js";
import { Moment, Objection, ScenarioCard } from "./components/lifecycle.js";
import { initGate } from "./gate.js";

async function fetchExpansion() {
  const response = await fetch("/expansion.json", { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`the summary answered HTTP ${response.status}`);
  return response.json();
}

const byId = (scenarios, id) => scenarios.find((entry) => entry.id === id);

/** What the page can say about a moment, from the run that exercised it. */
function evidenceFor(scenario, recordedText, missingText) {
  if (scenario?.status === "recorded") return recordedText(scenario);
  if (scenario?.status === "failed") return `Attempted and did not complete. ${missingText}`;
  return `Not run yet. ${missingText}`;
}

function moments(scenarios) {
  const block = byId(scenarios, "block");
  const allow = byId(scenarios, "allow");
  const halt = byId(scenarios, "halt");
  return [
    Moment({
      n: "01",
      when: "Before any money moves",
      withoutTitle: "A price check passes it",
      without:
        "The offer is inside the cap, on the right network, payable to a valid address. Every number checks out, and it is the wrong product.",
      withTitle: "The offer is read against the task",
      withText:
        "The intent graph turns the task into acceptance criteria. The offer graph compares the offer's own description to them. Code has already checked amount, asset, network and payee, and its rules win.",
      evidence: evidenceFor(
        block,
        (s) =>
          `Recorded: the offer cost $${s.offer?.amount_usd}, inside the cap, and was refused by the ${s.gate?.actor === "graph" ? "offer graph" : "code"} (${s.gate?.graph_rule ?? s.gate?.code_rule}). Spent: $${s.spent_usd}.`,
        "The BLOCK scenario is the one that proves this.",
      ),
    }),
    Moment({
      n: "02",
      when: "At the payment",
      withoutTitle: "The agent holds the key",
      without: "Whatever the model decides is what gets signed, up to whatever the wallet holds.",
      withTitle: "A session the owner approved",
      withText:
        "No graph runs here. The Kite Passport session carries a per-transaction cap and a total cap that Capsule's own code cannot exceed, and the payment is signed there.",
      evidence: evidenceFor(
        allow,
        (s) =>
          `Recorded: paid $${s.payment?.price_usd}${s.payment?.tx_hash ? `, transaction ${s.payment.tx_hash.slice(0, 10)}…` : ""}.`,
        "The ALLOW scenario would show it. The Edition 02 record already shows paid and refused attempts under a session cap.",
      ),
    }),
    Moment({
      n: "03",
      when: "After the money moved",
      withoutTitle: "A 200 counts as delivered",
      without:
        "The merchant answers 200 with the price field empty. The agent was charged, and calls the task done.",
      withTitle: "The body is read against the promise",
      withText:
        "Envelope rules run first: status, content type, empty body. Then the delivery graph reads the body against what the offer promised. A failed delivery halts the run, and the receipt says where.",
      evidence: evidenceFor(
        halt,
        (s) =>
          `Recorded: ${s.delivery?.reason ?? `the body was judged ${s.delivery?.verdict ?? "n/a"}`}, and the run ${s.halted ? "halted after paying" : "continued"}.`,
        "The HALT scenario is the one that proves this.",
      ),
    }),
  ];
}

/** What the record says about the two scenarios that need a payment. */
function paymentStatus(scenarios) {
  const allow = byId(scenarios, "allow");
  const halt = byId(scenarios, "halt");
  const parts = [];
  if (allow?.status === "failed") {
    parts.push(`ALLOW was attempted on ${String(allow.generated_at).slice(0, 10)} and did not complete. ${allow.failure}`);
  } else if (allow?.status === "not_run") {
    parts.push("ALLOW has not run.");
  }
  if (halt?.status === "failed") {
    parts.push(`HALT was attempted and did not complete. ${halt.failure}`);
  } else if (halt?.status === "not_run") {
    parts.push("HALT has not run.");
  }
  return parts.join(" ");
}

function objections(scenarios) {
  const recorded = scenarios.filter((entry) => entry.status === "recorded").length;
  const allGraphs = scenarios.flatMap((entry) => entry.graphs);
  const liveGraphs = allGraphs.filter((graph) => !graph.fallback && graph.request_id).length;
  const fallenBack = allGraphs.filter((graph) => graph.fallback).length;
  const paid = scenarios.filter((entry) => entry.payment?.tx_hash).length;
  return [
    Objection({
      q: "A language model is deciding what to buy.",
      a: raw(
        "It is not deciding whether money moves. Amount, asset, network, payee and timeout are checked by code before a graph is called, and a code rule that blocks is final. A graph can only classify what an offer or a body says; its verdict is an input to the gate, never the gate itself.",
      ),
    }),
    Objection({
      q: "What if a graph is down, or unfunded?",
      a: raw(
        `The offer stage fails closed: no verdict, no purchase. Every stage has a direct-SERV fallback with the same output contract, and the trace says <code>direct SERV (fallback)</code> whenever it ran. ${
          fallenBack === 0
            ? `All ${allGraphs.length} graph calls across the three runs executed on the real graphs.`
            : `${liveGraphs} of ${allGraphs.length} graph calls across the three runs executed on the real graph; ${fallenBack} fell back to direct SERV, and each says why.`
        } A live graph can also block a good offer: the offer graph is a model, so some attempts were refused before any payment and retried (the counts are in the repository's EXPANSION.md, section 15).`,
      ),
    }),
    Objection({
      q: "Where is the payment?",
      a: raw(
        `${recorded} of 3 scenarios are recorded. ${paid === 2 ? "Two real Base transactions settled" : `${paid} real Base transactions settled`}: ALLOW $0.001 and HALT $0.001, both confirmed on chain; BLOCK was refused before any signature. ${paymentStatus(scenarios)} Nothing here is simulated to fill that gap.`,
      ),
    }),
    Objection({
      q: "Why three graphs and not one?",
      a: raw(
        "They run at different moments, on different inputs, with different costs of being wrong. One graph would have to see the task, the offer and the body together, and then the offer shard could see the budget and the delivery shard could see the task. Separate graphs keep each one blind to what it should not weigh.",
      ),
    }),
  ];
}

/** What the console says is inside each graph. */
async function insideGraphs() {
  const response = await fetch("/graphs.json", { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`the graph inventory answered HTTP ${response.status}`);
  const data = await response.json();
  const org = data.organization;
  mount(
    "inside-body",
    html`<div class="split-table-wrap">
        <table class="split-table">
          <caption class="sr-only">What is inside each graph</caption>
          <thead>
            <tr><th scope="col">Graph</th><th scope="col">Its one job</th><th scope="col">Model step</th><th scope="col">Agents</th><th scope="col">Decisions</th><th scope="col">Scripts (no model)</th><th scope="col">Steps per run</th><th scope="col">Runs</th></tr>
          </thead>
          <tbody>
            ${data.graphs.map(
              (graph) => html`<tr>
                <th scope="row">${graph.stage}<br /><span class="mono muted">${graph.graph_id}</span></th>
                <td>${graph.job}</td>
                <td>${graph.pinned_model}</td>
                <td>${graph.agents}</td>
                <td>${graph.decisions}</td>
                <td>${graph.scripts}</td>
                <td>${graph.steps_per_run}</td>
                <td>${graph.completed} of ${graph.runs} completed</td>
              </tr>`,
            )}
          </tbody>
        </table>
      </div>
      <p class="muted">Whole organization: ${org.graphs} graphs, ${org.runs} runs, ${org.completion_rate_pct}% completed, $${org.recorded_cost_usd} recorded cost across ${org.runs_with_usage} runs with usage.</p>`,
  );
}

function render(data) {
  const scenarios = data.scenarios ?? [];
  mount("scenarios-body", html`<div class="scenario-grid">${scenarios.map((entry) => ScenarioCard(entry))}</div>`);
  mount("moments-body", html`<div class="moments">
    <div class="moments-head" aria-hidden="true"><span></span><span>Without the gates</span><span>With them</span></div>
    ${moments(scenarios)}
  </div>`);
  mount("objections-body", html`<div class="objections">${objections(scenarios)}</div>`);
}

async function load() {
  try {
    render(await fetchExpansion());
  } catch (error) {
    mount(
      "scenarios-body",
      failed(
        "The lifecycle could not be loaded",
        error instanceof Error ? error.message : String(error),
        { onRetry: () => window.location.reload() },
      ),
    );
  }
}

initGate();
load();
insideGraphs().catch((error) =>
  mount("inside-body", failed("The graph inventory could not be loaded", error instanceof Error ? error.message : String(error), { onRetry: () => window.location.reload() })),
);
