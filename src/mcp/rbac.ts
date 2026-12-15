/**
 * Role-based tool access. Roles are ordered; each tool needs a minimum role.
 * The server enforces this on every call (not only by hiding tools), and a
 * deployment can cap the highest role it will ever grant (MAX_ROLE), so even a
 * compromised caller cannot ask for "operator".
 */
export const ROLES = ['viewer', 'investigator', 'operator'] as const
export type Role = (typeof ROLES)[number]

export const TOOL_MIN_ROLE = {
  list_services: 'viewer',
  get_log_stats: 'viewer',
  query_logs: 'viewer',
  list_metrics: 'viewer',
  get_metrics: 'viewer',
  list_changes: 'investigator',
  get_change_diff: 'investigator',
  search_runbooks: 'investigator',
  rollback_change: 'operator',
} as const satisfies Record<string, Role>

export type ToolName = keyof typeof TOOL_MIN_ROLE

export const rank = (r: Role) => ROLES.indexOf(r)

export function isRole(x: unknown): x is Role {
  return typeof x === 'string' && (ROLES as readonly string[]).includes(x)
}

export function effectiveRole(requested: Role, maxRole: Role): Role {
  return rank(requested) <= rank(maxRole) ? requested : maxRole
}

export function canUse(role: Role, tool: ToolName): boolean {
  return rank(role) >= rank(TOOL_MIN_ROLE[tool])
}

export function grantedTools(role: Role): ToolName[] {
  return (Object.keys(TOOL_MIN_ROLE) as ToolName[]).filter((t) => canUse(role, t))
}
