// Обезличенный отчёт о ключе приложения: только type, scopes, accessMode, portal.
// Ключ, сессионный токен и заголовки в вывод не попадают.
const base = String(process.env.BITRIX_API_BASE_URL || "").replace(/\/+$/, "");
const key = process.env.BITRIX_API_KEY || "";

if (!base || !key) {
  console.error("BITRIX_API_BASE_URL и BITRIX_API_KEY должны быть заданы в окружении.");
  process.exit(1);
}

const response = await fetch(`${base}/me`, {
  headers: { "X-Api-Key": key, Accept: "application/json" },
});
const body = await response.json().catch(() => null);
if (!response.ok) {
  console.error(`GET /me -> ${response.status}`);
  process.exit(1);
}

const data = body?.data ?? body ?? {};
console.log(
  JSON.stringify(
    {
      type: data.type ?? null,
      scopes: data.scopes ?? null,
      accessMode: data.accessMode ?? null,
      portal: data.portal ?? null,
    },
    null,
    2,
  ),
);
