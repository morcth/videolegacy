import { createHash, randomBytes } from "node:crypto";

/**
 * 32-symbol unambiguous alphabet: digit 0, digits 2-9 (no 1), lowercase
 * a-z minus i, l, o (the alphabet is lowercase-only, so no I/O/L either).
 * No two members are visually confusable. 12 tail chars = 60 bits.
 */
const ALPHABET = "023456789abcdefghjkmnpqrstuvwxyz";

/**
 * Rejection-sampled draw from ALPHABET. 32 divides 256 exactly, so every
 * byte is accepted for this alphabet; the bound keeps the mapping unbiased
 * for any future alphabet length.
 */
function randomSymbols(len: number): string {
  const limit = 256 - (256 % ALPHABET.length);
  let out = "";
  while (out.length < len) {
    const bytes = randomBytes(len);
    for (const b of bytes) {
      if (b >= limit) {
        continue;
      }
      out += ALPHABET.charAt(b % ALPHABET.length);
      if (out.length === len) {
        break;
      }
    }
  }
  return out;
}

/** The unguessable tail of a `slug-tail` token (default 12 chars, 60 bits). */
export function generateTail(len = 12): string {
  return randomSymbols(len);
}

/** Unguessable take id, token-grade alphabet, 16 chars. */
export function generateTakeId(): string {
  return randomSymbols(16);
}

/** sha256 hex digest of the full token string — the only form stored. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Readable slug for a person's name: lowercase ASCII, runs of anything
 * else collapse to single dashes. Collisions are allowed by design
 * (spec §6.1: the slug has zero security value). Names that produce
 * nothing readable fall back to "person".
 */
export function slugify(name: string): string {
  const slug = name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "person" : slug;
}
