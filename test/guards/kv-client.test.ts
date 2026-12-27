import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// The stock @vercel/kv client hangs ~12s per call when the store is gone.
// lib/kvClient bounds that; anything else importing the package skips the bound.

const ALLOWED = join("lib", "kvClient.ts");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === "node_modules" || f.startsWith(".")) return [];
    if (statSync(p).isDirectory()) return files(p);
    return /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : [];
  });
}

describe("KV access", () => {
  it("goes only through lib/kvClient", () => {
    const offenders = ["app", "lib", "components", "hooks", "stores"]
      .flatMap(files)
      .filter((f) => f !== ALLOWED && /["'](@vercel\/kv|@upstash\/redis)["']/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
