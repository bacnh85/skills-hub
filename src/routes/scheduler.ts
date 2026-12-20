import { db } from "../db.ts";
import { syncSource } from "../ingest/import.ts";

// In-process scheduler: refresh sources with auto_refresh_hours set. No cron dep.
let started = false;
let running = false;
export function startSourceScheduler() {
  if (started) return;
  started = true;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const due = db
        .prepare(
          `SELECT * FROM sources WHERE enabled = 1 AND auto_refresh_hours IS NOT NULL
           AND (last_run_at IS NULL OR last_run_at < datetime('now', '-' || auto_refresh_hours || ' hours'))`,
        )
        .all() as any[];
      for (const s of due) {
        try {
          await syncSource(s.id, null);
        } catch {
          // syncSource already records error status on the source row
        }
      }
    } catch {
      // never crash the process
    } finally {
      running = false;
    }
  }, 60_000);
  timer.unref?.();
}
