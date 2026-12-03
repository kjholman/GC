import Link from "next/link";
import { trackRecord } from "@/lib/deals/outcomes";
import { FINAL_DECISION_LABEL, OUTCOME_LABEL } from "@/lib/deals/decisionOptions";
import { Card, Empty, REC_META, SectionTitle, cx } from "@/components/ui";

const pct = (x: number | null) => (x == null ? "n/a" : `${Math.round(x * 100)}%`);
const HINDSIGHT: Record<string, string> = {
  missed_winner: "Later succeeded; GAIA would have declined",
  passed_on_winner: "Later succeeded; both passed",
  backed_failure: "Later failed; GAIA advanced",
  avoided_failure: "Later failed; GAIA declined",
};

export default async function TrackRecordPage() {
  const tr = await trackRecord();
  return (
    <div className="space-y-8">
      <p className="max-w-3xl text-[14px] leading-relaxed text-ink-soft">
        How GAIA&rsquo;s calls on live deals compare with what the firm decided and, later, how the companies turned out. Partners record the decision and outcome on each deal page. Every analysis sees this record (the deals most like the one in hand, and whether GAIA leans optimistic or pessimistic), and decided deals become precedents automatically.
      </p>
      {tr.decided === 0 ? (
        <Empty title="No decided deals yet">Record the firm&rsquo;s decision on a deal (under &ldquo;Decision and outcome&rdquo; on its page) once it is invested or passed.</Empty>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border border-line bg-line sm:grid-cols-2 lg:grid-cols-4">
            {[
              ["Agreement with the firm", pct(tr.agreement), `${tr.decided} decided deal${tr.decided === 1 ? "" : "s"}${tr.agreementRange ? ` · likely between ${pct(tr.agreementRange[0])} and ${pct(tr.agreementRange[1])}` : ""}`],
              ["Leaning", tr.lean ?? "Not yet", tr.lean ? `More positive ${tr.tooOptimistic} · more negative ${tr.tooPessimistic}` : `Shown from 4 decided deals (${tr.decided} so far)`],
              ["Missed successes", tr.hindsight.missedWinners, "Companies that later succeeded which GAIA would have declined"],
              ["Failures avoided", tr.hindsight.avoidedFailures, `${tr.hindsight.backedFailures} failure${tr.hindsight.backedFailures === 1 ? "" : "s"} it backed · ${tr.hindsight.known} outcomes known`],
            ].map(([k, v, n]) => (
              <div key={k as string} className="bg-paper px-6 py-5">
                <div className="eyebrow">{k}</div>
                <div className="mt-2 font-display font-semibold text-[30px] capitalize leading-none tabular text-navy-900">{v}</div>
                <div className="mt-2 text-[12px] text-muted">{n}</div>
              </div>
            ))}
          </div>
          <Card pad={false}>
            <div className="px-6 pt-6">
              <SectionTitle eyebrow="Calibration" title="Do higher scores mean better deals?" />
              <p className="-mt-2 mb-4 text-[12.5px] text-ink-soft">
                Each row groups the decided deals by GAIA&rsquo;s score. If the scores are meaningful, the firm pursues more of the higher-scoring deals and more of them succeed. With few deals in a row, treat the figures as indications only.
              </p>
            </div>
            <div className="overflow-x-auto border-t border-line">
              <table className="w-full text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line text-[11px] uppercase tracking-[0.12em] text-muted">
                    <th className="py-3 pr-4 pl-6 font-semibold">GAIA score</th>
                    <th className="px-4 py-3 font-semibold">Deals</th>
                    <th className="px-4 py-3 font-semibold">Firm pursued</th>
                    <th className="px-4 py-3 font-semibold">Invested</th>
                    <th className="px-4 py-3 font-semibold">Later succeeded</th>
                    <th className="px-4 py-3 font-semibold">Later failed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line tabular">
                  {tr.calibration.map((b) => (
                    <tr key={b.band}>
                      <td className="py-3 pr-4 pl-6 font-medium text-navy-900">{b.band}</td>
                      <td className="px-4 py-3">{b.n}</td>
                      <td className="px-4 py-3">{b.n ? `${b.pursued} (${pct(b.pursued / b.n)})` : <span className="text-muted">n/a</span>}</td>
                      <td className="px-4 py-3">{b.n ? b.invested : <span className="text-muted">n/a</span>}</td>
                      <td className="px-4 py-3">{b.n ? b.successes : <span className="text-muted">n/a</span>}</td>
                      <td className="px-4 py-3">{b.n ? b.failures : <span className="text-muted">n/a</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <Card pad={false}>
            <div className="px-6 pt-6"><SectionTitle eyebrow="Case by case" title="GAIA's call, the firm's decision, the outcome" /></div>
            <div className="overflow-x-auto border-t border-line">
              <table className="w-full text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line text-[11px] uppercase tracking-[0.12em] text-muted">
                    <th className="py-3 pr-4 pl-6 font-semibold">Deal</th>
                    <th className="px-4 py-3 font-semibold">GAIA</th>
                    <th className="px-4 py-3 font-semibold">The firm</th>
                    <th className="px-4 py-3 font-semibold">Outcome</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {tr.cases.map((c) => (
                    <tr key={c.dealId} className="align-top">
                      <td className="py-3 pr-4 pl-6">
                        <Link href={`/deals/${c.dealId}`} className="font-medium text-navy-900 hover:underline">{c.companyName}</Link>
                        <div className="text-[11.5px] text-muted">{[c.sector, c.modality].filter(Boolean).join(" · ")}</div>
                      </td>
                      <td className={cx("px-4 py-3", REC_META[c.gaiaCall]?.cls)}>{REC_META[c.gaiaCall]?.label ?? c.gaiaCall}{c.gaiaScore != null && <span className="text-muted"> · {c.gaiaScore}</span>}</td>
                      <td className="px-4 py-3">
                        <span className={c.agreed ? "text-pos" : "text-neg"}>{c.agreed ? "✓ " : "✗ "}</span>
                        {FINAL_DECISION_LABEL[c.finalDecision]}{c.finalDecision === "PASSED" && c.reachedDiligence ? " after diligence" : ""}
                        {c.decisionNote && <div className="mt-0.5 max-w-xs text-[11.5px] text-muted">{c.decisionNote}</div>}
                      </td>
                      <td className="px-4 py-3">
                        {c.outcome ? OUTCOME_LABEL[c.outcome] : <span className="text-muted">Not known yet</span>}
                        {c.hindsight && <div className={cx("mt-0.5 text-[11.5px]", c.hindsight === "avoided_failure" ? "text-pos" : c.hindsight === "passed_on_winner" ? "text-muted" : "text-warn")}>{HINDSIGHT[c.hindsight]}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
