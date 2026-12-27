import { withKv } from "@/lib/kvClient";

export async function getCvOptimizedCount(): Promise<number> {
  try {
    const raw = await withKv((kv) => kv.get("cv_optimized_count"));
    if (raw === null || raw === undefined) return 0;
    const n = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(n) ? n : 0;
  } catch (err) {
    // Local dev / misconfigured prod shouldn't break the page; log safely for debugging.
    console.error("[getCvOptimizedCount] KV error", {
      nodeEnv: process.env.NODE_ENV,
      hasKvUrl: !!process.env.KV_REST_API_URL,
      hasKvToken: !!process.env.KV_REST_API_TOKEN,
      hasUpstashUrl: !!process.env.UPSTASH_REDIS_REST_URL,
      hasUpstashToken: !!process.env.UPSTASH_REDIS_REST_TOKEN,
      error: err instanceof Error ? err.message : String(err),
    });
    // Local dev often doesn't have KV env wired; be safe.
    return 0;
  }
}


