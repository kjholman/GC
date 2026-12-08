import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { env } from "../env";
import { sanitizeStrings } from "./style";
import { recordCreditOk } from "./credit";
import { recordUsage } from "./usage";
import { assertCredit } from "../credits/limits";
import { INFERENCE_GEO, checkRegion } from "./region";
import { noteResume, partialRecorder, resumeBlock, savedPartial, watchStop, StopRequested } from "./partial";

export type ContentBlock = Anthropic.Beta.BetaContentBlockParam;


// Server-side fallback: if a request is declined by a safety classifier the API
// re-runs it on Anthropic's recommended fallback model inside the same call.
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

let client: Anthropic | null = null;
export const anthropic = () => (client ??= new Anthropic({ timeout: 20 * 60 * 1000, maxRetries: 3 }));

export function textOf(content: Anthropic.Beta.BetaContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/** One structured-output call with streaming, refusal fallback and validation. */
export async function structuredCall<S extends z.ZodType>(args: {
  schema: S;
  content: ContentBlock[];
  system?: Anthropic.Beta.BetaTextBlockParam[];
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  maxTokens?: number;
  /** "fast" for mechanical steps (cheaper model); "main" for judgement (memo, fact-check). */
  tier?: "main" | "fast";
  /** Label for spend reporting, e.g. "memo" or "fact-check". */
  step: string;
  /**
   * "structured" (default) constrains the output to the schema. "json" is the
   * fallback when the API rejects a structured request: the schema is given as
   * instructions and the answer is parsed and validated here.
   */
  mode?: "structured" | "json";
  /** Called with each top-level field name as the answer starts writing it (for live progress). */
  onSection?: (key: string) => void;
}): Promise<{ data: z.infer<S>; usage: Anthropic.Beta.BetaUsage; model: string }> {
  // Formats Anthropic can't compile into a strict grammar go straight to JSON mode
  // (validated and repaired here), and are remembered so later calls skip the failed attempt.
  if (args.mode !== "json" && TOO_COMPLEX.has(args.schema)) return structuredCall({ ...args, mode: "json" });
  try {
    return await structuredCallOnce(args);
  } catch (err) {
    if (args.mode === "json" || !isSchemaTooComplex(err)) throw err;
    console.warn(`[ai] ${args.step}: format too complex for strict output; using JSON mode`);
    TOO_COMPLEX.add(args.schema);
    return structuredCallOnce({ ...args, mode: "json" });
  }
}

const TOO_COMPLEX = new WeakSet<z.ZodType>();

/** Anthropic's 400s for output formats it can't compile ("grammar is too large", "too many union types"...). */
export function isSchemaTooComplex(err: unknown): boolean {
  if (!(err instanceof Anthropic.APIError) || err.status !== 400) return false;
  return /grammar|union types|schema.*(too|complex|large)|too many (parameters|properties)|output_config|output_format/i.test(err.message);
}

async function structuredCallOnce<S extends z.ZodType>(args: Parameters<typeof structuredCall<S>>[0]): Promise<{ data: z.infer<S>; usage: Anthropic.Beta.BetaUsage; model: string }> {
  const json = args.mode === "json";
  // The person this work is for must have AI credit left (their allowance, set by the administrator).
  await assertCredit();
  // Interrupted by a restart last time? Hand back what was written and continue from it.
  // In JSON mode the model writes only the rest, which is joined on; with a strict output
  // format the answer must be whole, so the model rewrites it from its own draft.
  let prior = await savedPartial(args.step);
  if (prior) await noteResume(args.step, prior.length);
  const base: ContentBlock[] = [
    ...args.content,
    ...(json
      ? [{ type: "text" as const, text: `Return only one JSON object, with no other text, that matches this JSON Schema exactly:\n${JSON.stringify(z.toJSONSchema(args.schema))}` }]
      : []),
  ];
  // An answer cut off by the output limit, or a connection that dropped mid-answer, is
  // continued from the text already written (same request prefix, so the cached documents
  // are read again at the cache price), rather than thrown away and paid for twice.
  for (let attempt = 0; ; attempt++) {
    const content: ContentBlock[] = [...base, ...(prior ? [{ type: "text" as const, text: resumeBlock(prior, json) }] : [])];
    const continuing = !!prior && json;
    const progress = partialRecorder(args.step, continuing ? prior! : "");
    let keep = false;
    try {
      return await streamStructured(args, content, json, continuing ? prior : null, progress);
    } catch (err) {
      const cut = err instanceof OutputCut;
      const dropped = isTransient(err);
      if (cut || dropped) keep = true;
      const sofar = progress.text();
      if ((cut || dropped) && json && attempt < MAX_CONTINUATIONS && sofar.length >= 400) {
        console.warn(`[ai] ${args.step}: ${cut ? "answer reached the output limit" : `connection lost (${describeError(err).slice(0, 120)})`}; continuing from the ${sofar.length} characters written`);
        await noteResume(args.step, sofar.length);
        prior = sofar;
        continue;
      }
      throw err;
    } finally {
      if (keep) await progress.keep();
      else await progress.clear();
    }
  }
}

/** How many times one answer may be continued after an output limit or a dropped connection. */
const MAX_CONTINUATIONS = 3;

/** The answer reached max_tokens; what it wrote is kept and continued. */
export class OutputCut extends Error {
  constructor() {
    super("The response exceeded the maximum output length.");
  }
}

/** A network failure, overload or server error mid-answer: worth continuing, not a reason to start again. */
export function isTransient(err: unknown): boolean {
  if (err instanceof Anthropic.APIConnectionError) return true;
  if (err instanceof Anthropic.APIError) return err.status == null || err.status === 429 || err.status >= 500;
  return err instanceof Error && /terminated|ECONNRESET|socket hang up|overloaded|stream ended|premature close/i.test(err.message);
}

function describeError(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

/** Usage of a request that was cut off (stopped or dropped): its input and partial output are still billed. */
function recordPartialUsage(stream: { currentMessage?: Anthropic.Beta.BetaMessage }, step: string) {
  const m = stream.currentMessage;
  if (m?.usage) {
    try {
      recordUsage(m.model, m.usage, `${step} (cut off)`);
    } catch {}
  }
}

async function streamStructured<S extends z.ZodType>(
  args: Parameters<typeof structuredCall<S>>[0],
  content: ContentBlock[],
  json: boolean,
  prior: string | null,
  progress: ReturnType<typeof partialRecorder>,
): Promise<{ data: z.infer<S>; usage: Anthropic.Beta.BetaUsage; model: string }> {
  const stream = anthropic().beta.messages.stream({
    model: args.tier === "fast" ? env.anthropicFastModel : env.anthropicModel,
    max_tokens: args.maxTokens ?? 64000,
    thinking: { type: "adaptive" },
    output_config: json ? { effort: args.effort } : { effort: args.effort, format: betaZodOutputFormat(args.schema) },
    // US-only processing (see region.ts).
    inference_geo: INFERENCE_GEO,
    betas: [FALLBACK_BETA],
    fallbacks: "default",
    ...(args.system ? { system: args.system } : {}),
    messages: [{ role: "user", content }],
  });
  stream.on("text", (delta) => progress.add(delta));
  // Section progress reads the answer from its opening brace, so it is skipped when continuing.
  if (args.onSection && !prior) {
    const scan = topLevelKeys(args.onSection);
    stream.on("text", (delta) => scan(delta));
  }
  // Stop cuts the request off at once; what it had written is kept for the next run.
  const watch = watchStop(() => stream.abort());
  let response: Anthropic.Beta.BetaMessage;
  try {
    response = await stream.finalMessage();
  } catch (err) {
    recordPartialUsage(stream, args.step);
    if (watch.stopped()) {
      await progress.keep();
      throw new StopRequested();
    }
    throw err;
  } finally {
    watch.end();
  }
  return finishStructured(args, response, json, prior);
}

/**
 * Checks, meters and parses a finished response: region, usage, stop reason, then
 * the answer itself (validated, and repaired if it is not valid JSON). Shared by
 * streamed calls and the Message Batches API.
 */
async function finishStructured<S extends z.ZodType>(
  args: Parameters<typeof structuredCall<S>>[0],
  response: Anthropic.Beta.BetaMessage,
  json: boolean,
  prior: string | null,
  opts: { batch?: boolean } = {},
): Promise<{ data: z.infer<S>; usage: Anthropic.Beta.BetaUsage; model: string }> {
  // Recorded before the region check: a response served elsewhere is still billed.
  recordUsage(response.model, response.usage, args.step, opts);
  checkRegion(response.usage, args.step);
  void recordCreditOk().catch(() => {});
  if (response.stop_reason === "refusal") {
    throw new Error("The model declined to analyse these materials. Review the documents and try again.");
  }
  if (response.stop_reason === "max_tokens") {
    // A live JSON answer is continued from what it wrote (see structuredCallOnce).
    if (json && !opts.batch) throw new OutputCut();
    throw new Error("The response exceeded the maximum output length. Try again.");
  }
  const written = textOf(response.content);
  let text = prior ? prior + written : written;
  let raw: z.infer<S>;
  const parsed = (response as { parsed_output?: unknown }).parsed_output;
  if (!json && parsed) raw = parsed as z.infer<S>;
  else if (prior && !tryParse(args.schema, text) && tryParse(args.schema, written)) {
    // The model started over instead of continuing: its own answer is complete.
    text = written;
    raw = tryParse(args.schema, written)!;
  } else {
    try {
      raw = parseLenient(args.schema, looseJson(text));
    } catch (err) {
      // A long answer with a stray comma or bad escape should not cost the whole analysis: have it repaired.
      console.error(`[ai] ${args.step}: answer was not valid JSON, repairing`, err);
      raw = await repairJson(args.schema, text, err, args.step);
    }
  }
  // House style: no em/en dashes or typographic tells in anything we store or show.
  const data = sanitizeStrings(raw);
  return { data, usage: response.usage, model: response.model };
}


// ─── Message Batches (accuracy tests) ───────────────────────────────────────

export type StructuredArgs<S extends z.ZodType> = Parameters<typeof structuredCall<S>>[0];

/**
 * The request a structured call would make, for the Message Batches API: half price,
 * results within 24 hours, no streaming. Uses the same output mode as a live call
 * (validated and repaired here), without the server-side fallback, which batches do
 * not accept.
 */
export function batchParams<S extends z.ZodType>(args: StructuredArgs<S>): Anthropic.Beta.Messages.BatchCreateParams.Request["params"] {
  const json = args.mode === "json" || TOO_COMPLEX.has(args.schema);
  return {
    model: args.tier === "fast" ? env.anthropicFastModel : env.anthropicModel,
    max_tokens: args.maxTokens ?? 64000,
    thinking: { type: "adaptive" },
    // The same output mode as the live call: a strict format where the schema compiles, and
    // JSON validated and repaired here where it is too large for strict mode (the memo).
    output_config: json ? { effort: args.effort } : { effort: args.effort, format: betaZodOutputFormat(args.schema) },
    inference_geo: INFERENCE_GEO,
    ...(args.system ? { system: args.system } : {}),
    messages: [
      {
        role: "user",
        content: json
          ? [...args.content, { type: "text", text: `Return only one JSON object, with no other text, that matches this JSON Schema exactly:\n${JSON.stringify(z.toJSONSchema(args.schema))}` }]
          : args.content,
      },
    ],
  };
}

/** Parses one batch result the way a live call would be parsed (billed at the batch rate). */
export function parseBatchMessage<S extends z.ZodType>(args: StructuredArgs<S>, message: Anthropic.Beta.BetaMessage) {
  return finishStructured(args, message, true, null, { batch: true });
}

/** The parsed answer, or null if it isn't valid. */
function tryParse<S extends z.ZodType>(schema: S, text: string): z.infer<S> | null {
  try {
    return parseLenient(schema, looseJson(text));
  } catch {
    return null;
  }
}

/**
 * Parses a model's JSON answer, forgiving the slips long outputs sometimes
 * contain: code fences, text around the object, trailing commas, raw line
 * breaks inside strings.
 */
export function looseJson(text: string): unknown {
  const body = text.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  const slice = start >= 0 && end > start ? body.slice(start, end + 1) : body;
  try {
    return JSON.parse(slice);
  } catch {
    let out = "";
    let inStr = false;
    for (let i = 0; i < slice.length; i++) {
      const ch = slice[i];
      if (inStr) {
        if (ch === "\\") { out += ch + (slice[i + 1] ?? ""); i++; continue; }
        if (ch === '"') inStr = false;
        out += ch === "\n" ? "\\n" : ch === "\r" ? "" : ch === "\t" ? "\\t" : ch;
        continue;
      }
      if (ch === '"') { inStr = true; out += ch; continue; }
      if (ch === ",") {
        // Drop a trailing comma before } or ].
        let j = i + 1;
        while (j < slice.length && /\s/.test(slice[j])) j++;
        if (slice[j] === "}" || slice[j] === "]") continue;
      }
      out += ch;
    }
    return JSON.parse(out);
  }
}

/** Asks the fast model to return the same answer as valid JSON matching the schema. */
async function repairJson<S extends z.ZodType>(schema: S, broken: string, err: unknown, step: string): Promise<z.infer<S>> {
  await assertCredit();
  const response = await anthropic().beta.messages.stream({
    model: env.anthropicFastModel,
    max_tokens: 64000,
    output_config: { effort: "low" },
    inference_geo: INFERENCE_GEO,
    messages: [
      {
        role: "user",
        content: `The JSON below could not be used: ${err instanceof Error ? err.message.slice(0, 600) : String(err)}\n\nReturn the same content as one valid JSON object that matches this JSON Schema, changing nothing except what is needed to make it valid. Return only the JSON.\n\nSchema:\n${JSON.stringify(z.toJSONSchema(schema))}\n\nJSON to fix:\n${broken}`,
      },
    ],
  }).finalMessage();
  recordUsage(response.model, response.usage, `${step} (repair)`);
  checkRegion(response.usage, `${step} (repair)`);
  return parseLenient(schema, looseJson(textOf(response.content)));
}

/** Validates, first turning null into "" wherever the schema wants text (it asks for "" when unknown). */
function parseLenient<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const first = schema.safeParse(value);
  if (first.success) return first.data as z.infer<S>;
  let fixed = false;
  for (const issue of first.error.issues) {
    if (issue.code !== "invalid_type" || issue.expected !== "string" || !issue.path.length) continue;
    let node = value as Record<PropertyKey, unknown>;
    for (const key of issue.path.slice(0, -1)) node = node?.[key as PropertyKey] as Record<PropertyKey, unknown>;
    const last = issue.path[issue.path.length - 1] as PropertyKey;
    if (node && node[last] == null) { node[last] = ""; fixed = true; }
  }
  if (!fixed) throw first.error;
  return schema.parse(value) as z.infer<S>;
}

/**
 * Watches streamed JSON and reports each top-level key as it begins, so a long
 * answer can say which part it is on. Tolerates text before the opening brace.
 */
function topLevelKeys(onKey: (key: string) => void) {
  let depth = 0;
  let inStr = false;
  let escaped = false;
  let buf = "";
  let expectingKey = false;
  let pending: string | null = null;
  return (chunk: string) => {
    for (const ch of chunk) {
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') { inStr = false; if (expectingKey && depth === 1) pending = buf; }
        else if (expectingKey && depth === 1 && buf.length < 64) buf += ch;
        continue;
      }
      if (ch === '"') { inStr = true; buf = ""; continue; }
      if (ch === "{" || ch === "[") { depth++; if (depth === 1 && ch === "{") expectingKey = true; continue; }
      if (ch === "}" || ch === "]") { depth--; continue; }
      if (depth === 1 && ch === ":" && pending) { const k = pending; pending = null; expectingKey = false; try { onKey(k); } catch {} continue; }
      if (depth === 1 && ch === ",") expectingKey = true;
    }
  };
}
