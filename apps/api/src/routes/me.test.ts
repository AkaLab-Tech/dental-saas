import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword, hashToken } from '../services/auth.service.js'
import { createProfile } from '../services/user.service.js'
import { generateToken, generateProfileToken } from '../test/tokens.js'
import { changePasswordRateLimitStore } from './me.js'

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
      data: { firstName: `First${role}`, lastName: `Last${role}`, passwordHash: await hashPassword(PASSWORD) },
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
})
