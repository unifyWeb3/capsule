/**
 * The trace.
 *
 * It shows the check happening rather than the answer it produced. A reader
 * who sees "fetched → parsed → hash chain intact → 2 transfers confirmed on
 * Base → 2 refusals → the limit cost" learns something a JSON blob cannot
 * teach: that the check is real, and what it does and does not cover.
 */
import { VERIFY_PARAMS, fetchPublishedProof } from "./lib/api.js";
import {
  Callout,
  RecordList,
  StatusChip,
  TraceList,
  failed,
  html,
  mount,
  raw,
  showSection,
} from "./components/library.js";
import { VerificationPanel } from "./components/sections.js";
import { recordProps, traceProps, verificationProps } from "./lib/compose.js";

const form = document.getElementById("form");
const input = document.getElementById("log-url");
const go = document.getElementById("go");
const body = document.getElementById("trace-body");

/** The three answers. Anything else is shown as no answer, never as a yes. */
const VERDICT = {
  VERIFIED: { kind: "verified", label: "verified" },
  INVALID: { kind: "fault", label: "invalid" },
  UNVERIFIABLE: { kind: "neutral", label: "could not be verified" },
  NOT_APPLICABLE: { kind: "neutral", label: "nothing to check" },
};
const PARTS = [
  ["log", "The log"],
  ["signature", "The signature"],
  ["payments", "The payments"],
];

function verdict(proof) {
  const chip = (status) => raw(StatusChip(VERDICT[status] ?? { kind: "neutral", label: "no verdict" }));
  return html`<div class="state" role="status" id="verdict">
    <p>${chip(proof.status)} <strong>This record</strong></p>
    ${PARTS.map(
      ([key, name]) => html`<p>
        ${chip(proof.checks?.[key]?.status)} <strong>${name}</strong><br />
        ${proof.checks?.[key]?.detail ?? "not reported"}
      </p>`,
    )}
    ${(proof.notes ?? []).map((note) => html`<p>${note}</p>`)}
  </div>`;
}

const options = () => {
  const query = new URLSearchParams(window.location.search);
  return Object.fromEntries(VERIFY_PARAMS.map((name) => [name, query.get(name)?.trim() ?? ""]));
};

function fail(message) {
  mount(
    "trace-body",
    failed("The log could not be verified", message, {
      onRetry: () => window.location.reload(),
    }),
  );
  showSection("record", false);
  showSection("verification", false);
}

async function verify(url) {
  go.disabled = true;
  mount("trace-body", '<div class="state" role="status" aria-live="polite"><p>Fetching the log…</p></div>');
  try {
    const proof = await fetchPublishedProof(url, options());
    mount("trace-body", `${verdict(proof)}${TraceList(traceProps(proof))}`);

    const record = recordProps(proof);
    const count = document.getElementById("record-count");
    if (count) count.textContent = record.countLabel;
    mount("record-body", RecordList(record));

    mount(
      "verify-body",
      `${Callout({
        body:
          "The payments below are the chain's. The refusals are only the log's own account: a " +
          "refusal leaves nothing on chain, and nothing here confirms it.",
      })}${VerificationPanel(verificationProps(proof))}`,
    );
    showSection("record", true);
    showSection("verification", true);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  } finally {
    go.disabled = false;
  }
}

form?.addEventListener("submit", (event) => {
  event.preventDefault();
  const url = input.value.trim();
  if (!url) return;
  const next = new URL(window.location.href);
  next.searchParams.set("log", url);
  for (const name of ["attestation", "payer"]) {
    const value = document.getElementById(name).value.trim();
    if (value) next.searchParams.set(name, value);
    else next.searchParams.delete(name);
  }
  window.history.replaceState({}, "", next);
  verify(url);
});

const fromUrl = new URLSearchParams(window.location.search).get("log");
for (const name of ["attestation", "payer"]) document.getElementById(name).value = options()[name];
if (fromUrl) {
  input.value = fromUrl;
  verify(fromUrl);
}
