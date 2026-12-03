/** Options for recording the firm's final decision and a company's outcome (shared by the form and the server). */

export const FINAL_DECISIONS = [
  { id: "INVESTED", label: "Invested" },
  { id: "PASSED", label: "Passed" },
  { id: "LOST", label: "Lost to another investor" },
  { id: "WITHDRAWN", label: "Company withdrew or went quiet" },
] as const;
export type FinalDecision = (typeof FINAL_DECISIONS)[number]["id"];
export const FINAL_DECISION_LABEL: Record<string, string> = Object.fromEntries(FINAL_DECISIONS.map((d) => [d.id, d.label]));

export const OUTCOMES: { id: "UNKNOWN" | "ACTIVE" | "ACQUIRED" | "IPO" | "MERGED" | "WOUND_DOWN"; label: string }[] = [
  { id: "UNKNOWN", label: "Not known yet" },
  { id: "ACTIVE", label: "Active, progressing" },
  { id: "ACQUIRED", label: "Acquired" },
  { id: "IPO", label: "IPO" },
  { id: "MERGED", label: "Merged" },
  { id: "WOUND_DOWN", label: "Wound down or failed" },
];
export const OUTCOME_LABEL: Record<string, string> = Object.fromEntries(OUTCOMES.map((o) => [o.id, o.label]));

