import { PortalError, toPortalError } from "./errors.js";

// Server-side portal client. The key lives in process.env only; the visitor token is
// passed per call and never logged or cached here.
export function createPortal({
  baseUrl = "",
  key = "",
  timeoutMs = 180_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = String(baseUrl || "").replace(/\/+$/, "");

  async function call(pathname, { method = "GET", body, bearer = "" } = {}) {
    if (!key || !base) {
      throw new PortalError("no_key", "portal env vars are absent", 503);
    }

    // Every portal read belongs to one confirmed visitor session. A call without the
    // visitor Bearer would be a request made in nobody's name — the app key alone can read
    // the whole CRM — so it is refused here, before anything leaves the process.
    const visitor = String(bearer ?? "").trim();
    if (!visitor) {
      throw new PortalError("bearer_required", `${pathname} requires the visitor bearer`, 401);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    let response;

    try {
      response = await fetchImpl(`${base}${pathname}`, {
        method,
        headers: {
          "X-Api-Key": key,
          Accept: "application/json",
          Authorization: `Bearer ${visitor}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      const kind = error?.name === "AbortError" ? "timeout" : "unreachable";
      throw new PortalError(kind, `${pathname} ${kind} after ${Date.now() - startedAt}ms`);
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!response.ok) {
      throw toPortalError(response.status, data, base);
    }

    // Paths and timing only: no bodies, no headers, no personal data.
    console.log(`[portal] ${method} ${pathname} -> ${response.status} in ${Date.now() - startedAt}ms`);
    return {
      data: data?.data ?? data,
      meta: data?.meta ?? null,
    };
  }

  return { call, hasKey: Boolean(key), hasBase: Boolean(base) };
}
