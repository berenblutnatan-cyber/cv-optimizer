import { localDbUrl } from "@/test/local-db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { __resetKv } from "./kvClient";
import { checkRateLimit } from "./rateLimit";
import { chatRateLimit } from "./chat/rateLimit";
import { __resetMemoryLimits, limit, limitSignedOut, postgresIncr, pruneRateLimits } from "./limits";

const id = () => `t_${randomBytes(5).toString("hex")}`;
const env = process.env as Record<string, string | undefined>;
const saved = { NODE_ENV: env.NODE_ENV, KV_REST_API_URL: env.KV_REST_API_URL, KV_REST_API_TOKEN: env.KV_REST_API_TOKEN, UPSTASH_REDIS_REST_URL: env.UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN: env.UPSTASH_REDIS_REST_TOKEN };

beforeEach(() => {
  delete env.KV_REST_API_URL;
  delete env.KV_REST_API_TOKEN;
  delete env.UPSTASH_REDIS_REST_URL;
  delete env.UPSTASH_REDIS_REST_TOKEN;
  __resetMemoryLimits();
  __resetKv();
});
afterEach(() => {
  // Assigning undefined to process.env stores the string "undefined".
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
});

describe("limit (no KV, outside production)", () => {
  it("counts in memory up to the cap", async () => {
    const who = id();
    for (let i = 0; i < 3; i++) expect(await limit({ name: "mem", id: who, cap: 3, windowSec: 60 })).toEqual({ ok: true });
    expect(await limit({ name: "mem", id: who, cap: 3, windowSec: 60 })).toEqual({ ok: false, reason: "limited" });
    expect(await limit({ name: "mem", id: id(), cap: 3, windowSec: 60 })).toEqual({ ok: true });
  });
});

describe("limitSignedOut", () => {
  const req = (ip: string) => new Request("http://test/x", { headers: { "x-forwarded-for": ip } });
  it("signed-in callers pass; signed-out ones hit a per-IP cap, then a global one", async () => {
    const name = `anon_${id()}`;
    expect(await limitSignedOut(req("1.1.1.1"), true, { name, perIpHour: 1, globalDay: 1 })).toBeNull();
    expect(await limitSignedOut(req("1.1.1.1"), false, { name, perIpHour: 1, globalDay: 2 })).toBeNull();
    expect((await limitSignedOut(req("1.1.1.1"), false, { name, perIpHour: 1, globalDay: 2 }))?.status).toBe(429);
    // New IPs (or a cleared cookie) still meet the global ceiling.
    expect(await limitSignedOut(req("2.2.2.2"), false, { name, perIpHour: 1, globalDay: 2 })).toBeNull();
    const capped = await limitSignedOut(req("3.3.3.3"), false, { name, perIpHour: 1, globalDay: 2 });
    expect(capped?.status).toBe(429);
    expect(await capped!.json()).toMatchObject({ code: "SIGN_IN" });
  });
});

const run = localDbUrl() ? describe : describe.skip;

run("limit in production without a working KV (local Postgres)", () => {
  afterAll(async () => {
    const { prisma } = await import("@/lib/prisma");
    await prisma.rateLimitBucket.deleteMany({ where: { key: { startsWith: "rl2:prodtest" } } });
    await prisma.rateLimitBucket.deleteMany({ where: { key: { startsWith: "test:" } } });
    await prisma.$disconnect();
  });

  it("uses Postgres instead of failing closed, and still enforces the cap", async () => {
    env.NODE_ENV = "production";
    const who = id();
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await limit({ name: "prodtest", id: who, cap: 3, windowSec: 60 }));
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }, { ok: false, reason: "limited" }]);
    // Another caller has its own window.
    expect(await limit({ name: "prodtest", id: id(), cap: 3, windowSec: 60 })).toEqual({ ok: true });
  });

  it("counts in Postgres when KV is configured but dead", async () => {
    env.NODE_ENV = "production";
    env.KV_REST_API_URL = "http://127.0.0.1:1";
    env.KV_REST_API_TOKEN = "t";
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const who = id();
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await limit({ name: "prodtest", id: who, cap: 2, windowSec: 60 }));
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: false, reason: "limited" }]);
    spy.mockRestore();
  });

  it("restarts an expired window at 1, in the same statement", async () => {
    const { prisma } = await import("@/lib/prisma");
    const key = `test:${id()}`;
    expect(await postgresIncr(key, 60)).toBe(1);
    expect(await postgresIncr(key, 60)).toBe(2);
    await prisma.rateLimitBucket.update({ where: { key }, data: { windowStart: new Date(Date.now() - 61_000) } });
    expect(await postgresIncr(key, 60)).toBe(1);
    expect(await postgresIncr(key, 60)).toBe(2);
  });

  it("the daily prune drops only long-expired buckets", async () => {
    const { prisma } = await import("@/lib/prisma");
    const old = `test:${id()}`;
    const fresh = `test:${id()}`;
    await postgresIncr(old, 60);
    await postgresIncr(fresh, 60);
    await prisma.rateLimitBucket.update({ where: { key: old }, data: { windowStart: new Date(Date.now() - 2 * 86_400_000) } });
    expect(await pruneRateLimits()).toBeGreaterThanOrEqual(1);
    expect(await prisma.rateLimitBucket.findUnique({ where: { key: old } })).toBeNull();
    expect(await prisma.rateLimitBucket.findUnique({ where: { key: fresh } })).not.toBeNull();
  });
});

