// One place where a portal refusal becomes a kind, an HTTP status and a sentence.
// Branching on error.code (not on the HTTP status) is the whole point: one 403 covers
// a missing right, a read-only key, a Bitrix24 permission refusal and a tariff wall.

export class PortalError extends Error {
  constructor(kind, message, status = null, extra = {}) {
    super(message);
    this.name = "PortalError";
    this.kind = kind;
    this.status = status;
    this.code = extra.code ?? null;
    this.scope = extra.scope ?? null;
    this.userMessage = extra.userMessage ?? null;
    this.switchUrl = extra.switchUrl ?? null;
  }
}

const KIND_BY_CODE = new Map([
  ["MISSING_API_KEY", "no_key"],
  ["TOKEN_MISSING", "no_portal_access"],
  ["SCOPE_DENIED", "scope_denied"],
  ["WRITE_BLOCKED_READONLY_KEY", "read_only_key"],
  ["BITRIX_ACCESS_DENIED", "access_denied"],
  ["B24_TARIFF_RESTRICTION", "tariff"],
]);

function missingScope(message, details) {
  if (typeof details?.requiredScope === "string") return details.requiredScope;
  const text = String(message ?? "");
  const match =
    /(?:'|")([\w:-]+(?:\.[\w:-]+)*)(?:'|")/.exec(text) ||
    /\b(vibe:[\w-]+(?:\.[\w-]+)*)/.exec(text) ||
    /scope:\s*([\w:-]+(?:\.[\w:-]+)*)/i.exec(text);
  return match ? match[1] : null;
}

function cabinetLink(switchUrl, baseUrl) {
  if (typeof switchUrl !== "string" || !switchUrl) return null;
  try {
    const origin = new URL(baseUrl).origin;
    const url = new URL(switchUrl, origin);
    return url.origin === origin ? url.href : null;
  } catch {
    return null;
  }
}

export function toPortalError(status, data, baseUrl = "") {
  const nested = data?.error && typeof data.error === "object" ? data.error : {};
  const code = nested.code ?? data?.code ?? null;
  const message =
    nested.message ??
    (typeof data?.error === "string" ? data.error : null) ??
    `portal_error_${status}`;
  const details = nested.details ?? data?.details ?? {};
  const userMessage =
    [nested.userMessage, data?.userMessage].find(
      (value) => typeof value === "string" && value.trim(),
    ) ?? null;

  const kind =
    status === 429
      ? "rate_limited"
      : KIND_BY_CODE.get(code) ??
        (status === 401 ? "denied" : status === 403 ? "forbidden" : "portal_error");

  return new PortalError(kind, message, status, {
    code,
    userMessage,
    scope: kind === "scope_denied" ? missingScope(message, details) : null,
    switchUrl: kind === "read_only_key" ? cabinetLink(details.switchUrl, baseUrl) : null,
  });
}

export const HTTP_BY_KIND = {
  no_key: 503,
  timeout: 504,
  unreachable: 504,
  rate_limited: 429,
  portal_error: 502,
  denied: 403,
  no_portal_access: 403,
  scope_denied: 403,
  read_only_key: 403,
  access_denied: 403,
  tariff: 403,
  forbidden: 403,
  session_missing: 401,
  session_unknown: 401,
  bearer_required: 401,
  bad_request: 400,
  not_found: 404,
};

// Only these kinds may speak about the app's key, and never as "reconnect Bitrix24":
// reconnecting changes the desktop app's own sign-in, not the app key in BITRIX_API_KEY.
const TEXT_BY_KIND = {
  no_key: "Приложение запущено без ключа приложения — данные портала недоступны.",
  timeout: "Портал отвечает дольше обычного. Он под нагрузкой — попробуйте через несколько минут.",
  unreachable: "Не удалось связаться с порталом. Похоже на временный сбой сети.",
  rate_limited: "Слишком много запросов к порталу. Подождите несколько секунд и повторите.",
  denied: "Ключ приложения больше не действует: он отозван, истёк или недействителен.",
  no_portal_access:
    "У ключа приложения нет действующего подключения к порталу Битрикс24. Причина видна на странице ключа в кабинете VibeCode.",
  scope_denied: "Ключу приложения не хватает права на эти данные.",
  read_only_key: "Ключ приложения открыт только на чтение. Переключите его в кабинете VibeCode.",
  access_denied: "Битрикс24 отказал в доступе: у сотрудника нет прав на эти данные.",
  tariff: "Тариф портала Битрикс24 не включает эту возможность.",
  forbidden: "Платформа VibeCode отказала в доступе к данным портала.",
  portal_error: "Портал вернул ошибку при запросе данных.",
  // No invented way out (there is no menu button to point at): the page says what did not
  // happen and gives the one action that is always real — reload, then reopen by the link.
  session_missing:
    "Не удалось определить сотрудника: платформа не подтвердила вашу сессию. Обновите страницу; если повторяется, откройте приложение по ссылке из Битрикс24.",
  session_unknown:
    "Портал не назвал сотрудника для этой сессии. Обновите страницу; если повторяется, откройте приложение по ссылке из Битрикс24.",
  bearer_required:
    "Сотрудник не подтверждён, поэтому данные портала не запрашиваются. Обновите страницу и повторите.",
  bad_request: "Запрос содержит недопустимые параметры.",
  not_found: "Запрошенный ресурс не найден.",
};

export function failureText(error) {
  if (error?.userMessage) return error.userMessage;
  if (error?.kind === "scope_denied" && error.scope) {
    return `Ключу приложения не хватает права «${error.scope}».`;
  }
  if (error?.kind === "read_only_key" && error.switchUrl) {
    return `${TEXT_BY_KIND.read_only_key} Страница ключа: ${error.switchUrl}`;
  }
  return TEXT_BY_KIND[error?.kind] || TEXT_BY_KIND.portal_error;
}

export function statusFor(error) {
  return error?.status ?? HTTP_BY_KIND[error?.kind] ?? 500;
}
