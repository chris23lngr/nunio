-- Drift (#295, #262): a listing that finds a pinned tool's definition changed withholds it for every student until staff
-- review it. The review migration sets the class and pin and clears "withheldAt"; the runtime may only set it.
ALTER TABLE "integration_tool" ADD COLUMN "withheldAt" TIMESTAMP(3);

GRANT UPDATE ("withheldAt") ON "integration_tool" TO nunio_runtime;

-- What a listing found differing from the pins: one row per tool and definition, a removal having neither, and a
-- definition over nunio's size limit only its hash. The runtime keeps the latest few of each tool.
CREATE TABLE "integration_tool_observation" (
    "id" TEXT NOT NULL,
    "integrationKey" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "definitionHash" TEXT,
    "definition" JSONB,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "integration_tool_observation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "integration_tool_observation_definition_check" CHECK ("definitionHash" IS NOT NULL OR "definition" IS NULL),
    CONSTRAINT "integration_tool_observation_definitionHash_check" CHECK ("definitionHash" ~ '^[0-9a-f]{64}$')
);

-- A removal is seen once per tool, like each definition.
CREATE UNIQUE INDEX "integration_tool_observation_integrationKey_toolName_definitionHash_key"
  ON "integration_tool_observation"("integrationKey", "toolName", "definitionHash") NULLS NOT DISTINCT;

ALTER TABLE "integration_tool_observation" ADD CONSTRAINT "integration_tool_observation_integrationKey_fkey" FOREIGN KEY ("integrationKey") REFERENCES "integration"("key") ON DELETE RESTRICT ON UPDATE CASCADE;

GRANT SELECT, INSERT, DELETE ON "integration_tool_observation" TO nunio_runtime;
GRANT UPDATE ("lastSeenAt") ON "integration_tool_observation" TO nunio_runtime;

-- A review migration that reclassifies a tool away from `write`, the only grantable class, or deletes a write tool's
-- row ends its Grants for every student (#280). It runs as the migration role, which must bypass forced RLS on "grant"
-- (see docs/operations/environments.md).
CREATE FUNCTION "end_tool_grants"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "grant" g USING "connection" c
  WHERE g."connectionId" = c."id" AND c."integrationKey" = OLD."integrationKey" AND g."toolName" = OLD."name";
  RETURN NULL;
END;
$$;

CREATE TRIGGER "integration_tool_reclassified"
  AFTER UPDATE OF "class" ON "integration_tool"
  FOR EACH ROW WHEN (OLD."class" = 'write' AND NEW."class" <> 'write')
  EXECUTE FUNCTION "end_tool_grants"();

CREATE TRIGGER "integration_tool_deleted"
  AFTER DELETE ON "integration_tool"
  FOR EACH ROW WHEN (OLD."class" = 'write')
  EXECUTE FUNCTION "end_tool_grants"();
