import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as userService from './user.service.js'

// Mock prisma
vi.mock('@dental/database', () => {
  const prisma = {
    // Interactive transactions run their callback against the same mock client.
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
    $queryRaw: vi.fn(),
    subscription: {
      findUnique: vi.fn(),
    },
    user: {
      groupBy: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
    refreshToken: {
      deleteMany: vi.fn(),
    },
  }
  return {
    prisma,
    UserRole: {
      SUPER_ADMIN: 'SUPER_ADMIN',
      OWNER: 'OWNER',
      ADMIN: 'ADMIN',
      CLINIC_ADMIN: 'CLINIC_ADMIN',
      DOCTOR: 'DOCTOR',
      STAFF: 'STAFF',
    },
  }
})

// Mock auth service
vi.mock('./auth.service.js', () => ({
  hashPassword: vi.fn().mockResolvedValue('hashed_password'),
}))

// Mock logger
vi.mock('../utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

import { prisma } from '@dental/database'

describe('user.service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('getTenantPlanLimits', () => {
    it('should return default free plan limits when no subscription exists', async () => {
      vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null)

      const limits = await userService.getTenantPlanLimits('tenant-1')

      expect(limits).toEqual({
        maxAdmins: 1,
        maxDoctors: 3,
        maxPatients: 50,
      })
    })

    it('should return plan limits from subscription', async () => {
      vi.mocked(prisma.subscription.findUnique).mockResolvedValue({
        id: 'sub-1',
        tenantId: 'tenant-1',
        planId: 'plan-1',
        plan: {
          id: 'plan-1',
          name: 'basic',
          maxAdmins: 2,
          maxDoctors: 5,
          maxPatients: 25,
        },
      } as never)

      const limits = await userService.getTenantPlanLimits('tenant-1')

      expect(limits).toEqual({
        maxAdmins: 2,
        maxDoctors: 5,
        maxPatients: 25,
      })
    })
  })

  describe('countUsersByRole', () => {
    it('should return counts for all roles', async () => {
      vi.mocked(prisma.user.groupBy).mockResolvedValue([
        { role: 'OWNER', _count: { id: 1 } },
        { role: 'ADMIN', _count: { id: 2 } },
        { role: 'DOCTOR', _count: { id: 3 } },
      ] as never)

      const counts = await userService.countUsersByRole('tenant-1')

      expect(counts).toEqual({
        OWNER: 1,
        ADMIN: 2,
        CLINIC_ADMIN: 0,
        DOCTOR: 3,
        STAFF: 0,
      })
    })
  })

  describe('checkRoleLimitForNewUser', () => {
    it('should allow adding staff (no limit)', async () => {
      vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null)
      vi.mocked(prisma.user.groupBy).mockResolvedValue([
        { role: 'STAFF', _count: { id: 100 } },
      ] as never)

      const result = await userService.checkRoleLimitForNewUser('tenant-1', 'STAFF')

      expect(result.allowed).toBe(true)
    })

    it('should deny adding admin when limit reached', async () => {
      vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null) // free plan: 1 admin
      vi.mocked(prisma.user.groupBy).mockResolvedValue([
        { role: 'OWNER', _count: { id: 1 } },
      ] as never)

      const result = await userService.checkRoleLimitForNewUser('tenant-1', 'ADMIN')

      expect(result.allowed).toBe(false)
      expect(result.message).toContain('Admin limit reached')
    })

    it('should deny adding doctor when limit reached', async () => {
      vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null) // free plan: 3 doctors
      vi.mocked(prisma.user.groupBy).mockResolvedValue([
        { role: 'DOCTOR', _count: { id: 3 } },
      ] as never)

      const result = await userService.checkRoleLimitForNewUser('tenant-1', 'DOCTOR')

      expect(result.allowed).toBe(false)
      expect(result.message).toContain('Doctor limit reached')
    })

    it('should deny adding CLINIC_ADMIN when admin limit reached', async () => {
      vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null) // free plan: 1 admin
      vi.mocked(prisma.user.groupBy).mockResolvedValue([
        { role: 'OWNER', _count: { id: 1 } },
      ] as never)

      const result = await userService.checkRoleLimitForNewUser('tenant-1', 'CLINIC_ADMIN')

      expect(result.allowed).toBe(false)
      expect(result.message).toContain('Admin limit reached')
    })

    it('should count CLINIC_ADMIN toward admin limit', async () => {
      vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null) // free plan: 1 admin
      vi.mocked(prisma.user.groupBy).mockResolvedValue([
        { role: 'CLINIC_ADMIN', _count: { id: 1 } },
      ] as never)

      const result = await userService.checkRoleLimitForNewUser('tenant-1', 'ADMIN')

      expect(result.allowed).toBe(false)
      expect(result.message).toContain('Admin limit reached')
    })

    it('should allow adding doctor when under limit', async () => {
      vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null)
      vi.mocked(prisma.user.groupBy).mockResolvedValue([
        { role: 'DOCTOR', _count: { id: 2 } },
      ] as never)

      const result = await userService.checkRoleLimitForNewUser('tenant-1', 'DOCTOR')

      expect(result.allowed).toBe(true)
    })
  })

  describe('listUsers', () => {
    it('should list active users for tenant', async () => {
      const mockUsers = [
        { id: 'user-1', email: 'user1@test.com', firstName: 'User', lastName: 'One', pinHash: null },
        { id: 'user-2', email: 'user2@test.com', firstName: 'User', lastName: 'Two', pinHash: null },
      ]
      vi.mocked(prisma.user.findMany).mockResolvedValue(mockUsers as never)

      const users = await userService.listUsers('tenant-1')

      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenantId: 'tenant-1', isActive: true },
        })
      )
      expect(users).toEqual([
        { id: 'user-1', email: 'user1@test.com', firstName: 'User', lastName: 'One', hasPinSet: false },
        { id: 'user-2', email: 'user2@test.com', firstName: 'User', lastName: 'Two', hasPinSet: false },
      ])
    })

    it('should include inactive users when requested', async () => {
      vi.mocked(prisma.user.findMany).mockResolvedValue([])

      await userService.listUsers('tenant-1', { includeInactive: true })

      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenantId: 'tenant-1' },
        })
      )
    })
  })

  describe('getUserById', () => {
    it('should return user when found in tenant', async () => {
      const mockUser = { id: 'user-1', email: 'user1@test.com', tenantId: 'tenant-1', pinHash: null }
      vi.mocked(prisma.user.findFirst).mockResolvedValue(mockUser as never)

      const user = await userService.getUserById('tenant-1', 'user-1')

      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { id: 'user-1', tenantId: 'tenant-1' },
        select: expect.any(Object),
      })
      expect(user).toEqual({ id: 'user-1', email: 'user1@test.com', tenantId: 'tenant-1', hasPinSet: false })
    })

    it('should return null when user not found', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue(null)

      const user = await userService.getUserById('tenant-1', 'non-existent')

      expect(user).toBeNull()
    })

    it('should enforce tenant isolation (not return user from different tenant)', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue(null)

      const user = await userService.getUserById('tenant-2', 'user-from-tenant-1')

      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { id: 'user-from-tenant-1', tenantId: 'tenant-2' },
        select: expect.any(Object),
      })
      expect(user).toBeNull()
    })
  })

  describe('updateUser', () => {
    const admin = { userId: 'admin-1', role: 'ADMIN' }

    it('should update user when found in tenant', async () => {
      const mockUser = { id: 'user-1', email: 'updated@test.com', firstName: 'Updated', pinHash: null }
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'user-1', role: 'STAFF' } as never)
      vi.mocked(prisma.user.update).mockResolvedValue(mockUser as never)

      const result = await userService.updateUser(
        'tenant-1',
        'user-1',
        { email: 'updated@test.com', firstName: 'Updated' },
        admin
      )

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: { email: 'updated@test.com', firstName: 'Updated' },
        select: expect.any(Object),
      })
      expect(result).toEqual({
        ok: true,
        user: { id: 'user-1', email: 'updated@test.com', firstName: 'Updated', hasPinSet: false },
      })
    })

    it('should report not found when user not found in tenant', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue(null)

      const result = await userService.updateUser('tenant-1', 'non-existent', { firstName: 'Updated' }, admin)

      expect(result).toEqual({ ok: false, reason: 'NOT_FOUND' })
      expect(prisma.user.update).not.toHaveBeenCalled()
    })

    it('should enforce tenant isolation on update', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue(null)

      await userService.updateUser('tenant-2', 'user-from-tenant-1', { firstName: 'Hacked' }, admin)

      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { id: 'user-from-tenant-1', tenantId: 'tenant-2' },
        select: { id: true, role: true, isActive: true },
      })
      expect(prisma.user.update).not.toHaveBeenCalled()
    })

    describe('role hierarchy for email and active status', () => {
      // A requester may change another user's email or active status only when
      // that user's role is strictly lower than the requester's. The same
      // hierarchy governs role changes.
      it.each([
        ['an equal role', 'ADMIN', 'ADMIN'],
        ['a higher role', 'ADMIN', 'OWNER'],
        ['an equal role, at the top', 'OWNER', 'OWNER'],
        ['a higher role, from further down', 'CLINIC_ADMIN', 'ADMIN'],
      ])('rejects changing the email of a user with %s', async (_label, actorRole, targetRole) => {
        vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'target', role: targetRole } as never)

        const result = await userService.updateUser(
          'tenant-1',
          'target',
          { email: 'new@test.com' },
          { userId: 'actor', role: actorRole }
        )

        expect(result).toEqual({ ok: false, reason: 'FORBIDDEN' })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it.each([
        ['an equal role', 'ADMIN', 'ADMIN'],
        ['a higher role', 'ADMIN', 'OWNER'],
      ])('rejects changing the active status of a user with %s', async (_label, actorRole, targetRole) => {
        vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'target', role: targetRole } as never)

        const result = await userService.updateUser(
          'tenant-1',
          'target',
          { isActive: false },
          { userId: 'actor', role: actorRole }
        )

        expect(result).toEqual({ ok: false, reason: 'FORBIDDEN' })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it('allows changing the email and active status of a user with a strictly lower role', async () => {
        vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'target', role: 'STAFF' } as never)
        vi.mocked(prisma.user.update).mockResolvedValue({ id: 'target', pinHash: null } as never)

        const result = await userService.updateUser(
          'tenant-1',
          'target',
          { email: 'new@test.com', isActive: false },
          admin
        )

        expect(result).toMatchObject({ ok: true })
        expect(prisma.user.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: { email: 'new@test.com', isActive: false } })
        )
      })

      it('allows a user to change their own email regardless of role', async () => {
        vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'admin-1', role: 'ADMIN' } as never)
        vi.mocked(prisma.user.update).mockResolvedValue({ id: 'admin-1', pinHash: null } as never)

        const result = await userService.updateUser('tenant-1', 'admin-1', { email: 'me@test.com' }, admin)

        expect(result).toMatchObject({ ok: true })
        expect(prisma.user.update).toHaveBeenCalled()
      })

      it('treats an unrecognised requester role as the lowest, never as privileged', async () => {
        vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'target', role: 'STAFF' } as never)

        const result = await userService.updateUser(
          'tenant-1',
          'target',
          { email: 'new@test.com' },
          { userId: 'actor', role: 'SUPER_ADMIN' }
        )

        expect(result).toEqual({ ok: false, reason: 'FORBIDDEN' })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })
    })
  })

  describe('createUser', () => {
    it('should create a user with hashed password', async () => {
      const mockUser = {
        id: 'new-user',
        email: 'new@test.com',
        firstName: 'New',
        lastName: 'User',
        role: 'STAFF',
        pinHash: null,
      }
      vi.mocked(prisma.user.create).mockResolvedValue(mockUser as never)

      const user = await userService.createUser('tenant-1', {
        email: 'new@test.com',
        password: 'Password123!',
        firstName: 'New',
        lastName: 'User',
        role: 'STAFF',
      })

      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tenantId: 'tenant-1',
            email: 'new@test.com',
            passwordHash: 'hashed_password',
            role: 'STAFF',
          }),
        })
      )
      expect(user).toEqual({
        id: 'new-user',
        email: 'new@test.com',
        firstName: 'New',
        lastName: 'User',
        role: 'STAFF',
        hasPinSet: false,
      })
    })
  })

  describe('updateUserRole', () => {
    it('should prevent non-owners from promoting to OWNER', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'user-1', role: 'STAFF' } as never)

      const result = await userService.updateUserRole('tenant-1', 'user-1', 'OWNER', { userId: 'actor-1', role: 'ADMIN' })

      expect(result.success).toBe(false)
      expect(result.error).toContain('Only owners can promote')
    })

    it('should prevent changing role to SUPER_ADMIN', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'user-1', role: 'STAFF' } as never)

      const result = await userService.updateUserRole('tenant-1', 'user-1', 'SUPER_ADMIN', { userId: 'actor-1', role: 'OWNER' })

      expect(result.success).toBe(false)
      expect(result.error).toContain('Cannot set role to SUPER_ADMIN')
    })

    it('should allow owner to promote user to OWNER', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'user-1', role: 'ADMIN' } as never)
      vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null)
      vi.mocked(prisma.user.groupBy).mockResolvedValue([{ role: 'OWNER', _count: { id: 0 } }] as never)
      vi.mocked(prisma.user.update).mockResolvedValue({ id: 'user-1', role: 'OWNER' } as never)

      const result = await userService.updateUserRole('tenant-1', 'user-1', 'OWNER', { userId: 'actor-1', role: 'OWNER' })

      expect(result.success).toBe(true)
    })

    it('should skip limit check when role is not changing', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'user-1', role: 'DOCTOR' } as never)
      vi.mocked(prisma.user.update).mockResolvedValue({ id: 'user-1', role: 'DOCTOR' } as never)

      const result = await userService.updateUserRole('tenant-1', 'user-1', 'DOCTOR', { userId: 'actor-1', role: 'ADMIN' })

      // Should not check limits since role is the same
      expect(prisma.subscription.findUnique).not.toHaveBeenCalled()
      expect(prisma.user.groupBy).not.toHaveBeenCalled()
      expect(result.success).toBe(true)
    })

    describe('plan limit (#783)', () => {
      const owner = { userId: 'owner-1', role: 'OWNER' }
      const FULL_ADMINS = [{ role: 'OWNER', _count: { id: 1 } }]

      function given(target: { role: string; isActive?: boolean }, counts: unknown[]) {
        vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'user-1', isActive: true, ...target } as never)
        vi.mocked(prisma.user.count).mockResolvedValue(1)
        vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null)
        vi.mocked(prisma.user.groupBy).mockResolvedValue(counts as never)
        vi.mocked(prisma.user.update).mockResolvedValue({ id: 'user-1' } as never)
      }

      it('refuses STAFF to ADMIN on a full admin plan with PLAN_LIMIT_EXCEEDED, the count and the limit', async () => {
        given({ role: 'STAFF' }, FULL_ADMINS)

        const result = await userService.updateUserRole('tenant-1', 'user-1', 'ADMIN', owner)

        expect(result).toEqual({
          success: false,
          error: 'Admin limit reached. Your plan allows 1 admin(s). Upgrade to add more.',
          code: 'PLAN_LIMIT_EXCEEDED',
          currentCount: 1,
          limit: 1,
        })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it('refuses STAFF to OWNER on a full admin plan', async () => {
        given({ role: 'STAFF' }, FULL_ADMINS)

        const result = await userService.updateUserRole('tenant-1', 'user-1', 'OWNER', owner)

        expect(result.success).toBe(false)
        expect(result.code).toBe('PLAN_LIMIT_EXCEEDED')
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it('refuses STAFF to DOCTOR on a full doctor plan with the doctor count and limit', async () => {
        given({ role: 'STAFF' }, [{ role: 'DOCTOR', _count: { id: 3 } }])

        const result = await userService.updateUserRole('tenant-1', 'user-1', 'DOCTOR', owner)

        expect(result).toMatchObject({ success: false, code: 'PLAN_LIMIT_EXCEEDED', currentCount: 3, limit: 3 })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it.each([
        ['ADMIN', 'OWNER'],
        ['CLINIC_ADMIN', 'OWNER'],
        ['CLINIC_ADMIN', 'ADMIN'],
        ['ADMIN', 'CLINIC_ADMIN'],
      ])('lets an active %s become %s on a full admin plan without consulting the limit', async (from, to) => {
        given({ role: from }, [{ role: from, _count: { id: 1 } }])

        const result = await userService.updateUserRole('tenant-1', 'user-1', to as never, owner)

        expect(result.success).toBe(true)
        expect(prisma.subscription.findUnique).not.toHaveBeenCalled()
        expect(prisma.user.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'user-1' }, data: { role: to } })
        )
      })

      it('does not exempt an INACTIVE admin-group target: promoting it is refused on a full plan', async () => {
        given({ role: 'ADMIN', isActive: false }, FULL_ADMINS)

        const result = await userService.updateUserRole('tenant-1', 'user-1', 'OWNER', owner)

        expect(result).toMatchObject({ success: false, code: 'PLAN_LIMIT_EXCEEDED', currentCount: 1, limit: 1 })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it('does not exempt an active admin moving OUT of the group to a full DOCTOR limit', async () => {
        given({ role: 'ADMIN' }, [{ role: 'DOCTOR', _count: { id: 3 } }])

        const result = await userService.updateUserRole('tenant-1', 'user-1', 'DOCTOR', owner)

        expect(result).toMatchObject({ success: false, code: 'PLAN_LIMIT_EXCEEDED', limit: 3 })
      })

      it('still allows STAFF to ADMIN when the plan has a free admin place', async () => {
        given({ role: 'STAFF' }, [])

        const result = await userService.updateUserRole('tenant-1', 'user-1', 'ADMIN', owner)

        expect(result.success).toBe(true)
      })
    })

    describe('role hierarchy', () => {
      const HIERARCHY_ERROR = "Changing this user's role requires a higher role than theirs"

      function givenTarget(id: string, role: string) {
        vi.mocked(prisma.user.findFirst).mockResolvedValue({ id, role } as never)
        vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null)
        vi.mocked(prisma.user.groupBy).mockResolvedValue([] as never)
        vi.mocked(prisma.user.update).mockResolvedValue({ id, role: 'STAFF' } as never)
      }

      it.each([
        ['ADMIN', 'target-admin', 'ADMIN'],
        ['ADMIN', 'target-owner', 'OWNER'],
        ['ADMIN', 'actor-1', 'ADMIN'],
      ])('rejects an %s actor changing the role of %s (%s)', async (actorRole, targetId, targetRole) => {
        givenTarget(targetId, targetRole)

        const result = await userService.updateUserRole('tenant-1', targetId, 'STAFF', {
          userId: 'actor-1',
          role: actorRole,
        })

        expect(result).toEqual({ success: false, error: HIERARCHY_ERROR })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it('rejects an actor whose token role is ADMIN but who is the target, even if the stored role is lower', async () => {
        givenTarget('actor-1', 'STAFF')

        const result = await userService.updateUserRole('tenant-1', 'actor-1', 'ADMIN', {
          userId: 'actor-1',
          role: 'ADMIN',
        })

        expect(result).toEqual({ success: false, error: HIERARCHY_ERROR })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it('rejects an actor with an unrecognised role', async () => {
        givenTarget('user-1', 'STAFF')

        const result = await userService.updateUserRole('tenant-1', 'user-1', 'DOCTOR', {
          userId: 'actor-1',
          role: 'MYSTERY',
        })

        expect(result).toEqual({ success: false, error: HIERARCHY_ERROR })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it.each(['CLINIC_ADMIN', 'DOCTOR', 'STAFF'])('allows an ADMIN actor to change the role of a %s', async (targetRole) => {
        givenTarget('user-1', targetRole)

        const result = await userService.updateUserRole('tenant-1', 'user-1', 'STAFF', {
          userId: 'actor-1',
          role: 'ADMIN',
        })

        expect(result.success).toBe(true)
        expect(prisma.user.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'user-1' }, data: { role: 'STAFF' } })
        )
      })

      it.each([
        ['an ADMIN', 'target-1', 'ADMIN'],
        ['another OWNER', 'target-1', 'OWNER'],
        ['themselves', 'actor-1', 'OWNER'],
      ])('allows an OWNER actor to change the role of %s', async (_label, targetId, targetRole) => {
        givenTarget(targetId, targetRole)

        const result = await userService.updateUserRole('tenant-1', targetId, 'DOCTOR', {
          userId: 'actor-1',
          role: 'OWNER',
        })

        expect(result.success).toBe(true)
        expect(prisma.user.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: targetId }, data: { role: 'DOCTOR' } })
        )
      })
    })
  })

  describe('keeping one active OWNER per tenant', () => {
    const LAST_OWNER_ERROR = 'The clinic must keep at least one active owner'
    const owner = { userId: 'owner-1', role: 'OWNER' }

    function givenTarget(over: { id?: string; role?: string; isActive?: boolean }, otherActiveOwners: number) {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({
        id: 'owner-1',
        role: 'OWNER',
        isActive: true,
        ...over,
      } as never)
      vi.mocked(prisma.user.count).mockResolvedValue(otherActiveOwners)
      vi.mocked(prisma.subscription.findUnique).mockResolvedValue(null)
      vi.mocked(prisma.user.groupBy).mockResolvedValue([] as never)
      vi.mocked(prisma.user.update).mockResolvedValue({ id: 'owner-1', role: 'STAFF', isActive: false } as never)
    }

    describe('updateUserRole', () => {
      it('rejects lowering the only active OWNER and writes nothing', async () => {
        givenTarget({}, 0)

        const result = await userService.updateUserRole('tenant-1', 'owner-1', 'STAFF', owner)

        expect(result).toEqual({ success: false, error: LAST_OWNER_ERROR, code: 'LAST_OWNER' })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it('counts only OTHER ACTIVE OWNERs of the same tenant', async () => {
        givenTarget({}, 0)

        await userService.updateUserRole('tenant-1', 'owner-1', 'STAFF', owner)

        expect(prisma.user.count).toHaveBeenCalledWith({
          where: { tenantId: 'tenant-1', role: 'OWNER', isActive: true, id: { not: 'owner-1' } },
        })
      })

      it('locks the tenant row inside a transaction before reading the target', async () => {
        givenTarget({}, 1)
        const order: string[] = []
        vi.mocked(prisma.$queryRaw).mockImplementation((async () => {
          order.push('lock')
          return []
        }) as never)
        vi.mocked(prisma.user.findFirst).mockImplementation((async () => {
          order.push('read')
          return { id: 'owner-1', role: 'OWNER', isActive: true }
        }) as never)

        await userService.updateUserRole('tenant-1', 'owner-1', 'STAFF', owner)

        expect(prisma.$transaction).toHaveBeenCalledTimes(1)
        expect(order).toEqual(['lock', 'read'])
      })

      it('allows lowering an OWNER when another active OWNER exists', async () => {
        givenTarget({}, 1)

        const result = await userService.updateUserRole('tenant-1', 'owner-1', 'STAFF', owner)

        expect(result.success).toBe(true)
        expect(prisma.user.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'owner-1' }, data: { role: 'STAFF' } })
        )
      })

      it('does not count an inactive second OWNER: lowering the only active OWNER is still rejected', async () => {
        // The mocked count stands for "no OTHER ACTIVE owner"; the inactive one
        // is excluded by the isActive filter, asserted on the query below.
        givenTarget({}, 0)

        const result = await userService.updateUserRole('tenant-1', 'owner-1', 'ADMIN', owner)

        expect(result).toEqual({ success: false, error: LAST_OWNER_ERROR, code: 'LAST_OWNER' })
        expect(vi.mocked(prisma.user.count).mock.calls[0][0]).toMatchObject({ where: { isActive: true } })
      })

      it('does not reject OWNER to OWNER on the only OWNER', async () => {
        givenTarget({}, 0)
        vi.mocked(prisma.user.update).mockResolvedValue({ id: 'owner-1', role: 'OWNER' } as never)

        const result = await userService.updateUserRole('tenant-1', 'owner-1', 'OWNER', owner)

        expect(result.success).toBe(true)
        expect(prisma.user.count).not.toHaveBeenCalled()
      })

      it('does not reject a role change on an inactive OWNER with no other OWNER', async () => {
        givenTarget({ isActive: false }, 0)

        const result = await userService.updateUserRole('tenant-1', 'owner-1', 'STAFF', owner)

        expect(result.success).toBe(true)
        expect(prisma.user.update).toHaveBeenCalled()
      })

      it('does not apply to a non-OWNER target', async () => {
        givenTarget({ id: 'staff-1', role: 'STAFF' }, 0)

        const result = await userService.updateUserRole('tenant-1', 'staff-1', 'DOCTOR', owner)

        expect(result.success).toBe(true)
        expect(prisma.user.count).not.toHaveBeenCalled()
      })

      it('reports LAST_OWNER, not the plan limit, for a sole OWNER on a full doctor plan picking DOCTOR', async () => {
        givenTarget({}, 0)
        // Free plan allows 3 doctors and 3 exist: the limit check would refuse DOCTOR if it were reached.
        vi.mocked(prisma.user.groupBy).mockResolvedValue([
          { role: 'OWNER', _count: { id: 1 } },
          { role: 'DOCTOR', _count: { id: 3 } },
        ] as never)

        const result = await userService.updateUserRole('tenant-1', 'owner-1', 'DOCTOR', owner)

        expect(result).toEqual({ success: false, error: LAST_OWNER_ERROR, code: 'LAST_OWNER' })
        expect(prisma.subscription.findUnique).not.toHaveBeenCalled()
      })

      it('still reports the hierarchy error before LAST_OWNER for an ADMIN actor', async () => {
        givenTarget({}, 0)

        const result = await userService.updateUserRole('tenant-1', 'owner-1', 'STAFF', {
          userId: 'admin-1',
          role: 'ADMIN',
        })

        expect(result).toEqual({
          success: false,
          error: "Changing this user's role requires a higher role than theirs",
        })
      })
    })

    describe('updateUser', () => {
      it('rejects deactivating the only active OWNER and stores no field of the request', async () => {
        givenTarget({}, 0)

        const result = await userService.updateUser(
          'tenant-1',
          'owner-1',
          { isActive: false, firstName: 'Changed' },
          owner
        )

        expect(result).toEqual({ ok: false, reason: 'LAST_OWNER' })
        expect(prisma.user.update).not.toHaveBeenCalled()
      })

      it('takes the tenant lock in a transaction when deactivating', async () => {
        givenTarget({}, 1)

        await userService.updateUser('tenant-1', 'owner-1', { isActive: false }, owner)

        expect(prisma.$transaction).toHaveBeenCalledTimes(1)
        expect(prisma.$queryRaw).toHaveBeenCalledTimes(1)
      })

      it('allows deactivating an OWNER when another active OWNER exists', async () => {
        givenTarget({}, 1)

        const result = await userService.updateUser('tenant-1', 'owner-1', { isActive: false }, owner)

        expect(result.ok).toBe(true)
        expect(prisma.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: { isActive: false } }))
      })

      it('allows deactivating an already inactive OWNER', async () => {
        givenTarget({ isActive: false }, 0)

        const result = await userService.updateUser('tenant-1', 'owner-1', { isActive: false }, owner)

        expect(result.ok).toBe(true)
      })

      it('skips the lock and the count when the request does not deactivate', async () => {
        givenTarget({}, 0)

        const result = await userService.updateUser('tenant-1', 'owner-1', { firstName: 'Renamed' }, owner)

        expect(result.ok).toBe(true)
        expect(prisma.$transaction).not.toHaveBeenCalled()
        expect(prisma.user.count).not.toHaveBeenCalled()
      })

      it('does not block reactivating (isActive: true) the only OWNER', async () => {
        givenTarget({}, 0)

        const result = await userService.updateUser('tenant-1', 'owner-1', { isActive: true }, owner)

        expect(result.ok).toBe(true)
        expect(prisma.user.count).not.toHaveBeenCalled()
      })
    })

    describe('deleteUser', () => {
      it('locks the tenant row before reading the target, inside a transaction', async () => {
        const order: string[] = []
        vi.mocked(prisma.$queryRaw).mockImplementation((async () => {
          order.push('lock')
          return []
        }) as never)
        vi.mocked(prisma.user.findFirst).mockImplementation((async () => {
          order.push('read')
          return { id: 'staff-1', role: 'STAFF' }
        }) as never)
        vi.mocked(prisma.user.update).mockResolvedValue({} as never)
        vi.mocked(prisma.refreshToken.deleteMany).mockResolvedValue({ count: 0 })

        const result = await userService.deleteUser('tenant-1', 'staff-1', {
          loginUserId: 'owner-1',
          actorUserId: 'owner-1',
          role: 'OWNER',
        })

        expect(result.success).toBe(true)
        expect(prisma.$transaction).toHaveBeenCalledTimes(1)
        expect(order).toEqual(['lock', 'read'])
      })

      it('does not delete refresh tokens when the transaction rejects the delete', async () => {
        vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'o-2', role: 'OWNER' } as never)

        const result = await userService.deleteUser('tenant-1', 'o-2', {
          loginUserId: 'owner-1',
          actorUserId: 'owner-1',
          role: 'OWNER',
        })

        expect(result.success).toBe(false)
        expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled()
      })
    })
  })

  describe('deleteUser', () => {
    // The actor: the shared login's user, the effective person (the PIN profile
    // when one is active, else the login), and the effective role.
    const actor = (over: Partial<userService.UserDeleteActor> = {}): userService.UserDeleteActor => ({
      loginUserId: 'admin-1',
      actorUserId: 'admin-1',
      role: 'ADMIN',
      ...over,
    })

    it('should prevent self-deletion', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'user-1', role: 'ADMIN' } as never)

      const result = await userService.deleteUser(
        'tenant-1',
        'user-1',
        actor({ loginUserId: 'user-1', actorUserId: 'user-1' })
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('Cannot delete your own account')
      expect(prisma.user.update).not.toHaveBeenCalled()
    })

    it("rejects deleting the active PIN profile's own person", async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'person-1', role: 'STAFF' } as never)

      const result = await userService.deleteUser(
        'tenant-1',
        'person-1',
        actor({ loginUserId: 'login-1', actorUserId: 'person-1' })
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('Cannot delete your own account')
      expect(prisma.user.update).not.toHaveBeenCalled()
    })

    it('rejects deleting the account of the login in use, even when its role is lower', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'login-1', role: 'STAFF' } as never)

      const result = await userService.deleteUser(
        'tenant-1',
        'login-1',
        actor({ loginUserId: 'login-1', actorUserId: 'person-1', role: 'ADMIN' })
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('Cannot delete your own account')
      expect(prisma.user.update).not.toHaveBeenCalled()
    })

    it('should prevent deleting owners', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'user-1', role: 'OWNER' } as never)

      const result = await userService.deleteUser('tenant-1', 'user-1', actor({ role: 'OWNER' }))

      expect(result.success).toBe(false)
      expect(result.error).toContain('Cannot delete an owner')
      expect(prisma.user.update).not.toHaveBeenCalled()
    })

    it.each([
      ['an equal role', 'ADMIN', 'ADMIN'],
      ['a higher role', 'CLINIC_ADMIN', 'ADMIN'],
      ['an equal role, further down', 'DOCTOR', 'DOCTOR'],
    ])('rejects deleting a user with %s', async (_label, actorRole, targetRole) => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'target', role: targetRole } as never)

      const result = await userService.deleteUser('tenant-1', 'target', actor({ role: actorRole }))

      expect(result.success).toBe(false)
      expect(result.error).toContain('higher role')
      expect(prisma.user.update).not.toHaveBeenCalled()
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled()
    })

    it('treats an unrecognised requester role as the lowest, never as privileged', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'target', role: 'STAFF' } as never)

      const result = await userService.deleteUser('tenant-1', 'target', actor({ role: 'SUPER_ADMIN' }))

      expect(result.success).toBe(false)
      expect(prisma.user.update).not.toHaveBeenCalled()
    })

    it('should soft delete a user with a strictly lower role and invalidate their tokens', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'user-1', role: 'STAFF' } as never)
      vi.mocked(prisma.user.update).mockResolvedValue({} as never)
      vi.mocked(prisma.refreshToken.deleteMany).mockResolvedValue({ count: 1 })

      const result = await userService.deleteUser('tenant-1', 'user-1', actor())

      expect(result.success).toBe(true)
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { isActive: false },
        })
      )
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      })
    })
  })

  describe('setUserPin', () => {
    // The actor must rank strictly above the target; an unrecognised actor role
    // ranks lowest. Nothing is written unless the check passes.
    it.each([
      ['an equal role', 'ADMIN', 'ADMIN'],
      ['an equal role, at the top', 'OWNER', 'OWNER'],
      ['a higher role', 'ADMIN', 'OWNER'],
      ['a higher role, from further down', 'CLINIC_ADMIN', 'ADMIN'],
    ])('rejects resetting the PIN of a user with %s', async (_label, actorRole, targetRole) => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'target', role: targetRole } as never)

      const result = await userService.setUserPin('tenant-1', 'target', '1234', actorRole)

      expect(result).toEqual({ ok: false, reason: 'FORBIDDEN' })
      expect(prisma.user.update).not.toHaveBeenCalled()
    })

    it.each([
      ['OWNER', 'ADMIN'],
      ['ADMIN', 'CLINIC_ADMIN'],
      ['ADMIN', 'DOCTOR'],
      ['ADMIN', 'STAFF'],
    ])('lets a %s reset the PIN of a %s', async (actorRole, targetRole) => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'target', role: targetRole } as never)
      vi.mocked(prisma.user.update).mockResolvedValue({ id: 'target' } as never)

      const result = await userService.setUserPin('tenant-1', 'target', '1234', actorRole)

      expect(result).toEqual({ ok: true })
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'target' }, data: { pinHash: 'hashed_password' } })
      )
    })

    it('treats an unrecognised actor role as the lowest, never as privileged', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'target', role: 'STAFF' } as never)

      const result = await userService.setUserPin('tenant-1', 'target', '1234', 'SUPER_ADMIN')

      expect(result).toEqual({ ok: false, reason: 'FORBIDDEN' })
      expect(prisma.user.update).not.toHaveBeenCalled()
    })

    it('reports NOT_FOUND when the target is not in the tenant', async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValue(null)

      const result = await userService.setUserPin('tenant-1', 'missing', '1234', 'OWNER')

      expect(result).toEqual({ ok: false, reason: 'NOT_FOUND' })
      expect(prisma.user.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'missing', tenantId: 'tenant-1' } })
      )
      expect(prisma.user.update).not.toHaveBeenCalled()
    })
  })
})
