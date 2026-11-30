/**
 * Alerts: every minute the health checks are read, and the notifier (Telegram, when set) hears when a
 * check turns critical or newly warns, again every 30 minutes while it stays critical, and when it is
 * back to ok. The admin console shows the same checks and alerts on its own while it is open.
 */
import type { Deps } from "../context.ts";
import { computeHealth } from "./health.ts";

const REPEAT_CRITICAL = 1800n;

type Open = Record<string, { status: "warn" | "critical"; since: string; sentAt: string }>;

export async function sendAlerts(deps: Deps): Promise<void> {
  const now = deps.clock.now();
  const health = await computeHealth(deps);
  const row = (await deps.db.query<{ value: Open }>("SELECT value FROM monitor_state WHERE key = 'alerts'")).rows[0];
  const before: Open = row?.value ?? {};
  const after: Open = {};
  const lines: string[] = [];
  for (const c of health.checks) {
    if (c.status === "ok") continue;
    const key = `${c.group ?? ""}/${c.name}`;
    const was = before[key];
    const escalated = !was || (was.status === "warn" && c.status === "critical");
    const repeat = c.status === "critical" && was !== undefined && now - BigInt(was.sentAt) >= REPEAT_CRITICAL;
    after[key] = { status: c.status, since: was?.since ?? now.toString(), sentAt: escalated || repeat ? now.toString() : was!.sentAt };
    if (escalated || repeat) lines.push(`${c.status === "critical" ? "CRITICAL" : "Warning"} · ${c.group ?? ""} · ${c.name}: ${c.detail}`);
  }
  for (const key of Object.keys(before)) if (!after[key]) lines.push(`Resolved · ${key.replace("/", " · ")}`);
  await deps.db.query(
    "INSERT INTO monitor_state (key, value, updated_at) VALUES ('alerts', $1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
    [JSON.stringify(after), now],
  );
  if (lines.length === 0) return;
  const critical = Object.values(after).filter((a) => a.status === "critical").length;
  await deps.notifier.notify(critical ? `LONGYU: ${critical} critical` : "LONGYU monitor", lines.join("\n"));
}
