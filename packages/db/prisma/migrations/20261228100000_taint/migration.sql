-- The Connections a Chat read (#297): once it read one, Grants on its other Connections don't apply for the rest of
-- the Chat. Disconnect removes the Connection's rows with it.
CREATE TABLE "chat_connection_read" (
  "chatId" TEXT NOT NULL,
  "connectionId" TEXT NOT NULL,
  "studentId" TEXT NOT NULL,
  PRIMARY KEY ("chatId", "connectionId"),
  FOREIGN KEY ("chatId", "studentId") REFERENCES "chat"("id", "studentId") ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY ("connectionId", "studentId") REFERENCES "connection"("id", "studentId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "chat_connection_read_connectionId_idx" ON "chat_connection_read"("connectionId");

GRANT SELECT, INSERT, DELETE ON "chat_connection_read" TO nunio_runtime;
ALTER TABLE "chat_connection_read" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "chat_connection_read" FORCE ROW LEVEL SECURITY;
CREATE POLICY "owner" ON "chat_connection_read" USING ("studentId" = current_setting('app.owner_id', true));

-- The other Connections read before an Integration write that made it ask instead of acting on its Grant.
ALTER TABLE "approval" ADD COLUMN "taintedBy" JSONB;
