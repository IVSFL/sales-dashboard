import { readFile } from "node:fs/promises";
import path from "node:path";
import { PortalError, failureText, statusFor } from "./errors.js";
import { bearerToken } from "./session.js";
import { buildMetrics } from "./metrics.js";
import { parseCategoryId, parseDateRange, parseLimit, parseSort } from "./validate.js";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
];

// The app is embedded into the Bitrix24 left menu, so the iframe parent must be
// allowed explicitly. Both origins come from trusted server configuration, never
// from the request: the platform wrapper and the portal domain from the environment.
function htmlCsp(portalDomain) {
  const ancestors = ["'self'", "https://vibecode.bitrix24.tech"];
  const domain = String(portalDomain || "")
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  if (domain) ancestors.push(`https://${domain}`);
  return [...HTML_CSP, `frame-ancestors ${ancestors.join(" ")}`].join("; ");
}

const BODY_LIMIT = 64 * 1024;
const WAIT_MS = 8_000;

function json(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function fail(res, error) {
  const kind = error?.kind || "portal_error";
  json(res, statusFor(error), {
    ok: false,
    error: failureText(error),
    kind,
    code: error?.code ?? null,
  });
}

function badRequest(res, field) {
  json(res, 400, {
    ok: false,
    error: "Запрос содержит недопустимые параметры.",
    kind: "bad_request",
    code: "INVALID_" + String(field || "PARAM").toUpperCase(),
  });
}

function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new PortalError("bad_request", "body too large", 400));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        reject(new PortalError("bad_request", "body is not json", 400));
      }
    });
    req.on("error", () => reject(new PortalError("bad_request", "body read failed", 400)));
  });
}

// A tiny memo with single-flight: a visitor request never fans out duplicate portal
// calls, and a slow portal is awaited only for WAIT_MS — then the client gets 202 and
// keeps polling instead of holding an open request for minutes.
function createMemo({ now = () => Date.now(), ttlMs = 90_000, maxEntries = 300 } = {}) {
  const values = new Map();
  const inflight = new Map();

  function remember(key, value) {
    if (values.size >= maxEntries) {
      const oldest = values.keys().next().value;
      values.delete(oldest);
    }
    values.set(key, { value, expiresAt: now() + ttlMs });
  }

  return {
    get(key) {
      const hit = values.get(key);
      if (hit && hit.expiresAt > now()) return Promise.resolve(hit.value);
      return null;
    },
    set(key, value) {
      remember(key, value);
    },
    run(key, builder) {
      const hit = values.get(key);
      if (hit && hit.expiresAt > now()) return Promise.resolve(hit.value);
      const pending = inflight.get(key);
      if (pending) return pending;
      const promise = Promise.resolve()
        .then(builder)
        .then((value) => {
          remember(key, value);
          return value;
        })
        .finally(() => inflight.delete(key));
      // The request may stop waiting before the portal answers; that must not become
      // an unhandled rejection that kills the process.
      promise.catch(() => {});
      inflight.set(key, promise);
      return promise;
    },
  };
}

function withinDeadline(promise, waitMs) {
  return Promise.race([
    promise.then((value) => ({ done: true, value })),
    new Promise((resolve) => setTimeout(() => resolve({ done: false }), waitMs)),
  ]);
}

function categoryFilter(value) {
  return value === "0" ? { categoryId: "0" } : { categoryId: value };
}

function mapFunnels(data) {
  const list = Array.isArray(data) ? data : data?.items ?? [];
  const funnels = list
    .map((row) => ({ id: String(row?.id ?? row?.ID ?? ""), name: row?.name ?? row?.NAME ?? "" }))
    .filter((row) => row.id && row.name);
  if (!funnels.some((row) => row.id === "0")) {
    funnels.unshift({ id: "0", name: "Общая воронка" });
  }
  return funnels;
}

