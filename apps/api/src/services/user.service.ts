import { randomBytes } from 'node:crypto'
import { prisma, type Prisma, UserRole } from '@dental/database'
import { hashPassword, verifyPassword, hashToken } from './auth.service.js'
import { logger } from '../utils/logger.js'
import { ROLE_HIERARCHY } from '../middleware/auth.js'

// Fields to select from user queries (includes pinHash for hasPinSet derivation)
const USER_SELECT = {
  id: true,
  tenantId: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  avatar: true,
  phone: true,
  pinHash: true,
  emailVerified: true,
  lastLoginAt: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const

export type SafeUser = {
  id: string
  tenantId: string | null
  email: string
  firstName: string
  lastName: string
  role: UserRole
  avatar: string | null
  phone: string | null
  hasPinSet: boolean
  emailVerified: boolean
  lastLoginAt: Date | null
  isActive: boolean
  createdAt: Date
  updatedAt: Date
}

/** Strip pinHash and add hasPinSet boolean */
function toSafeUser(user: { pinHash: string | null; [key: string]: unknown }): SafeUser {
  const { pinHash, ...rest } = user
  return { ...rest, hasPinSet: !!pinHash } as SafeUser
}

/**
 * Get plan limits for a tenant
 */
export async function getTenantPlanLimits(
  tenantId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma
) {
  const subscription = await client.subscription.findUnique({
    where: { tenantId },
    include: { plan: true },
  })

  if (!subscription || !subscription.plan) {
    // No subscription = free plan limits
    return {
      maxAdmins: 1,
      maxDoctors: 3,
      maxPatients: 50,
    }
  }

  return {
    maxAdmins: subscription.plan.maxAdmins,
    maxDoctors: subscription.plan.maxDoctors,
    maxPatients: subscription.plan.maxPatients,
  }
}

/**
 * Count users by role for a tenant
 */
export async function countUsersByRole(
  tenantId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma
) {
  const counts = await client.user.groupBy({
    by: ['role'],
    where: { tenantId, isActive: true },
    _count: { id: true },
  })

  const result: Record<string, number> = {
    OWNER: 0,
    ADMIN: 0,
    CLINIC_ADMIN: 0,
    DOCTOR: 0,
    STAFF: 0,
  }

  for (const item of counts) {
    result[item.role] = item._count.id
  }

  return result
}

/**
 * Check if adding a user with a specific role would exceed plan limits
 */
export async function checkRoleLimitForNewUser(
  tenantId: string,
  role: UserRole,
  client: Prisma.TransactionClient | typeof prisma = prisma
): Promise<{ allowed: boolean; message?: string; currentCount?: number; limit?: number }> {
  const limits = await getTenantPlanLimits(tenantId, client)
  const counts = await countUsersByRole(tenantId, client)

  // Check based on role
  if (role === 'ADMIN' || role === 'OWNER' || role === 'CLINIC_ADMIN') {
    // OWNER, ADMIN, and CLINIC_ADMIN share the maxAdmins limit
    const adminCount = counts.OWNER + counts.ADMIN + counts.CLINIC_ADMIN
    if (adminCount >= limits.maxAdmins) {
      return {
        allowed: false,
        message: `Admin limit reached. Your plan allows ${limits.maxAdmins} admin(s). Upgrade to add more.`,
        currentCount: adminCount,
        limit: limits.maxAdmins,
      }
    }
  }

  if (role === 'DOCTOR') {
    if (counts.DOCTOR >= limits.maxDoctors) {
      return {
        allowed: false,
        message: `Doctor limit reached. Your plan allows ${limits.maxDoctors} doctor(s). Upgrade to add more.`,
        currentCount: counts.DOCTOR,
        limit: limits.maxDoctors,
      }
    }
  }

  // STAFF has no limit in current plan structure
  return { allowed: true }
}

/**
 * List all users for a tenant
 */
export async function listUsers(
  tenantId: string,
  options?: { limit?: number; offset?: number; includeInactive?: boolean }
): Promise<SafeUser[]> {
  const { limit = 50, offset = 0, includeInactive = false } = options || {}

  const users = await prisma.user.findMany({
    where: {
      tenantId,
      ...(includeInactive ? {} : { isActive: true }),
    },
    select: USER_SELECT,
    take: Math.min(limit, 100),
    skip: offset,
    orderBy: { createdAt: 'desc' },
  })

  return users.map(toSafeUser)
}

/**
 * Get a single user by ID (with tenant isolation)
 */
export async function getUserById(tenantId: string, userId: string): Promise<SafeUser | null> {
  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId },
    select: USER_SELECT,
  })

  return user ? toSafeUser(user) : null
}

