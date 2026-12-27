// Hourly caps for the legacy routes, counted by lib/limits (KV, then Postgres).
// Fail-open: if no store answers at all the request proceeds.
import { limit } from "@/lib/limits";

export { clientIp } from "@/lib/limits";

export async function checkRateLimit(opts: {
  name: string; // route short-name, namespaces the key
  id: string; // userId or client IP
  limit: number;
  windowSeconds: number;
}): Promise<{ ok: boolean }> {
  const rl = await limit({ name: opts.name, id: opts.id, cap: opts.limit, windowSec: opts.windowSeconds });
  return { ok: rl.ok || rl.reason === "unavailable" };
}
