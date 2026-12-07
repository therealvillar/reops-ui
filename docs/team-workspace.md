# Team Workspace

**Status: approved for release.** On 2026-12-07 the user approved the one-team release, with team members allowed to edit and existing members' records backfilled. Migration `0012_team_workspace.sql` adds structure only. Behaviour changes only once an operator inserts a `workspaces` row with `ops/team-workspace/enable.sql`.

## Approved assumptions

1. **Team boundary.** The current RE:OPS Cloudflare Access application defines exactly one team. Everyone its Allow policy admits belongs to the team. This excludes everyone else in the Cloudflare account and any email domain.
2. **Permissions.** Team members can view and edit shared operational data.
3. **Existing records.** Existing records join the team through `backfill.sql`.

The workspace boundary sits outside the code in the Access policy, so widening that policy widens the team.

## Design

- **Trusted binding.** After `authenticate()` verifies the Access JWT, the issuer it checked and the Worker's configured `ACCESS_AUD` select the workspace. `workspaces` has `UNIQUE(access_issuer, access_aud)`. The workspace is never inferred from an email or a Cloudflare group claim. The client never supplies a team ID. Local development (`DEV_AUTH`) has no workspace.
- **Roster.** Each authenticated request records the actor in `workspace_members` (an `INSERT OR IGNORE`). Background work (the Cron reminder trigger, AI consent, enrichment) has no request identity, so it checks this roster against an **active** workspace.
- **Data scope vs. actor.** `properties.workspace_id` is the shared data scope. `owner_id`, `creator_id`, `updated_by`, note and reminder authors, history actors, and `property_documents.uploaded_by` remain the real individual. Nothing impersonates a common user.
- **Authorization.** `worker/access.ts` builds every property filter:
  - `canView`: owner, explicit member, or the same workspace.
  - `canEdit`: owner, editor member, or the same workspace.

  The SQL is applied in the dashboard, list, map features, duplicate check, detail, `PATCH`, notes, reminders, AI rule/jobs/retry, contracts, saved-view bin validation and notifications. Outsiders, whether another Access application, another workspace or an unlisted identity, fall back to the existing owner/member rules.
- **Shared across the team:** dashboard summaries, Kanban, map/table, property details, contacts and link notes added by roster members on team properties, property history, contract upload/download/verification, and tasks.
  - All scheduled tasks on team properties appear in every member's **Upcoming Notifications**, labelled with the scheduler's email.
  - Delivered notifications and read state stay personal to the task's creator.
- **Personal:** each user's contact book (matching suggestions), bins, map layers, saved views, the default AI rule, notifications/read state and individual `property_members` administration. Only the creator manages per-record grants.
- **Contracts.** A document's `owner_id` remains the property owner, which keeps the existing Contracted gate and 0010 trigger. `uploaded_by` records the team member who uploaded it, and the history row is signed by that uploader. A trigger refuses uploaders who are neither the owner nor an active roster member.
- **Immutability and history.**
  - A property can move from private to a workspace and back, but never between two workspaces.
  - Sharing and unsharing write `workspace_shared` / `workspace_unshared` history attributed to `system:workspace`.
  - `properties_update_history` now fires only for real record changes, so a sharing update is not misattributed to the last editor.

## Migration impact

`0012` is forward-only and additive. It does **not** edit 0010 or 0011, which are applied in production.
- **New tables:** `workspaces` and `workspace_members`.
- **New nullable columns:** `properties.workspace_id` and `property_documents.uploaded_by`.
- **New index:** `properties_workspace`.
- **New user:** `system:workspace`.
- **New triggers:** `properties_workspace_immutable`, `properties_workspace_history`, `documents_uploader`.
- **Replaced triggers:** `properties_update_history` (same body, now column-scoped), `documents_created_history` (actor is `COALESCE(uploaded_by, owner_id)`), `reminder_deliver_notification` (adds the roster condition).

No existing rows, IDs, ownership, document references or history are rewritten. Existing `property_members` grants are kept unchanged and continue to work. The test suite applies 0001–0011 to an old-schema fixture, then 0012 and the operator scripts, and checks the data and `PRAGMA foreign_key_check`.

## What backfill discloses (approval required)

Running `backfill.sql` makes the following visible to every roster member for each property owned by a roster member. Most items also become editable.
- Property data, stage, notes, the full property history (including prior values) and tasks with their notes and scheduler email.
- Verified contract PDFs, which become downloadable.
- Contacts and link notes the owner previously kept private on that property. Their contact book itself and unrelated contacts stay private.
- Existing `viewer` grants no longer limit roster members on team properties, because the workspace grants edit.

Properties owned by identities not yet on the roster stay private. Rerun the idempotent backfill once they join.

## Rollout order

1. Confirm the three assumptions and the backfill disclosure.
2. Export a private production D1 backup and verify it.
3. Rehearse `0012`, `enable.sql`, roster seeding and `backfill.sql` on an isolated copy. **Never use a Preview:** both Preview D1 bindings target production. Check row/table hashes and `PRAGMA foreign_key_check`.
4. Apply `0012` to production **before** this code reaches `main`. Workers Builds deploys `main` automatically, and the new code queries `workspace_id`/`workspace_members`, so it fails without `0012`. Old code ignores the new structure.
5. Merge and deploy the code. Without a workspace row, behaviour is identical to today.
6. With approval, run `enable.sql`. Members join the roster on their next signed-in request.
7. Seed the roster for existing users, so the backfill does not wait for each one to sign in. Seed only users whose identity is under the bound issuer **and** whose email appears in the Access application's current Allow policy, read from the Cloudflare API rather than assumed. Use their exact IDs, with no pattern:
   `INSERT OR IGNORE INTO workspace_members(workspace_id,user_id) VALUES('reops-team','<issuer>|<sub>');`
   Stop if `users` contains a human identity the policy does not admit.
8. With approval, run `backfill.sql`.

**Rollback:** `rollback.sql` sets `active=0`, which takes effect on the next request without deleting data. Team properties then revert to creator plus explicit grants. Members lose access to team properties they did not create and were not individually granted.

## Adding or removing a teammate

- **Add:** put their email in the RE:OPS Access application's Allow policy (Zero Trust, then Access, then Applications, then RE:OPS). On their first signed-in request, `authenticate()` verifies the Access token for the bound issuer and audience and adds them to `workspace_members`. They immediately see and can edit every team property. No SQL is needed.
- **Earlier private records:** if the new teammate already owned private properties from an earlier session, rerun `backfill.sql` once to share them.
- **Remove:** take their email out of the Access policy. Then run `DELETE FROM workspace_members WHERE workspace_id='reops-team' AND user_id='<issuer>|<sub>';` so background jobs stop treating them as a member.

## Hazards

- **Preview deployments** share production D1 and the same Access audience, so they see the same workspace.
- **Offboarding.** Removing someone from the Access policy blocks their requests, but their roster row remains. Their already-scheduled reminders could still deliver to their (unreachable) notification list. Run `DELETE FROM workspace_members WHERE workspace_id='reops-team' AND user_id=?` when offboarding.
- **Concurrent editing.** Team edits use the existing optimistic `version` checks. A stale edit returns a conflict instead of overwriting.
- **Contracted gate.** The gate still requires a verified contract owned by the property owner; team uploads satisfy it.
