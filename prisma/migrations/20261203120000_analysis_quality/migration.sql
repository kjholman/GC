-- Prompt and configuration versions recorded with each analysis.
ALTER TABLE "Analysis" ADD COLUMN "promptVersion" TEXT;
ALTER TABLE "Analysis" ADD COLUMN "configKey" TEXT;
-- Reliability of the web sources the research used, and the registry data consulted.
ALTER TABLE "Analysis" ADD COLUMN "sourceQuality" JSONB;
ALTER TABLE "Analysis" ADD COLUMN "registryData" TEXT;

-- Evaluation suite: repeats, batch processing, automated grading, configuration.
ALTER TABLE "BacktestRun" ADD COLUMN "repeats" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "BacktestRun" ADD COLUMN "useBatch" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BacktestRun" ADD COLUMN "gradeMemos" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "BacktestRun" ADD COLUMN "batchState" JSONB;
ALTER TABLE "BacktestRun" ADD COLUMN "promptVersion" TEXT;
ALTER TABLE "BacktestRun" ADD COLUMN "configKey" TEXT;
ALTER TABLE "BacktestRun" ADD COLUMN "costUsd" DOUBLE PRECISION;
ALTER TABLE "BacktestResult" ADD COLUMN "attempt" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "BacktestResult" ADD COLUMN "grade" JSONB;
ALTER TABLE "BacktestResult" ADD COLUMN "gradeScore" DOUBLE PRECISION;

-- Partner grades on the memo rubric.
ALTER TABLE "AnalysisFeedback" ADD COLUMN "rubric" JSONB;

-- Automated grades of live memos (used to check the grader against partner grades).
CREATE TABLE "MemoGrade" (
    "id" TEXT NOT NULL,
    "analysisId" TEXT NOT NULL,
    "graderVersion" TEXT NOT NULL,
    "scores" JSONB NOT NULL,
    "overall" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MemoGrade_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MemoGrade_analysisId_idx" ON "MemoGrade"("analysisId");
ALTER TABLE "MemoGrade" ADD CONSTRAINT "MemoGrade_analysisId_fkey" FOREIGN KEY ("analysisId") REFERENCES "Analysis"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- What the firm finally decided on a deal, and how it turned out.
ALTER TABLE "Deal" ADD COLUMN "finalDecision" TEXT;
ALTER TABLE "Deal" ADD COLUMN "decidedAt" TIMESTAMP(3);
ALTER TABLE "Deal" ADD COLUMN "decisionNote" TEXT;
ALTER TABLE "Deal" ADD COLUMN "outcome" "PortfolioOutcome";
ALTER TABLE "Deal" ADD COLUMN "outcomeNotes" TEXT;
ALTER TABLE "Deal" ADD COLUMN "outcomeUpdatedAt" TIMESTAMP(3);
ALTER TABLE "Deal" ADD COLUMN "decisionById" TEXT;

-- Embeddings for retrieval by meaning (optional provider).
ALTER TABLE "Deal" ADD COLUMN "embedding" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[];
ALTER TABLE "Deal" ADD COLUMN "embeddingKey" TEXT;
ALTER TABLE "HistoricalDeal" ADD COLUMN "embedding" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[];
ALTER TABLE "HistoricalDeal" ADD COLUMN "embeddingKey" TEXT;
ALTER TABLE "Exemplar" ADD COLUMN "embedding" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[];
ALTER TABLE "Exemplar" ADD COLUMN "embeddingKey" TEXT;
ALTER TABLE "PortfolioCompany" ADD COLUMN "embedding" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[];
ALTER TABLE "PortfolioCompany" ADD COLUMN "embeddingKey" TEXT;
