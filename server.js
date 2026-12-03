import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPortal } from "./lib/portal.js";
import { createSessionResolver } from "./lib/session.js";
import { createRequestHandler } from "./lib/app.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// `.env` is looked up upwards from this file, never from the working directory: the app
// may be started from another folder, and a cwd-relative lookup silently loses the key.
// On the deployed server there is no .env — the values arrive in the process environment.
function loadEnvUpwards(startDir, maxLevels = 4) {
  const known = new Set(Object.keys(process.env));
  let dir = path.resolve(startDir);
  for (let level = 0; level <= maxLevels; level += 1) {
    const file = path.join(dir, ".env");
    if (existsSync(file)) {
      try {
        for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
          const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
          if (!match || known.has(match[1])) continue;
          process.env[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
        }
      } catch {
        // Unreadable file: treat as absent.
      }
      return file;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const KEY_FROM_ENVIRONMENT =
  typeof process.env.BITRIX_API_KEY === "string" && process.env.BITRIX_API_KEY !== "";
const ENV_FILE = loadEnvUpwards(__dirname);

const PORT = Number(process.env.PORT) || 3000;
const KEY = process.env.BITRIX_API_KEY || "";
const BASE_URL = process.env.BITRIX_API_BASE_URL || "";
const PORTAL_DOMAIN = process.env.BITRIX_PORTAL_DOMAIN || "";
const PORTAL_TIMEOUT_MS = Number(process.env.PORTAL_TIMEOUT_MS) || 180_000;
const APP_VERSION = "2.0.0";

// Behind the published gateway the platform signs every visitor and strips client
// X-Vibe-*, so a numeric X-Vibe-User-Id arriving with the gateway's own markers is the
// employee. Locally no such tunnel exists and a caller can type any header, so the switch
// is on only when the deployment environment says so — never guessed from the request.
const TRUST_GATEWAY_IDENTITY = process.env.TRUST_GATEWAY_IDENTITY === "1";

console.log(
  KEY
    ? `portal key loaded from ${KEY_FROM_ENVIRONMENT ? "the environment" : ENV_FILE}`
    : `NO portal key: ${ENV_FILE ? `${ENV_FILE} has no BITRIX_API_KEY` : "no .env found and none in the environment"}` +
      " — /api/* will report the missing key until it appears",
);

const portal = createPortal({
  baseUrl: BASE_URL,
  key: KEY,
  timeoutMs: PORTAL_TIMEOUT_MS,
});
const session = createSessionResolver({ portal, trustedProxy: TRUST_GATEWAY_IDENTITY });

// The first line of any "who did the app answer to" report: which gate this process runs.
console.log(
  TRUST_GATEWAY_IDENTITY
    ? "identity: visitor bearer confirmed by /me, or the gateway-signed id of a proxied request"
    : "identity: visitor bearer confirmed by /me only (an injected id is a display hint)",
);

const handler = createRequestHandler({
  portal,
  session,
  config: {
    appVersion: APP_VERSION,
    portalDomain: PORTAL_DOMAIN,
    keyPresent: Boolean(KEY),
    keySource: KEY ? (KEY_FROM_ENVIRONMENT ? "environment" : ENV_FILE) : null,
    baseUrlPresent: Boolean(BASE_URL),
    portalTimeoutMs: PORTAL_TIMEOUT_MS,
    publicDir: path.join(__dirname, "public"),
  },
});

const server = http.createServer(handler);

const isEntryPoint =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntryPoint) {
  server.listen(PORT, () => console.log(`listening on ${PORT}`));
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}

export { server };
