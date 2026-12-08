import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { env } from "../env";
import { db } from "../db";
import * as prompts from "./prompts";
import { VERIFIER_PROMPT } from "./verify";
import { GRADER_PROMPT, RUBRIC } from "./rubric";
import { SOURCE_GUIDANCE } from "./sources";
import { FOLLOW_UP_EXTRACT_PROMPT, FollowUpSchema } from "./followup";
import { CompetitorSweepSchema, FingerprintSchema, MemoSchema, ResearchPlanSchema, SecondOpinionSchema, VerificationSchema } from "./schema";
import { embeddingProvider } from "./embeddings";
import { RETRIEVAL_VERSION } from "../training/retrieval";

/**
 * Versions of what produces a memo, recorded with every analysis and accuracy test
 * so any memo can be traced to exactly what wrote it, and a change can be measured.
 *
 * - promptVersion: a hash of every prompt, rubric and output format. It changes
 *   whenever any of their text changes. Prompt-building functions (which insert
 *   the firm's data) are covered by PROMPT_TEMPLATE_REVISION: raise it when one
 *   of them changes in substance.
 * - configKey: the prompt version plus the models, effort, web research and
 *   retrieval settings. An accuracy test validates one configKey.
 */
export const PROMPT_TEMPLATE_REVISION = 12; // 12: verbatim research quotes, fact-check sees the team brief, decision-rule checks, correction follow-through

const hash = (s: string, n = 10) => createHash("sha256").update(s).digest("hex").slice(0, n);

let cachedPrompt: string | null = null;
export function promptVersion(): string {
  if (cachedPrompt) return cachedPrompt;
  const texts = Object.entries(prompts)
    .filter(([, v]) => typeof v === "string")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v as string}`);
  const schemas = [MemoSchema, FingerprintSchema, VerificationSchema, CompetitorSweepSchema, FollowUpSchema, SecondOpinionSchema, ResearchPlanSchema].map((s) => JSON.stringify(z.toJSONSchema(s)));
  cachedPrompt = `p${hash([...texts, VERIFIER_PROMPT, GRADER_PROMPT, FOLLOW_UP_EXTRACT_PROMPT, JSON.stringify(RUBRIC), SOURCE_GUIDANCE, ...schemas, `templates=${PROMPT_TEMPLATE_REVISION}`].join("\n\u0000"), 8)}`;
  return cachedPrompt;
}

export type ModelConfig = {
  model: string;
  fastModel: string;
  effort: string;
  promptVersion: string;
  webResearch: boolean;
  retrieval: string;
  embeddings: string | null;
};

export function currentConfig(): ModelConfig {
  return {
    model: env.anthropicModel,
    fastModel: env.anthropicFastModel,
    effort: env.analysisEffort,
    promptVersion: promptVersion(),
    webResearch: env.webResearchEnabled,
    retrieval: RETRIEVAL_VERSION,
    embeddings: embeddingProvider()?.model ?? null,
  };
}

/** Everything that changes the memo, in one short key. */
export function configKey(c: ModelConfig = currentConfig()): string {
  return `c${hash(JSON.stringify([c.model, c.fastModel, c.effort, c.promptVersion, c.webResearch, c.retrieval, c.embeddings]), 8)}`;
}

export function describeConfig(c: ModelConfig): string {
  return `${c.model} (${c.effort} effort), research on ${c.fastModel}, prompts ${c.promptVersion}, retrieval ${c.retrieval}${c.embeddings ? ` with ${c.embeddings}` : ""}`;
}

/**
 * Model IDs must name one fixed model version. An alias that moves to a newer
 * model on its own ("latest") would change GAIA's judgement without a test.
 */
export function modelPinIssues(c: ModelConfig = currentConfig()): string[] {
  const out: string[] = [];
  for (const [what, id] of [["ANTHROPIC_MODEL", c.model], ["ANTHROPIC_FAST_MODEL", c.fastModel]] as const) {
    if (/latest|preview|^claude-?$/i.test(id) || !/^claude-[a-z]+-\d/.test(id)) out.push(`${what} is "${id}", which is not a fixed model version. Set it to an exact model ID such as claude-opus-5-5.`);
  }
  return out;
}

export type EvaluationStatus = {
  configKey: string;
  config: ModelConfig;
  /** The latest finished accuracy test of exactly this configuration. */
  validatedBy: { id: string; label: string; agreement: number | null; completedAt: Date | null } | null;
  /** The best finished test of any earlier configuration, for comparison. */
  previous: { id: string; label: string; agreement: number | null; configKey: string | null; completedAt: Date | null } | null;
  /** Agreement must not fall more than this far below the previous configuration's. */
  passed: boolean | null;
  pinIssues: string[];
};

/** Allowed drop in agreement, in percentage points, before a new configuration counts as worse. */
export const AGREEMENT_TOLERANCE = 0.05;

/** Whether the configuration now in use has been through an accuracy test, and how it compared. */
export async function evaluationStatus(): Promise<EvaluationStatus> {
  const config = currentConfig();
  const key = configKey(config);
  const runs = await db.backtestRun.findMany({
    where: { status: "COMPLETE" },
    orderBy: { completedAt: "desc" },
    take: 50,
    select: { id: true, label: true, metrics: true, configKey: true, completedAt: true },
  });
  const agreement = (m: unknown) => (m && typeof m === "object" && "agreement" in m ? Number((m as { agreement: number }).agreement) : null);
  const mine = runs.find((r) => r.configKey === key) ?? null;
  const other = runs.find((r) => r.configKey && r.configKey !== key) ?? null;
  const a = mine ? agreement(mine.metrics) : null;
  const b = other ? agreement(other.metrics) : null;
  return {
    configKey: key,
    config,
    validatedBy: mine ? { id: mine.id, label: mine.label, agreement: a, completedAt: mine.completedAt } : null,
    previous: other ? { id: other.id, label: other.label, agreement: b, configKey: other.configKey, completedAt: other.completedAt } : null,
    passed: a == null ? null : b == null ? true : a >= b - AGREEMENT_TOLERANCE,
    pinIssues: modelPinIssues(config),
  };
}