describe("limit in production when Postgres fails", () => {
  it("blocks (fail closed), never lets the request through", async () => {
    vi.resetModules();
    vi.doMock("@/lib/prisma", () => ({ prisma: { $queryRaw: () => Promise.reject(new Error("db down")) } }));
    const { limit: limitWithBrokenDb } = await import("./limits");
    env.NODE_ENV = "production";
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await limitWithBrokenDb({ name: "broken", id: id(), cap: 100, windowSec: 60 })).toEqual({ ok: false, reason: "unavailable" });
    spy.mockRestore();
    vi.doUnmock("@/lib/prisma");
  });
});

// Production once kept the env vars of a KV store that no longer existed: every
// v2 route hung ~12s and answered 503, while the legacy limiters hung and then
// let everything through.
describe("limit in production when KV is configured", () => {
  const counts = new Map<string, number>();
  const load = async () => {
    vi.resetModules();
    vi.doMock("@/lib/prisma", () => ({
      prisma: {
        $queryRaw: async (_sql: TemplateStringsArray, key: string) => {
          counts.set(key, (counts.get(key) ?? 0) + 1);
          return [{ count: counts.get(key) }];
        },
      },
    }));
    return {
      ...(await import("./limits")),
      checkRateLimit: (await import("./rateLimit")).checkRateLimit as typeof checkRateLimit,
      chatRateLimit: (await import("./chat/rateLimit")).chatRateLimit as typeof chatRateLimit,
    };
  };
  let server: Server | null = null;
  const serve = async (answer: (body: unknown) => unknown) => {
    let hits = 0;
    server = createServer((req, res) => {
      hits += 1;
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const out = answer(JSON.parse(raw));
        if (out !== undefined) res.end(JSON.stringify(out)); // undefined: never answers
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    env.KV_REST_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { hits: () => hits };
  };

  beforeEach(() => {
    counts.clear();
    env.NODE_ENV = "production";
    env.KV_REST_API_URL = "http://127.0.0.1:1"; // nothing listens there
    env.KV_REST_API_TOKEN = "t";
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock("@/lib/prisma");
    server?.closeAllConnections();
    server?.close();
    server = null;
  });

  it("a dead KV falls back to Postgres, quickly, with the cap still enforced", async () => {
    const m = await load();
    const started = Date.now();
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await m.limit({ name: "x", id: "a", cap: 2, windowSec: 60 }));
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: false, reason: "limited" }]);
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it("a KV that never answers costs one short wait, then is skipped", async () => {
    const kv = await serve(() => undefined);
    const m = await load();
    const started = Date.now();
    for (let i = 0; i < 5; i++) expect(await m.limit({ name: "x", id: "a", cap: 9, windowSec: 60 })).toEqual({ ok: true });
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(kv.hits()).toBe(1);
  });

  it("the legacy limiters enforce their caps on a dead KV too", async () => {
    const m = await load();
    const legacy = () => m.checkRateLimit({ name: "x", id: "a", limit: 1, windowSeconds: 60 });
    expect(await legacy()).toEqual({ ok: true });
    expect(await legacy()).toEqual({ ok: false });

    const req = new Request("http://test/x", { headers: { "x-forwarded-for": "9.9.9.9" } }) as Parameters<typeof chatRateLimit>[0];
    for (let i = 0; i < 15; i++) expect(await m.chatRateLimit(req, null, "parse")).toEqual({ ok: true });
    expect((await m.chatRateLimit(req, null, "parse")).ok).toBe(false);
  });

  it("a healthy KV does the counting, with an expiry set in the same transaction", async () => {
    let used = 0;
    const bodies: unknown[] = [];
    await serve((body) => {
      bodies.push(body);
      used += 1;
      return [{ result: used === 1 ? "OK" : null }, { result: used }];
    });
    const m = await load();
    expect(await m.limit({ name: "x", id: "a", cap: 1, windowSec: 60 })).toEqual({ ok: true });
    expect(await m.limit({ name: "x", id: "a", cap: 1, windowSec: 60 })).toEqual({ ok: false, reason: "limited" });
    expect(bodies[0]).toEqual([["set", "rl2:x:a", 0, "nx", "ex", 60], ["incr", "rl2:x:a"]]);
    expect(counts.size).toBe(0);
  });
});
