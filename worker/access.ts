import type { User } from '../shared/types'

/** The trusted, server-derived workspace of an authenticated request; never read from client input. */
export const workspaceId = (user: User) => user.workspace?.id ?? null

function propertyCondition(user: User, alias: string, editorsOnly: boolean) {
  const role = editorsOnly ? " AND pm.role='editor'" : ''
  return {
    sql: `(${alias}.owner_id=? OR EXISTS(SELECT 1 FROM property_members pm WHERE pm.property_id=${alias}.id AND pm.user_id=?${role}) OR (${alias}.workspace_id IS NOT NULL AND ${alias}.workspace_id=?))`,
    params: [user.id, user.id, workspaceId(user)] as unknown[],
  }
}
/** Owner, explicit property member, or a member of the property's workspace. */
export const canView = (user: User, alias = 'p') => propertyCondition(user, alias, false)
/** Owner, explicit editor grant, or a member of the property's workspace. */
export const canEdit = (user: User, alias = 'p') => propertyCondition(user, alias, true)

/**
 * Background work has no Access assertion, so it relies on the active roster recorded at sign-in.
 * `userExpression` is a trusted SQL expression or `?` placeholder for the actor being checked.
 */
export const workspaceRoster = (alias: string, userExpression: string) =>
  `(${alias}.workspace_id IS NOT NULL AND EXISTS(SELECT 1 FROM workspace_members wm JOIN workspaces w ON w.id=wm.workspace_id WHERE wm.workspace_id=${alias}.workspace_id AND wm.user_id=${userExpression} AND w.active=1))`
