"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { gradeForCheckAction, stopBacktestAction, type TrainState } from "@/lib/training/actions";
import { Button, cx } from "@/components/ui";
import { useConfirm } from "@/components/Confirm";

export function GradeForCheck({ pending: ungraded }: { pending: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<TrainState>({ ok: false });
  return (
    <div>
      <Button
        variant="secondary"
        className="w-full"
        disabled={busy || !ungraded}
        onClick={async () => {
          setBusy(true);
          setState(await gradeForCheckAction());
          setBusy(false);
          router.refresh();
        }}
      >
        {busy ? "Grading…" : ungraded ? `Grade ${ungraded} partner-reviewed memo${ungraded === 1 ? "" : "s"}` : "All partner-graded memos are graded"}
      </Button>
      {(state.error || state.message) && <p className={cx("mt-2 text-[12.5px]", state.error ? "text-neg" : "text-pos")}>{state.error ?? state.message}</p>}
    </div>
  );
}

export function StopBacktest({ runId }: { runId: string }) {
  const router = useRouter();
  const confirm = useConfirm();
  return (
    <button
      type="button"
      className="text-[12.5px] font-medium text-neg hover:underline"
      onClick={async () => {
        if (!(await confirm({ title: "Stop this test?", body: "Screenings already finished are kept. A batch in progress is cancelled.", confirmLabel: "Stop test", danger: true }))) return;
        await stopBacktestAction(runId);
        router.refresh();
      }}
    >
      Stop test
    </button>
  );
}
