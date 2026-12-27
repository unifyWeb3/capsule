/**
 * Identity attestation for the decision log.
 *
 * The log's head is signed with the agent's runtime key — the same secp256k1 key
 * the Kite Passport binds to the agent's DID. The public key is published by the
 * Passport's agent directory, so a third party can check two things separately:
 *
 *   1. that the signature is valid for the key the Passport publishes for this
 *      DID (the Passport's copy, fetched live, not ours);
 *   2. that the key signs the head of this decision log.
 *
 * Neither check requires trusting this program. Together they say: the agent
 * identified as this DID produced this record. The payments inside it are
 * settled on chain, and the refusals inside it were decided by the Passport.
 */
import { readFile } from "node:fs/promises";
import { hashMessage, recoverPublicKey, type Hex } from "viem";
import { privateKeyToAccount, publicKeyToAddress } from "viem/accounts";
import { fetchPublishedKeys, type AgentKey } from "./key-directory.js";

export { PASSPORT_API, fetchPublishedKeys, type AgentKey } from "./key-directory.js";

export const ATTESTATION_ALGORITHM = "EIP-191 secp256k1 (personal_sign)";

export interface Attestation {
  /** The domain separator, so a signature cannot be replayed onto another thing. */
  domain: string;
  /** The exact bytes signed. */
  message: string;
  /** The decision log's head hash. */
  head: string;
  /** The agent's DID. */
  did: string;
  /** The key id the Passport names this key by. */
  key_id: string | null;
  /** The address derived from the signing key. */
  address: string;
  algorithm: string;
  signature: Hex;
  signed_at: string;
}

/** The exact string that is signed. Changing it changes the signature. */
export function attestationMessage(input: {
  head: string;
  did: string;
  records: number;
  chain: string;
}): string {
  return buildAttestationMessage(input, "did:");
}

/**
 * The message format, parameterised on the DID prefix so the verifier can
 * accept both the legacy double-prefixed form (`did:did:…`, which the
 * published receipts were signed with) and the current single-prefix form.
 * New signatures always use the single prefix.
 */
function buildAttestationMessage(
  input: { head: string; did: string; records: number; chain: string },
  didPrefix: "did:" | "did:did:",
): string {
  // A DID may arrive already carrying its `did:` scheme prefix; the message
  // adds exactly one, either way.
  const bare = input.did.replace(/^(did:)+/, "");
  return [
    "capsule.decision-log.v1",
    `${didPrefix}${bare}`,
    `head:${input.head}`,
    `records:${input.records}`,
    `chain:${input.chain}`,
  ].join("\n");
}

/** Signs the log head with the agent's runtime key. */
export async function signLog(input: {
  head: string;
  did: string;
  keyId: string | null;
  records: number;
  chain: string;
  keyFile?: string;
}): Promise<Attestation> {
  const path =
    input.keyFile ?? process.env.KPASS_RUNTIME_KEY_FILE ?? ".kite-passport/runtime.key";
  const raw = (await readFile(path, "utf8")).trim();
  const key = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
  const account = privateKeyToAccount(key);
  const message = attestationMessage({
    head: input.head,
    did: input.did,
    records: input.records,
    chain: input.chain,
  });
  const signature = await account.signMessage({ message });
  return {
    domain: "capsule.decision-log.v1",
    message,
    head: input.head,
    did: input.did,
    key_id: input.keyId,
    address: account.address,
    algorithm: ATTESTATION_ALGORITHM,
    signature,
    signed_at: new Date().toISOString(),
  };
}

/** Why an attestation did or did not check out. Only `signed` is a yes. */
export type AttestationCode =
  | "signed"
  /** The message, the signature or the signer is wrong. */
  | "contradicted"
  /** Kite lists the signer for this agent, and says its key is no longer active. */
  | "retired_key"
  /** There is no active key to check it against, so nothing was shown either way. */
  | "no_usable_key";

