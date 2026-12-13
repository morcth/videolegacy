import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateTail, generateTakeId, hashToken, slugify } from "../src/tokens.js";

/**
 * The 32-symbol unambiguous alphabet: digit 0, digits 2-9 (no 1), and
 * lowercase a-z minus i, l, o. Declared independently of the implementation
 * so a wrong alphabet cannot pass its own test. 0 is a member because the
 * letter O never appears; 1, i, l, and o never do.
 */
const ALPHABET = "023456789abcdefghjkmnpqrstuvwxyz";

function assertFromAlphabet(value: string): void {
  for (const ch of value) {
    assert.ok(ALPHABET.includes(ch), `"${ch}" is not in the 32-symbol unambiguous alphabet`);
  }
}

test("generateTail returns 12 chars, all from the 32-symbol unambiguous alphabet", () => {
  const tail = generateTail();
  assert.equal(tail.length, 12);
  assertFromAlphabet(tail);
});

test("two generateTail calls differ", () => {
  assert.notEqual(generateTail(), generateTail());
});

test("generateTail honours an explicit length", () => {
  const tail = generateTail(20);
  assert.equal(tail.length, 20);
  assertFromAlphabet(tail);
});

test("generateTakeId returns 16 chars from the same alphabet, two calls differ", () => {
  const id = generateTakeId();
  assert.equal(id.length, 16);
  assertFromAlphabet(id);
  assert.notEqual(generateTakeId(), generateTakeId());
});

test("hashToken is the sha256 hex digest of the full token string", () => {
  const token = "grandma-k7x2m9q4tb3n";
  assert.equal(hashToken(token), createHash("sha256").update(token).digest("hex"));
  assert.match(hashToken(token), /^[0-9a-f]{64}$/);
});

test("slugify lowercases, collapses separators, strips marks and punctuation", () => {
  assert.equal(slugify("Ada Lovelace"), "ada-lovelace");
  assert.equal(slugify("  Uncle   Ray!! "), "uncle-ray");
  assert.equal(slugify("José Niño"), "jose-nino");
  assert.equal(slugify("Mom"), "mom");
  assert.equal(slugify("???"), "person");
});
