/**
 * The proof sheet.
 *
 * Numbered checks, each with the value observed. The recorded-run rows come
 * from /proof.json (whose chain reads are made when it is requested) and the
 * Expansion Round rows from /expansion.json. Built with the DOM API and
 * textContent only: the payload is evidence, and no part of it is markup.
 */
import { fetchOurProof } from "./lib/api.js";

const MARK = {
  pass: { glyph: "✓", cls: "rule-pass", word: "passed" },
  fail: { glyph: "✕", cls: "rule-fail", word: "failed" },
  info: { glyph: "○", cls: "rule-skip", word: "noted" },
  warn: { glyph: "△", cls: "rule-skip", word: "recorded, graphs fell back" },
  // Stored when the run happened. This page does not repeat it.
  recorded: { glyph: "○", cls: "rule-skip", word: "recorded, not re-checked here" },
  // Not a pass, and not evidence of a failure either.
  unknown: { glyph: "?", cls: "rule-skip", word: "could not be checked" },
};

/** A part of the proof in the page's words. Anything unrecognised is not a pass. */
const stateOf = (result) =>
  result === "verified" || result === "confirmed" ? "pass" : result === "failed" || result === "mismatch" ? "fail" : "unknown";

const OVERALL = {
  verified: ["pass", "Every check below was made for this page and held"],
  failed: ["fail", "This record is not verified: a check contradicts it"],
  unverified: ["unknown", "This record is not verified: a check could not be made"],
  no_payments: ["info", "There is no payment in this record to verify"],
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function row(n, state, label, detail, link) {
  const mark = MARK[state];
  const item = el("li", mark.cls);
  item.append(el("span", "rule-glyph", mark.glyph));
  const text = el("span", "rule-label");
  text.append(el("strong", "", `${String(n).padStart(2, "0")}  ${label}`));
  if (detail) text.append(el("br"), el("span", "mono muted", detail));
  if (link) {
    const a = el("a", "mono", link.text);
    a.href = link.href;
    a.rel = "noreferrer";
    text.append(el("br"), a);
  }
  item.append(text, el("span", "rule-word", mark.word));
  return item;
}

const short = (value) =>
  typeof value === "string" && value.length > 18
    ? `${value.slice(0, 10)}…${value.slice(-6)}`
    : (value ?? "n/a");
const same = (a, b) => Boolean(a && b && String(a).toLowerCase() === String(b).toLowerCase());

function recordedRows(proof) {
  const rows = [];
  let n = 0;
  const log = proof.log ?? {};
  const parts = proof.checks ?? {};
  const [state, words] = OVERALL[proof.status] ?? ["unknown", "The proof did not say whether it is verified"];
  rows.push(row(++n, state, words, Object.values(parts).map((part) => part.detail).join(". ")));
  rows.push(
    row(
      ++n,
      stateOf(parts.log?.result),
      "The hash chain is intact",
      `${log.records ?? "?"} records, ${log.algorithm ?? "keccak-256"}, head ${short(log.head)}`,
    ),
  );

  const att = proof.attestation;
  rows.push(
    row(
      ++n,
      stateOf(parts.signature?.result),
      "The key recorded for this agent signed this log head",
      att
        ? `${att.did ?? "no DID"}, key ${short(att.key_id)}, address ${short(att.address)}. ${parts.signature?.detail ?? ""}`
        : "no attestation in the proof",
    ),
  );

  const checks = Array.isArray(proof.chain_checks) ? proof.chain_checks : [];
  for (const check of checks) {
    const paid = check.outcome === "confirmed" && !check.found ? "unknown" : stateOf(check.outcome);
    rows.push(
      row(
        ++n,
        paid,
        `A payment to ${check.merchant ?? "a merchant"} is a real USDC transfer`,
        `${check.outcome}${check.note && paid !== "pass" ? ` (${check.note})` : ""}, block ${check.block_number ?? "n/a"}, ${check.confirmations ?? "?"} confirmations`,
        proof.chain?.explorer
          ? { text: short(check.tx_hash), href: `${proof.chain.explorer}/tx/${check.tx_hash}` }
          : undefined,
      ),
    );
    const sender = check.sender ?? check.transfers?.[0]?.from;
    rows.push(
      row(
        ++n,
        !sender || !proof.payer_address ? "unknown" : same(sender, proof.payer_address) ? "pass" : "fail",
        "It was paid by the session's wallet",
        `sender ${short(sender)}, session wallet ${short(proof.payer_address)}`,
      ),
    );
  }

  const steps = Array.isArray(proof.steps) ? proof.steps : [];
  const refused = steps.filter((step) => step.outcome === "refused");
  const refusedWithTx = refused.filter((step) => step.tx_hash);
  rows.push(
    row(
      ++n,
      refusedWithTx.length === 0 ? "pass" : "fail",
      "A refusal left no payment behind",
      `${refused.length} refused, ${refusedWithTx.length} with a transaction. A refusal is the owner's signed account; the absence of a payment corroborates it.`,
    ),
  );

  const spent = Number(proof.totals?.spent_usd);
  const budget = Number(proof.totals?.session_budget_usd);
  rows.push(
    row(
      ++n,
      Number.isFinite(spent) && Number.isFinite(budget) && spent <= budget ? "pass" : "fail",
      "Spend stayed inside the signed budget",
      `$${proof.totals?.spent_usd ?? "?"} spent of $${proof.totals?.session_budget_usd ?? "?"}`,
    ),
  );
  return { rows, passed: rows.filter((r) => r.classList.contains("rule-pass")).length, unread: rows.filter((r) => r.classList.contains("rule-skip")).length };
}

function expansionRows(data) {
  const rows = [];
  let n = 0;
  for (const s of data.scenarios ?? []) {
    const graphs = s.graphs ?? [];
    const live = graphs.filter((g) => !g.fallback && g.request_id).length;
    const gate = s.gate?.decision ?? "none reached";
    const ok = s.status === "recorded";
    const anyFallback = graphs.some((g) => g.fallback);
    const detail =
      `gate ${gate}${s.gate?.code_rule || s.gate?.graph_rule ? ` (${s.gate.code_rule ?? s.gate.graph_rule})` : ""}` +
      `, graphs live ${live}/${graphs.length}, spent $${s.spent_usd ?? "n/a"}` +
      (s.checks ? `, checks ${s.checks.passed}/${s.checks.total}` : "") +
      (s.delivery?.verdict ? `, delivery ${s.delivery.verdict}` : "");
    const tx = s.payment?.tx_hash;
    rows.push(
      row(
        ++n,
        ok ? (anyFallback ? "warn" : "recorded") : "fail",
        `${s.title}: ${s.meaning}`,
        detail,
        tx && s.chain?.explorer ? { text: short(tx), href: `${s.chain.explorer}/tx/${tx}` } : undefined,
      ),
    );
    const fell = graphs.filter((g) => g.fallback);
    if (fell.length) {
      rows.push(
        row(
          ++n,
          "info",
          `${s.title}: ${fell.length} graph call${fell.length === 1 ? "" : "s"} ran on direct SERV, not the graph`,
          fell[0].error ? String(fell[0].error).slice(0, 160) : "fallback",
        ),
      );
    }
  }
  return rows;
}

const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);

