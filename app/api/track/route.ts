import { NextResponse } from "next/server";
import { withKv } from "@/lib/kvClient";

export const runtime = "nodejs";

export async function POST() {
  try {
    let count: number;

    if (process.env.NODE_ENV === "production") {
      // Atomic increment in production only
      count = await withKv((kv) => kv.incr("cv_optimized_count"));
    } else {
      const raw = await withKv((kv) => kv.get("cv_optimized_count"));
      count = raw == null ? 0 : typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(count)) count = 0;
    }

    return NextResponse.json({ count });
  } catch (err) {
    // If KV isn't configured, don't break UX. Log safely for Vercel logs.
    console.error("[track] KV error", {
      nodeEnv: process.env.NODE_ENV,
      hasKvUrl: !!process.env.KV_REST_API_URL,
      hasKvToken: !!process.env.KV_REST_API_TOKEN,
      hasUpstashUrl: !!process.env.UPSTASH_REDIS_REST_URL,
      hasUpstashToken: !!process.env.UPSTASH_REDIS_REST_TOKEN,
      error: err instanceof Error ? err.message : String(err),
    });
    return NextResponse.json({ count: 0 });
  }
}