/** The compressed secp256k1 key inside `secp256k1:<base64>`, as hex, or null. */
function publishedPoint(pubKey: string): string | null {
  const encoded = /^secp256k1:([A-Za-z0-9+/]+=*)$/.exec(pubKey)?.[1];
  const bytes = encoded ? Buffer.from(encoded, "base64") : null;
  return bytes?.length === 33 ? bytes.toString("hex") : null;
}

/** An uncompressed key (0x04, x, y) in the compressed form the Passport publishes. */
function compressed(publicKey: Hex): string {
  const x = publicKey.slice(4, 68);
  const yIsOdd = Number.parseInt(publicKey.slice(-1), 16) % 2 === 1;
  return `${yIsOdd ? "03" : "02"}${x}`;
}

/**
 * Verifies an attestation against the keys published for its agent.
 *
 * A key counts only if it is active and names somebody: an address, a public
 * key, or both, and everything it names has to match the signer. A key with
 * neither used to accept any signature at all.
 *
 * `expected`, when given, binds the attestation to the specific artifact the
 * caller holds: the message's records/chain must match. When omitted (older
 * callers), those fields are read out of the signed message, which proves
 * only that the message is self-consistent, not that it covers this artifact.
 */
export async function verifyAttestation(
  attestation: Attestation,
  published: AgentKey[],
  expected?: { records?: number; chain?: string },
): Promise<{ ok: boolean; code: AttestationCode; reason: string; recovered: string | null }> {
  const no = (code: AttestationCode, reason: string, recovered: string | null = null) => ({
    ok: false, code, reason, recovered,
  });
  if (!published.length) return no("no_usable_key", "the Passport publishes no key for this DID");

  // The message must be one of the known forms for exactly these fields.
  const fieldMatch = (prefix: "did:" | "did:did:"): boolean => {
    const recordsInMessage = Number(attestation.message.match(/records:(\d+)/)?.[1] ?? "0");
    const chainInMessage = attestation.message.match(/chain:(\S+)/)?.[1] ?? "";
    if (expected?.records !== undefined && recordsInMessage !== expected.records) return false;
    if (expected?.chain !== undefined && chainInMessage !== expected.chain) return false;
    const expectedMessage = buildAttestationMessage(
      {
        head: attestation.head,
        did: attestation.did,
        records: recordsInMessage,
        chain: chainInMessage,
      },
      prefix,
    );
    return expectedMessage === attestation.message;
  };
  if (!fieldMatch("did:") && !fieldMatch("did:did:")) {
    return no("contradicted", "the attestation message does not match its own fields");
  }

  // One recovery, shared by every candidate key.
  let publicKey: Hex;
  let recovered: string;
  try {
    publicKey = await recoverPublicKey({
      hash: hashMessage(attestation.message),
      signature: attestation.signature,
    });
    recovered = publicKeyToAddress(publicKey);
  } catch (error) {
    return no(
      "contradicted",
      `the signature did not recover: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
    );
  }
  if (recovered.toLowerCase() !== attestation.address.toLowerCase()) {
    return no("contradicted", "the signature recovered to a different address than the attestation names", recovered);
  }

  const usable = published.filter((key) => key.address || publishedPoint(key.pub_key));
  const signers = usable.filter((key) => {
    const point = publishedPoint(key.pub_key);
    return (
      (!key.address || key.address.toLowerCase() === recovered.toLowerCase()) &&
      (!point || point === compressed(publicKey))
    );
  });
  if (signers.some((key) => key.active)) {
    return { ok: true, code: "signed", reason: "the signature recovers to a key the Passport publishes", recovered };
  }
  // The date in a signature is only its signer's word, so nothing shows whether
  // it was made while the key was still good. That is a doubt, not a forgery.
  if (signers.length) {
    return no("retired_key", "the signature was made with a key the Passport lists as no longer active, and nothing shows when", recovered);
  }
  if (!usable.some((key) => key.active)) {
    return no("no_usable_key", "the Passport publishes no active key with an address or public key to check against", recovered);
  }
  return no("contradicted", "the signature was not made by a key the Passport publishes for this agent", recovered);
}

/** What a signature says about one particular log. */
export interface LogSignature {
  status: "VERIFIED" | "INVALID" | "UNVERIFIABLE";
  detail: string;
  /** The agent whose published key signed it. Null unless the signature is genuine. */
  signed_by: string | null;
}

/** The signing format this code reads. Another one is unsupported, not wrong. */
const SUPPORTED_DOMAIN = "capsule.decision-log.v1";

function isAttestation(value: unknown): value is Attestation {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    ["domain", "message", "head", "did", "address", "algorithm"].every((key) => typeof row[key] === "string") &&
    typeof row.signature === "string" &&
    /^0x[0-9a-fA-F]+$/.test(row.signature)
  );
}

/**
 * Whether an agent signed this log, as it stands.
 *
 * Three things have to hold: the format is one we read, the signature was made
 * by an active key Kite publishes for the named agent, and it covers this head.
 *
 * One older case is told apart from forgery. The first logs were signed before
 * their records carried a session; adding it afterwards changed every hash.
 * Such a signature still covers every decision, so it is not a contradiction.
 * It does not cover the session limits, so it is not a yes either.
 */
export async function checkLogSignature(input: {
  attestation: unknown;
  head: string | null;
  /** The head the same log has when the records' session blocks are left out. */
  decisionsHead: string | null;
  records: number;
  /** The one chain the log's payments are on, when there is exactly one. */
  chain?: string;
  /** The agent the reader expects, when they know. */
  expectedDid?: string | null;
  keysFor?: (did: string) => Promise<AgentKey[]>;
}): Promise<LogSignature> {
  const { attestation } = input;
  const say = (status: LogSignature["status"], detail: string, signedBy: string | null = null): LogSignature => ({
    status, detail, signed_by: signedBy,
  });
  if (!isAttestation(attestation)) {
    return say("UNVERIFIABLE", "what was given as the signature is not one this verifier can read");
  }
  if (attestation.domain !== SUPPORTED_DOMAIN || attestation.algorithm !== ATTESTATION_ALGORITHM) {
    return say(
      "UNVERIFIABLE",
      `the signature uses a format this verifier does not support (${attestation.domain.slice(0, 60)}, ${attestation.algorithm.slice(0, 60)})`,
    );
  }
  if (!/^did:kite:[A-Za-z0-9._:-]{1,200}$/.test(attestation.did)) {
    return say("UNVERIFIABLE", "the signature does not name a Kite agent, so there is no published key to check it against");
  }
  if (input.expectedDid && input.expectedDid !== attestation.did) {
    return say("INVALID", `the signature is by ${attestation.did}, not by ${input.expectedDid}`);
  }

  let keys: AgentKey[];
  try {
    keys = await (input.keysFor ?? fetchPublishedKeys)(attestation.did);
  } catch (error) {
    return say(
      "UNVERIFIABLE",
      `the agent's published keys could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const checked = await verifyAttestation(attestation, keys, {
    records: input.records,
    ...(input.chain ? { chain: input.chain } : {}),
  });
  if (!checked.ok) {
    return checked.code !== "contradicted"
      ? say("UNVERIFIABLE", checked.reason)
      : say("INVALID", `the signature does not hold for this log: ${checked.reason}`);
  }
  if (input.head !== null && attestation.head === input.head) {
    return say("VERIFIED", `${attestation.did} signed this log, exactly as it is`, attestation.did);
  }
  if (input.decisionsHead !== null && attestation.head === input.decisionsHead) {
    return say(
      "UNVERIFIABLE",
      `${attestation.did} signed every decision in this log, but its session limits were added after that and are not covered by the signature`,
      attestation.did,
    );
  }
  return say("INVALID", "the signature is genuine, but it was made for a different version of this log");
}
