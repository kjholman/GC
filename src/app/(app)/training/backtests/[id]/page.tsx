import { Paged } from "@/components/Pager";
import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import type { BacktestMetrics } from "@/lib/training/engine";
import { Card, REC_META, SectionTitle, cx } from "@/components/ui";
import { AutoRefresh } from "./AutoRefresh";
import { hasRole, requireUser } from "@/lib/auth/session";
import { formatUsd } from "@/lib/ai/usage";
import { StopBacktest } from "../GraderActions";

const pct = (x: number | null | undefined) => (x == null ? "n/a" : `${Math.round(x * 100)}%`);

/** The known-companies note: how many companies the model already knew, and the fair agreement figure. */
function recognitionText(r: NonNullable<BacktestMetrics["recognition"]>): string {
  const parts = [
    r.recognised
      ? `GAIA already knew what became of ${r.recognised} of the ${r.checked} companies, so its calls on those may reflect memory rather than judgement.`
      : `GAIA did not recognise any of the ${r.checked} companies, so the calls reflect judgement on the materials.`,
  ];
  const u = r.unrecognised;
  if (u.n > 0) {
    const range = u.range ? ` (likely between ${pct(u.range[0])} and ${pct(u.range[1])})` : "";
    const known = r.recognised && r.recognisedAgreement != null ? `, against ${pct(r.recognisedAgreement)} on the ones it knew` : "";
    parts.push(`On the companies it did not recognise, agreement was ${pct(u.agreement)} over ${u.n} screenings${range}${known}.`);
  } else if (r.recognised) {
    parts.push("There is no fair agreement figure from this test: add past deals involving less well-known companies.");
  }
  parts.push("The ranges show how far the true figure could be from this sample; they narrow as more past deals are added.");
  return parts.join(" ");
}
const delta = (now: number | null | undefined, then: number | null | undefined, scale = 100, unit = " pts") =>
  now == null || then == null ? null : `${now >= then ? "+" : ""}${Math.round((now - then) * scale)}${unit}`;


const DEC_LABEL: Record<string, string> = {
  INVESTED: "Invested",
  PASSED_AFTER_DILIGENCE: "Passed after diligence",
  PASSED_AT_SCREENING: "Declined at screen",
};

