import test from "node:test";
import assert from "node:assert/strict";
import { failureText, toPortalError } from "../lib/errors.js";

test("scope denial names the missing right from a nested error", () => {
  const error = toPortalError(403, {
    error: { code: "SCOPE_DENIED", message: "This endpoint requires 'crm' scope" },
  });
  assert.equal(error.kind, "scope_denied");
  assert.equal(error.scope, "crm");
  assert.equal(error.status, 403);
  assert.match(failureText(error), /crm/);
});

test("a flat error envelope is understood too", () => {
  const error = toPortalError(403, {
    error: 'API key requires "crm" scope.',
    code: "SCOPE_DENIED",
  });
  assert.equal(error.kind, "scope_denied");
  assert.equal(error.scope, "crm");
});

test("403 reasons are told apart by code, not by status", () => {
  assert.equal(
    toPortalError(403, { error: { code: "BITRIX_ACCESS_DENIED", message: "denied" } }).kind,
    "access_denied",
  );
  assert.equal(
    toPortalError(403, { error: { code: "TOKEN_MISSING", message: "no creds" } }).kind,
    "no_portal_access",
  );
  assert.equal(
    toPortalError(403, { error: { code: "WRITE_BLOCKED_READONLY_KEY", message: "read only" } }).kind,
    "read_only_key",
  );
  assert.equal(
    toPortalError(403, { error: { code: "B24_TARIFF_RESTRICTION", message: "tariff" } }).kind,
    "tariff",
  );
});

test("401 on the key itself is denied, not a portal outage", () => {
  assert.equal(
    toPortalError(401, { error: { code: "KEY_EXPIRED", message: "expired" } }).kind,
    "denied",
  );
  assert.equal(
    toPortalError(401, { error: { code: "MISSING_API_KEY", message: "no key" } }).kind,
    "no_key",
  );
});

test("rate limit and upstream failures keep their own kinds", () => {
  assert.equal(toPortalError(429, { error: { code: "RATE_LIMITED" } }).kind, "rate_limited");
  assert.equal(toPortalError(502, { error: { code: "BITRIX_UNAVAILABLE" } }).kind, "portal_error");
});

test("the platform userMessage wins over our own wording", () => {
  const error = toPortalError(403, {
    error: { code: "BITRIX_ACCESS_DENIED", userMessage: "Портал запретил доступ к воронке." },
  });
  assert.equal(failureText(error), "Портал запретил доступ к воронке.");
});

test("failures never advise reconnecting Bitrix24", () => {
  const kinds = [
    toPortalError(401, { error: { code: "KEY_INACTIVE" } }),
    toPortalError(403, { error: { code: "SCOPE_DENIED", message: "requires 'crm'" } }),
    toPortalError(403, { error: { code: "BITRIX_ACCESS_DENIED" } }),
    toPortalError(504, {}),
  ];
  for (const error of kinds) {
    assert.doesNotMatch(failureText(error), /переподключ/i);
  }
});
