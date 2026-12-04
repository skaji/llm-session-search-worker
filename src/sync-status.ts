import { HTTPError, type SyncStatus } from "./types";

export async function syncStatuses(db: D1Database): Promise<SyncStatus[]> {
  return (
    await db
      .prepare(
        `SELECT devices.device, status.expires_at, status.reported_at_ms
    FROM (SELECT device FROM sessions UNION SELECT device FROM sync_status) devices
    LEFT JOIN sync_status status ON status.device = devices.device
    ORDER BY devices.device`,
      )
      .all<SyncStatus>()
  ).results;
}

export async function reportSyncStatus(db: D1Database, request: Request) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json"))
    throw new HTTPError(415, "Use application/json");
  const text = await request.text();
  if (text.length > 1024) throw new HTTPError(413, "Body too large");
  let value: { device?: unknown; expires_at?: unknown };
  try {
    value = JSON.parse(text);
  } catch {
    throw new HTTPError(400, "Invalid JSON");
  }
  if (
    !value ||
    typeof value.device !== "string" ||
    !/^[a-zA-Z0-9_.-]{1,128}$/.test(value.device) ||
    !(
      value.expires_at === null ||
      (typeof value.expires_at === "number" &&
        Number.isSafeInteger(value.expires_at) &&
        value.expires_at > 0 &&
        value.expires_at <= 8640000000000)
    )
  )
    throw new HTTPError(400, "Invalid sync status");
  await db
    .prepare(
      `INSERT INTO sync_status(device,expires_at,reported_at_ms) VALUES(?,?,?)
    ON CONFLICT(device) DO UPDATE SET expires_at=excluded.expires_at,reported_at_ms=excluded.reported_at_ms`,
    )
    .bind(value.device, value.expires_at, Date.now())
    .run();
  return { ok: true };
}
