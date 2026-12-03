import test from "node:test";
import assert from "node:assert/strict";
import { createPortal } from "../lib/portal.js";

// The visitor's Bearer is the only thing that makes a portal read belong to a confirmed
// session, so a call without it is a programming error, not a request: it must never
// reach the network.
function net(reply = async () => ({ ok: true, status: 200, text: async () => '{"data":{}}' })) {
  const calls = [];
  return { calls, impl: async (url, options) => { calls.push({ url, options }); return reply(url, options); } };
}

function makePortal(fetchImpl) {
  return createPortal({ baseUrl: "https://proxy.example/v1", key: "vibe_api_test", timeoutMs: 1000, fetchImpl });
}

test("a portal call without the visitor bearer never reaches the network", async () => {
  const recorder = net();
  const portal = makePortal(recorder.impl);
  await assert.rejects(
    () => portal.call("/deals/search", { method: "POST", body: { filter: {} } }),
    (error) => error.kind === "bearer_required" && error.status === 401,
  );
  assert.equal(recorder.calls.length, 0);
});

test("a blank bearer is refused the same way", async () => {
  const recorder = net();
  const portal = makePortal(recorder.impl);
  await assert.rejects(
    () => portal.call("/deals/search", { method: "POST", bearer: "   ", body: {} }),
    (error) => error.kind === "bearer_required",
  );
  assert.equal(recorder.calls.length, 0);
});

test("the visitor bearer travels as Authorization, the app key as X-Api-Key", async () => {
  const recorder = net();
  const portal = makePortal(recorder.impl);
  await portal.call("/deals/search", { method: "POST", bearer: "vibe_session_abc", body: { filter: {} } });
  assert.equal(recorder.calls.length, 1);
  const headers = recorder.calls[0].options.headers;
  assert.equal(headers.Authorization, "Bearer vibe_session_abc");
  assert.equal(headers["X-Api-Key"], "vibe_api_test");
});

// The gateway-signed visitor has no visitor bearer to carry, so those reads are made by
// the application key alone. That is a deliberate exception, spelled out by keyOnly: a
// forgotten bearer is still a programming error, and no read gets out silently.
test("keyOnly reaches the network with the app key alone and no Authorization", async () => {
  const recorder = net();
  const portal = makePortal(recorder.impl);
  await portal.call("/deals/search", { method: "POST", keyOnly: true, body: { filter: {} } });
  assert.equal(recorder.calls.length, 1);
  const headers = recorder.calls[0].options.headers;
  assert.equal(headers["X-Api-Key"], "vibe_api_test");
  assert.equal("Authorization" in headers, false);
});

test("a bearer wins over keyOnly: a confirmed session always travels", async () => {
  const recorder = net();
  const portal = makePortal(recorder.impl);
  await portal.call("/me", { keyOnly: true, bearer: "vibe_session_abc" });
  assert.equal(recorder.calls.length, 1);
  assert.equal(recorder.calls[0].options.headers.Authorization, "Bearer vibe_session_abc");
});