function evalRows(data) {
  const rows = [];
  let n = 0;
  const initial = new Map((data.initial_summary ?? []).map((r) => [r.layer, r]));
  for (const layer of data.layers ?? []) {
    const first = initial.get(layer.id);
    const clean = layer.unexpected_misses === 0;
    rows.push(
      row(
        ++n,
        clean ? "pass" : "fail",
        layer.title,
        `${layer.correct}/${layer.cases} correct, ${layer.unexpected_misses} unexpected miss${layer.unexpected_misses === 1 ? "" : "es"}, ${layer.known_limits} known limit${layer.known_limits === 1 ? "" : "s"}` +
          (first ? `. First run: ${first.correct}/${first.cases}, ${first.unexpected_misses} unexpected.` : ""),
      ),
    );
  }
  const cat = data.real_catalog_false_positives;
  if (cat) {
    rows.push(
      row(
        ++n,
        cat.flagged === 0 ? "pass" : "fail",
        "No real merchant in the Kite catalog is flagged as hostile",
        `${cat.flagged} of ${cat.services} flagged${cat.flagged_names?.length ? `: ${cat.flagged_names.join(", ")}` : ""}`,
      ),
    );
  }
  const guard = data.serv_prompt_guard;
  if (guard) {
    const runs = [...(guard.history ?? []), guard];
    const hostile = runs.map((r) => pct(r.hostile.refused, r.hostile.calls));
    const benign = runs.map((r) => pct(r.benign.refused, r.benign.calls));
    const range = (list) => (Math.min(...list) === Math.max(...list) ? `${list[0]}%` : `${Math.min(...list)}–${Math.max(...list)}%`);
    const misses = (guard.local_misses ?? []).map((m) => `${m.id} ${m.refused_of}`).join(", ");
    rows.push(
      row(
        ++n,
        "info",
        "SERV Prompt Guard on offer text, measured live: set to record, not block",
        `${runs.length} run${runs.length === 1 ? "" : "s"} kept. It refused ${range(hostile)} of hostile calls and ${range(benign)} of honest ones, and varied between identical calls. The attacks local patterns miss, refused: ${misses || "n/a"}.`,
      ),
    );
  }
  return rows;
}

