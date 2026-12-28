import { promises as fs } from "fs";
import path from "path";
import { revalidateTag, unstable_cache } from "next/cache";
import {
  createEmptyMorningMarketContext,
  fetchEarningsCalendar,
  fetchMacroCalendar,
  fetchMarketPulse,
  type MarketPulseItem,
  type MorningCalendarItem,
  type MorningMarketContext,
} from "@/lib/morning-market";

export type SourceId = "cls" | "wallstreetcn";

export type NewsItem = {
  id: string;
  source: SourceId;
  sourceName: string;
  rank: number;
  title: string;
  url: string;
  meta?: Record<string, unknown>;
};

export type ReportSection = {
  title: string;
  bullets: string[];
};

export type MorningReport = {
  date: string;
  generatedAt: string;
  generatedAtLabel: string;
  sources: Record<SourceId, NewsItem[]>;
  sourceStatus: Record<SourceId, { ok: boolean; count: number; message: string }>;
  marketPulse: MarketPulseItem[];
  macroCalendar: MorningCalendarItem[];
  earningsCalendar: MorningCalendarItem[];
  summary: ReportSection;
  marketImpact: ReportSection;
  risks: ReportSection;
  focusTags: string[];
  cacheState?: "fresh" | "stale";
  refreshNotice?: string;
  unavailable?: Partial<Record<keyof MorningMarketContext, boolean>>;
};

const SOURCE_NAMES: Record<SourceId, string> = {
  cls: "财联社",
  wallstreetcn: "华尔街见闻",
};

const SOURCE_HOSTS: Record<SourceId, string[]> = {
  cls: ["cls.cn"],
  wallstreetcn: ["wallstreetcn.com"],
};

const DEFAULT_SOURCES: SourceId[] = ["cls", "wallstreetcn"];
const expectedSourceCount = 10;
const reportDir = path.join(process.cwd(), "data", "reports");
const latestReportPath = path.join(reportDir, "latest.json");
const fetchTimeoutMs = 2500;
const fetchAttemptCount = 2;
const morningReportRevalidateSeconds = 20 * 60;

function isFreshReport(report: MorningReport) {
  const generatedAt = Date.parse(report.generatedAt);
  return (
    Number.isFinite(generatedAt) &&
    Date.now() - generatedAt >= 0 &&
    Date.now() - generatedAt < morningReportRevalidateSeconds * 1000
  );
}

function isVercelRuntime() {
  return process.env.VERCEL === "1";
}

async function persistLatestReport(report: MorningReport) {
  if (isVercelRuntime()) return;

  const temporaryPath = `${latestReportPath}.tmp`;
  try {
    await fs.mkdir(reportDir, { recursive: true });
    await fs.writeFile(temporaryPath, JSON.stringify(report, null, 2));
    await fs.rename(temporaryPath, latestReportPath);
  } catch (error) {
    console.warn("Morning report cache write skipped", error);
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

async function readLocalLatestReport(): Promise<MorningReport | null> {
  try {
    const file = await fs.readFile(latestReportPath, "utf8");
    const report = JSON.parse(file) as MorningReport;
    return report?.sources?.cls &&
      report?.sources?.wallstreetcn &&
      report?.sourceStatus &&
      Array.isArray(report.marketPulse) &&
      Array.isArray(report.macroCalendar) &&
      Array.isArray(report.earningsCalendar)
      ? report
      : null;
  } catch {
    return null;
  }
}

function shanghaiDateTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    hourCycle: "h23",
  }).formatToParts(date);

  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const day = `${get("year")}-${get("month")}-${get("day")}`;
  const time = `${get("hour")}:${get("minute")}`;

  return {
    date: day,
    label: `${day} ${time} 北京时间`,
  };
}

function includesAny(text: string, keywords: string[]) {
  const normalizedText = text.toLowerCase();
  return keywords.some((keyword) => normalizedText.includes(keyword.toLowerCase()));
}

