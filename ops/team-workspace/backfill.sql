-- DISCLOSURE STEP: REQUIRES SEPARATE APPROVAL AFTER enable.sql. See docs/team-workspace.md, "What backfill discloses".
-- Shares existing properties owned by current roster members with the team. Run it only after each intended member is on the
-- roster: they signed in once, or were seeded per docs/team-workspace.md (rollout step 7). It is idempotent: rerunning it
-- shares properties of members who joined later.
-- Properties owned by identities not on the roster stay private.
-- Each shared property gets a 'workspace_shared' history row attributed to system:workspace. Versions, editors and data are unchanged.
UPDATE properties SET workspace_id='reops-team'
WHERE workspace_id IS NULL
  AND owner_id IN (SELECT user_id FROM workspace_members WHERE workspace_id='reops-team');
