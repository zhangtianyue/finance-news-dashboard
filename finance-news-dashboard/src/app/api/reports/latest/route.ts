import { NextRequest, NextResponse } from "next/server";
import {
  createEmptyReport,
  getLatestReport,
  refreshLatestReport,
} from "@/lib/news-report";

export async function GET(request: NextRequest) {
  const refreshRequested = request.nextUrl.searchParams.get("refresh") === "1";
  const report = refreshRequested
    ? await refreshLatestReport(true).catch(() => null)
    : await getLatestReport();
  return NextResponse.json(report ?? createEmptyReport(), {
    status: report ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
}
