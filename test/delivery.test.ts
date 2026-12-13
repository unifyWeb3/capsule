import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkEnvelope,
  deliveryRule,
  haltDecision,
  quarantinedDelivery,
  readDelivery,
} from "../src/delivery.js";
import { paid } from "./lifecycle-fixtures.js";
import type { KpassSuccess } from "../src/kpass.js";

function success(overrides: Partial<KpassSuccess["x402"]>): KpassSuccess {
  const result = paid(null);
  if (!result.ok) throw new Error("fixture is not a success");
  return { ...result, x402: { status_code: 200, ...overrides } };
}

test("delivery: a parsed JSON body is read as JSON", () => {
  const envelope = readDelivery(
    success({ parsed_response_body: { spot_usd: 3100, as_of: "2026-12-12T00:00:00Z" } }),
  );
  assert.equal(envelope.http_status, 200);
  assert.equal(envelope.content_type, "application/json");
  assert.deepEqual(envelope.body, { spot_usd: 3100, as_of: "2026-12-12T00:00:00Z" });
});

test("delivery: a raw JSON string is parsed, a text body stays text", () => {
  assert.deepEqual(readDelivery(success({ response_body: '{"spot_usd":3100}' })).body, {
    spot_usd: 3100,
  });
  const text = readDelivery(success({ response_body: "spot is 3100" }));
  assert.equal(text.content_type, "text/plain");
  assert.equal(text.body, "spot is 3100");
});

test("delivery: a non-2xx status is a halt rule", () => {
  const envelope = readDelivery(
    success({ status_code: 502, parsed_response_body: { spot_usd: 3100 } }),
  );
  const check = checkEnvelope(envelope);
  assert.equal(check.ok, false);
  assert.equal(check.rule, "delivery_http_error");
});

test("delivery: an empty body is a halt rule, before any model reads it", () => {
  for (const body of [null, undefined, "", {}, []]) {
    const check = checkEnvelope({ http_status: 200, content_type: "application/json", body });
    assert.equal(check.ok, false, `expected ${JSON.stringify(body)} to be empty`);
    assert.equal(check.rule, "delivery_empty_body");
  }
  const ok = checkEnvelope({
    http_status: 200,
    content_type: "application/json",
    body: { spot_usd: 3100 },
  });
  assert.equal(ok.ok, true);
});

test("delivery: a missing field keeps its named rule", () => {
  assert.equal(
    deliveryRule("not_delivered", ["spot_usd"], null),
    "delivery_missing_field",
  );
  assert.equal(deliveryRule("delivered", [], null), "delivery_delivered");
  assert.equal(
    deliveryRule("partial", [], null),
    "delivery_not_delivered",
  );
  assert.equal(
    deliveryRule("not_delivered", ["spot_usd"], "delivery_http_error"),
    "delivery_http_error",
  );
});

test("delivery: a non-delivery halts, a partial halts only when cautious", () => {
  assert.equal(haltDecision("not_delivered", "standard", null, ["spot_usd"]).halt, true);
  assert.equal(haltDecision("partial", "cautious", null, ["spot_usd"]).halt, true);
  assert.equal(haltDecision("partial", "standard", null, ["spot_usd"]).halt, false);
  assert.equal(haltDecision("delivered", "cautious", null, []).halt, false);
  const envelope = haltDecision("not_delivered", "standard", "delivery_http_error", []);
  assert.equal(envelope.halt, true);
  assert.equal(envelope.rule, "delivery_http_error");
});

test("delivery: a quarantined payload is a non-delivery with its own rule", () => {
  const record = quarantinedDelivery("the shield matched an instruction override", [
    "ETH spot price",
  ]);
  assert.equal(record.verdict, "not_delivered");
  assert.equal(record.rule, "delivery_payload_quarantined");
  assert.deepEqual(record.missing, ["ETH spot price"]);
});
