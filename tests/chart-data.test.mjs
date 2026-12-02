import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The page loads this file as a plain script tag, so the test runs it the same way —
// through a browser-like global — instead of importing it as an ES module.
const chartData = (() => {
  const code = fs.readFileSync(path.join(__dirname, "../public/chart-data.js"), "utf8");
  const sandbox = vm.createContext({});
  vm.runInContext(code, sandbox, { filename: "public/chart-data.js" });
  return sandbox.SalesChartData;
})();

const { prepareChartModel } = chartData;

// Arrays and objects built inside that sandbox come from another realm, so they are
// brought back to this one before a strict comparison of their prototypes.
const plain = (value) => JSON.parse(JSON.stringify(value === undefined ? null : value));

function stage(statusId, name, semantics, count, sum) {
  return { statusId, name, semantics, count, sum };
}

function manyStages(total) {
  return Array.from({ length: total }, (unused, index) =>
    stage(`S${index}`, `Стадия ${index + 1}`, "", index + 1, (index + 1) * 1000));
}

test("no stages means an empty chart, never an empty canvas", () => {
  for (const input of [[], null, undefined, {}, "stages"]) {
    const model = prepareChartModel(input);
    assert.equal(model.type, "empty");
    assert.deepEqual(plain(model.values), []);
    assert.deepEqual(plain(model.rows), []);
  }
});

test("money drives the chart while sums are meaningful", () => {
  const model = prepareChartModel([
    stage("NEW", "Новая", "", 2, 240000),
    stage("WON", "Выиграна", "S", 1, 1900000),
  ]);
  assert.equal(model.type, "donut");
  assert.equal(model.measure, "sum");
  assert.deepEqual(plain(model.values), [240000, 1900000]);
  assert.equal(model.total, 2140000);
});

test("zero sums fall back to the deal count", () => {
  const model = prepareChartModel([
    stage("NEW", "Новая", "", 3, 0),
    stage("PREP", "В работе", "", 1, 0),
  ]);
  assert.equal(model.measure, "count");
  assert.deepEqual(plain(model.values), [3, 1]);
});

test("a stage without any data never reaches the chart", () => {
  const model = prepareChartModel([
    stage("NEW", "Новая", "", 1, 100),
    stage("EMPTY", "Пустая", "", 0, 0),
  ]);
  assert.deepEqual(plain(model.labels), ["Новая"]);
  assert.deepEqual(plain(model.values), [100]);
  assert.equal(model.dropped, 1);
});

// A single dirty value must not poison the whole picture with NaN: the segment would
// silently disappear from the canvas instead of raising an error.
test("broken numbers become zero instead of NaN", () => {
  const model = prepareChartModel([
    stage("NEW", "Новая", "", "3", "1000"),
    stage("BAD", "Битая", "", null, undefined),
    stage("TEXT", "Текст", "", "abc", "xyz"),
    stage("INF", "Бесконечность", "", Number.POSITIVE_INFINITY, Number.NaN),
  ]);
  assert.equal(model.values.every((value) => Number.isFinite(value)), true);
  assert.deepEqual(plain(model.values), [1000]);
  assert.equal(model.dropped, 3);
});

// A negative arc on a donut is drawn the wrong way round, and a negative bar breaks the
// axis scale, so such a row is reported separately instead of plotted.
test("a negative sum is not plotted and is reported", () => {
  const model = prepareChartModel([
    stage("NEW", "Новая", "", 2, 500000),
    stage("BACK", "Возврат", "", 1, -200000),
  ]);
  assert.deepEqual(plain(model.values), [500000]);
  assert.equal(model.dropped, 1);
  assert.equal(model.negative, 1);
  assert.equal(model.values.some((value) => value < 0), false);
});

test("twelve stages still fit a donut, thirteen become bars", () => {
  assert.equal(prepareChartModel(manyStages(12)).type, "donut");
  assert.equal(prepareChartModel(manyStages(13)).type, "bar");
});

// A donut with 30 slices is unreadable, so the tail is folded into one segment while the
// text legend still lists every stage.
test("a long funnel keeps the leaders and folds the tail", () => {
  const model = prepareChartModel(manyStages(25));
  assert.equal(model.type, "bar");
  assert.equal(model.shown, 12);
  assert.equal(model.labels.length, 13);
  assert.equal(model.labels[12], "Прочие");
  assert.equal(model.other, 91000);
  assert.equal(model.rows.length, 25);
  assert.equal(model.values.reduce((sum, value) => sum + value, 0), model.total);
});

test("leaders stay visible whatever the order of the incoming stages", () => {
  const model = prepareChartModel(manyStages(20).reverse());
  assert.equal(model.labels[0], "Стадия 20");
  assert.equal(model.values[0], 20000);
});

test("semantics decide the colour, and every colour is a canvas-safe hex", () => {
  const model = prepareChartModel([
    stage("WON", "Выиграна", "S", 1, 100),
    stage("LOSE", "Проиграна", "F", 1, 100),
    stage("APO", "Извинение", "apology", 1, 100),
    stage("NEW", "Новая", "", 1, 100),
  ]);
  assert.equal(model.rows[0].color, chartData.PALETTE.won);
  assert.equal(model.rows[1].color, chartData.PALETTE.lost);
  assert.equal(model.rows[2].color, chartData.PALETTE.apology);
  assert.match(model.rows[3].color, /^#[0-9a-f]{6}$/i);
  assert.equal(model.colors.every((color) => /^#[0-9a-f]{6}$/i.test(color)), true);
});

test("the accepted stage names of the portal are understood", () => {
  const model = prepareChartModel([
    stage("A", "Успех", "success", 1, 10),
    stage("B", "Провал", "failure", 1, 10),
    stage("C", "Открытая", null, 1, 10),
  ]);
  assert.equal(model.rows[0].kind, "won");
  assert.equal(model.rows[1].kind, "lost");
  assert.equal(model.rows[2].kind, "open");
});

test("a name missing on the portal side still labels the segment", () => {
  const model = prepareChartModel([{ statusId: "NEW", count: 1, sum: 10 }]);
  assert.deepEqual(plain(model.labels), ["NEW"]);
});
