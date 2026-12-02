import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequestHandler } from "../lib/app.js";
import { createSessionResolver } from "../lib/session.js";

function makePortal(options = {}) {
  const truncated = options.truncated === true;
  const calls = [];
  return {
    calls,
    hasKey: true,
    hasBase: true,
    async call(pathname, options = {}) {
      calls.push({ pathname, options });
      if (pathname === "/me") {
        return { data: { currentUser: { bitrixUserId: "946", name: "Иван", lastName: "Петров" } } };
      }
      if (pathname === "/deal-categories") {
        return { data: [{ id: "1", name: "Отдел продаж" }] };
      }
      if (pathname === "/statuses/search") {
        return {
          data: [
            { statusId: "NEW", name: "Новая", semantics: "P", sort: 10 },
            // Live proxy shape: open stages carry semantics: null + extra.SEMANTICS,
            // while a won stage can arrive only as the word "success".
            { statusId: "WON", name: "Выиграна", semantics: null, extra: { SEMANTICS: "success" }, sort: 20 },
          ],
        };
      }
      if (pathname === "/deals/aggregate") {
        return {
          data: {
            groups: [
              { stageId: "NEW", count: 2, sum: 1000 },
              { stageId: "WON", count: 1, sum: 500 },
            ],
            // The live aggregate keeps truncation inside the payload, not in the envelope.
            meta: { truncated, recordsProcessed: 3 },
          },
        };
      }
      if (pathname === "/deals/search") {
        return {
          data: [
            {
              id: 11,
              title: "Сделка",
              amount: 100,
              currency: "RUB",
              stageId: "NEW",
              assignedById: 946,
              createdAt: "2026-11-10T10:00:00",
            },
          ],
          meta: { hasMore: false },
        };
      }
      if (pathname === "/users/search") {
        return { data: [{ id: 946, name: "Иван", lastName: "Петров" }] };
      }
      throw new Error(`unexpected portal path ${pathname}`);
    },
  };
}