/**
 * Create a new user for a tenant
 */
export async function createUser(
  tenantId: string,
  data: {
    email: string
    password: string
    firstName: string
    lastName: string
    role: UserRole
    phone?: string
    avatar?: string
  }
): Promise<SafeUser> {
  const { email, password, firstName, lastName, role, phone, avatar } = data

  // Hash password
  const passwordHash = await hashPassword(password)

  const user = await prisma.user.create({
    data: {
      tenantId,
      email,
      passwordHash,
      firstName,
      lastName,
      role,
      phone,
      avatar,
    },
    select: USER_SELECT,
  })

  logger.info({ userId: user.id, tenantId, role }, 'User created')

  return toSafeUser(user)
}

/**
 * Create a profile-only user (no email/password login).
 * Generates a placeholder email and random password hash so the DB schema is satisfied.
 * The user authenticates exclusively via PIN on the lock screen.
 */
export async function createProfile(
  tenantId: string,
  data: {
    firstName: string
    lastName: string
    role: UserRole
  }
): Promise<SafeUser> {
  const { firstName, lastName, role } = data

  // Generate a unique placeholder email that won't collide
  const randomId = randomBytes(8).toString('hex')
  const placeholderEmail = `profile-${randomId}@noreply.internal`

  // Random password hash — this user can never log in via email/password
  const randomPassword = randomBytes(32).toString('hex')
  const passwordHash = await hashPassword(randomPassword)

  const user = await prisma.user.create({
    data: {
      tenantId,
      email: placeholderEmail,
      passwordHash,
      firstName,
      lastName,
      role,
    },
    select: USER_SELECT,
  })

  logger.info({ userId: user.id, tenantId, role, profileOnly: true }, 'Profile created')

  return toSafeUser(user)
}

/**
 * The fields whose change is subject to the role hierarchy when made on
 * another user: the email is the account's recovery address, and the active
 * flag decides whether the account can sign in at all.
 */
const HIERARCHY_GUARDED_FIELDS = ['email', 'isActive'] as const

/** Who is making a change: the effective actor, as the route resolves it. */
export interface UserUpdateActor {
  /** The acting person — the PIN profile's user when one is active, else the login's. */
  userId: string
  /** The effective role, i.e. the PIN profile's role when one is active. */
  role: string
}

/** True when the actor's role ranks strictly above the target's; an unrecognised role ranks 0. */
function outranks(actorRole: string, targetRole: string): boolean {
  const actorRank = ROLE_HIERARCHY[actorRole as keyof typeof ROLE_HIERARCHY] ?? 0
  const targetRank = ROLE_HIERARCHY[targetRole as keyof typeof ROLE_HIERARCHY] ?? 0
  return actorRank > targetRank
}

/**
 * Serialise every change that can alter a tenant's set of active OWNERs. The
 * weaker FOR NO KEY UPDATE still excludes a second holder but, unlike FOR
 * UPDATE, does not block inserts that reference the tenant row.
 */
