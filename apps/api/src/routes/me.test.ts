import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword, hashToken, verifyPassword } from '../services/auth.service.js'
import { createProfile } from '../services/user.service.js'
import { generateToken, generateProfileToken } from '../test/tokens.js'
import { changePasswordRateLimitStore } from './me.js'
import { pinLoginTargetRateLimitStore, pinLoginSessionRateLimitStore } from './auth.js'

const PASSWORD = 'Password123!'
const ROLES = ['OWNER', 'ADMIN', 'CLINIC_ADMIN', 'DOCTOR', 'STAFF'] as const
type Role = (typeof ROLES)[number]

describe('Me (own profile) routes — #742', () => {
  let tenantId: string
  const slug = `test-me-${Date.now()}`
  const users = {} as Record<Role, { id: string; email: string; token: string }>
  let profileOnlyId: string

  const auth = (role: Role) => ({ Authorization: `Bearer ${users[role].token}` })

  const seedRefreshToken = async (userId: string, plain: string) =>
    prisma.refreshToken.create({
      data: { userId, tokenHash: hashToken(plain), expiresAt: new Date(Date.now() + 3600_000) },
    })

  const resetUser = async (role: Role) => {
    await prisma.user.update({
      where: { id: users[role].id },
      data: { firstName: `First${role}`, lastName: `Last${role}`, passwordHash: await hashPassword(PASSWORD), pinHash: null },
    })
  }

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: { name: 'Test Clinic for Me', slug, currency: 'USD', timezone: 'America/New_York' },
    })
    tenantId = tenant.id
    const passwordHash = await hashPassword(PASSWORD)
    for (const role of ROLES) {
      const email = `${role.toLowerCase()}@me-test.com`
      const u = await prisma.user.create({
        data: { tenantId, email, firstName: `First${role}`, lastName: `Last${role}`, passwordHash, role },
      })
      users[role] = { id: u.id, email, token: generateToken(u.id, tenantId, role) }
    }
    const profile = await createProfile(tenantId, { firstName: 'Kiosk', lastName: 'Only', role: 'STAFF' })
    profileOnlyId = profile.id
  })

  beforeEach(async () => {
    await changePasswordRateLimitStore.resetAll()
    await pinLoginTargetRateLimitStore.resetAll()
    await pinLoginSessionRateLimitStore.resetAll()
    await prisma.refreshToken.deleteMany({ where: { user: { tenantId } } })
    for (const role of ROLES) await resetUser(role)
  })

  afterAll(async () => {
    await prisma.refreshToken.deleteMany({ where: { user: { tenantId } } })
    await prisma.user.deleteMany({ where: { tenantId } })
    await prisma.tenantSettings.deleteMany({ where: { tenantId } })
    await prisma.tenant.delete({ where: { id: tenantId } })
  })

  describe('auth', () => {
    it('rejects unauthenticated requests with 401', async () => {
      expect((await api().get('/api/me')).status).toBe(401)
      expect((await api().patch('/api/me').send({ firstName: 'X' })).status).toBe(401)
      expect((await api().put('/api/me/password').send({})).status).toBe(401)
    })
  })

  describe('GET /api/me', () => {
    it.each(ROLES)('returns the own profile for %s', async (role) => {
      const res = await api().get('/api/me').set(auth(role))
      expect(res.status).toBe(200)
      expect(res.body.data).toMatchObject({
        id: users[role].id,
        firstName: `First${role}`,
        lastName: `Last${role}`,
        role,
        email: users[role].email,
        hasPinSet: false,
        canChangePassword: true,
      })
      expect(JSON.stringify(res.body)).not.toContain('passwordHash')
      expect(JSON.stringify(res.body)).not.toContain('pinHash')
    })

    it('reports hasPinSet true once a PIN hash exists', async () => {
      await prisma.user.update({ where: { id: users.DOCTOR.id }, data: { pinHash: 'x'.repeat(20) } })
      const res = await api().get('/api/me').set(auth('DOCTOR'))
      expect(res.body.data.hasPinSet).toBe(true)
      expect(res.body.data.pinHash).toBeUndefined()
      await prisma.user.update({ where: { id: users.DOCTOR.id }, data: { pinHash: null } })
    })

    it('reports canChangePassword false for a profile-only user', async () => {
      const token = generateToken(users.OWNER.id, tenantId, 'OWNER')
      const res = await api()
        .get('/api/me')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Profile-Token', generateProfileToken(profileOnlyId, tenantId, 'STAFF'))
      expect(res.status).toBe(200)
      expect(res.body.data.id).toBe(profileOnlyId)
      expect(res.body.data.canChangePassword).toBe(false)
    })

    it('returns the STAFF profile, not the OWNER base login, when a profile token is active', async () => {
      const res = await api()
        .get('/api/me')
        .set(auth('OWNER'))
        .set('X-Profile-Token', generateProfileToken(users.STAFF.id, tenantId, 'STAFF'))
      expect(res.status).toBe(200)
      expect(res.body.data.id).toBe(users.STAFF.id)
      expect(res.body.data.role).toBe('STAFF')
    })

    it('ignores a user id in the query string (no endpoint accepts a target)', async () => {
      const res = await api().get(`/api/me?id=${users.OWNER.id}&userId=${users.OWNER.id}`).set(auth('STAFF'))
      expect(res.body.data.id).toBe(users.STAFF.id)
    })

    it('returns 404 when the token names a user that does not exist', async () => {
      const token = generateToken('does-not-exist', tenantId, 'STAFF')
      const res = await api().get('/api/me').set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('NOT_FOUND')
    })

    it('does not expose a user of another tenant', async () => {
      const other = await prisma.tenant.create({
        data: { name: 'Other', slug: `${slug}-other`, currency: 'USD', timezone: 'America/New_York' },
      })
      try {
        const token = generateToken(users.STAFF.id, other.id, 'STAFF')
        const res = await api().get('/api/me').set('Authorization', `Bearer ${token}`)
        expect(res.status).toBe(404)
      } finally {
        await prisma.tenant.delete({ where: { id: other.id } })
      }
    })
  })

  describe('PATCH /api/me', () => {
    it.each(ROLES)('lets %s change their own name', async (role) => {
      const res = await api().patch('/api/me').set(auth(role)).send({ firstName: 'Nuevo', lastName: 'Nombre' })
      expect(res.status).toBe(200)
      expect(res.body.data).toMatchObject({ id: users[role].id, firstName: 'Nuevo', lastName: 'Nombre', role })
      const row = await prisma.user.findUnique({ where: { id: users[role].id } })
      expect(row).toMatchObject({ firstName: 'Nuevo', lastName: 'Nombre', role, isActive: true, email: users[role].email })
    })

    it('accepts a partial update (firstName only) and leaves lastName alone', async () => {
      const res = await api().patch('/api/me').set(auth('DOCTOR')).send({ firstName: 'Solo' })
      expect(res.status).toBe(200)
      const row = await prisma.user.findUnique({ where: { id: users.DOCTOR.id } })
      expect(row?.firstName).toBe('Solo')
      expect(row?.lastName).toBe('LastDOCTOR')
    })

    it.each([
      ['email', { email: 'hacker@evil.com' }],
      ['role', { role: 'OWNER' }],
      ['isActive', { isActive: false }],
      ['id', { id: 'someone-else' }],
      ['passwordHash', { passwordHash: 'x' }],
    ])('rejects %s with 400 and changes nothing', async (_name, extra) => {
      const res = await api().patch('/api/me').set(auth('STAFF')).send({ firstName: 'Changed', ...extra })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('INVALID_PAYLOAD')
      const row = await prisma.user.findUnique({ where: { id: users.STAFF.id } })
      expect(row).toMatchObject({
        firstName: 'FirstSTAFF',
        email: users.STAFF.email,
        role: 'STAFF',
        isActive: true,
      })
    })

    it('rejects empty names with 400', async () => {
      expect((await api().patch('/api/me').set(auth('STAFF')).send({ firstName: '' })).status).toBe(400)
      expect((await api().patch('/api/me').set(auth('STAFF')).send({ lastName: '' })).status).toBe(400)
    })

    it('acts on the STAFF profile and leaves the OWNER base login untouched', async () => {
      const res = await api()
        .patch('/api/me')
        .set(auth('OWNER'))
        .set('X-Profile-Token', generateProfileToken(users.STAFF.id, tenantId, 'STAFF'))
        .send({ firstName: 'ViaProfile' })
      expect(res.status).toBe(200)
      expect(res.body.data.id).toBe(users.STAFF.id)
      const staff = await prisma.user.findUnique({ where: { id: users.STAFF.id } })
      const owner = await prisma.user.findUnique({ where: { id: users.OWNER.id } })
      expect(staff?.firstName).toBe('ViaProfile')
      expect(owner?.firstName).toBe('FirstOWNER')
    })

    it('ignores a user id in the query string', async () => {
      const res = await api().patch(`/api/me?id=${users.OWNER.id}`).set(auth('STAFF')).send({ firstName: 'Mine' })
      expect(res.status).toBe(200)
      expect((await prisma.user.findUnique({ where: { id: users.OWNER.id } }))?.firstName).toBe('FirstOWNER')
      expect((await prisma.user.findUnique({ where: { id: users.STAFF.id } }))?.firstName).toBe('Mine')
    })
  })

  describe('PUT /api/me/password', () => {
    const NEW_PASSWORD = 'NewPassword456!'
    const login = (role: Role, password: string) =>
      api().post('/api/auth/login').send({ email: users[role].email, password, clinicSlug: slug })

    it.each(ROLES)('lets %s change their password; the new one logs in and the old one does not', async (role) => {
      const res = await api()
        .put('/api/me/password')
        .set(auth(role))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ success: true })
      expect((await login(role, NEW_PASSWORD)).status).toBe(200)
      expect((await login(role, PASSWORD)).status).toBe(401)
    })

    it('returns 401 INVALID_CREDENTIALS for a wrong current password and keeps the old one', async () => {
      const res = await api()
        .put('/api/me/password')
        .set(auth('ADMIN'))
        .send({ currentPassword: 'WrongPassword1!', newPassword: NEW_PASSWORD })
      expect(res.status).toBe(401)
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS')
      expect((await login('ADMIN', PASSWORD)).status).toBe(200)
    })

    it('does not revoke tokens when the current password is wrong', async () => {
      await seedRefreshToken(users.ADMIN.id, 'rt-wrong-current')
      await api()
        .put('/api/me/password')
        .set(auth('ADMIN'))
        .send({ currentPassword: 'WrongPassword1!', newPassword: NEW_PASSWORD })
      expect(await prisma.refreshToken.count({ where: { userId: users.ADMIN.id } })).toBe(1)
    })

    it.each([
      ['too short', 'Ab1!'],
      ['no uppercase', 'password123!'],
      ['no lowercase', 'PASSWORD123!'],
      ['no digit', 'Password!!!'],
      ['no special character', 'Password123'],
    ])('returns 400 for a weak new password (%s)', async (_n, newPassword) => {
      const res = await api()
        .put('/api/me/password')
        .set(auth('ADMIN'))
        .send({ currentPassword: PASSWORD, newPassword })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('INVALID_PAYLOAD')
      expect((await login('ADMIN', PASSWORD)).status).toBe(200)
    })

    it('returns 400 when currentPassword is missing or fields are unknown', async () => {
      expect((await api().put('/api/me/password').set(auth('ADMIN')).send({ newPassword: NEW_PASSWORD })).status).toBe(400)
      const res = await api()
        .put('/api/me/password')
        .set(auth('ADMIN'))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, userId: users.OWNER.id })
      expect(res.status).toBe(400)
    })

    it('returns 409 PASSWORD_NOT_AVAILABLE for a profile-only user, even with a wrong current password', async () => {
      const res = await api()
        .put('/api/me/password')
        .set(auth('OWNER'))
        .set('X-Profile-Token', generateProfileToken(profileOnlyId, tenantId, 'STAFF'))
        .send({ currentPassword: 'whatever', newPassword: NEW_PASSWORD })
      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('PASSWORD_NOT_AVAILABLE')
    })

    it('changes the password of the active profile, not of the base login', async () => {
      const res = await api()
        .put('/api/me/password')
        .set(auth('OWNER'))
        .set('X-Profile-Token', generateProfileToken(users.STAFF.id, tenantId, 'STAFF'))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      expect(res.status).toBe(200)
      expect((await login('STAFF', NEW_PASSWORD)).status).toBe(200)
      expect((await login('OWNER', PASSWORD)).status).toBe(200)
      expect((await login('OWNER', NEW_PASSWORD)).status).toBe(401)
    })

    it('revokes the other refresh tokens and keeps the one passed as refreshToken', async () => {
      await seedRefreshToken(users.DOCTOR.id, 'rt-current')
      await seedRefreshToken(users.DOCTOR.id, 'rt-other-1')
      await seedRefreshToken(users.DOCTOR.id, 'rt-other-2')
      await seedRefreshToken(users.STAFF.id, 'rt-someone-else')

      const res = await api()
        .put('/api/me/password')
        .set(auth('DOCTOR'))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, refreshToken: 'rt-current' })
      expect(res.status).toBe(200)

      const mine = await prisma.refreshToken.findMany({ where: { userId: users.DOCTOR.id } })
      expect(mine.map((t) => t.tokenHash)).toEqual([hashToken('rt-current')])
      // another user's session is not touched
      expect(await prisma.refreshToken.count({ where: { userId: users.STAFF.id } })).toBe(1)
    })

    it('deletes all of the user\'s refresh tokens when refreshToken is not sent', async () => {
      await seedRefreshToken(users.DOCTOR.id, 'rt-a')
      await seedRefreshToken(users.DOCTOR.id, 'rt-b')
      await seedRefreshToken(users.STAFF.id, 'rt-someone-else')

      const res = await api()
        .put('/api/me/password')
        .set(auth('DOCTOR'))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      expect(res.status).toBe(200)
      expect(await prisma.refreshToken.count({ where: { userId: users.DOCTOR.id } })).toBe(0)
      expect(await prisma.refreshToken.count({ where: { userId: users.STAFF.id } })).toBe(1)
    })

    it('with an unknown refreshToken, deletes every token of the user', async () => {
      await seedRefreshToken(users.DOCTOR.id, 'rt-a')
      const res = await api()
        .put('/api/me/password')
        .set(auth('DOCTOR'))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD, refreshToken: 'not-stored' })
      expect(res.status).toBe(200)
      expect(await prisma.refreshToken.count({ where: { userId: users.DOCTOR.id } })).toBe(0)
    })

    it('rate-limits wrong current passwords: the 11th attempt gets 429, even with the right password', async () => {
      const wrong = () =>
        api().put('/api/me/password').set(auth('CLINIC_ADMIN')).send({ currentPassword: 'WrongPassword1!', newPassword: NEW_PASSWORD })
      for (let i = 0; i < 10; i++) {
        expect((await wrong()).status).toBe(401)
      }
      const blocked = await wrong()
      expect(blocked.status).toBe(429)

      const right = await api()
        .put('/api/me/password')
        .set(auth('CLINIC_ADMIN'))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      expect(right.status).toBe(429)
      expect((await login('CLINIC_ADMIN', PASSWORD)).status).toBe(200)

      // the budget is per actor: another user is unaffected
      const other = await api()
        .put('/api/me/password')
        .set(auth('STAFF'))
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      expect(other.status).toBe(200)
    })

    it('does not spend rate-limit budget on successful changes', async () => {
      let current = PASSWORD
      for (let i = 0; i < 12; i++) {
        const next = `Rotated${i}Pass!`
        const res = await api()
          .put('/api/me/password')
          .set(auth('ADMIN'))
          .send({ currentPassword: current, newPassword: next })
        expect(res.status).toBe(200)
        current = next
      }
    })
  })

  describe('PUT/DELETE /api/me/pin', () => {
    const PIN = '4821'
    const NEW_PIN = '7390'
    const setPinHash = async (userId: string, pin: string | null) =>
      prisma.user.update({ where: { id: userId }, data: { pinHash: pin === null ? null : await hashPassword(pin) } })
    const pinHashOf = async (userId: string) =>
      (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).pinHash
    const hasPinSet = async (role: Role) =>
      (await api().get('/api/me').set(auth(role))).body.data.hasPinSet
    const put = (role: Role, body: object) => api().put('/api/me/pin').set(auth(role)).send(body)
    const del = (role: Role, body?: object) => api().delete('/api/me/pin').set(auth(role)).send(body ?? {})

    it('requires authentication', async () => {
      expect((await api().put('/api/me/pin').send({ pin: PIN })).status).toBe(401)
      expect((await api().delete('/api/me/pin')).status).toBe(401)
    })

    it('sets a first PIN without proof and hasPinSet reflects it', async () => {
      expect(await hasPinSet('DOCTOR')).toBe(false)
      const res = await put('DOCTOR', { pin: PIN })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ success: true })
      expect(await hasPinSet('DOCTOR')).toBe(true)
      const stored = await pinHashOf(users.DOCTOR.id)
      expect(stored).not.toBe(PIN)
      expect(await verifyPassword(PIN, stored!)).toBe(true)
    })

    it.each(['123', '12345', 'abcd', '12a4', '', ' 123'])('rejects PIN %j with 400', async (pin) => {
      const res = await put('DOCTOR', { pin })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('INVALID_PAYLOAD')
      expect(await pinHashOf(users.DOCTOR.id)).toBeNull()
    })

    it('rejects a numeric (non-string) pin, a missing pin and unknown keys with 400', async () => {
      expect((await put('DOCTOR', { pin: 1234 })).status).toBe(400)
      expect((await put('DOCTOR', {})).status).toBe(400)
      expect((await put('DOCTOR', { pin: PIN, userId: users.OWNER.id })).status).toBe(400)
      expect((await del('DOCTOR', { currentPin: '12' })).status).toBe(400)
      expect((await del('DOCTOR', { extra: 1 })).status).toBe(400)
    })

    it('removing when no PIN is set needs no proof and returns 200', async () => {
      const res = await del('DOCTOR')
      expect(res.status).toBe(200)
      expect(await pinHashOf(users.DOCTOR.id)).toBeNull()
    })

    describe('with an existing PIN', () => {
      beforeEach(async () => {
        await setPinHash(users.DOCTOR.id, PIN)
      })

      it('PUT without proof returns 403 PIN_PROOF_REQUIRED and keeps the PIN', async () => {
        const before = await pinHashOf(users.DOCTOR.id)
        const res = await put('DOCTOR', { pin: NEW_PIN })
        expect(res.status).toBe(403)
        expect(res.body.error.code).toBe('PIN_PROOF_REQUIRED')
        expect(await pinHashOf(users.DOCTOR.id)).toBe(before)
      })

      it('DELETE without proof returns 403 PIN_PROOF_REQUIRED and keeps the PIN', async () => {
        const res = await del('DOCTOR')
        expect(res.status).toBe(403)
        expect(res.body.error.code).toBe('PIN_PROOF_REQUIRED')
        expect(await hasPinSet('DOCTOR')).toBe(true)
      })

      it('PUT with a wrong current PIN returns 401 INVALID_CREDENTIALS', async () => {
        const before = await pinHashOf(users.DOCTOR.id)
        const res = await put('DOCTOR', { pin: NEW_PIN, currentPin: '0000' })
        expect(res.status).toBe(401)
        expect(res.body.error.code).toBe('INVALID_CREDENTIALS')
        expect(await pinHashOf(users.DOCTOR.id)).toBe(before)
      })

      it('PUT with a wrong current password returns 401', async () => {
        const res = await put('DOCTOR', { pin: NEW_PIN, currentPassword: 'WrongPassword1!' })
        expect(res.status).toBe(401)
        expect(res.body.error.code).toBe('INVALID_CREDENTIALS')
      })

      it('DELETE with a wrong current PIN returns 401 and keeps the PIN', async () => {
        const res = await del('DOCTOR', { currentPin: '0000' })
        expect(res.status).toBe(401)
        expect(res.body.error.code).toBe('INVALID_CREDENTIALS')
        expect(await hasPinSet('DOCTOR')).toBe(true)
      })

      it('DELETE with a wrong current password returns 401 and keeps the PIN', async () => {
        const res = await del('DOCTOR', { currentPassword: 'WrongPassword1!' })
        expect(res.status).toBe(401)
        expect(await hasPinSet('DOCTOR')).toBe(true)
      })

      it('PUT with the valid current PIN changes the PIN', async () => {
        const res = await put('DOCTOR', { pin: NEW_PIN, currentPin: PIN })
        expect(res.status).toBe(200)
        const stored = await pinHashOf(users.DOCTOR.id)
        expect(await verifyPassword(NEW_PIN, stored!)).toBe(true)
        expect(await verifyPassword(PIN, stored!)).toBe(false)
      })

      it('PUT with the valid current password changes the PIN', async () => {
        const res = await put('DOCTOR', { pin: NEW_PIN, currentPassword: PASSWORD })
        expect(res.status).toBe(200)
        expect(await verifyPassword(NEW_PIN, (await pinHashOf(users.DOCTOR.id))!)).toBe(true)
      })

      it('PUT accepts a valid password even when the supplied currentPin is wrong', async () => {
        const res = await put('DOCTOR', { pin: NEW_PIN, currentPin: '0000', currentPassword: PASSWORD })
        expect(res.status).toBe(200)
      })

      it('DELETE with the valid current PIN removes it; hasPinSet turns false', async () => {
        const res = await del('DOCTOR', { currentPin: PIN })
        expect(res.status).toBe(200)
        expect(await pinHashOf(users.DOCTOR.id)).toBeNull()
        expect(await hasPinSet('DOCTOR')).toBe(false)
      })

      it('DELETE with the valid current password removes it', async () => {
        const res = await del('DOCTOR', { currentPassword: PASSWORD })
        expect(res.status).toBe(200)
        expect(await hasPinSet('DOCTOR')).toBe(false)
      })
    })

    it('a STAFF profile on an OWNER base login sets its own PIN; the OWNER pinHash is untouched', async () => {
      const ownerHash = await pinHashOf(users.OWNER.id)
      expect(ownerHash).toBeNull()
      const res = await api()
        .put('/api/me/pin')
        .set(auth('OWNER'))
        .set('X-Profile-Token', generateProfileToken(users.STAFF.id, tenantId, 'STAFF'))
        .send({ pin: PIN })
      expect(res.status).toBe(200)
      expect(await verifyPassword(PIN, (await pinHashOf(users.STAFF.id))!)).toBe(true)
      expect(await pinHashOf(users.OWNER.id)).toBeNull()
    })

    it('with a profile active, proof is checked against the profile, not the OWNER base login', async () => {
      await setPinHash(users.OWNER.id, '1111')
      await setPinHash(users.STAFF.id, PIN)
      const ownerHash = await pinHashOf(users.OWNER.id)
      const profileHeaders = { 'X-Profile-Token': generateProfileToken(users.STAFF.id, tenantId, 'STAFF') }
      const wrong = await api().put('/api/me/pin').set(auth('OWNER')).set(profileHeaders).send({ pin: NEW_PIN, currentPin: '1111' })
      expect(wrong.status).toBe(401)
      const ok = await api().delete('/api/me/pin').set(auth('OWNER')).set(profileHeaders).send({ currentPin: PIN })
      expect(ok.status).toBe(200)
      expect(await pinHashOf(users.STAFF.id)).toBeNull()
      expect(await pinHashOf(users.OWNER.id)).toBe(ownerHash)
    })

    it('a profile-only user (placeholder email) cannot use the password path', async () => {
      await setPinHash(profileOnlyId, PIN)
      const profileHeaders = { 'X-Profile-Token': generateProfileToken(profileOnlyId, tenantId, 'STAFF') }
      const viaPassword = await api()
        .delete('/api/me/pin')
        .set(auth('OWNER'))
        .set(profileHeaders)
        .send({ currentPassword: PASSWORD })
      expect(viaPassword.status).toBe(401)
      const viaPin = await api().delete('/api/me/pin').set(auth('OWNER')).set(profileHeaders).send({ currentPin: PIN })
      expect(viaPin.status).toBe(200)
      expect(await pinHashOf(profileOnlyId)).toBeNull()
    })

    it('403 and 400 responses do not spend PIN limiter budget', async () => {
      await setPinHash(users.DOCTOR.id, PIN)
      for (let i = 0; i < 12; i++) expect((await put('DOCTOR', { pin: NEW_PIN })).status).toBe(403)
      for (let i = 0; i < 12; i++) expect((await put('DOCTOR', { pin: '12' })).status).toBe(400)
      expect((await put('DOCTOR', { pin: NEW_PIN, currentPin: PIN })).status).toBe(200)
    })

    it('successful changes do not spend PIN limiter budget', async () => {
      let current = PIN
      for (let i = 0; i < 12; i++) {
        const next = String(1000 + i)
        if (i === 0) await setPinHash(users.DOCTOR.id, PIN)
        expect((await put('DOCTOR', { pin: next, currentPin: current })).status).toBe(200)
        current = next
      }
    })

    describe('PIN limiter (#425)', () => {
      beforeEach(async () => {
        await setPinHash(users.STAFF.id, PIN)
      })

      it('the 11th failed proof on PUT /me/pin is throttled with 429, even with the right PIN', async () => {
        for (let i = 0; i < 10; i++) {
          expect((await put('STAFF', { pin: NEW_PIN, currentPin: '0000' })).status).toBe(401)
        }
        expect((await put('STAFF', { pin: NEW_PIN, currentPin: '0000' })).status).toBe(429)
        const right = await put('STAFF', { pin: NEW_PIN, currentPin: PIN })
        expect(right.status).toBe(429)
        expect(await verifyPassword(PIN, (await pinHashOf(users.STAFF.id))!)).toBe(true)
      })

      it('the 11th failed proof on DELETE /me/pin is throttled with 429', async () => {
        for (let i = 0; i < 10; i++) {
          expect((await del('STAFF', { currentPin: '0000' })).status).toBe(401)
        }
        expect((await del('STAFF', { currentPin: PIN })).status).toBe(429)
        expect(await hasPinSet('STAFF')).toBe(true)
      })

      it('the throttle is per target: another user is unaffected', async () => {
        for (let i = 0; i < 10; i++) await put('STAFF', { pin: NEW_PIN, currentPin: '0000' })
        expect((await put('DOCTOR', { pin: PIN })).status).toBe(200)
      })

      it('failures on /me/pin throttle /auth/pin-login for the same target', async () => {
        for (let i = 0; i < 10; i++) {
          expect((await put('STAFF', { pin: NEW_PIN, currentPin: '0000' })).status).toBe(401)
        }
        const login = await api()
          .post('/api/auth/pin-login')
          .set(auth('ADMIN'))
          .send({ userId: users.STAFF.id, pin: PIN })
        expect(login.status).toBe(429)
      })

      it('failures on /auth/pin-login throttle /me/pin for the same target', async () => {
        for (let i = 0; i < 10; i++) {
          const r = await api().post('/api/auth/pin-login').set(auth('ADMIN')).send({ userId: users.STAFF.id, pin: '0000' })
          expect(r.status).toBe(401)
        }
        expect((await put('STAFF', { pin: NEW_PIN, currentPin: PIN })).status).toBe(429)
        expect((await del('STAFF', { currentPin: PIN })).status).toBe(429)
      })

      it('mixed failures across both endpoints add up to the same 10-failure budget', async () => {
        for (let i = 0; i < 5; i++) {
          expect((await put('STAFF', { pin: NEW_PIN, currentPin: '0000' })).status).toBe(401)
          const r = await api().post('/api/auth/pin-login').set(auth('ADMIN')).send({ userId: users.STAFF.id, pin: '0000' })
          expect(r.status).toBe(401)
        }
        expect((await del('STAFF', { currentPin: '0000' })).status).toBe(429)
      })

      it('uses the effective actor as target: failures as a STAFF profile throttle pin-login of STAFF, not of the OWNER base', async () => {
        const headers = { 'X-Profile-Token': generateProfileToken(users.STAFF.id, tenantId, 'STAFF') }
        for (let i = 0; i < 10; i++) {
          const r = await api().put('/api/me/pin').set(auth('OWNER')).set(headers).send({ pin: NEW_PIN, currentPin: '0000' })
          expect(r.status).toBe(401)
        }
        const staffLogin = await api().post('/api/auth/pin-login').set(auth('ADMIN')).send({ userId: users.STAFF.id, pin: PIN })
        expect(staffLogin.status).toBe(429)
        await setPinHash(users.OWNER.id, '2222')
        const ownerLogin = await api().post('/api/auth/pin-login').set(auth('ADMIN')).send({ userId: users.OWNER.id, pin: '2222' })
        expect(ownerLogin.status).toBe(200)
      })
    })
  })
})
