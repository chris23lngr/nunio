-- Token refresh, Needs reconnection and Reconnect (#304).

-- The vendor's id for the account an OAuth Connection signed in to (Notion's `workspace_id`), from the first token
-- response. Reconnect refuses another account. Null when the vendor names none, or for Email, whose address is fixed.
ALTER TABLE "connection" ADD COLUMN "accountId" TEXT;

-- A Connection moves to Needs reconnection and back on Reconnect, which may also rename its account, record the id
-- of one made before ids were, or move Email's servers. Its stateCause is unauthorized, invalid_grant,
-- insufficient_scope or login_failed.
GRANT UPDATE ("state", "stateCause", "stateSince", "accountLabel", "accountId", "servers") ON "connection" TO nunio_runtime;
-- A refresh rotates the tokens under a row lock (SELECT … FOR UPDATE), and Reconnect replaces them.
GRANT UPDATE ("keyVersion", "ciphertext") ON "connection_credential" TO nunio_runtime;
