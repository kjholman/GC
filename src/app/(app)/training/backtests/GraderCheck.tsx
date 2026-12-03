import { graderAgreement } from "@/lib/ai/grader";
import { Card, SectionTitle, cx } from "@/components/ui";
import { GradeForCheck } from "./GraderActions";

/**
 * How closely the automated grader agrees with the partners' own rubric grades on the
 * same memos. Its grades in accuracy tests are only as trustworthy as this agreement.
 */
export async function GraderCheck({ canRun }: { canRun: boolean }) {
  const a = await graderAgreement();
  return (
    <Card>
      <SectionTitle eyebrow="Automated grader" title="Checked against the partners" />
      <p className="-mt-2 mb-4 text-[12.5px] leading-relaxed text-ink-soft">
        Partners grade memos on the rubric when they review them. The grader grades the same memos, and its grades count once they agree with the partners&rsquo; within one point at least 80% of the time on 10 or more memos.
      </p>
      {a.pairs === 0 ? (
        <p className="text-[13px] text-muted">No memos graded by both yet. Partners grade a memo under &ldquo;Grade the memo&rdquo; in its review panel.</p>
      ) : (
        <>
          <div className={cx("mb-3 text-[13px] font-medium", a.trusted ? "text-pos" : "text-warn")}>
            {a.trusted ? "Trusted" : a.pairs < 10 ? `Not enough yet: ${a.pairs} of 10 memos` : "Not yet in line with the partners"}
            {a.overall && <span className="font-normal text-muted"> · {Math.round(a.overall.withinOne * 100)}% within one point{a.overall.correlation != null ? ` · correlation ${a.overall.correlation.toFixed(2)}` : ""}</span>}
          </div>
          <table className="w-full text-[12.5px]">
            <thead>
              <tr className="text-[10.5px] uppercase tracking-[0.1em] text-muted">
                <th className="py-1 text-left font-semibold">Criterion</th>
                <th className="py-1 text-right font-semibold">Partners</th>
                <th className="py-1 text-right font-semibold">Grader</th>
                <th className="py-1 text-right font-semibold">Within 1</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {a.byCriterion.map((c) => (
                <tr key={c.id}>
                  <td className="py-1.5 text-ink">{c.label}</td>
                  <td className="py-1.5 text-right tabular">{c.n ? c.partnerMean.toFixed(1) : "n/a"}</td>
                  <td className="py-1.5 text-right tabular">{c.n ? c.graderMean.toFixed(1) : "n/a"}</td>
                  <td className={cx("py-1.5 text-right tabular", c.n && c.withinOne < 0.8 ? "text-warn" : "text-ink")}>{c.n ? `${Math.round(c.withinOne * 100)}%` : "n/a"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {canRun && <div className="mt-4"><GradeForCheck pending={a.ungraded.length} /></div>}
      <p className="mt-3 font-mono text-[11px] text-muted">grader {a.graderVersion}</p>
    </Card>
  );
}
