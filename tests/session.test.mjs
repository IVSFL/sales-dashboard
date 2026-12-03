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
  assert.match(session.fingerprint, /^[0-9a-f]{16}$/);
  assert.doesNotMatch(JSON.stringify(session), /vibe_session_abc/);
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

// The Gateway injects X-Vibe-User-Id into every proxied request, but it is a display hint
// only: authority comes from a confirmed session alone (Bearer + GET /me). This is the
// access-control rule the reviewer asked for — an injected id must never authorise a read.
test("an injected id alone is refused: it carries no confirmed session", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const resolver = createSessionResolver({ portal });
  await assert.rejects(
    () =>
      resolver.resolve({
        "x-vibe-user-id": "17",
        "x-vibe-user-name-encoded": "%D0%98%D0%B2%D0%B0%D0%BD",
      }),
    (error) => error.kind === "session_missing" && error.status === 401,
  );
  assert.equal(portal.calls.length, 0);
});

test("a refusing /me is not papered over by the injected id", async () => {
  const portal = fakePortal(() => {
    throw Object.assign(new Error("portal down"), { kind: "denied", status: 403 });
  });
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, log });
  await assert.rejects(
    () =>
      resolver.resolve({
        "x-vibe-authorization": "Bearer vibe_session_down",
        "x-vibe-user-id": "23",
      }),
    (error) => error.kind === "denied" && error.status === 403,
  );
  assert.equal(portal.calls.length, 1);
  assert.match(lines.join("\n"), /me_failed/);
});

test("an empty currentUser is refused even when an id is injected", async () => {
  const portal = fakePortal(() => ({ data: { currentUser: null } }));
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, log });
  await assert.rejects(
    () =>
      resolver.resolve({
        "x-vibe-authorization": "Bearer vibe_session_null",
        "x-vibe-user-id": "8",
      }),
    (error) => error.kind === "session_unknown" && error.status === 401,
  );
  assert.match(lines.join("\n"), /me_without_currentUser/);
});

test("the injected id never overwrites the confirmed id, and the mismatch is logged", async () => {
  const portal = fakePortal(() => ({
    data: { currentUser: { bitrixUserId: "946", name: "Иван", lastName: "Петров" } },
  }));
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, log });
  const session = await resolver.resolve({
    "x-vibe-authorization": "Bearer vibe_session_mismatch",
    "x-vibe-user-id": "17",
  });
  assert.equal(session.userId, "946");
  assert.equal(session.source, "me");
  assert.match(lines.join("\n"), /id_mismatch/);
});

test("the injected name only decorates the confirmed id", async () => {
  const portal = fakePortal(() => ({ data: { currentUser: { bitrixUserId: "946" } } }));
  const resolver = createSessionResolver({ portal });
  const session = await resolver.resolve({
    "x-vibe-authorization": "Bearer vibe_session_name",
    "x-vibe-user-id": "17",
    "x-vibe-user-name-encoded": "%D0%98%D0%B2%D0%B0%D0%BD%20%D0%9F%D0%B5%D1%82%D1%80%D0%BE%D0%B2",
  });
  assert.equal(session.userId, "946");
  assert.equal(session.name, "Иван Петров");
});

test("a re-login gets a fresh identity, never the previous session's cache", async () => {
  const portal = fakePortal(() => ({ data: { currentUser: { bitrixUserId: "12" } } }));
  const resolver = createSessionResolver({ portal });
  const first = await resolver.resolve("Bearer vibe_session_first");
  const second = await resolver.resolve("Bearer vibe_session_second");
  assert.equal(portal.calls.length, 2);
  assert.notEqual(first.fingerprint, second.fingerprint);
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
