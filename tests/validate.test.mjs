import test from "node:test";
import assert from "node:assert/strict";
import {
  isValidIsoDate,
  parseCategoryId,
  parseDateRange,
  parseLimit,
  parseSort,
} from "../lib/validate.js";

test("isValidIsoDate rejects impossible calendar dates", () => {
  assert.equal(isValidIsoDate("2026-02-30"), false);
  assert.equal(isValidIsoDate("2026-13-01"), false);
  assert.equal(isValidIsoDate("2026-2-1"), false);
  assert.equal(isValidIsoDate(""), false);
  assert.equal(isValidIsoDate(null), false);
  assert.equal(isValidIsoDate("2026-02-28"), true);
  assert.equal(isValidIsoDate("2024-02-29"), true);
});

test("parseCategoryId accepts digit ids and rejects everything else", () => {
  assert.deepEqual(parseCategoryId("0"), { ok: true, value: "0" });
  assert.deepEqual(parseCategoryId(12), { ok: true, value: "12" });
  assert.deepEqual(parseCategoryId("007"), { ok: false, error: "categoryId" });
  assert.deepEqual(parseCategoryId("1; drop table"), { ok: false, error: "categoryId" });
  assert.deepEqual(parseCategoryId("-1"), { ok: false, error: "categoryId" });
  assert.deepEqual(parseCategoryId(null), { ok: false, error: "categoryId" });
});

test("parseDateRange rejects a reversed or invalid range", () => {
  assert.deepEqual(parseDateRange({ from: "2026-11-01", to: "2026-11-30" }), {
    ok: true,
    from: "2026-11-01",
    to: "2026-11-30",
  });
  assert.deepEqual(parseDateRange({ from: "2026-11-30", to: "2026-11-01" }), {
    ok: false,
    error: "range",
  });
  assert.deepEqual(parseDateRange({ from: "2026-02-30", to: "2026-03-01" }), {
    ok: false,
    error: "from",
  });
  assert.deepEqual(parseDateRange({ from: "2026-01-01" }), { ok: false, error: "to" });
});

test("parseLimit keeps the documented 1..50 window", () => {
  assert.deepEqual(parseLimit(20), { ok: true, value: 20 });
  assert.deepEqual(parseLimit(1), { ok: true, value: 1 });
  assert.deepEqual(parseLimit(50), { ok: true, value: 50 });
  assert.deepEqual(parseLimit(0), { ok: false, error: "limit" });
  assert.deepEqual(parseLimit(51), { ok: false, error: "limit" });
  assert.deepEqual(parseLimit(10.5), { ok: false, error: "limit" });
  assert.deepEqual(parseLimit("20"), { ok: false, error: "limit" });
});

test("parseSort allows only the three documented orders", () => {
  assert.deepEqual(parseSort("createdAt:desc"), { ok: true, value: { createdAt: "desc" } });
  assert.deepEqual(parseSort("amount:asc"), { ok: true, value: { amount: "asc" } });
  assert.deepEqual(parseSort("amount:desc"), { ok: true, value: { amount: "desc" } });
  assert.deepEqual(parseSort("createdAt:asc"), { ok: false, error: "sort" });
  assert.deepEqual(parseSort("title:asc"), { ok: false, error: "sort" });
  assert.deepEqual(parseSort(undefined), { ok: false, error: "sort" });
});
