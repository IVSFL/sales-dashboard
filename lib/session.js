import { PortalError } from "./errors.js";

const DIGITS = /^\d+$/;

function bearerToken(header) {
  const text = String(header ?? "").trim();
  if (!text) return "";
  const match = /^Bearer\s+(.+)$/i.exec(text);
  return match ? match[1].trim() : "";
}

// The acting employee is currentUser.bitrixUserId of GET /me with the visitor's
// trusted Gateway session. A platform 200 alone proves nothing: without Bearer,
// currentUser is null. The token never reaches the browser, logs or disk.
export function createSessionResolver({
  portal,
  ttlMs = 5 * 60_000,
  now = () => Date.now(),
  maxEntries = 500,
}) {
  const cache = new Map();

  return {
    async resolve(authorizationHeader) {
      const token = bearerToken(authorizationHeader);
      if (!token) {
        throw new PortalError(
          "session_missing",
          "no visitor session header",
          401,
        );
      }

      const cached = cache.get(token);
      if (cached && cached.expiresAt > now()) return cached.session;

      const me = await portal.call("/me", { bearer: token });
      const user = me?.data?.currentUser;
      const userId = user?.bitrixUserId == null ? "" : String(user.bitrixUserId);
      if (!DIGITS.test(userId)) {
        throw new PortalError(
          "session_unknown",
          "currentUser.bitrixUserId is absent or is not a portal id",
          401,
        );
      }

      const name =
        [user?.name, user?.lastName].filter((part) => typeof part === "string" && part.trim()).join(" ").trim() ||
        null;
      const session = { userId, name };

      if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
      }
      cache.set(token, { session, expiresAt: now() + ttlMs });
      return session;
    },
  };
}
