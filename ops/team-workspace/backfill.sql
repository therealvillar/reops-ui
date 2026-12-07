-- DISCLOSURE STEP: REQUIRES SEPARATE APPROVAL AFTER enable.sql. See docs/team-workspace.md, "What backfill discloses".
-- Shares existing properties owned by current roster members with the team. Run it only after each intended member has
-- signed in once, so they are on the roster. It is idempotent: rerunning it shares properties of members who joined later.
-- Properties owned by identities that have not signed in since enable.sql stay private.
-- Each shared property gets a 'workspace_shared' history row attributed to system:workspace. Versions, editors and data are unchanged.
UPDATE properties SET workspace_id='reops-team'
WHERE workspace_id IS NULL
  AND owner_id IN (SELECT user_id FROM workspace_members WHERE workspace_id='reops-team');
