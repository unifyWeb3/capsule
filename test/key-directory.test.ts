/**
 * Reading an agent's keys from Kite's public directory.
 *
 * The network is a stubbed `fetch`. What matters is what is asked, what is
 * believed, and what happens when the answer is late, large, wrong or missing.
 */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ReadableStream } from "node:stream/web";
import { CACHE_FALLBACK_MS, MAX_DIRECTORY_BYTES, fetchPublishedKeys, forgetPublishedKeys } from "../src/key-directory.js";

const DID = "did:kite:test:agent";
const KEY = { key_id: "k1", pub_key: "", address: `0x${"ab".repeat(20)}`, status: "active" };
const NOW = Date.parse("2026-12-26T12:00:00Z");
const realFetch = globalThis.fetch;

let asked: Array<{ url: string; init: RequestInit }> = [];
let answer: (signal: AbortSignal) => Response | Promise<Response>;
const keys = (...list: unknown[]) => new Response(JSON.stringify({ data: { keys: list } }));
const read = (now = NOW) => fetchPublishedKeys(DID, { now });

beforeEach(() => {
  forgetPublishedKeys();
  asked = [];
  answer = () => keys(KEY);
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    asked.push({ url: String(input instanceof Request ? input.url : input), init });
    return answer(init.signal!);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("one address is asked, over https, with no redirects and no credentials", async () => {
  const [key] = await read();
  assert.equal(key?.active, true);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.url, "https://passport.prod.gokite.ai/v1/agents/did%3Akite%3Atest%3Aagent/signingKeys");
  assert.equal(asked[0]!.init.redirect, "manual");
  assert.ok(!Object.keys(asked[0]!.init.headers ?? {}).some((name) => /auth|cookie/i.test(name)));
});

test("a DID cannot be used to reach another address", async () => {
  for (const did of ["", "did:web:evil.test", "did:kite:", "did:kite:a/../../v1/other", "did:kite:a?x=1", "did:kite:a#b", "did:kite:@evil.test/", `did:kite:${"a".repeat(300)}`, "https://evil.test/keys"]) {
    await assert.rejects(fetchPublishedKeys(did, { now: NOW }), /not a Kite agent/, did);
  }
  assert.equal(asked.length, 0);
});

test("a directory that does not answer, or stops half way, is given up on quickly", async () => {
  answer = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  let started = Date.now();
  await assert.rejects(fetchPublishedKeys(DID, { now: NOW, connectMs: 40, totalMs: 20_000 }), /did not answer/);
  assert.ok(Date.now() - started < 1000, "it does not wait for the total when nothing has been answered");
  answer = (signal) =>
    new Response(new ReadableStream({ start: (stream) => signal.addEventListener("abort", () => stream.error(signal.reason)) }) as never);
  started = Date.now();
  await assert.rejects(fetchPublishedKeys(DID, { now: NOW, connectMs: 40, totalMs: 80 }), /did not answer/);
  assert.ok(Date.now() - started < 1000);
});

test("an answer that is too large, or is not a list of keys, is not believed", async () => {
  const endless = () =>
    new Response(new ReadableStream({ pull: (stream) => stream.enqueue(new Uint8Array(16 * 1024).fill(32)) }) as never);
  answer = endless;
  await assert.rejects(read(), /too large/);
  answer = () => new Response("{}", { headers: { "content-length": String(MAX_DIRECTORY_BYTES + 1) } });
  await assert.rejects(read(), /too large/);
  for (const body of ["", "<html>", "{}", "null", '{"data":{}}', '{"data":{"keys":{}}}', '{"data":{"keys":[7]}}']) {
    answer = () => new Response(body);
    await assert.rejects(read(), /not a list of keys/, body);
  }
});

test("a key is active only when nothing about it says otherwise", async () => {
  const later = "2027-01-01T00:00:00Z";
  const earlier = "2026-01-01T00:00:00Z";
  const cases: Array<[Record<string, unknown>, boolean]> = [
    [{}, true],
    [{ active: true }, true],
    [{ valid_from: earlier, valid_to: later }, true],
    [{ valid_to: null }, true],
    [{ status: "revoked" }, false],
    [{ status: "pending" }, false],
    [{ status: undefined }, false],
    [{ active: false }, false],
    [{ active: true, status: "revoked" }, false],
    [{ active: "yes", status: undefined }, false],
    [{ valid_to: earlier }, false],
    [{ valid_from: later }, false],
    [{ valid_to: "whenever" }, false],
    [{ revoked_at: earlier }, false],
  ];
  for (const [patch, expected] of cases) {
    answer = () => keys({ ...KEY, ...patch });
    const [key] = await read();
    assert.equal(key?.active, expected, JSON.stringify(patch));
  }
});

// ------------------------------------------------------- rotation and cache --

test("the directory is asked every time, so a new or revoked key is seen at once", async () => {
  assert.equal((await read())[0]?.active, true);
  answer = () => keys({ ...KEY, status: "revoked" }, { ...KEY, key_id: "k2" });
  assert.deepEqual((await read(NOW + 1000)).map((key) => [key.key_id, key.active]), [["k1", false], ["k2", true]]);
  assert.equal(asked.length, 2);
});

test("when the directory cannot be reached, keys read in the last few minutes still count, and no longer", async () => {
  await read();
  for (const failure of [
    () => { throw new TypeError("fetch failed"); },
    () => new Response("", { status: 503 }),
    () => new Response("", { status: 429 }),
  ]) {
    answer = failure as never;
    assert.equal((await read(NOW + CACHE_FALLBACK_MS - 1))[0]?.key_id, "k1");
    await assert.rejects(read(NOW + CACHE_FALLBACK_MS + 1));
  }
});

test("using kept keys does not make them last longer", async () => {
  await read();
  answer = () => { throw new TypeError("fetch failed"); };
  await read(NOW + CACHE_FALLBACK_MS - 1);
  await assert.rejects(read(NOW + 2 * CACHE_FALLBACK_MS - 2));
});

test("a revoked key is not brought back by an outage", async () => {
  await read();
  answer = () => keys({ ...KEY, status: "revoked" });
  await read(NOW + 1000);
  answer = () => { throw new TypeError("fetch failed"); };
  assert.equal((await read(NOW + 2000))[0]?.active, false);
});

test("a key that ends while it is kept has ended", async () => {
  answer = () => keys({ ...KEY, valid_to: new Date(NOW + 60_000).toISOString() });
  assert.equal((await read())[0]?.active, true);
  answer = () => { throw new TypeError("fetch failed"); };
  assert.equal((await read(NOW + 61_000))[0]?.active, false);
});

test("an answer is not an outage: no such agent, a refusal or a redirect forgets what was kept", async () => {
  for (const status of [404, 401, 403, 410, 302, 307]) {
    forgetPublishedKeys();
    answer = () => keys(KEY);
    await read();
    answer = () => new Response("", { status, headers: { location: "https://evil.test/keys" } });
    await assert.rejects(read(NOW + 1000), new RegExp(String(status)));
    assert.ok(asked.every((request) => request.url.startsWith("https://passport.prod.gokite.ai/")));
    answer = () => { throw new TypeError("fetch failed"); };
    await assert.rejects(read(NOW + 2000));
  }
});

test("one agent's kept keys are never used for another", async () => {
  await read();
  answer = () => { throw new TypeError("fetch failed"); };
  await assert.rejects(fetchPublishedKeys("did:kite:test:other", { now: NOW + 1000 }));
});

test("what is kept is bounded", async () => {
  for (let n = 0; n < 600; n += 1) await fetchPublishedKeys(`did:kite:test:n${n}`, { now: NOW });
  answer = () => { throw new TypeError("fetch failed"); };
  await assert.rejects(fetchPublishedKeys("did:kite:test:n0", { now: NOW + 1 }), "the oldest was let go");
  assert.equal((await fetchPublishedKeys("did:kite:test:n599", { now: NOW + 1 })).length, 1);
});
