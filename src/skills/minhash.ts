/**
 * MinHash signatures for near-duplicate text and trigger-overlap detection.
 *
 * Character 3-gram shingles over a normalized, space-stripped string, hashed
 * through a Mersenne-prime universal hash family. Zero dependencies beyond
 * `node:crypto`.
 */

import { createHash } from "node:crypto";

const MERSENNE_PRIME = (BigInt(1) << BigInt(61)) - BigInt(1);
const MAX_HASH = BigInt(0xffff_ffff);
const DEFAULT_NUM_PERM = 128;
const SHINGLE_SIZE = 3;

function coefficients(numPerm: number): Array<{ a: bigint; b: bigint }> {
  const coeffs: Array<{ a: bigint; b: bigint }> = [];
  for (let i = 0; i < numPerm; i++) {
    const digest = createHash("sha256").update(`veriloop-minhash-${i}`).digest();
    const a =
      (digest.readBigUInt64BE(0) % (MERSENNE_PRIME - BigInt(1))) + BigInt(1);
    const b = digest.readBigUInt64BE(8) % MERSENNE_PRIME;
    coeffs.push({ a, b });
  }
  return coeffs;
}

const COEFF_CACHE = new Map<number, Array<{ a: bigint; b: bigint }>>();

function cachedCoefficients(numPerm: number) {
  let c = COEFF_CACHE.get(numPerm);
  if (!c) {
    c = coefficients(numPerm);
    COEFF_CACHE.set(numPerm, c);
  }
  return c;
}

/**
 * Lowercase, NFKC-normalize, collapse non-letter/number runs to single spaces.
 * Uses Unicode property classes so CJK text is preserved.
 */
export function normalizeText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Character k-gram shingles over the space-stripped normalized text. */
export function shingles(text: string, k: number = SHINGLE_SIZE): Set<string> {
  const s = normalizeText(text).replace(/ /g, "");
  if (s.length < k) return s ? new Set([s]) : new Set();
  const result = new Set<string>();
  for (let i = 0; i <= s.length - k; i++) {
    result.add(s.slice(i, i + k));
  }
  return result;
}

export type MinHashSignature = Uint32Array;

/** Compute a MinHash signature for a text. */
export function signature(
  text: string,
  numPerm: number = DEFAULT_NUM_PERM,
): MinHashSignature {
  const coeffs = cachedCoefficients(numPerm);
  const sig = new Uint32Array(numPerm).fill(Number(MAX_HASH));

  for (const shingle of shingles(text)) {
    const digest = createHash("sha1").update(shingle, "utf8").digest();
    const hv = BigInt(digest.readUInt32LE(0));
    for (let i = 0; i < numPerm; i++) {
      const { a, b } = coeffs[i]!;
      const phv = Number(((a * hv + b) % MERSENNE_PRIME) & MAX_HASH);
      if (phv < sig[i]!) sig[i] = phv;
    }
  }
  return sig;
}

const SENTINEL = Number(MAX_HASH);

/** True when the signature came from an empty shingle set (all sentinel). */
export function isEmptySignature(sig: MinHashSignature): boolean {
  return sig.every((v) => v === SENTINEL);
}

/** Estimated Jaccard similarity between two signatures in [0, 1]. */
export function similarity(a: MinHashSignature, b: MinHashSignature): number {
  if (a.length !== b.length || a.length === 0) return 0;
  if (isEmptySignature(a) || isEmptySignature(b)) return 0;
  let equal = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) equal++;
  }
  return equal / a.length;
}

/** Shannon entropy (bits/char) of the normalized text. */
export function entropy(text: string): number {
  const s = normalizeText(text);
  if (!s) return 0;
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}
