import test from "node:test";
import assert from "node:assert/strict";
import { buildMetrics, parseGroups } from "../lib/metrics.js";

const STATUSES = [
  { statusId: "NEW", name: "Новая", semantics: "P", sort: 10 },
  { statusId: "WON", name: "Выиграна", semantics: "S", sort: 20 },
  { statusId: "LOSE", name: "Проиграна", semantics: "F", sort: 30 },
];

test("partial sums are computed from aggregate groups", () => {
  const result = buildMetrics({
    groups: [
      { stageId: "NEW", count: 2, sum: 1000 },
      { stageId: "WON", count: 1, sum: 500 },
      { stageId: "LOSE", count: 4, sum: 9000 },
    ],
    meta: { truncated: false, recordsProcessed: 7 },
    statuses: STATUSES,
  });

  assert.equal(result.kpi.openSum, 1000);
  assert.equal(result.kpi.wonCount, 1);
  assert.equal(result.kpi.wonSum, 500);
  assert.equal(result.kpi.avg, 500);
  assert.equal(result.kpi.state, "complete");
  assert.equal(result.stages.length, 3);
});

test("an empty funnel is a complete zero, not an error", () => {
  const result = buildMetrics({ groups: [], meta: { truncated: false }, statuses: STATUSES });
  assert.equal(result.kpi.openSum, 0);
  assert.equal(result.kpi.wonCount, 0);
  assert.equal(result.kpi.avg, 0);
  assert.equal(result.kpi.state, "complete");
  assert.deepEqual(result.stages, []);
});

test("a truncated aggregate is marked partial and keeps the processed count", () => {
  const result = buildMetrics({
    groups: [{ stageId: "NEW", count: 3, sum: 300 }],
    meta: { truncated: true, recordsProcessed: 1200 },
    statuses: STATUSES,
  });
  assert.equal(result.kpi.state, "partial");
  assert.equal(result.meta.recordsProcessed, 1200);
  assert.equal(result.kpi.openSum, 300);
});

test("a time-limited aggregate with no groups is unavailable, not zero", () => {
  const result = buildMetrics({
    groups: [],
    meta: { truncated: true, pageErrorSample: { code: "OPERATION_TIME_LIMIT" } },
    statuses: STATUSES,
  });
  assert.equal(result.kpi.state, "unavailable");
  assert.equal(result.kpi.openSum, null);
  assert.equal(result.kpi.wonCount, null);
  assert.equal(result.kpi.avg, null);
});

test("string amounts and open stages without semantics are handled", () => {
  const result = buildMetrics({
    groups: [
      { stageId: "NEW", count: "2", sum: "1500.50" },
      { stageId: "CUSTOM", count: 1, sum: 500 },
    ],
    meta: {},
    statuses: STATUSES,
  });
  assert.equal(result.kpi.openSum, 2000.5);
  assert.equal(result.stages.find((s) => s.statusId === "CUSTOM").semantics, "");
});

test("groups are read from both a bare array and a groups wrapper", () => {
  assert.deepEqual(parseGroups([{ stageId: "A", count: 1, sum: 2 }]), [
    { stageId: "A", count: 1, sum: 2 },
  ]);
  assert.deepEqual(parseGroups({ groups: [{ stageId: "B", count: 2, sum: 3 }] }), [
    { stageId: "B", count: 2, sum: 3 },
  ]);
  assert.deepEqual(parseGroups(null), []);
});

test("the live aggregate shape aggregates.amount.sum is read as the group sum", () => {
  const groups = [
    { stageId: "NEW", count: 1, aggregates: { amount: { sum: 240000 } } },
    { stageId: "WON", count: 1, aggregates: { amount: { sum: 1900000 } } },
  ];
  assert.deepEqual(parseGroups(groups), [
    { stageId: "NEW", count: 1, sum: 240000 },
    { stageId: "WON", count: 1, sum: 1900000 },
  ]);

  const result = buildMetrics({
    groups,
    meta: { truncated: false, recordsProcessed: 2 },
    statuses: STATUSES,
  });
  assert.equal(result.kpi.openSum, 240000);
  assert.equal(result.kpi.wonCount, 1);
  assert.equal(result.kpi.wonSum, 1900000);
});
