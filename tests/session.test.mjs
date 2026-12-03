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

// The published server is reachable only through the platform gateway, which strips any
// client-supplied X-Vibe-* and injects its own. The production log proved the case: the
// gateway signed the visitor (X-Vibe-User-Id arrived) but carried no visitor Bearer. When
// the operator turns the switch on, that gateway-signed id is the confirmed employee.
// Off by default: without the switch no header authorises anything (the probes above).
const GATEWAY_MARKERS = { "x-real-ip": "203.0.113.7", "x-forwarded-proto": "https" };

test("a gateway-signed id is accepted only when the resolver trusts the proxy", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, trustedProxy: true, log });
  const session = await resolver.resolve({
    "x-vibe-user-id": "946",
    "x-vibe-user-name-encoded": "%D0%98%D0%B2%D0%B0%D0%BD",
    ...GATEWAY_MARKERS,
  });
  assert.equal(session.userId, "946");
  assert.equal(session.name, "Иван");
  assert.equal(session.source, "gateway");
  assert.match(session.fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(portal.calls.length, 0, "a gateway identity needs no /me round trip");
  assert.match(lines.join("\n"), /gateway_identity accepted userId=946/);
});

test("without the trusted-proxy switch the injected id still carries no authority", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const resolver = createSessionResolver({ portal });
  await assert.rejects(
    () => resolver.resolve({ "x-vibe-user-id": "946", ...GATEWAY_MARKERS }),
    (error) => error.kind === "session_missing" && error.status === 401,
  );
  assert.equal(portal.calls.length, 0);
});

test("a gateway id without the gateway markers is not trusted", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const resolver = createSessionResolver({ portal, trustedProxy: true });
  await assert.rejects(
    () => resolver.resolve({ "x-vibe-user-id": "946" }),
    (error) => error.kind === "session_missing",
  );
  assert.equal(portal.calls.length, 0);
});

test("the gateway path ignores an id that is not a portal id", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const resolver = createSessionResolver({ portal, trustedProxy: true });
  await assert.rejects(
    () => resolver.resolve({ "x-vibe-user-id": "net_123", ...GATEWAY_MARKERS }),
    (error) => error.kind === "session_missing",
  );
});

test("a confirmed /me wins over the gateway id on the same request", async () => {
  const portal = fakePortal(() => ({
    data: { currentUser: { bitrixUserId: "946", name: "Иван" } },
  }));
  const resolver = createSessionResolver({ portal, trustedProxy: true });
  const session = await resolver.resolve({
    "x-vibe-authorization": "Bearer vibe_session_strong",
    "x-vibe-user-id": "17",
    ...GATEWAY_MARKERS,
  });
  assert.equal(session.userId, "946");
  assert.equal(session.source, "me");
});

test("a refusing /me never falls back to the gateway id, even on a trusted proxy", async () => {
  const portal = fakePortal(() => {
    throw Object.assign(new Error("portal down"), { kind: "denied", status: 403 });
  });
  const resolver = createSessionResolver({ portal, trustedProxy: true });
  await assert.rejects(
    () =>
      resolver.resolve({
        "x-vibe-authorization": "Bearer vibe_session_down",
        "x-vibe-user-id": "23",
        ...GATEWAY_MARKERS,
      }),
    (error) => error.kind === "denied" && error.status === 403,
  );
});

test("the gateway audit line is written when the identity is taken, not from cache", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, trustedProxy: true, log });
  const headers = { "x-vibe-user-id": "946", ...GATEWAY_MARKERS };
  await resolver.resolve(headers);
  await resolver.resolve(headers);
  assert.equal(lines.filter((line) => line.includes("gateway_identity accepted")).length, 1);
});

test("the 401 log names the x-vibe headers that were present, never their values", async () => {
  const portal = fakePortal(() => ({ data: {} }));
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, log });
  await assert.rejects(
    () =>
      resolver.resolve({
        "x-vibe-user-id": "SECRET-946",
        "x-vibe-user-role": "SECRET-ROLE",
        cookie: "SECRET-COOKIE-VALUE",
      }),
    (error) => error.kind === "session_missing",
  );
  const text = lines.join("\n");
  assert.match(text, /user-id=present/);
  assert.match(text, /role=present/);
  assert.match(text, /authorization=absent/);
  assert.doesNotMatch(text, /SECRET-946|SECRET-ROLE|SECRET-COOKIE-VALUE/);
});

test("a refused /me logs the reason kind, never the token", async () => {
  const portal = fakePortal(() => {
    throw Object.assign(new Error("nope"), { kind: "denied", status: 403 });
  });
  const { log, lines } = fakeLog();
  const resolver = createSessionResolver({ portal, log });
  await assert.rejects(
    () => resolver.resolve({ "x-vibe-authorization": "Bearer SECRET-TOKEN-VALUE" }),
    (error) => error.kind === "denied",
  );
  const text = lines.join("\n");
  assert.match(text, /me_failed \(denied\)/);
  assert.doesNotMatch(text, /SECRET-TOKEN-VALUE/);
});
