// Rate limits. Every limiter in the app counts through `limit`.
//
// Fixed-window counter. Vercel KV / Upstash when it is configured and answers;
// otherwise Postgres (one atomic upsert per request), which production always
// has. In production, if neither store answers, `limit` blocks (and logs
// loudly) instead of turning the AI routes into a free Claude proxy. Outside
// production, an in-process counter stands in for Postgres.

import { kvUsable, withKv } from "@/lib/kvClient";

type Result = { ok: true } | { ok: false; reason: "limited" | "unavailable" };

const memory = new Map<string, { count: number; resetAt: number }>();

export async function limit(opts: { name: string; id: string; cap: number; windowSec: number }): Promise<Result> {
  const key = `rl2:${opts.name}:${opts.id}`;
  const verdict = (used: number): Result => (used > opts.cap ? { ok: false, reason: "limited" } : { ok: true });

  if (kvUsable()) {
    try {
      return verdict(await kvIncr(key, opts.windowSec));
    } catch (err) {
      console.error(`[limits] KV failed on ${opts.name}, falling back:`, err);
    }
  }

  if (process.env.NODE_ENV !== "production") return verdict(memoryIncr(key, opts.windowSec));

  try {
    return verdict(await postgresIncr(key, opts.windowSec));
  } catch (err) {
    console.error(`[limits] Postgres counter failed on ${opts.name}, blocking (fail closed):`, err);
    return { ok: false, reason: "unavailable" };
  }
}

/**
 * Count one request in KV. One transaction: the window's expiry is set with the
 * key, so a counter can never be left without one (and block its caller forever).
 */
async function kvIncr(key: string, windowSec: number): Promise<number> {
  const [, used] = await withKv((kv) => kv.multi().set(key, 0, { ex: windowSec, nx: true }).incr(key).exec<[unknown, number]>());
  return used;
}

function memoryIncr(key: string, windowSec: number): number {
  const now = Date.now();
  const slot = memory.get(key);
  if (!slot || slot.resetAt <= now) {
    memory.set(key, { count: 1, resetAt: now + windowSec * 1000 });
    return 1;
  }
  slot.count += 1;
  return slot.count;
}

/**
 * Count one request in Postgres and return the count in the current window.
 * Atomic: the row is locked by the upsert, so two requests can't both see
 * "cap - 1". An expired window restarts at 1 in the same statement.
 */
export async function postgresIncr(key: string, windowSec: number): Promise<number> {
  const { prisma } = await import("@/lib/prisma");
  const rows = await prisma.$queryRaw<{ count: number }[]>`
    INSERT INTO "RateLimitBucket" ("key", "windowStart", "count") VALUES (${key}, NOW(), 1)
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE WHEN "RateLimitBucket"."windowStart" <= NOW() - make_interval(secs => ${windowSec}::double precision) THEN 1 ELSE "RateLimitBucket"."count" + 1 END,
      "windowStart" = CASE WHEN "RateLimitBucket"."windowStart" <= NOW() - make_interval(secs => ${windowSec}::double precision) THEN NOW() ELSE "RateLimitBucket"."windowStart" END
    RETURNING "count"`;
  return Number(rows[0]?.count ?? Number.POSITIVE_INFINITY);
}

/** Drop buckets whose window ended over a day ago (daily cron). */
export async function pruneRateLimits(): Promise<number> {
  const { prisma } = await import("@/lib/prisma");
  return prisma.$executeRaw`DELETE FROM "RateLimitBucket" WHERE "windowStart" < NOW() - INTERVAL '1 day'`;
}

/** Test-only: clear the in-process counters. */
export function __resetMemoryLimits() {
  memory.clear();
}

export function limitResponse(r: Exclude<Result, { ok: true }>): Response {
  return Response.json(
    {
      error: r.reason === "limited" ? "Too many requests. Try again in a few minutes." : "Temporarily unavailable.",
      code: r.reason === "limited" ? "RATE_LIMITED" : "UNAVAILABLE",
    },
    { status: r.reason === "limited" ? 429 : 503 },
  );
}

/**
 * Extra limits for signed-out AI use. A draft cookie is free to reset, so the
 * per-draft limit alone doesn't bound spend: this adds one per IP and one
 * global daily ceiling across all signed-out callers. Signed-in calls pass.
 * Returns the Response to send when a limit is hit, or null.
 */
export async function limitSignedOut(request: Request, signedIn: boolean, opts: { name: string; perIpHour: number; globalDay: number }): Promise<Response | null> {
  if (signedIn) return null;
  const ip = await limit({ name: `${opts.name}-anon-ip`, id: clientIp(request), cap: opts.perIpHour, windowSec: 3600 });
  if (!ip.ok) return limitResponse(ip);
  const global = await limit({ name: `${opts.name}-anon-all`, id: "global", cap: opts.globalDay, windowSec: 86_400 });
  if (!global.ok) {
    return global.reason === "limited"
      ? Response.json({ error: "Sign in to keep going.", code: "SIGN_IN" }, { status: 429 })
      : limitResponse(global);
  }
  return null;
}

export function clientIp(request: Request): string {
  return ipFromHeaders(request.headers);
}

/** The caller's IP from proxy headers (server components pass `await headers()`). */
export function ipFromHeaders(h: Pick<Headers, "get">): string {
  const first = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first || h.get("x-real-ip")?.trim() || "unknown";
}