function normalizeTitle(title: string) {
  return title
    .toLowerCase()
    .replace(/^财联社\d{1,2}月\d{1,2}日电[，,:：]?/, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function titleBigrams(title: string) {
  const normalized = normalizeTitle(title);
  const bigrams: string[] = [];
  for (let index = 0; index < normalized.length - 1; index += 1) {
    bigrams.push(normalized.slice(index, index + 2));
  }
  return bigrams;
}

function titlesAreSimilar(left: string, right: string) {
  const normalizedLeft = normalizeTitle(left);
  const normalizedRight = normalizeTitle(right);
  if (!normalizedLeft || !normalizedRight) return false;
  if (normalizedLeft === normalizedRight) return true;
  if (Math.min(normalizedLeft.length, normalizedRight.length) >= 12) {
    if (normalizedLeft.includes(normalizedRight) || normalizedRight.includes(normalizedLeft)) {
      return true;
    }
  }

  const leftBigrams = titleBigrams(left);
  const rightBigrams = titleBigrams(right);
  if (!leftBigrams.length || !rightBigrams.length) return false;
  const remaining = new Map<string, number>();
  rightBigrams.forEach((bigram) => remaining.set(bigram, (remaining.get(bigram) ?? 0) + 1));
  let overlap = 0;
  leftBigrams.forEach((bigram) => {
    const count = remaining.get(bigram) ?? 0;
    if (count > 0) {
      overlap += 1;
      remaining.set(bigram, count - 1);
    }
  });

  return (2 * overlap) / (leftBigrams.length + rightBigrams.length) >= 0.72;
}

function deduplicateForAnalysis(items: NewsItem[]) {
  const unique: NewsItem[] = [];
  for (const item of items) {
    if (!unique.some((existing) => titlesAreSimilar(existing.title, item.title))) {
      unique.push(item);
    }
  }
  return unique;
}

function pick(items: NewsItem[], keywords: string[], limit = 4) {
  return items.filter((item) => includesAny(item.title, keywords)).slice(0, limit);
}

function combineUnique(groups: NewsItem[][], limit = 4) {
  return deduplicateForAnalysis(groups.flat()).slice(0, limit);
}

function formatPicked(items: NewsItem[], fallback: string) {
  if (!items.length) return fallback;
  return items.map((item) => `${item.title}（${item.sourceName}#${item.rank}）`).join("；");
}

function validatedUrl(value: unknown, source: SourceId) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const allowed = SOURCE_HOSTS[source].some(
      (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
    );
    return allowed ? url.toString() : null;
  } catch {
    return null;
  }
}

async function fetchSourceOnce(source: SourceId, count: number): Promise<NewsItem[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), fetchTimeoutMs);

  try {
    const response = await fetch(`https://newsnow.busiyi.world/api/s?id=${source}`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        Accept: "application/json",
      },
      cache: "no-store",
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`${SOURCE_NAMES[source]}返回 ${response.status}`);
    }

    const data = (await response.json()) as {
      items?: Array<{
        id?: string | number;
        title?: string;
        url?: string;
        extra?: Record<string, unknown>;
      }>;
    };
    if (!Array.isArray(data.items)) {
      throw new Error(`${SOURCE_NAMES[source]}返回格式异常`);
    }

    const seenItems = new Set<string>();
    const validItems = data.items
      .map((item, sourceIndex) => {
        const title = typeof item.title === "string" ? item.title.trim().replace(/\s+/g, " ") : "";
        const url = validatedUrl(item.url, source);
        if (!title || !url) return null;
        const identity = `${normalizeTitle(title)}|${url}`;
        if (seenItems.has(identity)) return null;
        seenItems.add(identity);
        return {
          id: String(item.id ?? `${source}-${sourceIndex + 1}-${normalizeTitle(title)}`),
          source,
          sourceName: SOURCE_NAMES[source],
          title,
          url,
          meta: item.extra,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item != null)
      .slice(0, count);

    if (!validItems.length) {
      throw new Error(
        `${SOURCE_NAMES[source]}仅返回 ${validItems.length}/${count} 条有效热点`,
      );
    }

    return validItems.map((item, index) => ({ ...item, rank: index + 1 }));
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`${SOURCE_NAMES[source]}请求超过 ${fetchTimeoutMs / 1000} 秒`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchSource(source: SourceId, count = expectedSourceCount): Promise<NewsItem[]> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= fetchAttemptCount; attempt += 1) {
    try {
      return await fetchSourceOnce(source, count);
    } catch (error) {
      lastError = error;
      if (attempt < fetchAttemptCount) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`${SOURCE_NAMES[source]}抓取失败`);
}

function statusFor(items: NewsItem[]) {
  if (!items.length) return { ok: false, count: 0, message: "未获取到数据" };
  if (items.length < expectedSourceCount) {
    return {
      ok: true,
      count: items.length,
      message: `已更新，仅获取 ${items.length}/${expectedSourceCount} 条`,
    };
  }
  return { ok: true, count: items.length, message: "已更新" };
}

function buildReport(
  sources: Record<SourceId, NewsItem[]>,
  marketContext: MorningMarketContext,
  asOf = new Date(),
): MorningReport {
  const all = DEFAULT_SOURCES.flatMap((source) => sources[source]);
  const analysisItems = deduplicateForAnalysis(all);
  const { date, label } = shanghaiDateTime(asOf);

  const aiHardware = pick(analysisItems, [
    "光模块",
    "光通信",
    "数据中心",
    "服务器",
    "智算",
    "算力",
    "gpu",
    "hbm",
    "存储",
    "半导体",
    "芯片",
    "pcb",
    "英伟达",
    "美光",
    "台积电",
    "中际旭创",
    "兆易创新",
  ]);
  const aiApplications = pick(analysisItems, [
    "openai",
    "人工智能",
    "大模型",
    "智能体",
    "agent",
    "ai应用",
    "ai模型",
  ]);
  const chinaMacro = pick(analysisItems, [
    "人民币",
    "lpr",
    "mlf",
    "降准",
    "降息",
    "逆回购",
    "公开市场",
    "货币政策",
    "外汇储备",
    "社融",
    "信贷",
    "结汇",
    "售汇",
    "外资",
    "北向资金",
    "财政",
  ]);
  const globalRates = pick(analysisItems, [
    "美联储",
    "fed",
    "非农",
    "cpi",
    "pce",
    "通胀",
    "国债收益率",
    "国债拍卖",
    "利率",
    "抵押贷款",
    "按揭贷款",
    "欧洲央行",
    "日本央行",
    "美元指数",
  ]);
  const geopoliticalRisk = pick(analysisItems, [
    "伊朗",
    "以色列",
    "黎巴嫩",
    "霍尔木兹",
    "制裁",
    "袭击",
    "冲突",
    "战争",
    "核电站",
  ]);
  const hkMarket = pick(analysisItems, ["港股", "香港", "恒生", "h股", "南向资金"]);
  const resources = pick(analysisItems, [
    "黄金",
    "原油",
    "布油",
    "铜",
    "有色",
    "矿",
    "航运",
  ]);

  const technology = combineUnique([aiHardware, aiApplications]);
  const macro = combineUnique([chinaMacro, globalRates]);
  const riskAndResources = combineUnique([geopoliticalRisk, resources]);
  const focusTags = [
    aiHardware.length ? "AI 硬件" : null,
    aiApplications.length ? "AI 应用" : null,
    chinaMacro.length ? "中国资金面" : null,
    globalRates.length ? "全球利率" : null,
    hkMarket.length ? "港股" : null,
    geopoliticalRisk.length ? "地缘与避险" : null,
    resources.length ? "资源品" : null,
  ].filter(Boolean) as string[];

  const technologyImpact = aiHardware.length
    ? "AI 硬件线索集中在芯片、存储、算力、服务器或数据中心链条，可重点观察 A 股硬件龙头与美股半导体的成交确认。"
    : aiApplications.length
      ? "本次 AI 线索偏模型、应用或治理，不应直接映射为光模块、存储和 PCB 等硬件链催化。"
      : "科技成长方向缺少明确标题催化，盘前更适合观察成交额和龙头相对强弱。";
  const macroImpact =
    chinaMacro.length && globalRates.length
      ? "中国资金面与海外利率线索同时出现，需要结合人民币、国债收益率和美元走势判断 A 股、港股及成长股估值压力。"
      : chinaMacro.length
        ? "人民币、国内货币政策或外资线索对中国资产风险偏好更直接，需结合汇率和资金流确认。"
        : globalRates.length
          ? "海外利率和通胀线索主要影响美债收益率与科技股估值，不应直接解读为人民币或外资变化。"
          : "宏观利率标题不足，需结合美债收益率、美元指数和人民币走势确认。";
  const resourceImpact =
    geopoliticalRisk.length && resources.length
      ? "地缘事件与资源品线索同时出现，可能通过油价、航运、通胀预期和避险需求影响全球风险资产。"
      : geopoliticalRisk.length
        ? "地缘事件可能通过能源、航运和避险需求影响全球风险资产，需要等待价格与官方消息确认。"
        : resources.length
          ? "黄金、原油、铜等资源品线索主要反映供需和价格预期，需要结合期货价格与相关股票成交确认。"
          : "商品与避险线索不强，资源股行情更可能由行业供需和盘面资金驱动。";

  return {
    date,
    generatedAt: asOf.toISOString(),
    generatedAtLabel: label,
    sources,
    sourceStatus: {
      cls: statusFor(sources.cls),
      wallstreetcn: statusFor(sources.wallstreetcn),
    },
    marketPulse: marketContext.marketPulse,
    macroCalendar: marketContext.macroCalendar,
    earningsCalendar: marketContext.earningsCalendar,
    focusTags,
    summary: {
      title: "热点摘要",
      bullets: [
        `科技成长线索：${formatPicked(technology, "本次未捕捉到显著 AI、半导体或算力标题。")}`,
        `宏观利率线索：${formatPicked(macro, "本次未捕捉到显著中国资金面或全球利率标题。")}`,
        `地缘与商品线索：${formatPicked(riskAndResources, "本次未捕捉到显著地缘、能源或资源品标题。")}`,
        `港股市场线索：${formatPicked(hkMarket, "本次港股相关标题较少，需结合恒生指数和南向资金确认。")}`,
      ],
    },
    marketImpact: {
      title: "潜在市场影响",
      bullets: [technologyImpact, macroImpact, resourceImpact],
    },
    risks: {
      title: "需要继续关注的风险",
      bullets: [
        geopoliticalRisk.length
          ? "地缘事件的标题热度不等于事件升级，需继续核对油价、航运和官方消息。"
          : "地缘风险目前不是标题主线，但仍应保留对能源和黄金异动的监控。",
        aiHardware.length >= 3
          ? "AI 硬件线索密集时需警惕交易拥挤和高位放量分歧。"
          : "科技线索不够密集时，追高确定性下降，需等待基本面或资金确认。",
        "早报基于标题、隔夜行情和公开日历生成，仍需结合公告原文、宏观数据修订值和实时盘口确认。",
      ],
    },
  };
}

type Feed<T> = { items: T[]; checkedAt: number; cached?: boolean };

// A rejected source never replaces a successful entry. Calendar cache keys include the trading date.
async function readFeed<T>(
  key: string,
  load: () => Promise<T[]>,
  force: boolean,
): Promise<Feed<T> | null> {
  const tag = `morning-v4:${key}`;
  const fetchFeed = async () => ({ items: await load(), checkedAt: Date.now() });
  const cached = unstable_cache(fetchFeed, [tag], {
    tags: [tag],
    revalidate: morningReportRevalidateSeconds,
  });
  try {
    if (force) {
      const live = await fetchFeed();
      // Invalidate only successful feeds. A cache failure must not discard the live result.
      if (isVercelRuntime()) {
        try {
          revalidateTag(tag, "max");
        } catch {
          console.warn("Morning feed invalidation failed:", key);
        }
      }
      return live;
    }
    const saved = await cached();
    return { ...saved, cached: Date.now() - saved.checkedAt >= morningReportRevalidateSeconds * 1000 };
  } catch (error) {
    console.warn("Morning feed unavailable:", key, error instanceof Error ? error.message : "unknown");
    return null;
  }
}

let latest: MorningReport | null = null;
let refreshPromise: Promise<MorningReport> | null = null;
let lastManualRefresh = 0;

async function generateMorningReport(force: boolean): Promise<MorningReport> {
  const { date } = shanghaiDateTime();
  const [cls, wallstreetcn, pulse, macro, earnings] = await Promise.all([
    readFeed("cls", () => fetchSource("cls"), force),
    readFeed("wallstreetcn", () => fetchSource("wallstreetcn"), force),
    readFeed("market", fetchMarketPulse, force),
    readFeed(`macro:${date}`, () => fetchMacroCalendar(date), force),
    readFeed(`earnings:v2:${date}`, () => fetchEarningsCalendar(date), force),
  ]);

  const previous = latest ?? (!isVercelRuntime() ? await readLocalLatestReport() : null);
  const sameDay = previous?.date === date ? previous : null;
  if (!cls && !wallstreetcn && !pulse && !macro && !earnings) {
    if (!previous) throw new Error("早报数据源暂时均不可用");
    return { ...previous, cacheState: "stale", refreshNotice: `更新失败，保留上次早报（${previous.generatedAtLabel}）。` };
  }

  const current = { cls: cls?.cached ? [] : cls?.items ?? [], wallstreetcn: wallstreetcn?.cached ? [] : wallstreetcn?.items ?? [] };
  const context = {
    marketPulse: pulse?.items ?? sameDay?.marketPulse ?? [],
    macroCalendar: macro?.items ?? sameDay?.macroCalendar ?? [],
    earningsCalendar: earnings?.items ?? sameDay?.earningsCalendar ?? [],
  };
  const report = buildReport(current, context, new Date(Math.max(
    cls?.checkedAt ?? 0, wallstreetcn?.checkedAt ?? 0, pulse?.checkedAt ?? 0,
    macro?.checkedAt ?? 0, earnings?.checkedAt ?? 0,
  )));
  report.date = date;
  const notices: string[] = [];
  const feeds = { cls, wallstreetcn, marketPulse: pulse, macroCalendar: macro, earningsCalendar: earnings };
  const labels = { ...SOURCE_NAMES, marketPulse: "隔夜行情", macroCalendar: "宏观日历", earningsCalendar: "重点财报" };
  report.unavailable = {};
  for (const id of DEFAULT_SOURCES) {
    const feed = feeds[id];
    const fallback = feed?.cached ? feed.items : sameDay?.sources[id];
    if ((!feed || feed.cached) && fallback?.length) {
      report.sources[id] = fallback;
      report.sourceStatus[id] = { ok: false, count: report.sources[id].length, message: "历史缓存" };
    }
    if (!feed || feed.cached) {
      notices.push(`${labels[id]}${report.sources[id].length ? "为缓存" : "暂不可用"}`);
    }
  }
  for (const key of ["marketPulse", "macroCalendar", "earningsCalendar"] as const) {
    if (!feeds[key] || feeds[key].cached) {
      const unavailable = !feeds[key] && !context[key].length;
      report.unavailable[key] = unavailable;
      notices.push(`${labels[key]}${unavailable ? "暂不可用" : "为缓存"}`);
    }
  }
  if (!report.sourceStatus.cls.ok && !report.sourceStatus.wallstreetcn.ok) {
    report.focusTags = [];
    report.summary.bullets = [];
    report.marketImpact.bullets = [];
    report.risks.bullets = [];
  }
  report.cacheState = Object.values(feeds).some((feed) => feed?.cached) ? "stale" : "fresh";
  const alternate = [
    context.macroCalendar[0]?.url.startsWith("https://finance.yahoo.com/") ? "宏观日历" : "",
    context.earningsCalendar[0]?.url.startsWith("https://finance.yahoo.com/") ? "重点财报" : "",
  ].filter(Boolean);
  if (alternate.length) notices.push(`${alternate.join("、")}使用 Yahoo Finance 备用日程，覆盖范围可能不同`);
  if (notices.length) report.refreshNotice = notices.join("；");
  latest = report;
  await persistLatestReport(report);
  return report;
}

export function createEmptyReport(): MorningReport {
  const report = buildReport(
    { cls: [], wallstreetcn: [] },
    createEmptyMorningMarketContext(),
  );
  return {
    ...report,
    generatedAt: "",
    generatedAtLabel: "暂无可用缓存",
    summary: { ...report.summary, bullets: [] },
    marketImpact: { ...report.marketImpact, bullets: [] },
    risks: { ...report.risks, bullets: [] },
    unavailable: { marketPulse: true, macroCalendar: true, earningsCalendar: true },
    refreshNotice: "早报暂时不可用，请稍后重试。",
  };
}

export async function getLatestReport(): Promise<MorningReport | null> {
  const previous = latest ?? (!isVercelRuntime() ? await readLocalLatestReport() : null);
  if (previous && previous.date === shanghaiDateTime().date && isFreshReport(previous)) {
    return previous;
  }
  if (previous && !isVercelRuntime()) {
    return { ...previous, cacheState: "stale", refreshNotice: "当前显示上次早报，正在检查更新。" };
  }
  try {
    return await generateMorningReport(false);
  } catch {
    return previous ? { ...previous, cacheState: "stale", refreshNotice: "更新失败，显示上次早报。" } : null;
  }
}

export function refreshLatestReport(manual = false): Promise<MorningReport> {
  if (refreshPromise) return refreshPromise;
  if (manual && latest && Date.now() - lastManualRefresh < 15_000 && latest.date === shanghaiDateTime().date) {
    return Promise.resolve(latest);
  }
  refreshPromise = generateMorningReport(true)
    .then((report) => {
      if (manual && report.cacheState === "fresh") lastManualRefresh = Date.now();
      return report;
    })
    .finally(() => { refreshPromise = null; });
  return refreshPromise;
}
