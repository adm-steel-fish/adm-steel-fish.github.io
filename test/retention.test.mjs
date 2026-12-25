// Run with: node --test test/retention.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { sessionExpired, sessionNeedsTouch } from "../netlify/lib/retention.mjs";

const DAY = 24 * 60 * 60 * 1000;
const now = 2_000_000_000_000;

test("website sessions end 60 days after logging in", () => {
  assert.equal(sessionExpired({ kind: "web", createdMs: now - 59 * DAY }, now), false);
  assert.equal(sessionExpired({ kind: "web", createdMs: now - 61 * DAY }, now), true);
});

test("game sessions end after a year without use", () => {
  assert.equal(sessionExpired({ createdMs: now - 364 * DAY }, now), false);
  assert.equal(sessionExpired({ createdMs: now - 366 * DAY }, now), true);
  assert.equal(sessionExpired({ createdMs: now - 900 * DAY, lastUsedMs: now - 10 * DAY }, now), false);
});

test("only game sessions are touched, at most daily", () => {
  assert.equal(sessionNeedsTouch({ createdMs: now - 2 * DAY }, now), true);
  assert.equal(sessionNeedsTouch({ createdMs: now - 9 * DAY, lastUsedMs: now - DAY / 2 }, now), false);
  assert.equal(sessionNeedsTouch({ kind: "web", createdMs: now - 9 * DAY }, now), false);
});
