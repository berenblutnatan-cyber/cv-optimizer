// The only place that talks to Vercel KV / Upstash.
//
// KV is optional and can disappear while its env vars stay behind. The stock
// client then retries with backoff for ~12 seconds on every call, so here a
// call gets one attempt and a short deadline, and after a failure KV is skipped
// for a while. Callers must have an answer for "KV is not there".

import { createClient, type VercelKV } from "@vercel/kv";

const TIMEOUT_MS = 1_000;
const SKIP_AFTER_FAILURE_MS = 60_000;

let client: { url: string; token: string; kv: VercelKV } | null = null;
let skipUntil = 0;

function credentials(): { url: string; token: string } | null {
  // Vercel KV names, or the ones the Upstash marketplace integration sets.
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : null;
}

/** Configured, and not in the cool-down that follows a failure. */
export function kvUsable(): boolean {
  return credentials() !== null && Date.now() >= skipUntil;
}

/** Run one KV operation. Rejects quickly when KV is missing, down or slow. */
export async function withKv<T>(run: (kv: VercelKV) => Promise<T>): Promise<T> {
  const creds = credentials();
  if (!creds) throw new Error("KV is not configured");
  if (Date.now() < skipUntil) throw new Error("KV skipped after a recent failure");

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (client?.url !== creds.url || client.token !== creds.token) {
      client = { ...creds, kv: createClient({ ...creds, retry: { retries: 0, backoff: () => 0 } }) };
    }
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`KV did not answer in ${TIMEOUT_MS}ms`)), TIMEOUT_MS);
    });
    return await Promise.race([run(client.kv), deadline]);
  } catch (err) {
    skipUntil = Date.now() + SKIP_AFTER_FAILURE_MS;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Test-only: forget the client and the cool-down. */
export function __resetKv() {
  client = null;
  skipUntil = 0;
}
