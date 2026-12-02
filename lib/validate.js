// Server-side validation for everything the browser sends.
// The client validates too, but only this layer is trusted.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DIGITS = /^\d{1,12}$/;

export function isValidIsoDate(value) {
  const text = String(value ?? "");
  if (!ISO_DATE.test(text)) return false;
  const [year, month, day] = text.split("-").map(Number);
  if (year < 1900 || year > 2200) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function parseCategoryId(value) {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !DIGITS.test(text)) {
    return { ok: false, error: "categoryId" };
  }
  // Reject leading zeros so "007" cannot smuggle a different value past the filter.
  if (text.length > 1 && text.startsWith("0")) {
    return { ok: false, error: "categoryId" };
  }
  return { ok: true, value: text };
}

export function parseDateRange(input) {
  const from = input?.from;
  const to = input?.to;
  if (!isValidIsoDate(from)) return { ok: false, error: "from" };
  if (!isValidIsoDate(to)) return { ok: false, error: "to" };
  if (from > to) return { ok: false, error: "range" };
  return { ok: true, from, to };
}

export function parseLimit(value, max = 50) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    return { ok: false, error: "limit" };
  }
  return { ok: true, value };
}

const SORTS = new Map([
  ["createdAt:desc", { createdAt: "desc" }],
  ["amount:asc", { amount: "asc" }],
  ["amount:desc", { amount: "desc" }],
]);

export function parseSort(value) {
  const sort = SORTS.get(value);
  if (!sort) return { ok: false, error: "sort" };
  return { ok: true, value: sort };
}
