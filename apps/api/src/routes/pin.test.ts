import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword } from '../services/auth.service.js'
import { sign } from 'jsonwebtoken'
import { generateToken, generateProfileToken } from '../test/tokens.js'

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret'

/** Shape of a single row of GET /api/auth/profiles. */
interface ProfileRow {
  id: string
  firstName: string
  lastName: string
  role: string
  avatar: string | null
  hasPinSet: boolean
  canSetupPin: boolean
}

describe('PIN Authentication Routes', () => {
  let tenantId: string
  let adminUserId: string
  let staffUserId: string
  let ownerUserId: string
  let adminToken: string
  let staffToken: string
  const testSlug = `test-pin-${Date.now()}`


  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: {
        name: 'Test Clinic for PIN',
        slug: testSlug,
        currency: 'USD',
        timezone: 'America/New_York',
      },
    })
    tenantId = tenant.id

    const hashedPassword = await hashPassword('Password123!')

    const adminUser = await prisma.user.create({
      data: {
        tenantId,
        email: 'admin@pin-test.com',
        firstName: 'Admin',
        lastName: 'User',
        passwordHash: hashedPassword,
        role: 'ADMIN',
      },
    })
    adminUserId = adminUser.id
    adminToken = generateToken(adminUser.id, tenantId, 'ADMIN')

    const staffUser = await prisma.user.create({
      data: {
        tenantId,
        email: 'staff@pin-test.com',
        firstName: 'Staff',
        lastName: 'User',
        passwordHash: hashedPassword,
        role: 'STAFF',
      },
    })
    staffUserId = staffUser.id
    staffToken = generateToken(staffUser.id, tenantId, 'STAFF')

    // Task #427: OWNER user with no PIN set yet, used to prove the
    // setup-pin escalation gate — a STAFF session must not be able to set
    // (or read anything about) an OWNER's PIN.
    const ownerUser = await prisma.user.create({
      data: {
        tenantId,
        email: 'owner@pin-test.com',
        firstName: 'Owner',
        lastName: 'User',
        passwordHash: hashedPassword,
        role: 'OWNER',
      },
    })
    ownerUserId = ownerUser.id
  })

  afterAll(async () => {
    await prisma.refreshToken.deleteMany({ where: { userId: { in: [adminUserId, staffUserId] } } })
    await prisma.user.deleteMany({ where: { tenantId } })
    await prisma.tenantSettings.deleteMany({ where: { tenantId } })
    await prisma.tenant.delete({ where: { id: tenantId } })
  })

  // ==========================================
  // GET /api/auth/profiles (requires JWT)
  // ==========================================

  describe('GET /api/auth/profiles', () => {
    it('should return profiles when authenticated', async () => {
      const res = await api()
        .get('/api/auth/profiles')
        .set('Authorization', `Bearer ${adminToken}`)

      expect(res.status).toBe(200)
      expect(res.body).toBeInstanceOf(Array)
      // Scoped to this suite's own fixture ids rather than asserting a raw
      // count: the endpoint returns every active tenant user, so a count is
      // order- and neighbour-dependent — any later describe that adds a
      // fixture user (task #431's agreement matrix does) would break it for
      // reasons that have nothing to do with what this test checks.
      const ids = (res.body as ProfileRow[]).map((p) => p.id)
      expect(ids).toEqual(expect.arrayContaining([adminUserId, staffUserId, ownerUserId]))
      for (const id of [adminUserId, staffUserId, ownerUserId]) {
        expect(ids.filter((candidate) => candidate === id).length, `duplicate row for ${id}`).toBe(1)
      }

      const adminRow = (res.body as ProfileRow[]).find((p) => p.id === adminUserId)
      expect(adminRow).toHaveProperty('firstName')
      expect(adminRow).toHaveProperty('lastName')
      expect(adminRow).toHaveProperty('role')
      expect(adminRow).toHaveProperty('hasPinSet')
      expect(adminRow).not.toHaveProperty('email')
      expect(adminRow).not.toHaveProperty('pinHash')
    })

    it('should return 401 without JWT', async () => {
      const res = await api().get('/api/auth/profiles')

      expect(res.status).toBe(401)
    })

    it('should exclude inactive users', async () => {
      const inactiveUser = await prisma.user.create({
        data: {
          tenantId,
          email: 'inactive@pin-test.com',
          firstName: 'Inactive',
          lastName: 'User',
          passwordHash: await hashPassword('Password123!'),
          role: 'STAFF',
          isActive: false,
        },
      })

      const res = await api()
        .get('/api/auth/profiles')
        .set('Authorization', `Bearer ${adminToken}`)

      expect(res.status).toBe(200)
      const ids = (res.body as ProfileRow[]).map((p) => p.id)
      expect(ids).not.toContain(inactiveUser.id)

      await prisma.user.delete({ where: { id: inactiveUser.id } })
    })
  })

  // ==========================================
  // PUT /api/users/:id/pin
  // ==========================================

  describe('PUT /api/users/:id/pin', () => {
    it('should allow user to set their own PIN', async () => {
      const res = await api()
        .put(`/api/users/${staffUserId}/pin`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ pin: '1234' })

      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)
    })

    it('should allow ADMIN to set PIN for another user', async () => {
      const res = await api()
        .put(`/api/users/${staffUserId}/pin`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ pin: '5678' })

      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)
    })

    it('should reject non-ADMIN setting PIN for another user', async () => {
      const res = await api()
        .put(`/api/users/${adminUserId}/pin`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ pin: '1234' })

      expect(res.status).toBe(403)
    })

    // Task #742: "self" is the effective actor (the active profile), not the
    // base login the profile runs on. The base login here is the OWNER's.
    it('should reject a STAFF profile setting the PIN of the base login (#427 class)', async () => {
      const baseOwnerToken = generateToken(ownerUserId, tenantId, 'OWNER')
      const staffProfile = generateProfileToken(staffUserId, tenantId, 'STAFF')

      const res = await api()
        .put(`/api/users/${ownerUserId}/pin`)
        .set('Authorization', `Bearer ${baseOwnerToken}`)
        .set('X-Profile-Token', staffProfile)
        .send({ pin: '4321' })

      expect(res.status).toBe(403)
      const owner = await prisma.user.findUnique({ where: { id: ownerUserId } })
      expect(owner?.pinHash).toBeNull()
    })

    it('should let a STAFF profile on the owner base login set its own PIN', async () => {
      const baseOwnerToken = generateToken(ownerUserId, tenantId, 'OWNER')
      const staffProfile = generateProfileToken(staffUserId, tenantId, 'STAFF')

      const res = await api()
        .put(`/api/users/${staffUserId}/pin`)
        .set('Authorization', `Bearer ${baseOwnerToken}`)
        .set('X-Profile-Token', staffProfile)
        .send({ pin: '2468' })

      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)
    })

    it('should let an ADMIN profile set another user PIN from Usuarios', async () => {
      const baseOwnerToken = generateToken(ownerUserId, tenantId, 'OWNER')
      const adminProfile = generateProfileToken(adminUserId, tenantId, 'ADMIN')

      const res = await api()
        .put(`/api/users/${staffUserId}/pin`)
        .set('Authorization', `Bearer ${baseOwnerToken}`)
        .set('X-Profile-Token', adminProfile)
        .send({ pin: '1357' })

      expect(res.status).toBe(200)
    })

    it('should let a base user with no profile set their own PIN (PinSetupModal flow)', async () => {
      const baseOwnerToken = generateToken(ownerUserId, tenantId, 'OWNER')

      const res = await api()
        .put(`/api/users/${ownerUserId}/pin`)
        .set('Authorization', `Bearer ${baseOwnerToken}`)
        .send({ pin: '8642' })

      expect(res.status).toBe(200)
      const owner = await prisma.user.findUnique({ where: { id: ownerUserId } })
      expect(owner?.pinHash).not.toBeNull()
      await prisma.user.update({ where: { id: ownerUserId }, data: { pinHash: null } })
    })

    it('should reject invalid PIN format', async () => {
      const res = await api()
        .put(`/api/users/${staffUserId}/pin`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ pin: '12' })

      expect(res.status).toBe(400)
    })

    it('should reject non-numeric PIN', async () => {
      const res = await api()
        .put(`/api/users/${staffUserId}/pin`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ pin: 'abcd' })

      expect(res.status).toBe(400)
    })
  })

  // ==========================================
  // POST /api/auth/pin-login (requires JWT)
  // ==========================================

  describe('POST /api/auth/pin-login', () => {
    beforeAll(async () => {
      // Ensure admin has a PIN set
      const pinHash = await hashPassword('9999')
      await prisma.user.update({
        where: { id: adminUserId },
        data: { pinHash },
      })
    })

    it('should return profileToken with correct PIN', async () => {
      const res = await api()
        .post('/api/auth/pin-login')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: adminUserId, pin: '9999' })

      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('profileToken')
      expect(res.body).not.toHaveProperty('accessToken')
      expect(res.body).not.toHaveProperty('refreshToken')
      expect(res.body.user).toHaveProperty('id', adminUserId)
      expect(res.body.user).toHaveProperty('hasPinSet', true)
      expect(res.body.user).not.toHaveProperty('pinHash')
    })

    it('should reject incorrect PIN', async () => {
      const res = await api()
        .post('/api/auth/pin-login')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: adminUserId, pin: '0000' })

      expect(res.status).toBe(401)
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS')
    })

    it('should return PIN_NOT_SET when user has no PIN', async () => {
      // Remove staff PIN
      await prisma.user.update({
        where: { id: staffUserId },
        data: { pinHash: null },
      })

      const res = await api()
        .post('/api/auth/pin-login')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: staffUserId, pin: '1234' })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('PIN_NOT_SET')
    })

    it('should reject unknown user', async () => {
      const res = await api()
        .post('/api/auth/pin-login')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: 'nonexistent-user', pin: '1234' })

      expect(res.status).toBe(401)
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS')
    })

    it('should return 401 without JWT', async () => {
      const res = await api()
        .post('/api/auth/pin-login')
        .send({ userId: adminUserId, pin: '9999' })

      expect(res.status).toBe(401)
    })

    it('should reject invalid PIN format', async () => {
      const res = await api()
        .post('/api/auth/pin-login')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: adminUserId, pin: '12' })

      expect(res.status).toBe(400)
    })
  })

  // ==========================================
  // POST /api/auth/open-profile (requires JWT) - task #743
  // ==========================================

  describe('POST /api/auth/open-profile', () => {
    let noPinUserId: string
    let pinUserId: string
    let inactiveUserId: string
    let superAdminId: string
    let otherTenantId: string
    let otherTenantUserId: string
    let patientId: string

    const openProfile = (userId: unknown, token: string = adminToken) =>
      api().post('/api/auth/open-profile').set('Authorization', `Bearer ${token}`).send({ userId })

    beforeAll(async () => {
      const hashedPassword = await hashPassword('Password123!')
      const mk = (email: string, extra: Record<string, unknown>) =>
        prisma.user.create({
          data: {
            tenantId,
            email,
            firstName: 'Open',
            lastName: 'Profile',
            passwordHash: hashedPassword,
            role: 'CLINIC_ADMIN',
            ...extra,
          },
        })
      noPinUserId = (await mk('open-nopin@pin-test.com', {})).id
      pinUserId = (await mk('open-pin@pin-test.com', { pinHash: await hashPassword('4321') })).id
      inactiveUserId = (await mk('open-inactive@pin-test.com', { isActive: false })).id
      superAdminId = (await mk('open-super@pin-test.com', { role: 'SUPER_ADMIN' })).id

      const other = await prisma.tenant.create({
        data: { name: 'Other Clinic 743', slug: `test-pin-other-${Date.now()}` },
      })
      otherTenantId = other.id
      otherTenantUserId = (
        await prisma.user.create({
          data: {
            tenantId: otherTenantId,
            email: 'open-other@pin-test.com',
            firstName: 'Other',
            lastName: 'Tenant',
            passwordHash: hashedPassword,
            role: 'STAFF',
          },
        })
      ).id

      const patient = await prisma.patient.create({
        data: { tenantId, firstName: 'Open', lastName: 'Patient' },
      })
      patientId = patient.id
    })

    afterAll(async () => {
      await prisma.patientPaymentEvent.deleteMany({ where: { payment: { patientId } } })
      await prisma.patientPayment.deleteMany({ where: { patientId } })
      await prisma.patient.deleteMany({ where: { id: patientId } })
      await prisma.user.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.tenantSettings.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.tenant.delete({ where: { id: otherTenantId } })
    })

    it('returns a profileToken and the pin-login user shape for a profile with no PIN', async () => {
      const res = await openProfile(noPinUserId)

      expect(res.status).toBe(200)
      expect(typeof res.body.profileToken).toBe('string')
      expect(res.body).not.toHaveProperty('accessToken')
      expect(res.body).not.toHaveProperty('refreshToken')
      expect(res.body.user).toEqual({
        id: noPinUserId,
        firstName: 'Open',
        lastName: 'Profile',
        role: 'CLINIC_ADMIN',
        avatar: null,
        hasPinSet: false,
      })
      expect(JSON.stringify(res.body)).not.toContain('pinHash')
    })

    it('carries the opened profile id, role and tenant in the token', async () => {
      const res = await openProfile(noPinUserId)
      const decoded = JSON.parse(
        Buffer.from(res.body.profileToken.split('.')[1], 'base64url').toString()
      )
      expect(decoded.profileUserId).toBe(noPinUserId)
      expect(decoded.role).toBe('CLINIC_ADMIN')
      expect(decoded.tenantId).toBe(tenantId)
      expect(decoded.type).toBe('profile')
    })

    it('answers 409 PIN_REQUIRED, with no token, for a profile that has a PIN', async () => {
      const res = await openProfile(pinUserId)

      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('PIN_REQUIRED')
      expect(res.body).not.toHaveProperty('profileToken')
    })

    it.each([
      ['unknown id', () => 'nonexistent-user'],
      ['inactive user', () => inactiveUserId],
      ['SUPER_ADMIN', () => superAdminId],
      ['user of another tenant', () => otherTenantUserId],
    ])('answers 401 INVALID_CREDENTIALS, with no token, for %s', async (_label, id) => {
      const res = await openProfile(id())

      expect(res.status).toBe(401)
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS')
      expect(res.body).not.toHaveProperty('profileToken')
    })

    it.each([
      ['missing userId', undefined],
      ['empty userId', ''],
      ['non-string userId', 123],
    ])('answers 400 INVALID_PAYLOAD for %s', async (_label, userId) => {
      const res = await openProfile(userId)

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('INVALID_PAYLOAD')
    })

    it('answers 401 without a base session JWT', async () => {
      const res = await api().post('/api/auth/open-profile').send({ userId: noPinUserId })

      expect(res.status).toBe(401)
      expect(res.body).not.toHaveProperty('profileToken')
    })

    it('records createdBy as the opened profile, not the base login user', async () => {
      const opened = await openProfile(noPinUserId)
      expect(opened.status).toBe(200)

      const created = await api()
        .post(`/api/patients/${patientId}/payments`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('X-Profile-Token', opened.body.profileToken)
        .send({ amount: 15, date: new Date().toISOString() })
      expect(created.status).toBe(201)

      const row = await prisma.patientPayment.findUniqueOrThrow({ where: { id: created.body.data.id } })
      expect(row.createdBy).toBe(noPinUserId)
      expect(row.createdBy).not.toBe(adminUserId)
    })

    it('pin-login without a pin is still 400 INVALID_PAYLOAD and a wrong PIN is still 401', async () => {
      const missing = await api()
        .post('/api/auth/pin-login')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: pinUserId })
      expect(missing.status).toBe(400)
      expect(missing.body.error.code).toBe('INVALID_PAYLOAD')

      const wrong = await api()
        .post('/api/auth/pin-login')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: pinUserId, pin: '0000' })
      expect(wrong.status).toBe(401)
      expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS')
    })
  })

  // ==========================================
  // POST /api/auth/setup-pin (requires JWT)
  // ==========================================

  describe('POST /api/auth/setup-pin', () => {
    it('should set PIN and return profileToken when no PIN exists', async () => {
      // Ensure staff has no PIN
      await prisma.user.update({
        where: { id: staffUserId },
        data: { pinHash: null },
      })

      const res = await api()
        .post('/api/auth/setup-pin')
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ userId: staffUserId, pin: '4321' })

      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('profileToken')
      expect(res.body.user).toHaveProperty('id', staffUserId)
      expect(res.body.user).toHaveProperty('hasPinSet', true)
    })

    it('should reject if PIN already set', async () => {
      const res = await api()
        .post('/api/auth/setup-pin')
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ userId: staffUserId, pin: '1111' })

      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('PIN_ALREADY_SET')
    })

    it('should return 401 without JWT', async () => {
      const res = await api()
        .post('/api/auth/setup-pin')
        .send({ userId: staffUserId, pin: '1234' })

      expect(res.status).toBe(401)
    })

    it('should reject invalid PIN format', async () => {
      const res = await api()
        .post('/api/auth/setup-pin')
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ userId: staffUserId, pin: 'ab' })

      expect(res.status).toBe(400)
    })

    // Task #427: setup-pin was a one-request privilege escalation — any
    // authenticated tenant user could set *any* colleague's first PIN and
    // walk away with a profileToken carrying that colleague's role. The fix
    // gates the write on isSelf || hasMinRole(ADMIN), checked before the
    // user lookup and before any write.
    it('should reject a STAFF session setting an OWNER PIN, without writing the PIN or returning a profileToken', async () => {
      const res = await api()
        .post('/api/auth/setup-pin')
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ userId: ownerUserId, pin: '7777' })

      expect(res.status).toBe(403)
      expect(res.body).toEqual({
        success: false,
        error: { message: 'Insufficient permissions', code: 'FORBIDDEN' },
      })
      expect(res.body.profileToken).toBeUndefined()

      // The gate must run before the write: prove the PIN was never
      // persisted, not merely that the response was a 403.
      const ownerAfter = await prisma.user.findUnique({ where: { id: ownerUserId } })
      expect(ownerAfter?.pinHash).toBeNull()
    })

    it('should let an ADMIN provision another user first PIN, but withhold the profileToken', async () => {
      const targetUser = await prisma.user.create({
        data: {
          tenantId,
          email: 'provisioned-target@pin-test.com',
          firstName: 'Provisioned',
          lastName: 'Target',
          passwordHash: await hashPassword('Password123!'),
          role: 'STAFF',
        },
      })
      expect(targetUser.pinHash).toBeNull()

      const res = await api()
        .post('/api/auth/setup-pin')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: targetUser.id, pin: '8642' })

      expect(res.status).toBe(200)
      expect(res.body.profileToken).toBeUndefined()
      expect(res.body.user).toHaveProperty('id', targetUser.id)
      expect(res.body.user).toHaveProperty('hasPinSet', true)

      // The PIN really was set — this is the half of the behavior that must
      // keep working.
      const targetAfter = await prisma.user.findUnique({ where: { id: targetUser.id } })
      expect(targetAfter?.pinHash).not.toBeNull()
    })
  })

  // ==========================================
  // GET /api/auth/me (hasPinSet)
  // ==========================================

  describe('GET /api/auth/me (hasPinSet)', () => {
    it('should include hasPinSet in response', async () => {
      const res = await api()
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${adminToken}`)

      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('hasPinSet')
    })

    it('should not include pinHash in response', async () => {
      const res = await api()
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${adminToken}`)

      expect(res.status).toBe(200)
      expect(res.body).not.toHaveProperty('pinHash')
    })
  })

  // ==========================================
  // Profile token in middleware
  // ==========================================

  describe('X-Profile-Token middleware', () => {
    it('should override role when valid profile token is sent', async () => {
      // First get a profile token by PIN login
      const loginRes = await api()
        .post('/api/auth/pin-login')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ userId: adminUserId, pin: '9999' })

      expect(loginRes.status).toBe(200)
      const { profileToken } = loginRes.body

      // Use profile token on an endpoint that uses requireAuth
      const res = await api()
        .get('/api/auth/profiles')
        .set('Authorization', `Bearer ${adminToken}`)
        .set('X-Profile-Token', profileToken)

      expect(res.status).toBe(200)
      expect(res.body).toBeInstanceOf(Array)
    })

    it('should return 403 with expired/invalid profile token', async () => {
      const invalidToken = sign(
        { profileUserId: adminUserId, role: 'ADMIN', tenantId, type: 'profile' },
        JWT_SECRET,
        { expiresIn: '1s' }
      )

      // Wait for token to expire
      await new Promise((r) => setTimeout(r, 1500))

      const res = await api()
        .get('/api/auth/profiles')
        .set('Authorization', `Bearer ${adminToken}`)
        .set('X-Profile-Token', invalidToken)

      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('PROFILE_TOKEN_EXPIRED')
    })
  })

  // ==========================================
  // Task #431: canSetupPin on GET /auth/profiles
  // ==========================================
  //
  // The kiosk used to offer "set up a PIN" to any profile with no PIN, then
  // hit the #427 gate on submit and tell the operator to retry a thing they
  // can never do. The fix publishes the gate's own verdict per row as
  // `canSetupPin`, computed by the same `canProvisionPin()` helper the
  // setup-pin route calls.
  //
  // The criterion below is deliberately not "the flag looks right" and not
  // "the endpoint 403s": it is that the two ALWAYS AGREE. Testing them apart
  // and eyeballing the match would pass even if each call site kept its own
  // copy of the rule and the copies drifted.
  describe('canSetupPin (task #431)', () => {
    let callerStaffId: string
    let callerStaffToken: string
    let callerAdminId: string
    let callerAdminToken: string
    let targetOwnerId: string
    let targetDoctorId: string

    const createdIds: string[] = []

    async function createFixtureUser(
      role: 'OWNER' | 'ADMIN' | 'DOCTOR' | 'STAFF',
      label: string
    ): Promise<string> {
      const user = await prisma.user.create({
        data: {
          tenantId,
          email: `${label}-431@pin-test.com`,
          firstName: label,
          lastName: '431',
          passwordHash: await hashPassword('Password123!'),
          role,
        },
      })
      createdIds.push(user.id)
      return user.id
    }

    beforeAll(async () => {
      callerStaffId = await createFixtureUser('STAFF', 'caller-staff')
      callerStaffToken = generateToken(callerStaffId, tenantId, 'STAFF')
      callerAdminId = await createFixtureUser('ADMIN', 'caller-admin')
      callerAdminToken = generateToken(callerAdminId, tenantId, 'ADMIN')
      targetOwnerId = await createFixtureUser('OWNER', 'target-owner')
      targetDoctorId = await createFixtureUser('DOCTOR', 'target-doctor')
    })

    afterAll(async () => {
      await prisma.refreshToken.deleteMany({ where: { userId: { in: createdIds } } })
      await prisma.user.deleteMany({ where: { id: { in: createdIds } } })
    })

    /** The three callers whose authority the flag has to describe. */
    function callers(): { name: string; headers: Record<string, string> }[] {
      return [
        {
          name: 'STAFF base session',
          headers: { Authorization: `Bearer ${callerStaffToken}` },
        },
        {
          name: 'ADMIN base session',
          headers: { Authorization: `Bearer ${callerAdminToken}` },
        },
        {
          // The effective role is the profile's: requireAuth overwrites
          // req.user.role from the profile token while leaving userId on the
          // base session. A STAFF terminal switched into an ADMIN profile is
          // therefore an ADMIN for this decision.
          name: 'ADMIN profile token over a STAFF base session',
          headers: {
            Authorization: `Bearer ${callerStaffToken}`,
            'X-Profile-Token': generateProfileToken(callerAdminId, tenantId, 'ADMIN'),
          },
        },
      ]
    }

    function targetIds(): string[] {
      return [callerStaffId, callerAdminId, targetOwnerId, targetDoctorId]
    }

    async function fetchProfiles(headers: Record<string, string>): Promise<ProfileRow[]> {
      const res = await api().get('/api/auth/profiles').set(headers)
      expect(res.status).toBe(200)
      return res.body as ProfileRow[]
    }

    /**
     * Attempt the write and immediately undo it, so every cell of the matrix
     * starts from the same "no PIN yet" state regardless of the previous one.
     */
    async function attemptSetupPin(headers: Record<string, string>, targetId: string) {
      const res = await api()
        .post('/api/auth/setup-pin')
        .set(headers)
        .send({ userId: targetId, pin: '2468' })
      await prisma.user.updateMany({ where: { id: targetId }, data: { pinHash: null } })
      return res
    }

    it('reports true only on the caller own row for a STAFF session', async () => {
      const rows = await fetchProfiles({ Authorization: `Bearer ${callerStaffToken}` })

      const byId = new Map(rows.map((r) => [r.id, r]))
      expect(byId.get(callerStaffId)?.canSetupPin).toBe(true)
      expect(byId.get(callerAdminId)?.canSetupPin).toBe(false)
      expect(byId.get(targetOwnerId)?.canSetupPin).toBe(false)
      expect(byId.get(targetDoctorId)?.canSetupPin).toBe(false)
      // Not a single stray true anywhere else in the tenant either.
      const allowed = rows.filter((r) => r.canSetupPin).map((r) => r.id)
      expect(allowed).toEqual([callerStaffId])
    })

    it('reports true on every row for an ADMIN session', async () => {
      const rows = await fetchProfiles({ Authorization: `Bearer ${callerAdminToken}` })

      expect(rows.length).toBeGreaterThan(1)
      expect(rows.filter((r) => !r.canSetupPin)).toEqual([])
    })

    it('reports true on every row when an ADMIN profile token is layered over a STAFF base session', async () => {
      const [, , profileCaller] = callers()
      const rows = await fetchProfiles(profileCaller.headers)

      expect(rows.length).toBeGreaterThan(1)
      expect(rows.filter((r) => !r.canSetupPin)).toEqual([])
      // The base session alone would see exactly one true — proving the
      // profile token, not the base token, decided this.
      const baseRows = await fetchProfiles({ Authorization: `Bearer ${callerStaffToken}` })
      expect(baseRows.filter((r) => r.canSetupPin).map((r) => r.id)).toEqual([callerStaffId])
    })

    it('agrees with POST /auth/setup-pin for every caller/target pair', async () => {
      const disagreements: string[] = []
      const observed: string[] = []

      for (const caller of callers()) {
        const rows = await fetchProfiles(caller.headers)
        for (const targetId of targetIds()) {
          const row = rows.find((r) => r.id === targetId)
          expect(row, `${caller.name}: no /profiles row for ${targetId}`).toBeDefined()

          const res = await attemptSetupPin(caller.headers, targetId)
          const forbidden = res.status === 403
          observed.push(`${caller.name} -> ${targetId}: canSetupPin=${row!.canSetupPin} status=${res.status}`)
          // Strict, not `forbidden === canSetupPin` inverted: an absent
          // field is `undefined`, which is unequal to both booleans and
          // would make this whole matrix pass vacuously.
          if (row!.canSetupPin !== !forbidden) {
            disagreements.push(
              `${caller.name} -> ${targetId}: canSetupPin=${row!.canSetupPin} but setup-pin returned ${res.status}`
            )
          }
          if (forbidden) {
            expect(res.body.error.code).toBe('FORBIDDEN')
          }
        }
      }

      expect(disagreements, `flag and gate disagree:\n${observed.join('\n')}`).toEqual([])
      // Guard against a vacuous pass: the matrix must have exercised both
      // verdicts, not twelve allowed cells.
      expect(observed.filter((line) => line.includes('status=403')).length).toBe(3)
    })
  })
})
