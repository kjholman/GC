import { Paged } from "@/components/Pager";
import Link from "next/link";
import { db } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { requireRole } from "@/lib/auth/session";
import { Card, PageHeader, SectionTitle, cx } from "@/components/ui";
import { formatUsd } from "@/lib/ai/usage";
import type { SourceQuality } from "@/lib/ai/sources";
import { Pagination } from "@/components/Pagination";
import { fmtDate } from "@/components/ui";

const PAGE_SIZE = 25;
type Txn = { key: string; at: Date; ended: Date; analysisId: string | null; purpose: string; requests: number; tokens: number; usd: number; dealId: string | null; slug: string | null; name: string | null; version: number | null; status: string | null; trigger: string | null };
const STATUS_LABEL: Record<string, string> = { AWAITING_CONFIRMATION: "Not started", COMPLETE: "Finished", FAILED: "Didn't finish", STOPPED: "Stopped", PAUSED: "Paused: out of credit", RUNNING: "Running", QUEUED: "Queued" };
const TRIGGER_LABEL: Record<string, string> = { INITIAL_SCREEN: "First screening", FOLLOW_UP: "New information", RERUN: "Re-run" };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthLabel = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

/** AI spend: total, by deal, by purpose, by day and by model, for a chosen month or all time. */
export default async function CostsPage({ searchParams }: PageProps<"/administration/costs">) {
  await requireRole("ADMIN");
  const sp = await searchParams;
  const months = await db.$queryRaw<{ ym: string; usd: number }[]>`
    SELECT to_char(date_trunc('month', "createdAt"), 'YYYY-MM') AS ym, SUM("usd")::float AS usd
    FROM "AiUsage" GROUP BY 1 ORDER BY 1 DESC`;
  const month = typeof sp.month === "string" && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : sp.month === "all" ? "all" : (months[0]?.ym ?? "all");
  const from = month === "all" ? new Date(0) : new Date(`${month}-01T00:00:00Z`);
  const to = month === "all" ? new Date("2999-01-01") : new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));

  const page = Math.max(1, Number(sp.page) || 1);
  const [txnCount, txns] = await Promise.all([
    db.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM (
        SELECT 1 FROM "AiUsage" WHERE "createdAt" >= ${from} AND "createdAt" < ${to}
        GROUP BY COALESCE("analysisId", "purpose" || to_char("createdAt", 'YYYY-MM-DD'))) t`,
    db.$queryRaw<Txn[]>`
      SELECT COALESCE(u."analysisId", u."purpose" || to_char(u."createdAt", 'YYYY-MM-DD')) AS key,
             MIN(u."createdAt") AS at, MAX(u."createdAt") AS ended, u."analysisId",
             MIN(u."purpose") AS purpose, COUNT(*)::int AS requests,
             SUM(u."inputTokens" + u."outputTokens")::int AS tokens, SUM(u."usd")::float AS usd,
             d."id" AS "dealId", d."slug", d."companyName" AS name, a."version", a."status"::text AS status, a."trigger"::text AS trigger
      FROM "AiUsage" u
      LEFT JOIN "Analysis" a ON a."id" = u."analysisId"
      LEFT JOIN "Deal" d ON d."id" = a."dealId"
      WHERE u."createdAt" >= ${from} AND u."createdAt" < ${to}
      GROUP BY 1, u."analysisId", d."id", d."slug", d."companyName", a."version", a."status", a."trigger"
      ORDER BY at DESC
      LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
  ]);
  const [total, byPurpose, byModel, byDay, byDeal, byStep] = await Promise.all([
    db.aiUsage.aggregate({ where: { createdAt: { gte: from, lt: to } }, _sum: { usd: true, inputTokens: true, outputTokens: true }, _count: true }),
    db.aiUsage.groupBy({ by: ["purpose"], where: { createdAt: { gte: from, lt: to } }, _sum: { usd: true }, orderBy: { _sum: { usd: "desc" } } }),
    db.aiUsage.groupBy({ by: ["model"], where: { createdAt: { gte: from, lt: to } }, _sum: { usd: true }, orderBy: { _sum: { usd: "desc" } } }),
    db.$queryRaw<{ day: string; usd: number }[]>`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, SUM("usd")::float AS usd
      FROM "AiUsage" WHERE "createdAt" >= ${from} AND "createdAt" < ${to} GROUP BY 1 ORDER BY 1 DESC LIMIT 62`,
    db.$queryRaw<{ id: string; slug: string | null; name: string; usd: number; runs: number }[]>`
      SELECT d."id", d."slug", d."companyName" AS name, SUM(u."usd")::float AS usd, COUNT(DISTINCT u."analysisId")::int AS runs
      FROM "AiUsage" u JOIN "Analysis" a ON a."id" = u."analysisId" JOIN "Deal" d ON d."id" = a."dealId"
      WHERE u."createdAt" >= ${from} AND u."createdAt" < ${to}
      GROUP BY d."id", d."slug", d."companyName" ORDER BY usd DESC LIMIT 100`,
    // Where the tokens go: every kind of AI step, with how much of its input came from the cache.
    db.$queryRaw<{ step: string; calls: number; input: number; cached: number; output: number; usd: number }[]>`
      SELECT "step", COUNT(*)::int AS calls, SUM("inputTokens")::float AS input, SUM("cacheReadTokens")::float AS cached,
             SUM("outputTokens")::float AS output, SUM("usd")::float AS usd
      FROM "AiUsage" WHERE "createdAt" >= ${from} AND "createdAt" < ${to}
      GROUP BY "step" ORDER BY usd DESC`,
  ]);
  const contribution = await researchContribution(from, to);
  const sum = total._sum.usd ?? 0;
  const maxDay = Math.max(0.01, ...byDay.map((d) => d.usd));
  const maxDeal = Math.max(0.01, ...byDeal.map((d) => d.usd));

  return (
    <>
      <PageHeader eyebrow="Administration" title="AI spend" subtitle="Everything GAIA has spent on Anthropic, measured from every request including web searches." />
      <div className="mb-6 flex flex-wrap items-center gap-2 text-[13px]">
        <Link href="/administration" className="mr-2 text-navy-700 hover:underline">← Administration</Link>
        {[{ ym: "all", usd: 0 }, ...months].map((m) => (
          <Link
            key={m.ym}
            href={`/administration/costs?month=${m.ym}`}
            className={cx("rounded-lg px-3 py-1.5", month === m.ym ? "bg-navy-900 text-white" : "text-ink-soft hover:bg-paper")}
          >
            {m.ym === "all" ? "All time" : monthLabel(m.ym)}
          </Link>
        ))}
      </div>

      <div className="mb-8 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-line bg-line md:grid-cols-4">
        {[
          ["Total spend", formatUsd(sum)],
          ["Deals analysed", String(byDeal.length)],
          ["Average per deal", byDeal.length ? formatUsd(byDeal.reduce((n, d) => n + d.usd, 0) / byDeal.length) : "n/a"],
          ["AI requests", total._count.toLocaleString("en-CA")],
        ].map(([k, v]) => (
          <div key={k} className="bg-paper px-5 py-4">
            <div className="eyebrow">{k}</div>
            <div className="mt-1.5 font-display text-[26px] font-semibold tabular text-navy-900">{v}</div>
          </div>
        ))}
      </div>

      <Card pad={false} className="mb-8">
        <div className="px-6 pt-6">
          <SectionTitle eyebrow={month === "all" ? "All time" : monthLabel(month)} title="Transactions" />
          <p className="-mt-2 mb-4 text-[12.5px] text-muted">Each analysis run is one line. Background work (logo lookups, file summaries, feedback, credit checks) is grouped by day.</p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-[13px]">
            <thead>
              <tr className="border-y border-line text-[11px] uppercase tracking-[0.12em] text-muted">
                <th className="py-3 pr-4 pl-6 font-semibold">Date</th>
                <th className="px-4 py-3 font-semibold">Deal</th>
                <th className="px-4 py-3 font-semibold">What</th>
                <th className="px-4 py-3 font-semibold">Result</th>
                <th className="px-4 py-3 text-right font-semibold">Requests</th>
                <th className="px-4 py-3 text-right font-semibold">Tokens</th>
                <th className="py-3 pr-6 pl-4 text-right font-semibold">Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {txns.map((t) => (
                <tr key={t.key}>
                  <td className="py-3 pr-4 pl-6 whitespace-nowrap text-ink-soft">{t.analysisId ? fmtDate(t.at, true) : fmtDate(t.at)}</td>
                  <td className="px-4 py-3">
                    {t.dealId ? <Link href={`/deals/${t.slug ?? t.dealId}`} className="font-medium text-navy-900 hover:underline">{t.name}</Link> : <span className="text-muted">n/a</span>}
                  </td>
                  <td className="px-4 py-3 text-ink-soft">
                    {t.analysisId ? `Analysis ${t.version ?? ""}${t.trigger ? `: ${TRIGGER_LABEL[t.trigger] ?? t.trigger}` : ""}` : <span className="first-letter:uppercase">{t.purpose}</span>}
                    {t.analysisId && <span className="block text-[11.5px] text-muted">{Math.max(1, Math.round((new Date(t.ended).getTime() - new Date(t.at).getTime()) / 60000))} min of AI work</span>}
                  </td>
                  <td className="px-4 py-3 text-ink-soft">{t.status ? (STATUS_LABEL[t.status] ?? t.status) : ""}</td>
                  <td className="px-4 py-3 text-right tabular text-ink-soft">{t.requests}</td>
                  <td className="px-4 py-3 text-right tabular text-muted">{t.tokens.toLocaleString("en-CA")}</td>
                  <td className="py-3 pr-6 pl-4 text-right tabular font-medium text-ink">{formatUsd(t.usd)}</td>
                </tr>
              ))}
              {!txns.length && <tr><td colSpan={7} className="px-6 py-5 text-muted">No spend in this period.</td></tr>}
            </tbody>
          </table>
        </div>
        <Pagination className="px-5" page={page} pageSize={PAGE_SIZE} total={txnCount[0]?.n ?? 0} href={(p) => `/administration/costs?month=${month}&page=${p}`} />
      </Card>

      <div className="grid grid-cols-1 gap-8 xl:grid-cols-[minmax(0,1fr)_360px]">
        <Card pad={false}>
          <div className="px-6 pt-6"><SectionTitle eyebrow={month === "all" ? "All time" : monthLabel(month)} title="By deal" /></div>
          {byDeal.length === 0 ? (
            <p className="border-t border-line px-6 py-5 text-[13px] text-muted">No deal analyses in this period.</p>
          ) : (
            <Paged as="ul" pageSize={15} className="divide-y divide-line border-t border-line" pagerClassName="border-t border-line px-5">
              {byDeal.map((d) => (
                <li key={d.id} className="flex items-center gap-4 px-6 py-3 text-[13.5px]">
                  <Link href={`/deals/${d.slug ?? d.id}`} className="w-48 shrink-0 truncate font-medium text-navy-900 hover:underline sm:w-64">{d.name}</Link>
                  <span className="hidden h-2 flex-1 overflow-hidden rounded-full bg-line sm:block"><span className="block h-full bg-brand-500" style={{ width: `${(d.usd / maxDeal) * 100}%` }} /></span>
                  <span className="w-24 shrink-0 text-right text-[12px] text-muted">{d.runs} run{d.runs === 1 ? "" : "s"}</span>
                  <span className="w-20 shrink-0 text-right tabular text-ink">{formatUsd(d.usd)}</span>
                </li>
              ))}
            </Paged>
          )}
        </Card>

        <div className="space-y-8">
          <Card>
            <SectionTitle eyebrow="Breakdown" title="By purpose" />
            <ul className="space-y-1.5 text-[13px]">
              {byPurpose.map((p) => (
                <li key={p.purpose} className="flex justify-between gap-3"><span className="text-ink-soft first-letter:uppercase">{p.purpose}</span><span className="tabular text-ink">{formatUsd(p._sum.usd ?? 0)}</span></li>
              ))}
              {!byPurpose.length && <li className="text-muted">Nothing yet.</li>}
            </ul>
          </Card>
          <Card>
            <SectionTitle eyebrow="Breakdown" title="By model" />
            <ul className="space-y-1.5 text-[13px]">
              {byModel.map((m) => (
                <li key={m.model} className="flex justify-between gap-3"><span className="text-ink-soft">{m.model}</span><span className="tabular text-ink">{formatUsd(m._sum.usd ?? 0)}</span></li>
              ))}
              {!byModel.length && <li className="text-muted">Nothing yet.</li>}
            </ul>
          </Card>
          <Card>
            <SectionTitle eyebrow="Breakdown" title="By day" />
            {!byDay.length && <p className="text-[12.5px] text-muted">Nothing yet.</p>}
            <Paged as="ul" pageSize={14} className="space-y-1.5 text-[12.5px]" pagerClassName="mt-2 border-t border-line">
              {byDay.map((d) => (
                <li key={d.day} className="flex items-center gap-3">
                  <span className="w-24 shrink-0 tabular text-muted">{d.day}</span>
                  <span className="h-2 flex-1 overflow-hidden rounded-full bg-line"><span className="block h-full bg-brand-500" style={{ width: `${(d.usd / maxDay) * 100}%` }} /></span>
                  <span className="w-16 shrink-0 text-right tabular text-ink">{formatUsd(d.usd)}</span>
                </li>
              ))}
            </Paged>
          </Card>
        </div>
      </div>

      <Card pad={false} className="mt-8">
        <div className="px-6 pt-6">
          <SectionTitle eyebrow="Breakdown" title="Where the tokens go" />
          <p className="-mt-2 mb-4 text-[12.5px] text-muted">
            Every kind of AI step, with its average size per request. &ldquo;From cache&rdquo; is input Anthropic served from its prompt cache at a tenth of the normal price.
          </p>
        </div>
        {byStep.length === 0 ? (
          <p className="border-t border-line px-6 py-5 text-[13px] text-muted">Nothing yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-[13px]">
              <thead>
                <tr className="border-y border-line text-[11px] uppercase tracking-[0.12em] text-muted">
                  <th className="py-3 pr-4 pl-6 font-semibold">Step</th>
                  <th className="px-4 py-3 text-right font-semibold">Requests</th>
                  <th className="px-4 py-3 text-right font-semibold">Input per request</th>
                  <th className="px-4 py-3 text-right font-semibold">From cache</th>
                  <th className="px-4 py-3 text-right font-semibold">Output per request</th>
                  <th className="px-4 py-3 text-right font-semibold">Cost</th>
                  <th className="py-3 pr-6 pl-4 text-right font-semibold">Share</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {byStep.map((r) => (
                  <tr key={r.step}>
                    <td className="py-2.5 pr-4 pl-6 text-ink first-letter:uppercase">{r.step}</td>
                    <td className="px-4 py-2.5 text-right tabular text-ink-soft">{r.calls.toLocaleString("en-CA")}</td>
                    <td className="px-4 py-2.5 text-right tabular text-ink-soft">{Math.round(r.input / r.calls).toLocaleString("en-CA")}</td>
                    <td className="px-4 py-2.5 text-right tabular text-ink-soft">{r.input ? `${Math.round((r.cached / r.input) * 100)}%` : "n/a"}</td>
                    <td className="px-4 py-2.5 text-right tabular text-ink-soft">{Math.round(r.output / r.calls).toLocaleString("en-CA")}</td>
                    <td className="px-4 py-2.5 text-right tabular text-ink">{formatUsd(r.usd)}</td>
                    <td className="py-2.5 pr-6 pl-4 text-right tabular text-muted">{sum ? `${Math.round((r.usd / sum) * 100)}%` : "n/a"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card pad={false} className="mt-8">
        <div className="px-6 pt-6">
          <SectionTitle eyebrow="Research" title="What each research step contributes" />
          <p className="-mt-2 mb-4 text-[12.5px] text-muted">
            For the analyses finished in this period: the sources each step found, how many the final memo cites, how many are primary or established, and what the step costs per analysis. A step whose sources are rarely cited is a candidate to shorten or merge.
          </p>
        </div>
        {contribution.length === 0 ? (
          <p className="border-t border-line px-6 py-5 text-[13px] text-muted">Shown once analyses with source tracking have finished.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-[13px]">
              <thead>
                <tr className="border-y border-line text-[11px] uppercase tracking-[0.12em] text-muted">
                  <th className="py-3 pr-4 pl-6 font-semibold">Step</th>
                  <th className="px-4 py-3 text-right font-semibold">Analyses</th>
                  <th className="px-4 py-3 text-right font-semibold">Sources per analysis</th>
                  <th className="px-4 py-3 text-right font-semibold">Cited in the memo</th>
                  <th className="px-4 py-3 text-right font-semibold">Primary or established</th>
                  <th className="px-4 py-3 text-right font-semibold">Cost per analysis</th>
                  <th className="py-3 pr-6 pl-4 text-right font-semibold">Cost per cited source</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {contribution.map((r) => (
                  <tr key={r.label}>
                    <td className="py-2.5 pr-4 pl-6 text-ink">{r.label.replace(/ \(.*\)$/, "")}</td>
                    <td className="px-4 py-2.5 text-right tabular text-ink-soft">{r.runs}</td>
                    <td className="px-4 py-2.5 text-right tabular text-ink-soft">{(r.sources / r.runs).toFixed(1)}</td>
                    <td className={cx("px-4 py-2.5 text-right tabular", r.sources && r.cited / r.sources < 0.15 ? "text-warn" : "text-ink-soft")}>{r.sources ? `${Math.round((r.cited / r.sources) * 100)}%` : "n/a"}</td>
                    <td className="px-4 py-2.5 text-right tabular text-ink-soft">{r.sources ? `${Math.round((r.reliable / r.sources) * 100)}%` : "n/a"}</td>
                    <td className="px-4 py-2.5 text-right tabular text-ink">{r.usd == null ? "free" : formatUsd(r.usd)}</td>
                    <td className="py-2.5 pr-6 pl-4 text-right tabular text-muted">{r.usd == null ? "free" : r.cited ? formatUsd((r.usd * r.runs) / r.cited) : "n/a"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

/** The usage steps behind each research area of an analysis (registry lookups cost nothing). */
const AREA_STEPS: Record<string, string[] | null> = {
  "Science and regulatory brief": ["research: science"],
  "Founders and management research": ["research: founders"],
  "Intellectual property research": ["research: patents"],
  "Market and epidemiology research": ["research: market"],
  "Company track record (independent sources, with the deck's claims checked)": ["research: company"],
  "Competitor sweep": ["research: competitors", "competitor table"],
  "Follow-up checks": ["research: follow-up", "follow-up extraction"],
  "Registry lookups": null,
};

async function researchContribution(from: Date, to: Date) {
  const analyses = await db.analysis.findMany({
    where: { status: "COMPLETE", completedAt: { gte: from, lt: to }, sourceQuality: { not: Prisma.DbNull } },
    select: { id: true, sourceQuality: true },
  });
  const rows = new Map<string, { label: string; runs: number; sources: number; cited: number; reliable: number; ids: string[] }>();
  for (const a of analyses) {
    for (const x of (a.sourceQuality as SourceQuality | null)?.byArea ?? []) {
      const r = rows.get(x.label) ?? { label: x.label, runs: 0, sources: 0, cited: 0, reliable: 0, ids: [] };
      r.runs++;
      r.sources += x.sources;
      r.cited += x.cited;
      r.reliable += x.reliable;
      r.ids.push(a.id);
      rows.set(x.label, r);
    }
  }
  const ids = analyses.map((a) => a.id);
  const spend = ids.length
    ? await db.aiUsage.groupBy({ by: ["step", "analysisId"], where: { analysisId: { in: ids }, step: { in: Object.values(AREA_STEPS).flatMap((s) => s ?? []) } }, _sum: { usd: true } })
    : [];
  return [...rows.values()]
    .map((r) => {
      const steps = AREA_STEPS[r.label];
      const ran = new Set(r.ids);
      const usd = steps ? spend.filter((x) => x.analysisId && ran.has(x.analysisId) && steps.includes(x.step)).reduce((t, x) => t + (x._sum.usd ?? 0), 0) / r.runs : null;
      return { ...r, usd };
    })
    .sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
}
