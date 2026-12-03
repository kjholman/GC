import Link from "next/link";
import { evaluationStatus } from "@/lib/ai/version";
import { Card, cx, fmtDate } from "@/components/ui";

const pct = (x: number | null | undefined) => (x == null ? "n/a" : `${Math.round(x * 100)}%`);

/**
 * The configuration GAIA runs on now (models, effort, prompt version, retrieval) and
 * whether an accuracy test has validated it. A change to any of them is a new
 * configuration that should be tested before it is relied on.
 */
export async function EvaluationStatus({ compact = false }: { compact?: boolean }) {
  const s = await evaluationStatus();
  const c = s.config;
  const tone = s.pinIssues.length || s.passed === false ? "warn" : s.validatedBy ? "pos" : "muted";
  return (
    <Card className={cx("border-l-4", tone === "pos" ? "border-l-pos" : tone === "warn" ? "border-l-warn" : "border-l-line-strong")}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="eyebrow mb-1">Configuration in use</div>
          <div className="text-[14px] font-medium text-navy-900">
            {s.validatedBy
              ? s.passed === false
                ? `Tested: agreement ${pct(s.validatedBy.agreement)}, below the previous configuration's ${pct(s.previous?.agreement)}`
                : `Tested: ${pct(s.validatedBy.agreement)} agreement with the partners`
              : "Not tested yet"}
          </div>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-soft">
            {s.validatedBy ? (
              <>
                Validated by <Link href={`/training/backtests/${s.validatedBy.id}`} className="font-medium text-navy-700 hover:underline">{s.validatedBy.label}</Link>
                {s.validatedBy.completedAt && <>, {fmtDate(s.validatedBy.completedAt, true)}</>}
                {s.previous && <>. Previous configuration: {pct(s.previous.agreement)} (<Link href={`/training/backtests/${s.previous.id}`} className="text-navy-700 hover:underline">{s.previous.label}</Link>)</>}.
              </>
            ) : (
              <>The models, prompts or retrieval have changed since the last accuracy test{s.previous ? ` (${s.previous.label}: ${pct(s.previous.agreement)})` : ""}. Run one before relying on the change.</>
            )}
          </p>
        </div>
        {!compact && (
          <dl className="grid shrink-0 grid-cols-[auto_auto] gap-x-4 gap-y-0.5 text-[12px]">
            <dt className="text-muted">Memo model</dt><dd className="font-mono text-ink">{c.model} · {c.effort}</dd>
            <dt className="text-muted">Research model</dt><dd className="font-mono text-ink">{c.fastModel}</dd>
            <dt className="text-muted">Prompt version</dt><dd className="font-mono text-ink">{c.promptVersion}</dd>
            <dt className="text-muted">Retrieval</dt><dd className="font-mono text-ink">{c.retrieval}{c.embeddings ? ` + ${c.embeddings}` : ""}</dd>
            <dt className="text-muted">Configuration</dt><dd className="font-mono text-ink">{s.configKey}</dd>
          </dl>
        )}
      </div>
      {s.pinIssues.map((p) => <p key={p} className="mt-2 text-[12.5px] text-warn">{p}</p>)}
    </Card>
  );
}
