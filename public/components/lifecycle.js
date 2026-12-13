/**
 * The lifecycle components.
 *
 * Three moments in one purchase, three graphs, and the code that decides.
 * Every value on screen comes from the run's own receipts; a scenario that has
 * not run is drawn as "not run", never as a placeholder number.
 *
 * Like every component here, these know markup and nothing else.
 */
import { html } from "./dom.js";

const GATE = {
  allow: { cls: "gate-allow", glyph: "●", label: "ALLOW" },
  block: { cls: "gate-block", glyph: "▲", label: "BLOCK" },
  halt: { cls: "gate-halt", glyph: "■", label: "HALT" },
};

const RUN_STATE = {
  recorded: { cls: "run-recorded", label: "recorded" },
  failed: { cls: "run-failed", label: "attempted, did not complete" },
  not_run: { cls: "run-none", label: "not run yet" },
};

/**
 * The scenario's badge: its word, its shape, its colour.
 *
 * @param {{id: "allow" | "block" | "halt"}} props
 */
export function GateBadge(props) {
  const gate = GATE[props.id] ?? GATE.block;
  return html`<span class="gate ${gate.cls}">
    <span class="glyph" aria-hidden="true">${gate.glyph}</span>${gate.label}
  </span>`;
}

/** @param {{status: string}} props */
export function RunState(props) {
  const state = RUN_STATE[props.status] ?? RUN_STATE.not_run;
  return html`<span class="run-state ${state.cls}">${state.label}</span>`;
}

/**
 * A strip of facts: label over value, mono numerals.
 *
 * @param {{facts: Array<{label: string, value: unknown, title?: string}>}} props
 */
export function FactStrip(props) {
  return html`<dl class="dfacts">
    ${props.facts.map(
      (fact) => html`<div title="${fact.title ?? ""}">
        <dt>${fact.label}</dt>
        <dd>${fact.value ?? "n/a"}</dd>
      </div>`,
    )}
  </dl>`;
}

/**
 * The graph calls of one scenario, with the time each took drawn to scale.
 *
 * @param {{graphs: Array<{stage: string, graph_id: string | null, request_id: string | null, fallback: boolean, latency_ms: number | null, error: string | null}>}} props
 */
export function GraphCalls(props) {
  if (!props.graphs.length) {
    return html`<p class="muted">No graph was called.</p>`;
  }
  const slowest = Math.max(...props.graphs.map((graph) => graph.latency_ms ?? 0), 1);
  return html`<ul class="calls" aria-label="The graph calls of this scenario">
    ${props.graphs.map((graph) => {
      const width = Math.max(4, Math.round(((graph.latency_ms ?? 0) / slowest) * 100));
      return html`<li class="call">
        <div class="call-top">
          <strong class="call-stage">${graph.stage}</strong>
          ${graph.fallback
            ? html`<span class="ran ran-fallback" title="${graph.error ?? ""}">direct SERV (fallback)</span>`
            : html`<span class="ran ran-graph">graph, live</span>`}
          <span class="depth call-time"><span class="depth-bar"><i style="width:${width}%"></i></span>
            <span class="mono">${seconds(graph.latency_ms)}</span></span>
        </div>
        <div class="call-ids mono">
          <span title="${graph.graph_id ?? ""}">${graph.graph_id ?? "no graph id"}</span>
          <span title="${graph.request_id ?? ""}">request ${shorten(graph.request_id)}</span>
        </div>
      </li>`;
    })}
  </ul>`;
}

/** @param {string | null} value */
function shorten(value) {
  if (!value) return "none";
  return value.length > 13 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

/** @param {number | null} ms */
function seconds(ms) {
  return ms === null || ms === undefined ? "n/a" : `${(ms / 1000).toFixed(1)} s`;
}

/** @param {string | null} value */
function usd(value) {
  return value === null || value === undefined ? "n/a" : `$${value}`;
}

/**
 * One scenario, as a card inside a ticked frame.
 *
 * @param {object} props the scenario view from /expansion.json
 */
export function ScenarioCard(props) {
  const gate = props.gate;
  const ran = props.status !== "not_run";
  const decidedBy = gate?.actor === "code" ? "code" : gate?.actor === "graph" ? "offer graph" : (gate?.actor ?? "n/a");
  const rule = gate?.code_rule ?? gate?.graph_rule ?? "n/a";
  return html`<article class="scenario" aria-labelledby="sc-${props.id}">
    <span class="tick tl" aria-hidden="true"></span><span class="tick tr" aria-hidden="true"></span>
    <span class="tick bl" aria-hidden="true"></span><span class="tick br" aria-hidden="true"></span>
    <header class="scenario-head">
      <h3 id="sc-${props.id}">${GateBadge({ id: props.id })}</h3>
      ${RunState({ status: props.status })}
    </header>
    <p class="scenario-meaning">${props.meaning}</p>
    ${ran
      ? html`
          ${props.task ? html`<p class="scenario-task"><span class="k">Task</span> ${props.task}</p>` : ""}
          ${FactStrip({
            facts: [
              { label: "Gate", value: gate?.decision ?? "none reached" },
              { label: "Decided by", value: decidedBy },
              { label: "Rule", value: rule },
              { label: "Offer price", value: usd(props.offer?.amount_usd) },
              { label: "Spent", value: usd(props.spent_usd) },
              {
                label: "Checks",
                value: props.checks ? `${props.checks.passed}/${props.checks.total}` : "n/a",
              },
            ],
          })}
          ${gate?.reason ? html`<p class="scenario-reason">${gate.reason}</p>` : ""}
          ${props.failure
            ? html`<p class="scenario-failure"><strong>Why it did not complete.</strong> ${props.failure}</p>`
            : ""}
          ${GraphCalls({ graphs: props.graphs })}
        `
      : html`<p class="muted">No run is recorded for this scenario. Nothing on this card is a placeholder.</p>`}
  </article>`;
}

/**
 * One moment of the purchase, told twice: without the gate, and with it.
 *
 * @param {{n: string, when: string, withoutTitle: string, without: string, withTitle: string, withText: string, evidence: string}} props
 */
export function Moment(props) {
  return html`<div class="moment">
    <div class="moment-when"><span class="moment-n">${props.n}</span>${props.when}</div>
    <div class="moment-cell moment-without">
      <span class="moment-mark" aria-hidden="true">–</span>
      <div><strong>${props.withoutTitle}</strong><p>${props.without}</p></div>
    </div>
    <div class="moment-cell moment-with">
      <span class="moment-mark" aria-hidden="true">✓</span>
      <div><strong>${props.withTitle}</strong><p>${props.withText}</p><p class="moment-evidence">${props.evidence}</p></div>
    </div>
  </div>`;
}

/**
 * An objection, stated the way a sceptic would state it, and answered.
 *
 * @param {{q: string, a: string}} props
 */
export function Objection(props) {
  return html`<div class="objection">
    <h3>${props.q}</h3>
    <p>${props.a}</p>
  </div>`;
}
