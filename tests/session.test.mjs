import test from "node:test";
import assert from "node:assert/strict";
import { createSessionResolver } from "../lib/session.js";

function fakePortal(answer) {
  const calls = [];
  return {
    calls,
    async call(path, options = {}) {
      calls.push({ path, options });
      return answer(path, options);
    },
  };
}

function fakeLog() {
  const lines = [];
  return { lines, log: (line) => lines.push(line) };
}


test("the employee comes from currentUser.bitrixUserId", async () => {
  const portal = fakePortal(() => ({
    data: { currentUser: { bitrixUserId: "946", name: "Иван", lastName: "Петров" } },
  }));
  const resolver = createSessionResolver({ portal });
  const session = await resolver.resolve("Bearer vibe_session_abc");
  assert.equal(session.userId, "946");
  assert.equal(session.name, "Иван Петров");
  assert.equal(session.source, "me");
  assert.equal(portal.calls.length, 1);
  assert.equal(portal.calls[0].path, "/me");
  assert.equal(portal.calls[0].options.bearer, "vibe_session_abc");
});

test("a visitor without a portal id is refused", async () => {
  const portal = fakePortal(() => ({ data: { currentUser: { bitrixUserId: "net_123" } } }));
  const resolver = createSessionResolver({ portal });
  await assert.rejects(
    () => resolver.resolve("Bearer vibe_session_net"),
    (error) => error.kind === "session_unknown" && error.status === 401,
  );
});

test("an empty currentUser is refused, not treated as a user", async () => {
  const portal = fakePortal(() => ({ data: { currentUser: null } }));
  const resolver = createSessionResolver({ portal });
  await assert.rejects(
    () => resolver.resolve("Bearer vibe_session_empty"),
    (error) => error.kind === "session_unknown",
  );
});

test("no session header means no portal request", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const resolver = createSessionResolver({ portal });
  await assert.rejects(
    () => resolver.resolve(""),
    (error) => error.kind === "session_missing",
  );
  assert.equal(portal.calls.length, 0);
});

test("identity is cached per token", async () => {
  const portal = fakePortal(() => ({ data: { currentUser: { bitrixUserId: "12" } } }));
  const resolver = createSessionResolver({ portal });
  await resolver.resolve("Bearer a");
  await resolver.resolve("Bearer a");
  assert.equal(portal.calls.length, 1);
});

test("the cached identity expires", async () => {
  let now = 1_000;
  const portal = fakePortal(() => ({ data: { currentUser: { bitrixUserId: "12" } } }));
  const resolver = createSessionResolver({ portal, ttlMs: 5_000, now: () => now });
  await resolver.resolve("Bearer a");
  now += 6_000;
  await resolver.resolve("Bearer a");
  assert.equal(portal.calls.length, 2);
});

// The Gateway injects the visitor identity into every proxied request. /me stays the
// preferred source, but a visitor must not lose the dashboard when /me is unusable.
test("a headers object carries the trusted session", async () => {
  const portal = fakePortal(() => ({
    data: { currentUser: { bitrixUserId: 41, name: "Пётр" } },
  }));
  const resolver = createSessionResolver({ portal });
  const session = await resolver.resolve({ "X-Vibe-Authorization": "Bearer vibe_session_x" });
  assert.equal(session.userId, "41");
  assert.equal(session.name, "Пётр");
  assert.equal(portal.calls[0].options.bearer, "vibe_session_x");
});

test("the injected user id identifies the employee without a portal call", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const resolver = createSessionResolver({ portal });
  const session = await resolver.resolve({
    "x-vibe-user-id": "17",
    "x-vibe-user-name-encoded": "%D0%98%D0%B2%D0%B0%D0%BD%20%D0%9F%D0%B5%D1%82%D1%80%D0%BE%D0%B2",
  });
  assert.equal(session.userId, "17");
  assert.equal(session.name, "Иван Петров");
  assert.equal(session.source, "gateway");
  assert.equal(portal.calls.length, 0);
});

test("a non-numeric injected id is not treated as an employee", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, log });
  await assert.rejects(
    () => resolver.resolve({ "x-vibe-user-id": "net_123" }),
    (error) => error.kind === "session_missing" && error.status === 401,
  );
  assert.equal(portal.calls.length, 0);
  assert.equal(lines.length, 1);
});

test("a refusing /me falls back to the injected id and says so in the log", async () => {
  const portal = fakePortal(() => {
    throw Object.assign(new Error("portal down"), { kind: "unauthorized", status: 401 });
  });
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, log });
  const session = await resolver.resolve({
    "x-vibe-authorization": "Bearer vibe_session_down",
    "x-vibe-user-id": "23",
  });
  assert.equal(session.userId, "23");
  assert.equal(portal.calls.length, 1);
  assert.match(lines.join("\n"), /me_failed/);
});

test("an empty currentUser falls back to the injected id", async () => {
  const portal = fakePortal(() => ({ data: { currentUser: null } }));
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, log });
  const session = await resolver.resolve({
    "x-vibe-authorization": "Bearer vibe_session_null",
    "x-vibe-user-id": "8",
  });
  assert.equal(session.userId, "8");
  assert.match(lines.join("\n"), /me_without_currentUser/);
});

test("the unresolved identity log names headers but never their values", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, log });
  await assert.rejects(
    () =>
      resolver.resolve({
        "x-vibe-user-id": "",
        cookie: "SECRET-COOKIE-VALUE",
        accept: "application/json",
      }),
    (error) => error.kind === "session_missing",
  );
  const text = lines.join("\n");
  assert.match(text, /headers: cookie, accept/);
  assert.doesNotMatch(text, /SECRET-COOKIE-VALUE/);
});

test("identity from the injected id is cached too", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const resolver = createSessionResolver({ portal });
  await resolver.resolve({ "x-vibe-user-id": "5" });
  await resolver.resolve({ "x-vibe-user-id": "5" });
  assert.equal(portal.calls.length, 0);
});
