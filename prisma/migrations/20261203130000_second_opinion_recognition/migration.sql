-- Independent second assessment on borderline deals.
ALTER TABLE "Analysis" ADD COLUMN "secondOpinion" JSONB;

-- Accuracy tests: whether the model already knew how the company turned out.
ALTER TABLE "BacktestResult" ADD COLUMN "recognised" BOOLEAN;