async function startApp({ portal, publicDir, log }) {
  const session = createSessionResolver({ portal });
  const handler = createRequestHandler({
    portal,
    session,
    config: {
      appVersion: "2.0.0",
      portalDomain: "example.bitrix24.ru",
      keyPresent: true,
      keySource: "environment",
      baseUrlPresent: true,
      publicDir,
      log,
    },
  });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}` };
}

const AUTH = { "X-Vibe-Authorization": "Bearer vibe_session_test", "Content-Type": "application/json" };

test("health reports the key without exposing it", async () => {
  const { server, base } = await startApp({
    portal: makePortal(),
    publicDir: path.join(tmpdir(), "sales-dashboard-missing"),
  });
  try {
    const res = await fetch(`${base}/api/health`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.data.keyPresent, true);
    assert.equal(body.data.appVersion, "2.0.0");
    assert.equal(JSON.stringify(body).includes("vibe_api"), false);
  } finally {
    server.close();
  }
});

test("metrics without a session stop before any portal call", async () => {
  const portal = makePortal();
  const { server, base } = await startApp({
    portal,
    publicDir: path.join(tmpdir(), "sales-dashboard-missing"),
  });
  try {
    const res = await fetch(`${base}/api/metrics`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ categoryId: "1", from: "2026-11-01", to: "2026-11-30" }),
    });
    const body = await res.json();
    assert.equal(res.status, 401);
    assert.equal(body.ok, false);
    assert.equal(body.kind, "session_missing");
    assert.equal(portal.calls.length, 0);
  } finally {
    server.close();
  }
});

test("metrics are aggregated for the session employee, not for the whole funnel", async () => {
  const portal = makePortal();
  const { server, base } = await startApp({
    portal,
    publicDir: path.join(tmpdir(), "sales-dashboard-missing"),
  });
  try {
    const res = await fetch(`${base}/api/metrics`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({ categoryId: "1", from: "2026-11-01", to: "2026-11-30" }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.data.kpi.openSum, 1000);
    assert.equal(body.data.kpi.wonCount, 1);
    assert.equal(body.data.kpi.wonSum, 500);
    assert.equal(body.data.kpi.state, "complete");

    const aggregate = portal.calls.find((call) => call.pathname === "/deals/aggregate");
    assert.ok(aggregate, "aggregate must be requested");
    assert.equal(aggregate.options.body.filter.assignedById, "946");
    assert.equal(aggregate.options.body.filter.categoryId, "1");
    assert.equal(aggregate.options.body.filter.createdAt.$gte, "2026-11-01T00:00:00");
    assert.equal(aggregate.options.body.filter.createdAt.$lte, "2026-11-30T23:59:59");
  } finally {
    server.close();
  }
});

test("a truncated aggregate is reported as partial instead of a final total", async () => {
  const portal = makePortal({ truncated: true });
  const { server, base } = await startApp({
    portal,
    publicDir: path.join(tmpdir(), "sales-dashboard-missing"),
  });
  try {
    const res = await fetch(`${base}/api/metrics`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({ categoryId: "1", from: "2026-11-01", to: "2026-11-30" }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.data.kpi.state, "partial");
    assert.equal(body.data.meta.truncated, true);
    assert.equal(body.data.meta.recordsProcessed, 3);
  } finally {
    server.close();
  }
});

test("an unknown deal sort is rejected instead of silently defaulting", async () => {
  const portal = makePortal();
  const { server, base } = await startApp({
    portal,
    publicDir: path.join(tmpdir(), "sales-dashboard-missing"),
  });
  try {
    const res = await fetch(`${base}/api/deals`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({ categoryId: "1", limit: 20, sort: "title:asc" }),
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.ok, false);
    assert.equal(portal.calls.length, 0);
  } finally {
    server.close();
  }
});

test("deals are sorted on the server and owners are resolved in one call", async () => {
  const portal = makePortal();
  const { server, base } = await startApp({
    portal,
    publicDir: path.join(tmpdir(), "sales-dashboard-missing"),
  });
  try {
    const res = await fetch(`${base}/api/deals`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({ categoryId: "1", limit: 20, sort: "amount:desc" }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.data.items.length, 1);
    assert.equal(body.data.items[0].assignedName, "Иван Петров");

    const search = portal.calls.find((call) => call.pathname === "/deals/search");
    assert.deepEqual(search.options.body.sort, { amount: "desc" });
    assert.equal(search.options.body.limit, 20);
  } finally {
    server.close();
  }
});

test("static files never leave the public directory", async () => {
  const publicDir = await mkdtemp(path.join(tmpdir(), "sales-dashboard-public-"));
  await writeFile(path.join(publicDir, "index.html"), "<!doctype html><title>ok</title>");
  const { server, base } = await startApp({ portal: makePortal(), publicDir });
  try {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<title>ok<\/title>/);

  const traversal = await fetch(`${base}/..%2F..%2Fpackage.json`);
  assert.notEqual(traversal.status, 200);
  } finally {
    server.close();
  }
});

// The embedded context lives only in the frame URL, so the server must record it.
test("the embedded context is written to the server log", async () => {
  const publicDir = await mkdtemp(path.join(tmpdir(), "sales-dashboard-placement-"));
  await writeFile(path.join(publicDir, "index.html"), "<!doctype html><title>ok</title>");
  const lines = [];
  const { server, base } = await startApp({
    portal: makePortal(),
    publicDir,
    log: (line) => lines.push(line),
  });
  try {
    const context = encodeURIComponent(JSON.stringify({ ID: 42 }));
    const res = await fetch(`${base}/?placement=CRM_DEAL_DETAIL_TAB&placement_options=${context}`);
    assert.equal(res.status, 200);
    const text = lines.join("\n");
    assert.match(text, /\[placement\] \/ placement=CRM_DEAL_DETAIL_TAB options=\{"ID":42\}/);

    lines.length = 0;
    await fetch(`${base}/`);
    assert.equal(lines.join("\n"), "");
  } finally {
    server.close();
  }
});

// A visitor identified by the injected Gateway id must reach the data, not the gate.
test("the injected Gateway id opens the dashboard without /me", async () => {
  const portal = makePortal();
  const publicDir = await mkdtemp(path.join(tmpdir(), "sales-dashboard-gateway-"));
  await writeFile(path.join(publicDir, "index.html"), "<!doctype html><title>ok</title>");
  const { server, base } = await startApp({ portal, publicDir, log: () => {} });
  try {
    const res = await fetch(`${base}/api/session`, { headers: { "x-vibe-user-id": "946" } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data.userId, "946");
    assert.equal(body.data.source, "gateway");
    assert.equal(portal.calls.filter((call) => call.pathname === "/me").length, 0);
  } finally {
    server.close();
  }
});