export default async function BacktestRunPage({ params }: PageProps<"/training/backtests/[id]">) {
  const { id } = await params;
  const run = await db.backtestRun.findUnique({
    where: { id },
    include: { results: { include: { historicalDeal: { select: { companyName: true, decisionYear: true, decision: true, outcome: true, decisionRationale: true } } }, orderBy: [{ historicalDealId: "asc" }, { attempt: "asc" }] } },
  });
  if (!run) notFound();
  const user = await requireUser();
  const canRun = hasRole(user.role, "PARTNER");
  const m = run.metrics as BacktestMetrics | null;
  const running = run.status === "RUNNING" || run.status === "QUEUED";
  // The test before this one, for comparison.
  const prev = await db.backtestRun.findFirst({
    where: { status: "COMPLETE", createdAt: { lt: run.createdAt }, id: { not: run.id } },
    orderBy: { createdAt: "desc" },
    select: { id: true, label: true, metrics: true, configKey: true },
  });
  const pm = prev?.metrics as BacktestMetrics | null | undefined;
  const cfg = (run.config as { config?: { model: string; effort: string; fastModel: string; promptVersion: string; retrieval: string; embeddings: string | null } }).config;
  const batch = run.batchState as { phase?: string } | null;

  return (
    <div className="space-y-8">
      {running && <AutoRefresh />}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <Link href="/training/backtests" className="text-[13px] text-muted hover:text-navy-800">← All accuracy tests</Link>
          <h2 className="mt-2 font-display font-semibold text-[28px] text-navy-900">{run.label}</h2>
          <p className="mt-1 text-[12.5px] text-muted">
            {run.repeats > 1 ? `Each deal screened ${run.repeats} times` : "Each deal screened once"}
            {run.gradeMemos ? " · memos graded on the rubric" : ""}
            {run.useBatch ? " · batch processing (half price)" : ""}
            {run.costUsd ? ` · cost ${formatUsd(run.costUsd)}` : ""}
          </p>
          {cfg && (
            <p className="mt-0.5 font-mono text-[11.5px] text-muted">
              {cfg.model} · {cfg.effort} · research {cfg.fastModel} · prompts {cfg.promptVersion} · retrieval {cfg.retrieval}{cfg.embeddings ? ` + ${cfg.embeddings}` : ""} · {run.configKey}
            </p>
          )}
        </div>
        {running && (
          <div className="w-72">
            <div className="mb-1 flex justify-between text-[12px] text-muted">
              <span>{batch?.phase === "grades" ? "Grading the memos (batch)…" : batch?.phase === "memos" ? "Waiting for the batch…" : "Re-screening past deals…"}</span>
              <span className="tabular">{run.completed}/{run.total}</span>
            </div>
            <div className="h-1.5 rounded-full bg-line"><div className="h-1.5 rounded-full bg-brand-500" style={{ width: `${Math.min(100, (run.completed / Math.max(1, run.total)) * 100)}%` }} /></div>
            {canRun && <div className="mt-2 text-right"><StopBacktest runId={run.id} /></div>}
          </div>
        )}
        {run.error && <p className="text-[13px] text-neg">{run.error}</p>}
      </div>

      {m && (
        <>
          <div className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border border-line bg-line sm:grid-cols-2 lg:grid-cols-4">
            {[
              ["Agreement with partners", `${Math.round(m.agreement * 100)}%`, `${m.scored} screenings${m.agreementRange ? ` · likely between ${pct(m.agreementRange[0])} and ${pct(m.agreementRange[1])}` : ""}${pm ? ` · ${delta(m.agreement, pm.agreement) ?? ""} vs previous test` : ""}`],
              ["Separation", m.auc != null ? pct(m.auc) : "n/a", `Chance a deal the firm pursued scores above one it declined (50% is chance)${pm?.auc != null && m.auc != null ? ` · ${delta(m.auc, pm.auc)}` : ""}`],
              ["Memo grade", m.grades ? `${m.grades.mean.toFixed(1)}/5` : "n/a", m.grades ? `Automated grader, ${m.grades.n} memos${pm?.grades ? ` · ${delta(m.grades.mean, pm.grades.mean, 10, "")}` : ""}` : "Not graded"],
              ["Consistency", m.consistency ? pct(1 - m.consistency.flipRate) : "n/a", m.consistency ? `Same call on every repeat · scores vary by ${Math.round(m.consistency.meanSpread)} points on average` : "Screen each deal twice to measure"],
              ["Missed winners", m.missedWinners.length, "Successful exits it would have declined"],
              ["False advances", m.falseAdvances.length, "Deals Genesys declined that it would have advanced"],
              ["Leaning", m.bias, `Mean score: pursued ${m.meanScoreByExpected.PURSUE} · declined ${m.meanScoreByExpected.DECLINE}`],
              ["Compared with", prev ? prev.label : "n/a", prev ? (prev.configKey === run.configKey ? "Same configuration" : "Different configuration") : "No earlier test"],
            ].map(([k, v, n]) => (
              <div key={k as string} className="bg-paper px-6 py-5">
                <div className="eyebrow">{k}</div>
                <div className="mt-2 truncate font-display font-semibold text-[30px] leading-none tabular capitalize text-navy-900">{v}</div>
                <div className="mt-2 text-[12px] text-muted">{n}</div>
              </div>
            ))}
          </div>

          {m.recognition ? (
            <div className={`rounded-lg border px-6 py-4 text-[13px] leading-relaxed text-ink-soft ${m.recognition.recognised ? "border-[#efdcb4] bg-warn-bg" : "border-line bg-paper"}`}>
              <span className="font-medium text-ink">Known companies. </span>
              {recognitionText(m.recognition)}
            </div>
          ) : m.agreementRange ? (
            <p className="text-[12.5px] text-muted">The range under agreement shows how far the true figure could be from this sample of {m.scored} screenings. It narrows as more past deals are added.</p>
          ) : null}

          <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
            <Card>
              <SectionTitle eyebrow="Side by side" title="Genesys decision vs GAIA's call" />
              <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="text-[11px] uppercase tracking-[0.1em] text-muted">
                    <th className="py-2 text-left font-semibold">Genesys</th>
                    <th className="py-2 text-right font-semibold">GAIA: decline</th>
                    <th className="py-2 text-right font-semibold">Request info</th>
                    <th className="py-2 text-right font-semibold">Advance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {Object.entries(m.confusion).map(([dec, row]) => (
                    <tr key={dec}>
                      <td className="py-2.5 text-ink">{DEC_LABEL[dec]}</td>
                      {(["REJECT", "PENDING_INFO", "ADVANCE_TO_DILIGENCE"] as const).map((r) => {
                        const good = dec === "PASSED_AT_SCREENING" ? r === "REJECT" : r !== "REJECT";
                        return <td key={r} className={cx("py-2.5 text-right font-display font-semibold text-[18px] tabular", row[r] ? (good ? "text-pos" : "text-neg") : "text-line-strong")}>{row[r]}</td>;
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            </Card>
            <Card>
              <SectionTitle eyebrow="By sector" title="Where judgement is strongest" />
              <ul className="space-y-3">
                {m.bySector.map((s) => (
                  <li key={s.sector} className="flex items-center gap-4 text-[13px]">
                    <span className="w-40 shrink-0 text-ink">{s.sector}</span>
                    <div className="h-2 flex-1 rounded-full bg-line"><div className="h-2 rounded-full bg-navy-800" style={{ width: `${s.agreement * 100}%` }} /></div>
                    <span className="w-20 text-right tabular text-muted">{Math.round(s.agreement * 100)}% · {s.n}</span>
                  </li>
                ))}
              </ul>
            </Card>
          </div>

          {(m.consistency || m.grades) && (
            <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
              {m.consistency && (
                <Card>
                  <SectionTitle eyebrow="Consistency" title="Same deck, same answer?" />
                  <p className="-mt-2 mb-4 text-[12.5px] text-ink-soft">
                    {m.consistency.deals} deals screened {m.consistency.repeats} times each. {pct(m.consistency.flipRate)} changed their call between screenings; the overall score moved by {Math.round(m.consistency.meanSpread)} points on average (at most {m.consistency.maxSpread}).
                  </p>
                  <div className="eyebrow mb-2">Average score movement by dimension (out of 10)</div>
                  <ul className="mb-4 space-y-2">
                    {m.consistency.dimensionSpread.map((d) => (
                      <li key={d.dimension} className="flex items-center gap-3 text-[12.5px]">
                        <span className="w-48 shrink-0 text-ink">{d.dimension}</span>
                        <div className="h-1.5 flex-1 rounded-full bg-line"><div className={cx("h-1.5 rounded-full", d.meanSpread > 1.5 ? "bg-warn" : "bg-navy-800")} style={{ width: `${Math.min(100, (d.meanSpread / 4) * 100)}%` }} /></div>
                        <span className="w-10 text-right tabular text-muted">{d.meanSpread.toFixed(1)}</span>
                      </li>
                    ))}
                  </ul>
                  {m.consistency.unstable.length > 0 && (
                    <>
                      <div className="eyebrow mb-2">Unstable deals</div>
                      <ul className="space-y-1 text-[12.5px] text-ink-soft">
                        {m.consistency.unstable.map((u) => (
                          <li key={u.name}><span className="font-medium text-ink">{u.name}</span>: {u.calls.map((c, i) => `${REC_META[c]?.label ?? c} ${u.scores[i]}`).join(" · ")}</li>
                        ))}
                      </ul>
                    </>
                  )}
                </Card>
              )}
              {m.grades && (
                <Card>
                  <SectionTitle eyebrow="Rubric" title="Memo quality, graded" />
                  <p className="-mt-2 mb-4 text-[12.5px] text-ink-soft">Graded by the automated grader against what the partners decided and why. See the grader&rsquo;s agreement with the partners on the accuracy tests page.</p>
                  <ul className="space-y-2.5">
                    {m.grades.byCriterion.map((c) => {
                      const was = pm?.grades?.byCriterion.find((x) => x.id === c.id)?.mean;
                      return (
                        <li key={c.id} className="flex items-center gap-3 text-[12.5px]">
                          <span className="w-44 shrink-0 text-ink">{c.label}</span>
                          <div className="h-2 flex-1 rounded-full bg-line"><div className="h-2 rounded-full bg-navy-800" style={{ width: `${(c.mean / 5) * 100}%` }} /></div>
                          <span className="w-24 text-right tabular text-muted">{c.mean.toFixed(1)}{was != null ? ` (${c.mean >= was ? "+" : ""}${(c.mean - was).toFixed(1)})` : ""}</span>
                        </li>
                      );
                    })}
                  </ul>
                </Card>
              )}
            </div>
          )}
        </>
      )}

      <Card pad={false}>
        <div className="px-6 pt-6"><SectionTitle eyebrow="Case by case" title="Re-screened deals" /></div>
        <Paged as="ul" pageSize={20} className="divide-y divide-line border-t border-line" pagerClassName="border-t border-line px-5">
          {run.results.map((r) => (
            <li key={r.id} className="px-6 py-4">
              <div className="flex flex-wrap items-center gap-4">
                <span className={cx("h-2.5 w-2.5 rounded-full", r.agree == null ? "bg-line-strong" : r.agree ? "bg-pos" : "bg-neg")} />
                <span className="min-w-0 flex-1 font-medium text-navy-900">
                  {r.historicalDeal.companyName} <span className="text-[12px] font-normal text-muted">{r.historicalDeal.decisionYear}{run.repeats > 1 ? ` · screening ${r.attempt + 1}` : ""}</span>
                </span>
                {r.gradeScore != null && <span className="text-[12px] tabular text-muted" title={(r.grade as { summary?: string } | null)?.summary ?? ""}>grade {r.gradeScore.toFixed(1)}</span>}
                <span className="text-[12.5px] text-muted">Genesys: {DEC_LABEL[r.historicalDeal.decision]} · {r.historicalDeal.outcome.toLowerCase().replace("_", " ")}</span>
                <span className={cx("w-44 text-right text-[13px] font-medium", r.aiRecommendation ? REC_META[r.aiRecommendation]?.cls : "text-muted")}>
                  {r.error ? <span className="text-neg">error</span> : r.aiRecommendation ? `${REC_META[r.aiRecommendation]?.label} · ${r.aiScore}` : "pending"}
                </span>
              </div>
              {r.grade != null && (r.grade as { summary?: string }).summary && (
                <p className="mt-2 pl-6 text-[12.5px] text-ink-soft"><span className="text-muted">Grader: </span>{(r.grade as { summary: string }).summary}</p>
              )}
              {r.memo && r.agree === false && (
                <div className="mt-3 grid grid-cols-1 gap-4 pl-6 text-[12.5px] md:grid-cols-2">
                  <p className="text-ink-soft"><span className="text-muted">GAIA&rsquo;s reasoning: </span>{(r.memo as { worthOurTime?: { headline?: string } }).worthOurTime?.headline}</p>
                  <p className="text-ink-soft"><span className="text-muted">Partners at the time: </span>{r.historicalDeal.decisionRationale}</p>
                </div>
              )}
              {r.error && <p className="mt-2 pl-6 text-[12px] text-neg">{r.error}</p>}
            </li>
          ))}
        </Paged>
      </Card>
      <p className="text-[12px] leading-relaxed text-muted">
        Note: for well-known companies, GAIA may already know how things turned out, which flatters its score on famous deals. Judge it mainly on lesser-known ones.
      </p>
    </div>
  );
}
