import { createHash } from "node:crypto";
import { PortalError } from "./errors.js";

const DIGITS = /^\d+$/;

export function bearerToken(header) {
  const text = String(header ?? "").trim();
  if (!text) return "";
  const match = /^Bearer\s+(.+)$/i.exec(text);
  return match ? match[1].trim() : "";
}

// The Gateway strips any client-supplied X-Vibe-* header and injects its own, so an id
// that arrives here was signed by the platform, not typed by the visitor. It is still only
// a display hint: it never authorises a read (see resolve). Anything but a plain number
// (net_…, share:…, vibe:…) is not a portal id at all.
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

// The published log showed an identity refused with every x-vibe header hidden, which is
// exactly the blind spot that cost a debugging round: presence is as diagnostic as a name
// and leaks nothing, so the 401 log reports which of the four the gateway actually sent.
function gatewayPresence(headers) {
  const at = (name) => (String(headers[name] ?? "").trim() ? "present" : "absent");
  return [
    `authorization=${at("x-vibe-authorization")}`,
    `user-id=${at("x-vibe-user-id")}`,
    `role=${at("x-vibe-user-role")}`,
    `name=${at("x-vibe-user-name-encoded")}`,
  ].join(", ");
}

// The platform tunnel adds these two per proxied request; a client cannot set them, and
// without the platform's own agent a request never reaches the server at all. They are
// the visible half of "this id came from the gateway, not from the visitor".
const GATEWAY_MARKER_HEADERS = ["x-real-ip", "x-forwarded-proto"];

function hasGatewayMarkers(headers) {
  return GATEWAY_MARKER_HEADERS.every((name) => String(headers[name] ?? "").trim() !== "");
}

// A stable, non-reversible handle for one confirmed session. The cache and the in-flight
// map of the app are keyed by it, so a snapshot always belongs to the session that asked
// for it. Only a digest of the token is ever stored or handed around, never the token.
function sessionFingerprint(token) {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

// The acting employee is currentUser.bitrixUserId of GET /me made with the visitor's own
// Gateway session, and nothing else: no Bearer, or a /me that refuses or fails to name a
// portal user, means the request is over. The Gateway also injects X-Vibe-User-Id, which
// is useful for diagnosing and for a display name, but it is not a credential — treating
// it as one would let a request in someone else's name read their funnel. The token never
// reaches the browser, the logs or the disk.
//
// The exception the platform itself defines: a published app is reachable only through
// the gateway tunnel, which strips any client X-Vibe-* and injects its own. So when the
// operator says "this process really runs behind that gateway" (trustedProxy, set by the
// deploy environment — never inferred from headers), a numeric X-Vibe-User-Id arriving
// with the gateway's own markers IS the confirmed visitor: the platform signed it, and a
// visitor bearer is not part of what the gateway delivers. Locally, where a caller can
// type any header, the switch stays off and the strict rule above is the only rule.
export function createSessionResolver({
  portal,
  ttlMs = 5 * 60_000,
  now = () => Date.now(),
  maxEntries = 500,
  log = (...args) => console.log(...args),
  trustedProxy = false,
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

      if (token) {
        const cacheKey = sessionFingerprint(token);
        const cached = cache.get(cacheKey);
        if (cached && cached.expiresAt > now()) return cached.session;

        let user = null;
        try {
          const me = await portal.call("/me", { bearer: token });
          user = me?.data?.currentUser ?? null;
        } catch (error) {
          // No fallback. A /me that refused has not told us who this visitor is, and taking
          // the id from a header instead would answer one employee's deals to another —
          // not even on a trusted proxy, where a refused confirmation stays refused.
          log(`[session] me_failed (${error?.kind ?? "error"}), the request is refused`);
          throw error;
        }

        const userId = user?.bitrixUserId == null ? "" : String(user.bitrixUserId);
        if (!DIGITS.test(userId)) {
          log("[session] me_without_currentUser, the request is refused");
          throw new PortalError(
            "session_unknown",
            "currentUser.bitrixUserId is absent or is not a portal id",
            401,
          );
        }

        // The confirmed id wins. A disagreement with the injected one is not the visitor's
        // problem, but it is exactly what a "wrong employee" report looks like in the log.
        if (injectedId && injectedId !== userId) {
          log(`[session] id_mismatch: confirmed ${userId}, injected ${injectedId}`);
        }

        const name =
          [user?.name, user?.lastName]
            .filter((part) => typeof part === "string" && part.trim())
            .join(" ")
            .trim() || injectedName || null;

        const session = { userId, name, source: "me", fingerprint: cacheKey };

        store(cacheKey, session);
        return session;
      }

      if (trustedProxy && injectedId && hasGatewayMarkers(headers)) {
        const cacheKey = sessionFingerprint(`gateway:${injectedId}`);
        const cached = cache.get(cacheKey);
        if (cached && cached.expiresAt > now()) return cached.session;
        const session = { userId: injectedId, name: injectedName, source: "gateway", fingerprint: cacheKey };
        // An audit line per confirmed identity, not per request: who the app answered to,
        // and the one fact that matters — the reads were made by the app key, no bearer.
        log(
          `[session] gateway_identity accepted userId=${injectedId}; name=${
            injectedName ? "present" : "none"
          }; no visitor bearer, the reads go by the app key`,
        );
        store(cacheKey, session);
        return session;
      }

      log(
        `[session] identity unresolved: no visitor session; x-vibe: ${gatewayPresence(headers)}; headers: ${headerNames(
          headers,
        )}`,
      );
      throw new PortalError("session_missing", "no visitor session header", 401);
    },
  };
}
