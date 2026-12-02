-- The Connections a Run read up to each step (#301): once it read one, Grants on its other Connections don't apply for
-- the rest of the Run (ADR-0026). Ids only; it lives as long as the step.
ALTER TABLE "run_step" ADD COLUMN "connectionsRead" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
