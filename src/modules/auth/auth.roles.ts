/** Who may do what. The server checks these on every call; the dashboard only uses them to choose its menus. */
export const STAFF_ROLES = ["owner", "admin", "editor", "support"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
export type Role = StaffRole | "author";

export const PERMISSIONS = [
  "authors.view", // overview, author list and details, "needs attention"
  "authors.support", // login links, retry a build, sync from GHL
  "authors.manage", // plan and access changes, switching a login off
  "plans", // plans and payment links
  "content", // texts, pictures, SEO and settings of the AuthorsARC website
  "team", // staff logins and their roles
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const GRANTS: Record<StaffRole, readonly Permission[]> = {
  owner: PERMISSIONS,
  admin: ["authors.view", "authors.support", "authors.manage", "plans", "content"],
  editor: ["content"],
  support: ["authors.view", "authors.support"],
};

export const isStaffRole = (role: unknown): role is StaffRole => STAFF_ROLES.includes(role as StaffRole);
/** Authors and unknown roles get nothing here: an author's own routes check the "author" role instead. */
export const permissionsOf = (role: string): readonly Permission[] => (isStaffRole(role) ? GRANTS[role] : []);
export const can = (role: string, permission: Permission): boolean => permissionsOf(role).includes(permission);
