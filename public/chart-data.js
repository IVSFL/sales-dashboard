/*
 * Preparation of the stage summary for the chart. Loaded as a plain script by the page
 * (window.SalesChartData) and required by the node tests; it draws nothing itself, so
 * every rule about an arbitrary funnel — another portal, another pipeline, thirty stages —
 * is checked by tests rather than by looking at one lucky screenshot.
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.SalesChartData = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Beyond this many slices a donut stops being readable, so the picture becomes bars.
  var DONUT_MAX_STAGES = 12;
  // The tallest bars carry the story; the text legend below still lists every stage.
  var BAR_TOP_STAGES = 12;

  // Canvas cannot read CSS custom properties, so the palette is spelled out here and the
  // page keeps the same values in :root.
  var PALETTE = {
    won: "#6f8f78",
    lost: "#a8837f",
    apology: "#b0906a",
    open: ["#8195a6", "#6f8496", "#95a2ae", "#5f7486", "#8a9aa8", "#74889a", "#a0abb5", "#687c8e"],
    other: "#c8c2b6"
  };

  function numberOrZero(value) {
    var number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) ? number : 0;
  }

  // The portal sends semantics as "S"/"F" or as the words success/failure/apology; an
  // open stage may arrive as null, "" or "process".
  function kindOf(semantics) {
    var value = String(semantics === null || semantics === undefined ? "" : semantics)
      .trim()
      .toLowerCase();
    if (value === "s" || value === "success") return "won";
    if (value === "f" || value === "failure") return "lost";
    if (value === "apology" || value === "a") return "apology";
    return "open";
  }

  function prepareChartModel(stages) {
    var incoming = Array.isArray(stages) ? stages : [];
    var rows = [];
    var openIndex = 0;
    var negative = 0;

    incoming.forEach(function (raw, position) {
      var stage = raw || {};
      var statusId = stage.statusId === null || stage.statusId === undefined
        ? ""
        : String(stage.statusId);
      var kind = kindOf(stage.semantics);
      var color;
      if (kind === "won") color = PALETTE.won;
      else if (kind === "lost") color = PALETTE.lost;
      else if (kind === "apology") color = PALETTE.apology;
      else {
        color = PALETTE.open[openIndex % PALETTE.open.length];
        openIndex += 1;
      }

      var sum = numberOrZero(stage.sum);
      if (sum < 0) negative += 1;

      rows.push({
        statusId: statusId || "stage-" + (position + 1),
        name: String(stage.name || "").trim() || statusId || "Стадия " + (position + 1),
        kind: kind,
        count: Math.max(0, Math.round(numberOrZero(stage.count))),
        sum: sum,
        color: color
      });
    });

    // Money when it means anything, otherwise the number of deals: a funnel where every
    // stage has a zero sum still has to show a shape.
    var sumOfSums = rows.reduce(function (total, row) {
      return row.sum > 0 ? total + row.sum : total;
    }, 0);
    var measure = sumOfSums > 0 ? "sum" : "count";

    function value(row) {
      return measure === "sum" ? row.sum : row.count;
    }

    // A row with nothing to draw, or with a negative sum, never reaches the canvas: a
    // negative arc is drawn the wrong way round and NaN silently deletes a segment.
    var plottable = rows.filter(function (row) {
      var value_ = value(row);
      return Number.isFinite(value_) && value_ > 0;
    });
    var dropped = rows.length - plottable.length;
    var total = plottable.reduce(function (accumulator, row) {
      return accumulator + value(row);
    }, 0);

    if (!plottable.length) {
      return {
        type: "empty",
        measure: measure,
        labels: [],
        values: [],
        colors: [],
        rows: [],
        total: 0,
        shown: 0,
        other: null,
        dropped: dropped,
        negative: negative
      };
    }

    var type = plottable.length <= DONUT_MAX_STAGES ? "donut" : "bar";
    var labels;
    var values;
    var colors;
    var other = null;

    if (type === "donut") {
      labels = plottable.map(function (row) { return row.name; });
      values = plottable.map(value);
      colors = plottable.map(function (row) { return row.color; });
    } else {
      // Bars are read top-down, so the order is set by size, not by the portal's sort.
      var ranked = plottable.slice().sort(function (left, right) {
        return value(right) - value(left);
      });
      var leaders = ranked.slice(0, BAR_TOP_STAGES);
      var tail = ranked.slice(BAR_TOP_STAGES);
      labels = leaders.map(function (row) { return row.name; });
      values = leaders.map(value);
      colors = leaders.map(function (row) { return row.color; });
      if (tail.length) {
        other = tail.reduce(function (accumulator, row) { return accumulator + value(row); }, 0);
        labels.push("Прочие");
        values.push(other);
        colors.push(PALETTE.other);
      }
    }

    return {
      type: type,
      measure: measure,
      labels: labels,
      values: values,
      colors: colors,
      rows: rows,
      total: total,
      shown: Math.min(plottable.length, BAR_TOP_STAGES),
      other: other,
      dropped: dropped,
      negative: negative
    };
  }

  return {
    prepareChartModel: prepareChartModel,
    PALETTE: PALETTE,
    DONUT_MAX_STAGES: DONUT_MAX_STAGES,
    BAR_TOP_STAGES: BAR_TOP_STAGES
  };
});
