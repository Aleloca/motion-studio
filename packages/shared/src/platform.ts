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
