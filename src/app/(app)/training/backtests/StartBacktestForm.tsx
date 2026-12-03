"use client";

import { useActionState, useState } from "react";
import { startBacktestAction, type TrainState } from "@/lib/training/actions";
import { Button, Field, inputCls } from "@/components/ui";
import { useConfirmSubmit } from "@/components/Confirm";

/** Rough cost per screening (memo) and per grade, in US$, at standard prices. */
const PER_MEMO = [1, 2] as const;
const PER_GRADE = 0.15;

export function StartBacktestForm({ eligible }: { eligible: number }) {
  const [state, action, pending] = useActionState<TrainState, FormData>(startBacktestAction, { ok: false });
  const [limit, setLimit] = useState(Math.min(25, eligible || 25));
  const [repeats, setRepeats] = useState(1);
  const [batch, setBatch] = useState(false);
  const [grade, setGrade] = useState(true);
  const n = Math.max(0, Math.min(limit, eligible)) * repeats;
  const factor = batch ? 0.5 : 1;
  const low = Math.round(n * (PER_MEMO[0] + (grade ? PER_GRADE : 0)) * factor);
  const high = Math.round(n * (PER_MEMO[1] + (grade ? PER_GRADE : 0)) * factor);
  const confirmStart = useConfirmSubmit({
    title: "Start an accuracy test?",
    body: `GAIA writes ${n} memo${n === 1 ? "" : "s"}${grade ? " and grades each one" : ""}, which uses Anthropic credit: roughly US$${low} to US$${high}.${batch ? " Batch processing returns results within 24 hours, usually within one." : ""}`,
    confirmLabel: "Start test",
  });
  return (
    <form action={action} onSubmit={confirmStart} className="space-y-4">
      <Field label="Name"><input name="label" placeholder="e.g. After adding device principles" className={inputCls} /></Field>
      <Field label="How many past deals to re-screen" hint={`${eligible} past deals have their original decks. The mix is balanced across invested, passed after diligence, and declined.`}>
        <input name="limit" type="number" min={1} max={200} value={limit} onChange={(e) => setLimit(Number(e.target.value) || 1)} className={inputCls} />
      </Field>
      <Field label="Screen each deal" hint="Screening each deal two or three times shows how consistent GAIA's calls and scores are. Repeats share the cached documents, so they cost less than the first screening.">
        <select name="repeats" value={repeats} onChange={(e) => setRepeats(Number(e.target.value))} className={inputCls}>
          <option value={1}>Once</option>
          <option value={2}>Twice (measures consistency)</option>
          <option value={3}>Three times (measures consistency)</option>
        </select>
      </Field>
      <label className="flex items-start gap-2.5 text-[13px] text-ink-soft">
        <input type="checkbox" checked={grade} onChange={(e) => setGrade(e.target.checked)} className="mt-0.5" />
        <input type="hidden" name="grade" value={grade ? "on" : "off"} />
        <span>Grade every memo on the partners&rsquo; rubric (right call, key risk, reasoning, specificity, usefulness)</span>
      </label>
      <label className="flex items-start gap-2.5 text-[13px] text-ink-soft">
        <input type="checkbox" name="batch" checked={batch} onChange={(e) => setBatch(e.target.checked)} className="mt-0.5" />
        <span>Batch processing: half the price, results within 24 hours (usually within one)</span>
      </label>
      <p className="text-[12.5px] text-muted">Estimated cost: US${low} to US${high} for {n} screening{n === 1 ? "" : "s"}.</p>
      {state.error && <p className="text-[13px] text-neg">{state.error}</p>}
      <Button type="submit" disabled={pending || !eligible} className="w-full">{pending ? "Starting…" : "Start test"}</Button>
    </form>
  );
}
