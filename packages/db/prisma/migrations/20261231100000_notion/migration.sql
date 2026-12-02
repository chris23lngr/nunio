-- Notion (#311, #258): its official remote MCP server, signing in through nunio's CIMD client id with the scope
-- `default`. The issuer is the one Notion's Protected Resource Metadata named on 2026-12-02. Hidden until the Integration
-- injection eval passes. No tool is pinned yet: a review migration pins them from `integration-catalog observe`, and
-- until then every tool is unclassified and never offered.
INSERT INTO "integration" ("key", "name", "logo", "description", "dataNote", "status", "kind", "mcpUrl", "transport",
    "scopes", "issuers", "registration") VALUES
  ('notion', 'Notion', '/integrations/notion.svg',
   'Seiten in deinem Notion durchsuchen und lesen, nach deiner Freigabe anlegen und bearbeiten',
   'Daten werden von Notion in den USA verarbeitet', 'hidden', 'mcp', 'https://mcp.notion.com/mcp', 'http',
   ARRAY['default'], ARRAY['https://mcp.notion.com'], 'cimd');
