/**
 * The keys Kite publishes for an agent.
 *
 * `/verify` runs this for logs that strangers hand it, so nothing about the
 * request comes from them except the agent's name, which has to look like one:
 *
 *   - one directory, written here, over https. No address in a log or a
 *     signature is ever followed, and neither is a redirect;
 *   - the directory has a few seconds, and its answer has a size limit;
 *   - it is asked every time, so a key that was added or revoked counts at once;
 *   - keys that were read are kept for one purpose: to get through a short
 *     outage. After five minutes they are too old to be believed.
 *
 * An answer is not an outage. "No such agent" or an unreadable list is believed
 * over anything that was kept.
 */

/** The only places keys are read from. The dev Passport is a different set of agents. */
const KEY_DIRECTORIES: readonly string[] = ["https://passport.prod.gokite.ai"];
export const PASSPORT_API = KEY_DIRECTORIES[0]!;

/** Until the directory starts to answer, and until it has finished. */
const CONNECT_MS = 3_000;
const TOTAL_MS = 5_000;
export const MAX_DIRECTORY_BYTES = 64 * 1024;

/** How long keys that were read may stand in for a directory that cannot be reached. */
export const CACHE_FALLBACK_MS = 5 * 60_000;
const MAX_KEPT = 500;

const AGENT = /^did:kite:[A-Za-z0-9._:-]{1,200}$/;

export interface AgentKey {
  key_id: string;
  pub_key: string;
  address: string;
  active: boolean;
}

type Listed = Record<string, unknown>;

/** What was read, as it was written, so that a key which ends while it is kept has ended. */
const kept = new Map<string, { at: number; listed: Listed[] }>();

/** Drops everything that was kept. For tests. */
export function forgetPublishedKeys(): void {
  kept.clear();
}

/** The directory could not be reached, which says nothing about the keys. */
class Unreachable extends Error {}

/**
 * Active, and nothing says otherwise. A date that cannot be read says otherwise.
 *
 * `status` is what the directory uses today: active, pending or revoked.
 */
function isActive(key: Listed, now: number): boolean {
  if (key.status !== undefined && key.status !== null && key.status !== "active") return false;
  if (key.active !== undefined && key.active !== true) return false;
  if (key.status !== "active" && key.active !== true) return false;
  if (key.revoked_at) return false;
  if (key.valid_from && !(Date.parse(String(key.valid_from)) <= now)) return false;
  if (key.valid_to && !(Date.parse(String(key.valid_to)) > now)) return false;
  return true;
}

function toAgentKey(key: Listed, now: number): AgentKey {
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  return {
    key_id: text(key.key_id),
    pub_key: text(key.pub_key),
    address: text(key.address) || text(key.settlement_address),
    active: isActive(key, now),
  };
}

async function readBounded(response: Response): Promise<string> {
  const tooLarge = (): Error => new Error(`the Passport directory's answer is too large (over ${MAX_DIRECTORY_BYTES / 1024} KB)`);
  if (Number(response.headers.get("content-length") ?? 0) > MAX_DIRECTORY_BYTES) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_DIRECTORY_BYTES) throw tooLarge(); // leaving the loop cancels the read
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function askDirectory(did: string, connectMs: number, totalMs: number): Promise<Listed[]> {
  const url = `${PASSPORT_API}/v1/agents/${encodeURIComponent(did)}/signingKeys`;
  if (!KEY_DIRECTORIES.includes(new URL(url).origin)) throw new Error("that is not a key directory Capsule reads");

  const stop = new AbortController();
  const connecting = setTimeout(() => stop.abort(), connectMs);
  const total = setTimeout(() => stop.abort(), totalMs);
  try {
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, { headers: { accept: "application/json" }, redirect: "manual", signal: stop.signal });
      clearTimeout(connecting);
      if (response.status >= 500 || response.status === 429) {
        throw new Unreachable(`the Passport directory answered HTTP ${response.status} for ${did}`);
      }
      if (!response.ok) throw new Error(`the Passport directory answered HTTP ${response.status} for ${did}`);
      text = await readBounded(response);
    } catch (error) {
      if (stop.signal.aborted) throw new Unreachable("the Passport directory did not answer in time");
      if (error instanceof TypeError) throw new Unreachable(`the Passport directory could not be reached: ${error.message}`);
      throw error;
    }
    let keys: unknown;
    try {
      keys = (JSON.parse(text) as { data?: { keys?: unknown } } | null)?.data?.keys;
    } catch {
      keys = null;
    }
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== "object" || key === null)) {
      throw new Error("the Passport directory's answer is not a list of keys");
    }
    return keys as Listed[];
  } finally {
    clearTimeout(connecting);
    clearTimeout(total);
    stop.abort(); // lets go of a body that was not read to the end
  }
}

/**
 * The agent's published signing keys, active and not. Throws when they cannot
 * be read, or be believed.
 *
 * It is a plain GET that needs no credential, so anyone can make the same one:
 *
 *   curl https://passport.prod.gokite.ai/v1/agents/<did>/signingKeys
 */
export async function fetchPublishedKeys(
  did: string,
  options: { now?: number; connectMs?: number; totalMs?: number } = {},
): Promise<AgentKey[]> {
  if (!AGENT.test(did)) throw new Error("that is not a Kite agent, so there is no key directory entry for it");
  const now = options.now ?? Date.now();
  let listed: Listed[];
  try {
    listed = await askDirectory(did, options.connectMs ?? CONNECT_MS, options.totalMs ?? TOTAL_MS);
    kept.delete(did); // so that the newest is always last
    kept.set(did, { at: now, listed });
    if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
  } catch (error) {
    const earlier = kept.get(did);
    if (!(error instanceof Unreachable)) {
      kept.delete(did);
      throw error;
    }
    if (!earlier || now - earlier.at > CACHE_FALLBACK_MS) throw error;
    listed = earlier.listed;
  }
  return listed.map((key) => toAgentKey(key, now));
}
