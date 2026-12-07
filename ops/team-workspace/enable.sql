-- REQUIRES EXPLICIT APPROVAL OF THE TEAM BOUNDARY. Never run from migrations/ or against a Preview database.
-- Prerequisite: migrations/0012_team_workspace.sql is applied and a private D1 backup has been verified.
-- Binds one team to the production RE:OPS Cloudflare Access application (issuer plus audience from wrangler.jsonc).
-- Everyone that application's Allow policy admits joins the roster on their next request.
-- From then on, new properties they create are visible to and editable by the whole team.
-- Existing properties stay private until backfill.sql runs with separate approval.
-- Rollback: rollback.sql (sets active=0; no rows are deleted).
INSERT INTO workspaces(id,name,access_issuer,access_aud)
VALUES('reops-team','RE:OPS Team','https://anthonyvillar.cloudflareaccess.com','997b58952c9e2460e1ca50a4b39b5fc5bb979653b7982448c9e79b3fe71a8919');
