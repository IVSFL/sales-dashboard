import { PortalError } from "./errors.js";

const DIGITS = /^\d+$/;

function bearerToken(header) {
  const text = String(header ?? "").trim();
  if (!text) return "";
  const match = /^Bearer\s+(.+)$/i.exec(text);
  return match ? match[1].trim() : "";
}

// The Gateway strips any client-supplied X-Vibe-* header and injects its own, so an id
// that arrives here was signed by the platform, not typed by the visitor. Anything but a
// plain number (net_…, share:…, vibe:…) is not a portal id and is never trusted.
function trustedId(header) {
  const text = String(header ?? "").trim();
  return DIGITS.test(text) ? text : "";
}

function decodedName(header) {
  const raw = String(header ?? "").trim();
  if (!raw) return null;
  try {
    return decodeURIComponent(raw).trim() || null;
  } catch {
    return null;
  }
}

function lowerHeaders(input) {
  const source = typeof input === "string" ? { "x-vibe-authorization": input } : input ?? {};
  const out = {};
  for (const [name, value] of Object.entries(source)) {
    if (typeof value === "string" || typeof value === "number") {
      out[name.toLowerCase()] = String(value);
    }
  }
  return out;
}

// Names only: an identity failure must be diagnosable from the server log without ever
// writing a token, a cookie or a name into it.
function headerNames(headers) {
  return Object.keys(headers).filter((name) => !name.startsWith("x-vibe")).join(", ") || "none";
}

// The acting employee is currentUser.bitrixUserId of GET /me with the visitor's
// trusted Gateway session. A platform 200 alone proves nothing: without Bearer,
// currentUser is null. The token never reaches the browser, logs or disk. When /me is
// unavailable, the id the Gateway injected for the same request identifies the employee;
// both sources missing means there is no visitor to speak about.
export function createSessionResolver({
  portal,
  ttlMs = 5 * 60_000,
  now = () => Date.now(),
  maxEntries = 500,
  log = (...args) => console.log(...args),
}) {
  const cache = new Map();

  function store(key, session) {
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
    cache.set(key, { session, expiresAt: now() + ttlMs });
  }

  return {
    async resolve(input) {
      const headers = lowerHeaders(input);
      const token = bearerToken(headers["x-vibe-authorization"]);
      const injectedId = trustedId(headers["x-vibe-user-id"]);
      const injectedName = decodedName(headers["x-vibe-user-name-encoded"]);

      if (!token && !injectedId) {
        log(
          `[session] identity unresolved: no visitor session and no injected id; headers: ${headerNames(headers)}`,
        );
        throw new PortalError(
          "session_missing",
          "no visitor session header",
          401,
        );
      }

      const cacheKey = token ? `t:${token}` : `i:${injectedId}`;
      const cached = cache.get(cacheKey);
      if (cached && cached.expiresAt > now()) return cached.session;

      const fallback = injectedId ? { userId: injectedId, name: injectedName, source: "gateway" } : null;

      let session = fallback;
      if (token) {
        let user = null;
        try {
          const me = await portal.call("/me", { bearer: token });
          user = me?.data?.currentUser ?? null;
        } catch (error) {
          if (!fallback) throw error;
          log(`[session] me_failed (${error?.kind ?? "error"}), using the injected id`);
        }

        const userId = user?.bitrixUserId == null ? "" : String(user.bitrixUserId);
        if (DIGITS.test(userId)) {
          const name =
            [user?.name, user?.lastName]
              .filter((part) => typeof part === "string" && part.trim())
              .join(" ")
              .trim() || injectedName || null;
          session = { userId, name, source: "me" };
        } else if (fallback) {
          log("[session] me_without_currentUser, using the injected id");
        } else {
          throw new PortalError(
            "session_unknown",
            "currentUser.bitrixUserId is absent or is not a portal id",
            401,
          );
        }
      }

      if (!session) {
        throw new PortalError(
          "session_unknown",
          "currentUser.bitrixUserId is absent or is not a portal id",
          401,
        );
      }

      store(cacheKey, session);
      return session;
    },
  };
}
