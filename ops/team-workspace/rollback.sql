-- Immediate rollback: deactivating the workspace removes team visibility on the next request and stops roster-based
-- background delivery. Team properties revert to their creator plus explicit property_members grants. No rows are deleted.
UPDATE workspaces SET active=0 WHERE id='reops-team';
-- Optional, separately approved: detach properties so a later re-enable does not share them again.
-- Each detached property gets a 'workspace_unshared' history row attributed to system:workspace.
-- UPDATE properties SET workspace_id=NULL WHERE workspace_id='reops-team';
