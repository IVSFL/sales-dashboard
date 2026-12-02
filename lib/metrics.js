// KPI and stage summary are built from POST /deals/aggregate only.
// A truncated aggregate is a wrong aggregate: the state travels with every number.

function numberOrZero(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

export function parseGroups(data) {
  if (!data) return [];
  const list = Array.isArray(data) ? data : data.groups ?? data.items ?? [];
  if (!Array.isArray(list)) return [];
  return list.map((row) => ({
    stageId: String(row?.stageId ?? row?.stage_id ?? row?.key ?? row?._id ?? row?.status ?? ""),
    count: numberOrZero(row?.count ?? row?.COUNT ?? row?.cnt),
    sum: groupSum(row),
  }));
}

// The live aggregate nests a value under aggregates.<field>.sum, e.g.
// {"stageId":"NEW","count":1,"aggregates":{"amount":{"sum":240000}}};
// flat sum/amount shapes are kept for older proxies and tests.
function groupSum(row) {
  const aggregates = row?.aggregates ?? row?.AGGREGATES;
  if (aggregates && typeof aggregates === "object") {
    const amount = aggregates.amount ?? aggregates.AMOUNT;
    if (amount && typeof amount === "object") {
      return numberOrZero(amount.sum ?? amount.SUM);
    }
    if (typeof aggregates.sum === "number") return numberOrZero(aggregates.sum);
  }
  return numberOrZero(row?.sum ?? row?.SUM ?? row?.amount ?? row?.total);
}

export function buildMetrics({ groups, meta, statuses = [] }) {
  const unavailable = groups === null || groups === undefined;
  const rows = unavailable ? [] : parseGroups(groups);
  const truncated = Boolean(meta?.truncated);
  const timeLimited = meta?.pageErrorSample?.code === "OPERATION_TIME_LIMIT";
  const recordsProcessed = Number.isFinite(Number(meta?.recordsProcessed))
    ? Number(meta.recordsProcessed)
    : null;

  let state = "complete";
  if (unavailable) state = "unavailable";
  else if (truncated || timeLimited) state = rows.length ? "partial" : "unavailable";

  const dictionary = new Map();
  for (const status of statuses) {
    if (status?.statusId) dictionary.set(String(status.statusId), status);
  }

  const stages = rows
    .filter((row) => row.stageId && row.count > 0)
    .map((row) => {
      const status = dictionary.get(row.stageId);
      return {
        statusId: row.stageId,
        name: status?.name ?? row.stageId,
        semantics: status?.semantics ?? "",
        count: row.count,
        sum: row.sum,
      };
    });

  let openSum = 0;
  let wonCount = 0;
  let wonSum = 0;
  for (const stage of stages) {
    if (stage.semantics === "S") {
      wonCount += stage.count;
      wonSum += stage.sum;
    } else if (stage.semantics !== "F") {
      openSum += stage.sum;
    }
  }

  // A fully degraded aggregate is "unavailable", never a zero: zero is a real answer
  // and would look like a healthy empty funnel.
  const kpi = state === "unavailable"
    ? { openSum: null, wonCount: null, wonSum: null, avg: null, state }
    : {
        openSum,
        wonCount,
        wonSum,
        avg: wonCount ? wonSum / wonCount : 0,
        state,
      };

  return {
    kpi,
    stages,
    meta: {
      state,
      truncated,
      recordsProcessed,
      pageErrorCode: meta?.pageErrorSample?.code ?? null,
    },
  };
}
