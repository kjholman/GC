import "server-only";
import { db } from "../db";
import { currentAnalysisId } from "./usage";

/**
 * Work in progress inside one AI request. While a step streams its answer, what it has
 * written so far is saved to the analysis's checkpoint every few seconds. If the server
 * restarts mid-step, the resumed analysis hands that text back to the model and asks it
 * to continue from where it stopped, instead of starting the step again.
 *
 * Saved under `checkpoint.partial[step]` and cleared as soon as the request ends,
 * however it ends, so only a request cut off by a restart leaves anything behind.
 */

const SAVE_EVERY_MS = 5000;
const STOP_POLL_MS = 3000;

/** A partner pressed Stop while a request was running: the request was cut off and its text kept. */
export class StopRequested extends Error {
  constructor() {
    super("Stopped by the team.");
  }
}

/**
 * While a request streams, checks every few seconds whether the analysis was stopped and,
 * if so, calls `onStop` (which aborts the request), so a stopped analysis stops spending
 * at once rather than when the request would have finished. Returns the function that ends
 * the watch, and whether a stop was seen.
 */
export function watchStop(onStop: () => void): { end: () => void; stopped: () => boolean } {
  const analysisId = currentAnalysisId();
  let seen = false;
  if (!analysisId) return { end: () => {}, stopped: () => false };
  const timer = setInterval(() => {
    db.analysis
      .findUnique({ where: { id: analysisId }, select: { status: true } })
      .then((a) => {
        if (a?.status === "STOPPED" && !seen) {
          seen = true;
          onStop();
        }
      })
      .catch(() => {});
  }, STOP_POLL_MS);
  timer.unref?.();
  return { end: () => clearInterval(timer), stopped: () => seen };
}

/** A research step's finished notes, keyed by step, so they are not searched for again. */
export async function savedNotes(step: string, key: string): Promise<string | null> {
  const analysisId = currentAnalysisId();
  if (!analysisId) return null;
  const rows = await db.$queryRaw<{ text: string | null; key: string | null }[]>`SELECT "checkpoint"->'notes'->${step}::text->>'text' AS text, "checkpoint"->'notes'->${step}::text->>'key' AS key FROM "Analysis" WHERE "id" = ${analysisId}`.catch(() => []);
  return rows[0]?.key === key ? rows[0]?.text ?? null : null;
}

export async function saveNotes(step: string, key: string, text: string) {
  const analysisId = currentAnalysisId();
  if (!analysisId) return;
  await db.$executeRaw`UPDATE "Analysis" SET "checkpoint" = COALESCE("checkpoint", '{}'::jsonb) || jsonb_build_object('notes', COALESCE("checkpoint"->'notes', '{}'::jsonb) || jsonb_build_object(${step}::text, jsonb_build_object('key', ${key}::text, 'text', ${text}::text))) WHERE "id" = ${analysisId}`.catch(
    (err) => console.error("[partial] could not save research notes", err),
  );
}
/** Shorter than this, continuing saves too little to be worth the risk of a bad join. */
const MIN_RESUME_CHARS = 400;

export function partialRecorder(step: string, initial = "") {
  const analysisId = currentAnalysisId();
  let text = initial;
  let lastSave = 0;
  let saved = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let kept = false;
  const save = () => {
    if (!analysisId || text.length === saved) return;
    const snapshot = text;
    saved = snapshot.length;
    queue = queue
      .then(() =>
        db.$executeRaw`UPDATE "Analysis" SET "checkpoint" = COALESCE("checkpoint", '{}'::jsonb) || jsonb_build_object('partial', COALESCE("checkpoint"->'partial', '{}'::jsonb) || jsonb_build_object(${step}::text, jsonb_build_object('text', ${snapshot}::text, 'at', to_jsonb(now())))) WHERE "id" = ${analysisId}`,
      )
      .catch((err) => console.error("[partial] could not save progress", err));
  };
  return {
    /** Everything written so far, including the text this request continued from. */
    text: () => text,
    add(delta: string) {
      text += delta;
      if (Date.now() - lastSave >= SAVE_EVERY_MS) {
        lastSave = Date.now();
        save();
      }
    },
    /** Saves what was written and keeps it: the request was stopped and the next run continues it. */
    async keep() {
      kept = true;
      save();
      await queue;
    },
    /** Called when the request ends: nothing is left to resume (unless it was kept). */
    async clear() {
      if (!analysisId || kept) return;
      await queue;
      await db.$executeRaw`UPDATE "Analysis" SET "checkpoint" = "checkpoint" #- ARRAY['partial', ${step}::text] WHERE "id" = ${analysisId} AND "checkpoint" ? 'partial'`.catch(
        (err) => console.error("[partial] could not clear progress", err),
      );
    },
  };
}

/** What this step had written before an interruption, if enough to continue from. */
export async function savedPartial(step: string): Promise<string | null> {
  const analysisId = currentAnalysisId();
  if (!analysisId) return null;
  const rows = await db.$queryRaw<{ text: string | null }[]>`SELECT "checkpoint"->'partial'->${step}::text->>'text' AS text FROM "Analysis" WHERE "id" = ${analysisId}`.catch(() => []);
  const text = rows[0]?.text ?? null;
  return text && text.length >= MIN_RESUME_CHARS ? text : null;
}

/** Adds a line to the analysis's step log saying a step is continuing from saved progress. */
export async function noteResume(step: string, chars: number) {
  const analysisId = currentAnalysisId();
  if (!analysisId) return;
  const entry = JSON.stringify([{ at: new Date().toISOString(), text: `Continuing ${step} from where it stopped (${chars.toLocaleString("en-CA")} characters already written)`, kind: "info" }]);
  await db.$executeRaw`UPDATE "Analysis" SET "steps" = COALESCE("steps", '[]'::jsonb) || ${entry}::jsonb WHERE "id" = ${analysisId}`.catch(() => {});
}

/**
 * The instruction that hands the saved text back. `exact` asks for only the rest of the
 * text (joined on afterwards); otherwise the model rewrites the whole answer, keeping
 * what was already written where it still holds.
 */
export function resumeBlock(prior: string, exact: boolean): string {
  return exact
    ? [
        "## Your previous answer to this request was cut off",
        "Below, between the markers, is everything you had already written. Continue it from exactly the next character: output only the remaining part, with nothing before it and without repeating any of it. The two parts will be joined together as one answer.",
        "<<<ALREADY WRITTEN",
        prior,
        "ALREADY WRITTEN>>>",
      ].join("\n")
    : [
        "## Your previous answer to this request was cut off",
        "Below is what you had already written. Write the complete answer now, keeping that work where it still holds and finishing the rest.",
        "<<<ALREADY WRITTEN",
        prior,
        "ALREADY WRITTEN>>>",
      ].join("\n");
}