function mapStatuses(data) {
  const list = Array.isArray(data) ? data : data?.items ?? [];
  return list
    .map((row) => ({
      statusId: String(row?.statusId ?? row?.STATUS_ID ?? ""),
      name: row?.name ?? row?.NAME ?? "",
      semantics: statusSemantics(row),
      sort: Number(row?.sort ?? row?.SORT ?? 0) || 0,
    }))
    .filter((row) => row.statusId)
    .sort((a, b) => a.sort - b.sort);
}

// The portal returns short codes ("S"/"F"/"P") for some stages and only a word in
// extra.SEMANTICS ("success"/"failure"/"apology"/"process") for others. Open stages
// often carry semantics: null, so without this fallback every won deal looks open.
const SEMANTICS_WORDS = new Map([
  ["success", "S"],
  ["failure", "F"],
  ["apology", "F"],
  ["process", "P"],
]);

function statusSemantics(row) {
  const direct = String(row?.semantics ?? row?.SEMANTICS ?? "").trim();
  if (direct) {
    const word = SEMANTICS_WORDS.get(direct.toLowerCase());
    return word ?? direct;
  }
  const extra = String(
    row?.extra?.SEMANTICS ?? row?.extra?.semantics ?? row?.EXTRA?.SEMANTICS ?? "",
  ).trim();
  return extra ? SEMANTICS_WORDS.get(extra.toLowerCase()) ?? extra : "";
}

function mapDeals(data, users) {
  const list = Array.isArray(data) ? data : data?.items ?? [];
  return list.map((row) => {
    const ownerId = String(row?.assignedById ?? row?.ASSIGNED_BY_ID ?? "0");
    const owner = users.get(ownerId) ?? null;
    return {
      id: String(row?.id ?? row?.ID ?? ""),
      title: row?.title ?? row?.TITLE ?? "",
      amount: Number(row?.amount ?? row?.OPPORTUNITY ?? 0) || 0,
      currency: row?.currency ?? row?.CURRENCY_ID ?? null,
      stageId: String(row?.stageId ?? row?.STAGE_ID ?? ""),
      assignedById: ownerId,
      assignedName: owner?.name ?? null,
      createdAt: row?.createdAt ?? row?.DATE_CREATE ?? null,
    };
  });
}

function userName(row) {
  const name = [row?.name ?? row?.NAME, row?.lastName ?? row?.LAST_NAME]
    .filter((part) => typeof part === "string" && part.trim())
    .join(" ")
    .trim();
  return name || row?.email || row?.EMAIL || null;
}