async function lockTenantOwners(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR NO KEY UPDATE`
}

/** True when the target is an active OWNER and no other user in the tenant is one. */
async function isLastActiveOwner(
  tx: Prisma.TransactionClient,
  tenantId: string,
  target: { id: string; role: UserRole; isActive: boolean }
): Promise<boolean> {
  if (target.role !== 'OWNER' || !target.isActive) return false
  const others = await tx.user.count({
    where: { tenantId, role: 'OWNER', isActive: true, id: { not: target.id } },
  })
  return others === 0
}

export const LAST_OWNER_MESSAGE = 'The clinic must keep at least one active owner'

export type UpdateUserResult =
  | { ok: true; user: SafeUser }
  | { ok: false; reason: 'NOT_FOUND' | 'FORBIDDEN' | 'LAST_OWNER' }

/**
 * Update a user.
 *
 * Role hierarchy: changing another user's email or active status requires the
 * actor's role to be STRICTLY higher than that user's — the same ordering
 * requireMinRole uses. Changing your own is always allowed. An unrecognised
 * role ranks below every tenant role, so it can never satisfy the check.
 *
 * "Own" means the effective actor, not the shared login: when a PIN profile is
 * active the route passes the profile's user id and role. Comparing against the
 * login's id instead would let a profile act on the login's account as if it
 * were itself.
 *
 * Deactivating the tenant's only active OWNER is refused with LAST_OWNER and
 * nothing is written, whatever else the request carries.
 */
export async function updateUser(
  tenantId: string,
  userId: string,
  data: {
    email?: string
    firstName?: string
    lastName?: string
    phone?: string
    avatar?: string
    isActive?: boolean
  },
  actor: UserUpdateActor
): Promise<UpdateUserResult> {
  if (data.isActive === false) {
    return prisma.$transaction(async (tx) => {
      await lockTenantOwners(tx, tenantId)
      return applyUserUpdate(tx, tenantId, userId, data, actor)
    })
  }
  return applyUserUpdate(prisma, tenantId, userId, data, actor)
}

async function applyUserUpdate(
  client: Prisma.TransactionClient | typeof prisma,
  tenantId: string,
  userId: string,
  data: {
    email?: string
    firstName?: string
    lastName?: string
    phone?: string
    avatar?: string
    isActive?: boolean
  },
  actor: UserUpdateActor
): Promise<UpdateUserResult> {
  // Verify user belongs to tenant
  const existing = await client.user.findFirst({
    where: { id: userId, tenantId },
    select: { id: true, role: true, isActive: true },
  })

  if (!existing) {
    return { ok: false, reason: 'NOT_FOUND' }
  }

  const touchesGuardedField = HIERARCHY_GUARDED_FIELDS.some((field) => data[field] !== undefined)
  if (touchesGuardedField && existing.id !== actor.userId) {
    if (!outranks(actor.role, existing.role)) {
      return { ok: false, reason: 'FORBIDDEN' }
    }
  }

  if (data.isActive === false && (await isLastActiveOwner(client as Prisma.TransactionClient, tenantId, existing))) {
    return { ok: false, reason: 'LAST_OWNER' }
  }

  const user = await client.user.update({
    where: { id: userId },
    data,
    select: USER_SELECT,
  })

  logger.info({ userId, tenantId }, 'User updated')

  return { ok: true, user: toSafeUser(user) }
}

/**
 * Update user role (separate function for role changes).
 *
 * Only an OWNER may change an OWNER's role, promote to OWNER, or change their
 * own role. Any other actor must rank strictly above the target and must not be
 * the target. The actor is the effective person (the PIN profile's when one is
 * active); the id check matters because a token keeps its old role until it
 * expires, so rank alone would let a just-demoted user restore themselves.
 */
export async function updateUserRole(
  tenantId: string,
  userId: string,
  newRole: UserRole,
  actor: UserUpdateActor
): Promise<{
  success: boolean
  user?: SafeUser
  error?: string
  code?: 'LAST_OWNER' | 'PLAN_LIMIT_EXCEEDED'
  currentCount?: number
  limit?: number
}> {
  return prisma.$transaction(async (tx) => {
    await lockTenantOwners(tx, tenantId)

    // Verify user belongs to tenant
    const existing = await tx.user.findFirst({
      where: { id: userId, tenantId },
      select: { id: true, role: true, isActive: true },
    })

    if (!existing) {
      return { success: false, error: 'User not found' }
    }

    // Prevent non-owners from changing roles to OWNER
    if (newRole === 'OWNER' && actor.role !== 'OWNER') {
      return { success: false, error: 'Only owners can promote users to owner' }
    }

    if (actor.role !== 'OWNER' && (existing.id === actor.userId || !outranks(actor.role, existing.role))) {
      return { success: false, error: "Changing this user's role requires a higher role than theirs" }
    }

    // Prevent changing to SUPER_ADMIN
    if (newRole === 'SUPER_ADMIN') {
      return { success: false, error: 'Cannot set role to SUPER_ADMIN' }
    }

    // Before the plan-limit check, so a sole OWNER on a full plan sees the real reason
    if (newRole !== 'OWNER' && (await isLastActiveOwner(tx, tenantId, existing))) {
      return { success: false, error: LAST_OWNER_MESSAGE, code: 'LAST_OWNER' as const }
    }

    // OWNER, ADMIN and CLINIC_ADMIN share one limit, so an active user moving inside
    // that group does not change the count and must not be refused for it.
    const sharedLimitRoles: string[] = ['OWNER', 'ADMIN', 'CLINIC_ADMIN']
    const staysInSharedGroup =
      existing.isActive && sharedLimitRoles.includes(existing.role) && sharedLimitRoles.includes(newRole)
    if (existing.role !== newRole && !staysInSharedGroup) {
      const limitCheck = await checkRoleLimitForNewUser(tenantId, newRole, tx)
      if (!limitCheck.allowed) {
        return {
          success: false,
          error: limitCheck.message,
          code: 'PLAN_LIMIT_EXCEEDED' as const,
          currentCount: limitCheck.currentCount,
          limit: limitCheck.limit,
        }
      }
    }

    const user = await tx.user.update({
      where: { id: userId },
      data: { role: newRole },
      select: USER_SELECT,
    })

    logger.info({ userId, tenantId, oldRole: existing.role, newRole }, 'User role updated')

    return { success: true, user: toSafeUser(user) }
  })
}

/** Who is deleting: both identities in play when a PIN profile is active. */
export interface UserDeleteActor {
  /** The user the access token was issued to — the shared login. */
  loginUserId: string
  /** The acting person: the PIN profile's user when one is active, else the login's. */
  actorUserId: string
  /** The effective role, i.e. the PIN profile's role when one is active. */
  role: string
}

/**
 * Soft-delete a user: deactivate them and revoke their refresh tokens.
 *
 * Refused, in this order:
 *   - the requester's own account. Both identities count: the person acting
 *     and the account of the login in use. Deleting either would leave the
 *     requester, or the terminal they are using, unable to sign in.
 *   - an OWNER (ownership has to be transferred first).
 *   - any user whose role is not STRICTLY lower than the requester's, using
 *     the same ordering as requireMinRole. An unrecognised requester role ranks
 *     below every tenant role.
 */
export async function deleteUser(
  tenantId: string,
  userId: string,
  actor: UserDeleteActor
): Promise<{ success: boolean; error?: string }> {
  const result = await prisma.$transaction(async (tx) => {
    await lockTenantOwners(tx, tenantId)

    // Verify user belongs to tenant
    const existing = await tx.user.findFirst({
      where: { id: userId, tenantId },
      select: { id: true, role: true },
    })

    if (!existing) {
      return { success: false, error: 'User not found' }
    }

    // Prevent self-deletion
    if (userId === actor.loginUserId || userId === actor.actorUserId) {
      return { success: false, error: 'Cannot delete your own account' }
    }

    // Prevent deleting owners (must transfer ownership first)
    if (existing.role === 'OWNER') {
      return { success: false, error: 'Cannot delete an owner. Transfer ownership first.' }
    }

    if (!outranks(actor.role, existing.role)) {
      return { success: false, error: 'Deleting this user requires a higher role than theirs' }
    }

    await tx.user.update({
      where: { id: userId },
      data: { isActive: false },
    })

    return { success: true }
  })

  if (!result.success) return result

  // Invalidate all refresh tokens for the deleted user
  await prisma.refreshToken.deleteMany({
    where: { userId },
  })

  logger.info({ userId, tenantId }, 'User deleted (soft)')

  return { success: true }
}

/**
 * Get user count for a tenant
 */
export async function getUserCount(tenantId: string): Promise<number> {
  return prisma.user.count({
    where: { tenantId, isActive: true },
  })
}

/**
 * Set or reset another user's 4-digit PIN. The actor's role must rank strictly
 * above the target's (same rule as updateUser/deleteUser); an unrecognised actor
 * role ranks lowest. Nothing is written when the check fails.
 */
export async function setUserPin(
  tenantId: string,
  userId: string,
  pin: string,
  actorRole: string
): Promise<{ ok: true } | { ok: false; reason: 'NOT_FOUND' | 'FORBIDDEN' }> {
  const existing = await prisma.user.findFirst({
    where: { id: userId, tenantId },
    select: { id: true, role: true },
  })

  if (!existing) {
    return { ok: false, reason: 'NOT_FOUND' }
  }

  if (!outranks(actorRole, existing.role)) {
    return { ok: false, reason: 'FORBIDDEN' }
  }

  const pinHash = await hashPassword(pin)
  await prisma.user.update({
    where: { id: userId },
    data: { pinHash },
  })

  logger.info({ userId, tenantId }, 'User PIN set')
  return { ok: true }
}

export type OwnPinProof = { currentPin?: string; currentPassword?: string }

export type OwnPinResult =
  | { ok: true }
  | { ok: false; reason: 'NOT_FOUND' | 'PROOF_REQUIRED' | 'INVALID_CREDENTIALS' }

// A first PIN needs no proof; changing or removing one needs the current PIN or
// the account password (a profile-only user has no usable password, so its PIN
// is the only proof).
async function checkOwnPinProof(
  tenantId: string,
  userId: string,
  proof: OwnPinProof
): Promise<OwnPinResult> {
  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId },
    select: { id: true, email: true, pinHash: true, passwordHash: true },
  })
  if (!user) return { ok: false, reason: 'NOT_FOUND' }
  if (!user.pinHash) return { ok: true }

  const { currentPin, currentPassword } = proof
  if (currentPin === undefined && currentPassword === undefined) {
    return { ok: false, reason: 'PROOF_REQUIRED' }
  }
  if (currentPin !== undefined && (await verifyPassword(currentPin, user.pinHash))) {
    return { ok: true }
  }
  if (
    currentPassword !== undefined &&
    !PROFILE_ONLY_EMAIL.test(user.email) &&
    (await verifyPassword(currentPassword, user.passwordHash))
  ) {
    return { ok: true }
  }
  return { ok: false, reason: 'INVALID_CREDENTIALS' }
}

/** Set or change the actor's own PIN. */
export async function setOwnPin(
  tenantId: string,
  userId: string,
  pin: string,
  proof: OwnPinProof
): Promise<OwnPinResult> {
  const check = await checkOwnPinProof(tenantId, userId, proof)
  if (!check.ok) return check
  await prisma.user.update({ where: { id: userId }, data: { pinHash: await hashPassword(pin) } })
  logger.info({ userId, tenantId }, 'Own PIN set')
  return { ok: true }
}

/** Remove the actor's own PIN. */
export async function clearOwnPin(
  tenantId: string,
  userId: string,
  proof: OwnPinProof
): Promise<OwnPinResult> {
  const check = await checkOwnPinProof(tenantId, userId, proof)
  if (!check.ok) return check
  await prisma.user.update({ where: { id: userId }, data: { pinHash: null } })
  logger.info({ userId, tenantId }, 'Own PIN removed')
  return { ok: true }
}

// The placeholder address createProfile gives a profile-only user.
const PROFILE_ONLY_EMAIL = /^profile-[0-9a-f]{16}@noreply\.internal$/

export type OwnProfile = {
  id: string
  firstName: string
  lastName: string
  role: UserRole
  email: string
  hasPinSet: boolean
  canChangePassword: boolean
}

/** The person's own record: `userId` is the effective actor, never a client-supplied id. */
export async function getOwnProfile(tenantId: string, userId: string): Promise<OwnProfile | null> {
  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId },
    select: { id: true, firstName: true, lastName: true, role: true, email: true, pinHash: true },
  })
  if (!user) return null
  return {
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    role: user.role,
    email: user.email,
    hasPinSet: !!user.pinHash,
    canChangePassword: !PROFILE_ONLY_EMAIL.test(user.email),
  }
}

export type ChangeOwnPasswordResult =
  | { ok: true }
  | { ok: false; reason: 'NOT_FOUND' | 'PASSWORD_NOT_AVAILABLE' | 'INVALID_CREDENTIALS' }

/**
 * Change the actor's own password and revoke their other refresh tokens in one
 * transaction. `keepRefreshToken` is the raw refresh token of the session making
 * the request; it survives so that session keeps working. Without it every
 * refresh token of the user is revoked.
 */
export async function changeOwnPassword(
  tenantId: string,
  userId: string,
  currentPassword: string,
  newPassword: string,
  keepRefreshToken?: string
): Promise<ChangeOwnPasswordResult> {
  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId },
    select: { id: true, email: true, passwordHash: true },
  })
  if (!user) return { ok: false, reason: 'NOT_FOUND' }
  if (PROFILE_ONLY_EMAIL.test(user.email)) return { ok: false, reason: 'PASSWORD_NOT_AVAILABLE' }

  if (!(await verifyPassword(currentPassword, user.passwordHash))) {
    return { ok: false, reason: 'INVALID_CREDENTIALS' }
  }

  const passwordHash = await hashPassword(newPassword)
  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { passwordHash } }),
    prisma.refreshToken.deleteMany({
      where: {
        userId,
        ...(keepRefreshToken ? { tokenHash: { not: hashToken(keepRefreshToken) } } : {}),
      },
    }),
  ])

  logger.info({ userId, tenantId }, 'Own password changed')

  return { ok: true }
}
