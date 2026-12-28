import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Run against simulated providers, without a Next server or a writable reports directory.
process.env.VERCEL = "1";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/lib/morning-market") {
      return { shortCircuit: true, url: new URL("../src/lib/morning-market.ts", import.meta.url).href };
    }
    if (specifier === "next/cache") {
      const mock = "export const unstable_cache = fn => fn; export function revalidateTag() {}";
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(mock) };
    }
    return nextResolve(specifier, context);
  },
});
const { createEmptyReport, refreshLatestReport } = await import("../src/lib/news-report.ts");
const down = new Set(["economicevents", "earnings"]);
globalThis.fetch = async (input) => {
  const url = new URL(input);
  const id = url.searchParams.get("id") ?? url.pathname.split("/").at(-1);
  if (down.has(id)) throw new Error("simulated timeout");
  if (id === "spark") {
    const result = url.searchParams.get("symbols").split(",").map((symbol) => ({
      symbol,
      response: [{ indicators: { quote: [{ close: [100, 105] }] } }],
    }));
    return Response.json({ spark: { result } });
  }
  if (id === "cls" || id === "wallstreetcn") {
    const host = id === "cls" ? "cls.cn" : "wallstreetcn.com";
    return Response.json({ items: [{ title: id === "cls" ? "芯片" : "黄金", url: "https://" + host }] });
  }
  return Response.json({ data: { rows: [] } });
};

const first = await refreshLatestReport();
assert.equal(first.sources.cls.length, 1);
assert.equal(first.sources.wallstreetcn.length, 1);
assert.equal(first.marketPulse.length, 10);
assert.equal(first.unavailable.macroCalendar, true);
assert.equal(first.unavailable.earningsCalendar, true);
down.clear();
down.add("cls");
const second = await refreshLatestReport();
assert.equal(second.unavailable.macroCalendar, undefined);
assert.equal(second.sourceStatus.cls.ok, false);
assert.equal(second.sources.cls.length, 1);
assert.equal(second.sourceStatus.wallstreetcn.ok, true);
assert.ok(!second.focusTags.includes("AI 硬件"));
down.add("wallstreetcn");
const noNews = await refreshLatestReport();
assert.equal(noNews.summary.bullets.length, 0);
assert.equal(noNews.marketImpact.bullets.length, 0);
assert.equal(createEmptyReport().risks.bullets.length, 0);
for (const key of ["spark", "earnings", "economicevents"]) down.add(key);
const fallback = await refreshLatestReport();
assert.equal(fallback.cacheState, "stale");
assert.equal(fallback.generatedAt, noNews.generatedAt);
assert.equal(fallback.marketPulse.length, 10);
console.log("Morning report failure and recovery checks passed");