export function createRequestHandler({ portal, session, config }) {
  const log = typeof config.log === "function" ? config.log : (...args) => console.log(...args);
  const cache = createMemo({ ttlMs: 90_000 });

  async function requireSession(req) {
    // resolve() is the single gate: it answers with an employee only for a session it
    // confirmed — GET /me naming them, or the platform gateway signing them on a trusted
    // proxy. Nothing below decides who may read; this object carries that decision, and
    // the cache keys hang off its fingerprint, so a snapshot never belongs to a stranger.
    const employee = await session.resolve(req.headers);
    const token = bearerToken(req.headers["x-vibe-authorization"]);
    return { ...employee, token };
  }

  // A bearer-confirmed visitor is read with the visitor's own bearer. A gateway-confirmed
  // visitor has none to give — the platform does not deliver one on that path — so those
  // reads go by the application key, named explicitly so the exception is visible.
  function portalAuth(sessionData) {
    return sessionData.token ? { bearer: sessionData.token } : { keyOnly: true };
  }

  async function getFunnels(sessionData) {
    // The funnel list is one dictionary for everybody, yet it is still cached per session:
    // a shared key would be one more place where sessions meet, and the price is a single
    // extra call per session rather than per screen.
    return cache.run(`${sessionData.fingerprint}|funnels`, async () => {
      const response = await portal.call("/deal-categories", {
        method: "GET",
        ...portalAuth(sessionData),
      });
      return mapFunnels(response.data);
    });
  }

  async function getStatuses(sessionData, categoryId) {
    return cache.run(`${sessionData.fingerprint}|statuses:${categoryId}`, async () => {
      const entityId = categoryId === "0" ? "DEAL_STAGE" : `DEAL_STAGE_${categoryId}`;
      const response = await portal.call("/statuses/search", {
        method: "POST",
        ...portalAuth(sessionData),
        body: { filter: { entityId }, sort: { sort: "asc" } },
      });
      return mapStatuses(response.data);
    });
  }

  async function getMetrics(sessionData, input) {
    const key = `${sessionData.fingerprint}|metrics:${sessionData.userId}:${input.categoryId}:${input.from}:${input.to}`;
    return cache.run(key, async () => {
      // The dictionary is needed to tell open stages from won and lost ones.
      const statuses = await getStatuses(sessionData, input.categoryId);
      const response = await portal.call("/deals/aggregate", {
        method: "POST",
        ...portalAuth(sessionData),
        body: {
          aggregate: [
            { field: "*", function: "count" },
            { field: "amount", function: "sum" },
          ],
          groupBy: "stageId",
          filter: {
            ...categoryFilter(input.categoryId),
            assignedById: sessionData.userId,
            createdAt: {
              $gte: `${input.from}T00:00:00`,
              $lte: `${input.to}T23:59:59`,
            },
          },
        },
      });
      const metrics = buildMetrics({
        groups: response.data,
        // Truncation travels inside the aggregate payload (data.meta) on the live proxy;
        // the envelope meta is checked too, so neither shape hides a partial aggregate.
        meta: response.data?.meta ?? response.meta,
        statuses,
      });
      return { ...metrics, currency: null };
    });
  }

  async function getDeals(sessionData, input) {
    const key = `${sessionData.fingerprint}|deals:${sessionData.userId}:${input.categoryId}:${input.limit}:${JSON.stringify(input.sort)}`;
    return cache.run(key, async () => {
      // The table is deliberately the whole funnel; the screen labels that.
      const response = await portal.call("/deals/search", {
        method: "POST",
        ...portalAuth(sessionData),
        body: {
          filter: categoryFilter(input.categoryId),
          select: ["id", "title", "amount", "currency", "stageId", "assignedById", "createdAt"],
          sort: input.sort,
          limit: input.limit,
          offset: 0,
        },
      });
      const rows = Array.isArray(response.data) ? response.data : response.data?.items ?? [];
      const ids = [...new Set(rows.map((row) => String(row?.assignedById ?? "0")).filter((id) => id !== "0"))];
      const users = new Map();
      if (ids.length) {
        const found = await portal.call("/users/search", {
          method: "POST",
          ...portalAuth(sessionData),
          body: { filter: { id: { $in: ids } }, select: ["id", "name", "lastName"], limit: 50 },
        });
        const list = Array.isArray(found.data) ? found.data : found.data?.items ?? [];
        for (const row of list) {
          const id = String(row?.id ?? "");
          if (id) users.set(id, { name: userName(row) });
        }
      }
      return { items: mapDeals(rows, users), meta: { total: response.meta?.total ?? null } };
    });
  }

  async function handleApi(req, res, url) {
    const pathname = url.pathname;
    const method = req.method || "GET";

    if (pathname === "/api/health" && method === "GET") {
      json(res, 200, {
        ok: true,
        data: {
          keyPresent: Boolean(config.keyPresent),
          keySource: config.keySource ?? null,
          baseUrlPresent: Boolean(config.baseUrlPresent),
          portalTimeoutMs: config.portalTimeoutMs ?? null,
          appVersion: config.appVersion,
        },
      });
      return;
    }

    if (pathname === "/api/config" && method === "GET") {
      json(res, 200, {
        ok: true,
        data: { portalDomain: config.portalDomain || null, appVersion: config.appVersion },
      });
      return;
    }

    if (pathname === "/api/session" && method === "GET") {
      const employee = await requireSession(req);
      // Only what the screen shows: the session fingerprint stays on the server.
      json(res, 200, { ok: true, data: { userId: employee.userId, name: employee.name } });
      return;
    }

    if (pathname === "/api/funnels" && method === "GET") {
      const employee = await requireSession(req);
      const funnels = await getFunnels(employee);
      json(res, 200, { ok: true, data: { items: funnels } });
      return;
    }

    if (pathname === "/api/statuses" && method === "GET") {
      const employee = await requireSession(req);
      const category = parseCategoryId(url.searchParams.get("categoryId"));
      if (!category.ok) return badRequest(res, category.error);
      const statuses = await getStatuses(employee, category.value);
      json(res, 200, { ok: true, data: { items: statuses }, meta: { userId: employee.userId } });
      return;
    }

    if (pathname === "/api/metrics" && method === "POST") {
      const employee = await requireSession(req);
      const body = await readBody(req);
      const category = parseCategoryId(body.categoryId);
      if (!category.ok) return badRequest(res, category.error);
      const range = parseDateRange(body);
      if (!range.ok) return badRequest(res, range.error);

      const input = { categoryId: category.value, from: range.from, to: range.to };
      const pending = getMetrics(employee, input);
      const raced = await withinDeadline(pending, WAIT_MS);
      if (!raced.done) {
        json(res, 202, { ok: false, kind: "loading", error: "Данные ещё загружаются. Портал отвечает медленно." });
        return;
      }
      json(res, 200, { ok: true, data: raced.value, meta: { userId: employee.userId } });
      return;
    }

    if (pathname === "/api/deals" && method === "POST") {
      const employee = await requireSession(req);
      const body = await readBody(req);
      const category = parseCategoryId(body.categoryId);
      if (!category.ok) return badRequest(res, category.error);
      const limit = parseLimit(body.limit);
      if (!limit.ok) return badRequest(res, limit.error);
      const sort = parseSort(body.sort);
      if (!sort.ok) return badRequest(res, sort.error);

      const input = { categoryId: category.value, limit: limit.value, sort: sort.value };
      const pending = getDeals(employee, input);
      const raced = await withinDeadline(pending, WAIT_MS);
      if (!raced.done) {
        json(res, 202, { ok: false, kind: "loading", error: "Данные ещё загружаются. Портал отвечает медленно." });
        return;
      }
      json(res, 200, { ok: true, data: raced.value, meta: { userId: employee.userId } });
      return;
    }

    json(res, 404, { ok: false, error: "Запрошенный ресурс не найден.", kind: "not_found" });
  }

  async function handleStatic(req, res, url) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end("Method not allowed");
      return;
    }
    let rel;
    try {
      rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    } catch {
      res.writeHead(400).end("Bad request");
      return;
    }
    const publicDir = config.publicDir;
    const filePath = path.resolve(publicDir, rel);
    const inside = filePath === publicDir || filePath.startsWith(publicDir + path.sep);
    const dotfile = rel.split("/").some((segment) => segment.startsWith("."));
    if (!inside || dotfile) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    try {
      const file = await readFile(filePath);
      const type = MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
      const headers = { "Content-Type": type, ...SECURITY_HEADERS };
      if (type.startsWith("text/html")) {
        headers["Content-Security-Policy"] = htmlCsp(config.portalDomain);
      }
      res.writeHead(200, headers);
      res.end(file);
    } catch {
      res.writeHead(404).end("Not found");
    }
  }

  return async function handler(req, res) {
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname.startsWith("/api/")) {
        await handleApi(req, res, url);
        return;
      }
      // The frame URL is the only place the embedded context exists, so the raw context
      // is written once here: the next "the id is undefined" report is answered by the
      // log instead of by guessing. Context ids and URI only — never keys or cookies.
      if (req.method === "GET" && url.searchParams.has("placement")) {
        const placement = url.searchParams.get("placement") || "";
        const options = (url.searchParams.get("placement_options") || "").slice(0, 300);
        log(`[placement] ${url.pathname} placement=${placement} options=${options || "none"}`);
      }
      await handleStatic(req, res, url);
    } catch (error) {
      if (!res.headersSent) fail(res, error);
      else res.end();
    }
  };
}
