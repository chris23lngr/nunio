-- Drift (#295, #262): a listing that finds a pinned tool changed or gone withholds it until staff review it. The review
-- migration sets the class and pin and clears "withheldAt"; the runtime may only set it.
ALTER TABLE "integration_tool" ADD COLUMN "withheldAt" TIMESTAMP(3);

GRANT UPDATE ("withheldAt") ON "integration_tool" TO nunio_runtime;

-- What a listing found differing from the pins: one row per tool and definition, a removal having neither.
CREATE TABLE "integration_tool_observation" (
    "id" TEXT NOT NULL,
    "integrationKey" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "definitionHash" TEXT,
    "definition" JSONB,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "integration_tool_observation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "integration_tool_observation_definition_check" CHECK (("definitionHash" IS NULL) = ("definition" IS NULL)),
    CONSTRAINT "integration_tool_observation_definitionHash_check" CHECK ("definitionHash" ~ '^[0-9a-f]{64}$')
);

-- A removal is seen once per tool, like each definition.
CREATE UNIQUE INDEX "integration_tool_observation_integrationKey_toolName_definitionHash_key"
  ON "integration_tool_observation"("integrationKey", "toolName", "definitionHash") NULLS NOT DISTINCT;

ALTER TABLE "integration_tool_observation" ADD CONSTRAINT "integration_tool_observation_integrationKey_fkey" FOREIGN KEY ("integrationKey") REFERENCES "integration"("key") ON DELETE RESTRICT ON UPDATE CASCADE;

GRANT SELECT, INSERT ON "integration_tool_observation" TO nunio_runtime;
GRANT UPDATE ("lastSeenAt") ON "integration_tool_observation" TO nunio_runtime;

-- Ends every student's Grants on an Integration's tool (#280): when a listing finds the server dropped it, and when a
-- review migration reclassifies it away from `write`, the only grantable class. It spans students, like the other
-- SECURITY DEFINER functions, so the runtime can end them from one student's listing.
CREATE FUNCTION "end_tool_grants"("integrationKey" TEXT, "toolName" TEXT) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = public
  AS $$
    DELETE FROM "grant" g USING "connection" c
    WHERE g."connectionId" = c."id" AND c."integrationKey" = $1 AND g."toolName" = $2
  $$;
REVOKE ALL ON FUNCTION "end_tool_grants"(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "end_tool_grants"(TEXT, TEXT) TO nunio_runtime;

CREATE FUNCTION "end_reclassified_grants"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "end_tool_grants"(NEW."integrationKey", NEW."name");
  RETURN NULL;
END;
$$;

CREATE TRIGGER "integration_tool_reclassified"
  AFTER UPDATE OF "class" ON "integration_tool"
  FOR EACH ROW WHEN (OLD."class" = 'write' AND NEW."class" <> 'write')
  EXECUTE FUNCTION "end_reclassified_grants"();