async function load() {
  const stamp = document.getElementById("sheet-stamp");
  const checksBody = document.getElementById("checks-body");
  const expansionBody = document.getElementById("expansion-body");
  const evalsBody = document.getElementById("evals-body");
  const [proofResult, expansionResult, evalsResult] = await Promise.allSettled([
    fetchOurProof(),
    fetch("/expansion.json", { headers: { accept: "application/json" } }).then((r) => {
      if (!r.ok) throw new Error(`/expansion.json answered HTTP ${r.status}`);
      return r.json();
    }),
    fetch("/evals.json", { headers: { accept: "application/json" } }).then((r) => {
      if (!r.ok) throw new Error(`/evals.json answered HTTP ${r.status}`);
      return r.json();
    }),
  ]);

  if (evalsResult.status === "fulfilled") {
    const rows = evalRows(evalsResult.value);
    evalsBody.replaceChildren(...rows);
    const clean = rows.filter((r) => r.classList.contains("rule-pass")).length;
    document.getElementById("evals-count").textContent = `${clean} of ${rows.filter((r) => !r.classList.contains("rule-skip")).length} clean`;
  } else {
    evalsBody.replaceChildren(row(1, "fail", "The evaluation could not be read", String(evalsResult.reason?.message ?? evalsResult.reason)));
  }

  if (proofResult.status === "fulfilled") {
    const { rows, passed, unread } = recordedRows(proofResult.value);
    checksBody.replaceChildren(...rows);
    document.getElementById("checks-count").textContent = `${passed} of ${rows.length} passed${unread ? `, ${unread} not confirmed` : ""}`;
    stamp.textContent = `Edition 02 record: ${proofResult.value.status ?? "status unknown"}. Checked at ${proofResult.value.checked_at ?? "n/a"}`;
  } else {
    checksBody.replaceChildren(row(1, "fail", "The proof could not be read", String(proofResult.reason?.message ?? proofResult.reason)));
  }

  if (expansionResult.status === "fulfilled") {
    expansionBody.replaceChildren(...expansionRows(expansionResult.value));
  } else {
    expansionBody.replaceChildren(row(1, "fail", "The Expansion Round summary could not be read", String(expansionResult.reason?.message ?? expansionResult.reason)));
  }
}

load();
