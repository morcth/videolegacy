import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import type { Db, Person } from "../src/db.js";
import { hashToken } from "../src/tokens.js";
import Database from "better-sqlite3";

const BASE_URL = "http://localhost:9999";
const ALPHABET = "023456789abcdefghjkmnpqrstuvwxyz";

interface Fixture {
  db: Db;
  dir: string;
  path: string;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "videolegacy-db-"));
  const path = join(dir, "videolegacy.db");
  const db = openDb(path, BASE_URL);
  return { db, dir, path };
}

/** Every test gets its own throwaway directory; the repo is never polluted. */
async function withDb(fn: (f: Fixture) => void | Promise<void>): Promise<void> {
  const f = makeFixture();
  try {
    await fn(f);
  } finally {
    f.db.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
}

function tokenFromUrl(url: string): string {
  return new URL(url).pathname.replace(/^\/r\//, "");
}

/** The same 12 alphabet chars with a guaranteed-different first char. */
function wrongTailFor(tail: string): string {
  const first = ALPHABET[(ALPHABET.indexOf(tail[0]) + 1) % ALPHABET.length];
  return `${first}${tail.slice(1)}`;
}

function expectPerson(res: { person: Person } | { mistyped: true } | null): Person {
  assert.ok(res !== null, "expected a person result, got null");
  assert.ok("person" in res, `expected a person result, got ${JSON.stringify(res)}`);
  return res.person;
}

test("issueToken stores the sha256 hash; the raw token never touches the file", async () => {
  await withDb((f) => {
    const person = f.db.createPerson("Ada Lovelace");
    const { slug, url } = f.db.issueToken(person.id);
    assert.equal(slug, person.slug);
    assert.ok(url.startsWith(`${BASE_URL}/r/${slug}-`), `unexpected url shape: ${url}`);
    const token = tokenFromUrl(url);
    const tail = token.slice(slug.length + 1);
    assert.equal(tail.length, 12);

    f.db.close();
    const raw = readFileSync(f.path);
    assert.ok(raw.includes(hashToken(token)), "the sha256 hex digest is stored");
    assert.ok(!raw.includes(tail), "the raw tail must not appear in the db file");
    assert.ok(!raw.includes(token), "the raw token must not appear in the db file");
  });
});

test("rotation keeps the slug, invalidates the old token, serves the new one", async () => {
  await withDb((f) => {
    const person = f.db.createPerson("Grace Hopper");
    const first = f.db.issueToken(person.id);
    const firstToken = tokenFromUrl(first.url);
    assert.deepEqual(expectPerson(f.db.lookupToken(firstToken)), person);

    const second = f.db.issueToken(person.id);
    assert.equal(second.slug, first.slug);
    assert.notEqual(second.url, first.url);

    assert.deepEqual(f.db.lookupToken(firstToken), null);
    assert.deepEqual(expectPerson(f.db.lookupToken(tokenFromUrl(second.url))), person);
  });
});

test("a second person may share a slug with a distinct working token", async () => {
  await withDb((f) => {
    const a = f.db.createPerson("Dana Lopez");
    const b = f.db.createPerson("Dana Lopez");
    assert.equal(a.slug, b.slug);
    assert.notEqual(a.id, b.id);

    const ta = f.db.issueToken(a.id);
    const tb = f.db.issueToken(b.id);
    assert.equal(expectPerson(f.db.lookupToken(tokenFromUrl(ta.url))).id, a.id);
    assert.equal(expectPerson(f.db.lookupToken(tokenFromUrl(tb.url))).id, b.id);
  });
});

test("correct slug with a wrong tail is mistyped; unknown slug is null", async () => {
  await withDb((f) => {
    const person = f.db.createPerson("Edsger Dijkstra");
    const { url } = f.db.issueToken(person.id);
    const token = tokenFromUrl(url);
    const tail = token.slice(person.slug.length + 1);

    const mistyped = `${person.slug}-${wrongTailFor(tail)}`;
    assert.deepEqual(f.db.lookupToken(mistyped), { mistyped: true });
    assert.deepEqual(f.db.lookupToken("no-such-slug-aaaaaaaaaaaa"), null);
  });
});

test("a token with no hyphen is null, never mistyped", async () => {
  await withDb((f) => {
    // slug "mo" is live: a buggy no-hyphen parse would probe slug "mo"
    // (token minus its last char) and answer mistyped.
    const person = f.db.createPerson("Mo");
    f.db.issueToken(person.id);
    assert.equal(person.slug, "mo");
    assert.deepEqual(f.db.lookupToken("mom"), null);
    assert.deepEqual(f.db.lookupToken("mo"), null);
  });
});

test("wrong tail against a fully revoked slug is null — mistyped requires an active slug", async () => {
  await withDb((f) => {
    const person = f.db.createPerson("Revoked Slug");
    const { url } = f.db.issueToken(person.id);
    const token = tokenFromUrl(url);
    const tail = token.slice(person.slug.length + 1);
    f.db.revokeToken(person.id);

    // Pinned semantics: the hint never reveals revocation state — a dead
    // slug is indistinguishable from an unknown one.
    assert.deepEqual(f.db.lookupToken(`${person.slug}-${wrongTailFor(tail)}`), null);
  });
});

test("a revoked person's active token is null — dead is dead", async () => {
  await withDb((f) => {
    const person = f.db.createPerson("Revoked Person");
    const { url } = f.db.issueToken(person.id);
    const token = tokenFromUrl(url);
    assert.equal(expectPerson(f.db.lookupToken(token)).id, person.id);

    // The admin task later sets this flag; flip it directly here.
    const raw = new Database(f.path);
    try {
      raw.prepare("UPDATE people SET revoked = 1 WHERE id = ?").run(person.id);
    } finally {
      raw.close();
    }
    assert.deepEqual(f.db.lookupToken(token), null);
  });
});

test("recordEmail round-trips through lookupToken", async () => {
  await withDb((f) => {
    const person = f.db.createPerson("Katherine Johnson");
    const { url } = f.db.issueToken(person.id);
    const token = tokenFromUrl(url);

    assert.equal(expectPerson(f.db.lookupToken(token)).email, undefined);
    f.db.recordEmail(person.id, "katie@example.com");
    assert.equal(expectPerson(f.db.lookupToken(token)).email, "katie@example.com");
  });
});

test("revokeToken kills the active token; re-issue keeps the slug", async () => {
  await withDb((f) => {
    const person = f.db.createPerson("Marge Simpson");
    const first = f.db.issueToken(person.id);
    f.db.revokeToken(person.id);
    assert.deepEqual(f.db.lookupToken(tokenFromUrl(first.url)), null);

    const second = f.db.issueToken(person.id);
    assert.equal(second.slug, person.slug);
    assert.deepEqual(expectPerson(f.db.lookupToken(tokenFromUrl(second.url))), person);
  });
});

test("people and tokens survive close and reopen (migrations are idempotent)", async () => {
  const f = makeFixture();
  try {
    const person = f.db.createPerson("Reopen Test");
    const { url } = f.db.issueToken(person.id);
    const token = tokenFromUrl(url);
    f.db.close();

    const reopened = openDb(f.path, BASE_URL);
    try {
      assert.deepEqual(expectPerson(reopened.lookupToken(token)), person);
    } finally {
      reopened.close();
    }
  } finally {
    f.db.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
