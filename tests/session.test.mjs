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

test("the employee comes from currentUser.bitrixUserId", async () => {
  const portal = fakePortal(() => ({
    data: { currentUser: { bitrixUserId: "946", name: "Иван", lastName: "Петров" } },
  }));
  const resolver = createSessionResolver({ portal });
  const session = await resolver.resolve("Bearer vibe_session_abc");
  assert.equal(session.userId, "946");
  assert.equal(session.name, "Иван Петров");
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
