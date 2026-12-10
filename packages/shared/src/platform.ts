import { z } from 'zod';

export const workspaceRoleSchema = z.enum(['admin', 'member', 'viewer']);
export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>;

export const userSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  isAdmin: z.boolean(),
  disabled: z.boolean(),
  totpEnabled: z.boolean(),
});
export type User = z.infer<typeof userSchema>;
/** What the admin list shows: the same fields as `User`. */
export type UserView = User;

export const sessionViewSchema = z.object({
  userId: z.string(),
  user: userSchema,
  totpVerified: z.boolean(),
  expiresAt: z.number().int(),
});
export type SessionView = z.infer<typeof sessionViewSchema>;

export const workspaceViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number().int(),
  createdBy: z.string(),
});
export type WorkspaceView = z.infer<typeof workspaceViewSchema>;

export const memberViewSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  role: workspaceRoleSchema,
  addedAt: z.number().int(),
});
export type MemberView = z.infer<typeof memberViewSchema>;

export const auditActorTypeSchema = z.enum(['user', 'agent', 'plugin', 'client', 'system']);
export type AuditActorType = z.infer<typeof auditActorTypeSchema>;

export const auditEntryInputSchema = z.object({
  actorType: auditActorTypeSchema,
  actorId: z.string().nullable().optional(),
  actorLabel: z.string(),
  workspaceId: z.string().nullable().optional(),
  /** Dotted action name, e.g. `auth.login`, `workspace.member_set`. Never carries secret values. */
  action: z.string(),
  target: z.string().nullable().optional(),
  details: z.record(z.string(), z.unknown()).nullable().optional(),
  ip: z.string().nullable().optional(),
  client: z.string().nullable().optional(),
  costUsd: z.number().nullable().optional(),
});
export type AuditEntryInput = z.infer<typeof auditEntryInputSchema>;

export const auditEntrySchema = z.object({
  id: z.number().int(),
  at: z.number().int(),
  actorType: auditActorTypeSchema,
  actorId: z.string().nullable(),
  actorLabel: z.string(),
  workspaceId: z.string().nullable(),
  action: z.string(),
  target: z.string().nullable(),
  details: z.record(z.string(), z.unknown()).nullable(),
  ip: z.string().nullable(),
  client: z.string().nullable(),
  costUsd: z.number().nullable(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;
