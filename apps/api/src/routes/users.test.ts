import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import crypto from 'crypto'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword, verifyPassword } from '../services/auth.service.js'
import { generateToken, generateProfileToken } from '../test/tokens.js'

// PUT /api/users/:id applies the role hierarchy to a user's email and active
// status: a requester may change them on themselves, or on a user whose role
// is strictly lower than their own. Everything else is 403 and changes nothing.
// DELETE /api/users/:id (nested below, sharing these fixtures) applies the same
// ordering to deletion, and never allows deleting your own account.
//
// Every rejection below asserts BOTH the status and the unchanged row. A 403
// alone would still pass if the update had already been written before the
// response was chosen.
//
// When a PIN profile is active, the requester is the profile's person and role,
// not the shared login's. The kiosk cases pin that down in both directions.

describe('/api/users/:id — role hierarchy', () => {
  const run = crypto.randomBytes(4).toString('hex')
  const emailFor = (who: string) => `${who}-${run}@users-hierarchy.test`

  let tenantId: string
  const ids: Record<
    'owner' | 'otherOwner' | 'admin' | 'otherAdmin' | 'staff' | 'clinicAdmin' | 'doctor',
    string
  > = {
    owner: '',
    otherOwner: '',
    admin: '',
    otherAdmin: '',
    staff: '',
    clinicAdmin: '',
    doctor: '',
  }

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: { name: 'Users hierarchy', slug: `users-hierarchy-${run}` },
    })
    tenantId = tenant.id
    const passwordHash = await hashPassword('Password123!')

    for (const [key, role] of [
      ['owner', 'OWNER'],
      ['otherOwner', 'OWNER'],
      ['admin', 'ADMIN'],
      ['otherAdmin', 'ADMIN'],
      ['staff', 'STAFF'],
      ['clinicAdmin', 'CLINIC_ADMIN'],
      ['doctor', 'DOCTOR'],
    ] as const) {
      const user = await prisma.user.create({
        data: { tenantId, email: emailFor(key), firstName: key, lastName: 'Hierarchy', passwordHash, role },
      })
      ids[key] = user.id
    }
  })

  afterAll(async () => {
    if (tenantId) {
      await prisma.user.deleteMany({ where: { tenantId } })
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {})
    }
  })

  async function stored(id: string) {
    return prisma.user.findUniqueOrThrow({ where: { id }, select: { email: true, isActive: true } })
  }

  function put(id: string, body: object, opts: { token: string; profileToken?: string }) {
    const req = api().put(`/api/users/${id}`).set('Authorization', `Bearer ${opts.token}`)
    if (opts.profileToken) req.set('X-Profile-Token', opts.profileToken)
    return req.send(body)
  }

  const adminToken = () => generateToken(ids.admin, tenantId, 'ADMIN')

  it('rejects changing the email of a user with a higher role', async () => {
    const res = await put(ids.owner, { email: emailFor('changed-owner') }, { token: adminToken() })

    expect(res.status).toBe(403)
    expect((await stored(ids.owner)).email).toBe(emailFor('owner'))
  })

  it('rejects changing the active status of a user with a higher role', async () => {
    const res = await put(ids.owner, { isActive: false }, { token: adminToken() })

    expect(res.status).toBe(403)
    expect((await stored(ids.owner)).isActive).toBe(true)
  })

  it('rejects changing the email of a user with an equal role', async () => {
    const res = await put(ids.otherAdmin, { email: emailFor('changed-other-admin') }, { token: adminToken() })

    expect(res.status).toBe(403)
    expect((await stored(ids.otherAdmin)).email).toBe(emailFor('otherAdmin'))
  })

  it('allows changing the email and active status of a user with a strictly lower role', async () => {
    const res = await put(ids.staff, { email: emailFor('staff-renamed'), isActive: false }, { token: adminToken() })

    expect(res.status).toBe(200)
    expect(await stored(ids.staff)).toEqual({ email: emailFor('staff-renamed'), isActive: false })

    // Restore for any later case.
    await prisma.user.update({ where: { id: ids.staff }, data: { email: emailFor('staff'), isActive: true } })
  })

  it('allows a user to change their own email', async () => {
    const res = await put(ids.admin, { email: emailFor('admin-renamed') }, { token: adminToken() })

    expect(res.status).toBe(200)
    expect((await stored(ids.admin)).email).toBe(emailFor('admin-renamed'))

    await prisma.user.update({ where: { id: ids.admin }, data: { email: emailFor('admin') } })
  })

  describe('with a PIN profile active, the requester is the profile, not the login', () => {
    it('rejects a lower-role profile changing the email of the account whose login it is using', async () => {
      // The terminal is signed in as the OWNER; an ADMIN has unlocked their
      // profile on it. The login's userId is the OWNER's, but the person acting
      // is the ADMIN, so this is not a change to "their own" account.
      const res = await put(
        ids.owner,
        { email: emailFor('changed-owner-kiosk') },
        {
          token: generateToken(ids.owner, tenantId, 'OWNER'),
          profileToken: generateProfileToken(ids.admin, tenantId, 'ADMIN'),
        }
      )

      expect(res.status).toBe(403)
      expect((await stored(ids.owner)).email).toBe(emailFor('owner'))
    })

    it("allows a profile to change its own person's email on another user's login", async () => {
      const res = await put(
        ids.admin,
        { email: emailFor('admin-renamed-kiosk') },
        {
          token: generateToken(ids.owner, tenantId, 'OWNER'),
          profileToken: generateProfileToken(ids.admin, tenantId, 'ADMIN'),
        }
      )

      expect(res.status).toBe(200)
      expect((await stored(ids.admin)).email).toBe(emailFor('admin-renamed-kiosk'))

      await prisma.user.update({ where: { id: ids.admin }, data: { email: emailFor('admin') } })
    })

    it("rejects a profile below the route's minimum role on a higher-role login, even for its own account", async () => {
      // An ADMIN terminal with a STAFF profile unlocked, changing the STAFF
      // person's own email. The route's minimum-role gate evaluates the
      // profile's role, so this is refused before the hierarchy is consulted —
      // "own account" does not get past it. It is here so that stays true; it
      // does not exercise the hierarchy check itself.
      const res = await put(
        ids.staff,
        { email: emailFor('changed-staff-kiosk') },
        {
          token: adminToken(),
          profileToken: generateProfileToken(ids.staff, tenantId, 'STAFF'),
        }
      )

      expect(res.status).toBe(403)
      expect((await stored(ids.staff)).email).toBe(emailFor('staff'))
    })
  })

  describe('PUT /api/users/:id/pin — role hierarchy', () => {
    // Resetting another user's PIN needs a role strictly above the target's,
    // like updating or deleting them. Every target starts with a known PIN hash
    // so "unchanged" means the same hash, not null staying null. Every success
    // asserts the new PIN verifies against the stored hash.
    const OLD_PIN = '1111'
    const NEW_PIN = '7482'
    const pinTargets = ['owner', 'otherOwner', 'admin', 'otherAdmin', 'staff', 'clinicAdmin', 'doctor'] as const
    let oldHash: string
    let otherTenantId: string
    let otherTenantUserId: string

    beforeAll(async () => {
      oldHash = await hashPassword(OLD_PIN)
      const other = await prisma.tenant.create({
        data: { name: 'Users hierarchy other', slug: `users-hierarchy-other-${run}` },
      })
      otherTenantId = other.id
      const user = await prisma.user.create({
        data: {
          tenantId: otherTenantId,
          email: emailFor('foreign-staff'),
          firstName: 'foreign',
          lastName: 'Hierarchy',
          passwordHash: await hashPassword('Password123!'),
          role: 'STAFF',
          pinHash: oldHash,
        },
      })
      otherTenantUserId = user.id
    })

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.tenant.delete({ where: { id: otherTenantId } }).catch(() => {})
    })

    beforeEach(async () => {
      await prisma.user.updateMany({
        where: { id: { in: pinTargets.map((k) => ids[k]) } },
        data: { pinHash: oldHash },
      })
    })

    async function pinHashOf(id: string) {
      return (await prisma.user.findUniqueOrThrow({ where: { id }, select: { pinHash: true } })).pinHash
    }

    function putPin(id: string, opts: { token: string; profileToken?: string }) {
      const req = api().put(`/api/users/${id}/pin`).set('Authorization', `Bearer ${opts.token}`)
      if (opts.profileToken) req.set('X-Profile-Token', opts.profileToken)
      return req.send({ pin: NEW_PIN })
    }

    async function expectRejected(res: { status: number; body: any }, id: string) {
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('FORBIDDEN')
      expect(await pinHashOf(id)).toBe(oldHash)
    }

    async function expectReset(res: { status: number }, id: string) {
      expect(res.status).toBe(200)
      const hash = await pinHashOf(id)
      expect(hash).not.toBe(oldHash)
      expect(await verifyPassword(NEW_PIN, hash!)).toBe(true)
    }

    it('rejects an ADMIN resetting the PIN of an OWNER', async () => {
      await expectRejected(await putPin(ids.owner, { token: adminToken() }), ids.owner)
    })

    it("rejects an ADMIN PIN profile resetting an OWNER's PIN on that OWNER's login", async () => {
      const res = await putPin(ids.owner, {
        token: generateToken(ids.owner, tenantId, 'OWNER'),
        profileToken: generateProfileToken(ids.admin, tenantId, 'ADMIN'),
      })

      await expectRejected(res, ids.owner)
    })

    it('rejects an ADMIN resetting the PIN of another ADMIN', async () => {
      await expectRejected(await putPin(ids.otherAdmin, { token: adminToken() }), ids.otherAdmin)
    })

    it('rejects an OWNER resetting the PIN of another OWNER', async () => {
      const res = await putPin(ids.otherOwner, { token: generateToken(ids.owner, tenantId, 'OWNER') })

      await expectRejected(res, ids.otherOwner)
    })

    it.each(['admin', 'staff'] as const)('allows an OWNER to reset the PIN of a %s', async (target) => {
      const res = await putPin(ids[target], { token: generateToken(ids.owner, tenantId, 'OWNER') })

      await expectReset(res, ids[target])
    })

    it.each(['clinicAdmin', 'doctor', 'staff'] as const)('allows an ADMIN to reset the PIN of a %s', async (target) => {
      await expectReset(await putPin(ids[target], { token: adminToken() }), ids[target])
    })

    it('answers 404 NOT_FOUND for an unknown id', async () => {
      const res = await putPin(crypto.randomUUID(), { token: adminToken() })

      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('NOT_FOUND')
    })

    it('answers 404 NOT_FOUND for a user of another tenant and leaves their PIN alone', async () => {
      const res = await putPin(otherTenantUserId, { token: adminToken() })

      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('NOT_FOUND')
      expect(await pinHashOf(otherTenantUserId)).toBe(oldHash)
    })
  })

  describe('PUT /api/users/:id/role — role hierarchy', () => {
    // An OWNER may change anyone's role, themselves included. An ADMIN may
    // change only CLINIC_ADMIN, DOCTOR and STAFF users, never their own. The
    // actor is the active PIN profile's person and role when there is one.
    //
    // The fixture tenant has no subscription, so the free limits apply (one
    // admin, shared by OWNER, ADMIN and CLINIC_ADMIN) and it already holds
    // more than that. Every case therefore assigns STAFF or DOCTOR, which the
    // free plan does not block. That also means a 403 here can only come from
    // the hierarchy, and the rejections assert its message to prove it.
    const HIERARCHY_MESSAGE = "Changing this user's role requires a higher role than theirs"
    const originalRoles = {
      owner: 'OWNER',
      otherOwner: 'OWNER',
      admin: 'ADMIN',
      otherAdmin: 'ADMIN',
      staff: 'STAFF',
      clinicAdmin: 'CLINIC_ADMIN',
      doctor: 'DOCTOR',
    } as const
    let otherTenantId: string
    let otherTenantUserId: string

    beforeAll(async () => {
      const other = await prisma.tenant.create({
        data: { name: 'Users role other', slug: `users-role-other-${run}` },
      })
      otherTenantId = other.id
      const user = await prisma.user.create({
        data: {
          tenantId: otherTenantId,
          email: emailFor('role-foreign-staff'),
          firstName: 'foreign',
          lastName: 'Hierarchy',
          passwordHash: await hashPassword('Password123!'),
          role: 'STAFF',
        },
      })
      otherTenantUserId = user.id
    })
    async function resetRoles() {
      for (const key of Object.keys(originalRoles) as (keyof typeof originalRoles)[]) {
        await prisma.user.update({ where: { id: ids[key] }, data: { role: originalRoles[key] } })
      }
    }

    afterAll(async () => {
      await resetRoles() // the DELETE block below shares these users
      await prisma.user.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.tenant.delete({ where: { id: otherTenantId } }).catch(() => {})
    })

    beforeEach(resetRoles)

    async function roleOf(id: string) {
      return (await prisma.user.findUniqueOrThrow({ where: { id }, select: { role: true } })).role
    }

    function putRole(id: string, role: string, opts: { token: string; profileToken?: string }) {
      const req = api().put(`/api/users/${id}/role`).set('Authorization', `Bearer ${opts.token}`)
      if (opts.profileToken) req.set('X-Profile-Token', opts.profileToken)
      return req.send({ role })
    }

    const ownerToken = () => generateToken(ids.owner, tenantId, 'OWNER')

    async function expectRejected(res: { status: number; body: { error: { code: string; message: string } } }, id: string, unchanged: string) {
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('FORBIDDEN')
      expect(res.body.error.message).toBe(HIERARCHY_MESSAGE)
      expect(await roleOf(id)).toBe(unchanged)
    }

    it('rejects an ADMIN changing the role of an OWNER', async () => {
      await expectRejected(await putRole(ids.owner, 'STAFF', { token: adminToken() }), ids.owner, 'OWNER')
    })

    it('rejects an ADMIN changing the role of another ADMIN', async () => {
      await expectRejected(await putRole(ids.otherAdmin, 'STAFF', { token: adminToken() }), ids.otherAdmin, 'ADMIN')
    })

    it('rejects an ADMIN changing their own role', async () => {
      await expectRejected(await putRole(ids.admin, 'STAFF', { token: adminToken() }), ids.admin, 'ADMIN')
    })

    it('rejects an ADMIN promoting a user to OWNER and leaves the role alone', async () => {
      const res = await putRole(ids.staff, 'OWNER', { token: adminToken() })

      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('FORBIDDEN')
      expect(res.body.error.message).toBe('Only owners can promote users to owner')
      expect(await roleOf(ids.staff)).toBe('STAFF')
    })

    it("rejects an ADMIN PIN profile changing an OWNER's role on that OWNER's login", async () => {
      const res = await putRole(ids.owner, 'STAFF', {
        token: ownerToken(),
        profileToken: generateProfileToken(ids.admin, tenantId, 'ADMIN'),
      })

      await expectRejected(res, ids.owner, 'OWNER')
    })

    it('rejects an ADMIN PIN profile changing another ADMIN on an OWNER login', async () => {
      const res = await putRole(ids.otherAdmin, 'STAFF', {
        token: ownerToken(),
        profileToken: generateProfileToken(ids.admin, tenantId, 'ADMIN'),
      })

      await expectRejected(res, ids.otherAdmin, 'ADMIN')
    })

    it("rejects an ADMIN PIN profile changing its own person's role on an OWNER login", async () => {
      const res = await putRole(ids.admin, 'STAFF', {
        token: ownerToken(),
        profileToken: generateProfileToken(ids.admin, tenantId, 'ADMIN'),
      })

      await expectRejected(res, ids.admin, 'ADMIN')
    })

    it('rejects a person now stored as STAFF who still holds a profile token saying ADMIN, changing their own role', async () => {
      // The token keeps the role it was issued with for 24h. Rank alone would
      // let this person restore themselves; the person's id refuses it.
      await prisma.user.update({ where: { id: ids.otherAdmin }, data: { role: 'STAFF' } })

      const res = await putRole(ids.otherAdmin, 'DOCTOR', {
        token: ownerToken(),
        profileToken: generateProfileToken(ids.otherAdmin, tenantId, 'ADMIN'),
      })

      await expectRejected(res, ids.otherAdmin, 'STAFF')
    })

    it.each(['clinicAdmin', 'doctor', 'staff'] as const)('allows an ADMIN to change the role of a %s', async (target) => {
      const newRole = target === 'staff' ? 'DOCTOR' : 'STAFF'
      const res = await putRole(ids[target], newRole, { token: adminToken() })

      expect(res.status).toBe(200)
      expect(await roleOf(ids[target])).toBe(newRole)
    })

    it('allows an ADMIN PIN profile to change a STAFF user on an OWNER login', async () => {
      const res = await putRole(ids.staff, 'DOCTOR', {
        token: ownerToken(),
        profileToken: generateProfileToken(ids.admin, tenantId, 'ADMIN'),
      })

      expect(res.status).toBe(200)
      expect(await roleOf(ids.staff)).toBe('DOCTOR')
    })

    it.each(['admin', 'otherOwner', 'owner'] as const)('allows an OWNER to change the role of %s', async (target) => {
      const res = await putRole(ids[target], 'DOCTOR', { token: ownerToken() })

      expect(res.status).toBe(200)
      expect(await roleOf(ids[target])).toBe('DOCTOR')
    })

    it.each(['CLINIC_ADMIN', 'DOCTOR', 'STAFF'] as const)('rejects a %s requester below the minimum role', async (role) => {
      const res = await putRole(ids.staff, 'DOCTOR', { token: generateToken(ids.doctor, tenantId, role) })

      expect(res.status).toBe(403)
      expect(await roleOf(ids.staff)).toBe('STAFF')
    })

    it('answers 404 NOT_FOUND for an unknown id', async () => {
      const res = await putRole(crypto.randomUUID(), 'STAFF', { token: adminToken() })

      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('NOT_FOUND')
    })

    it('answers 404 NOT_FOUND for a user of another tenant and leaves their role alone', async () => {
      const res = await putRole(otherTenantUserId, 'DOCTOR', { token: ownerToken() })

      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('NOT_FOUND')
      expect(await roleOf(otherTenantUserId)).toBe('STAFF')
    })
  })

  describe('DELETE /api/users/:id — role hierarchy', () => {
    // A requester may delete only a user whose role is strictly lower than
    // their own. Neither the person acting nor the account of the login in use
    // may be deleted. Each rejection asserts both the 403 and that the user is
    // still active, because deletion here is the active flag.

    function del(id: string, opts: { token: string; profileToken?: string }) {
      const req = api().delete(`/api/users/${id}`).set('Authorization', `Bearer ${opts.token}`)
      if (opts.profileToken) req.set('X-Profile-Token', opts.profileToken)
      return req
    }

    async function reactivate(id: string) {
      await prisma.user.update({ where: { id }, data: { isActive: true } })
    }

    it('rejects deleting a user with an equal role', async () => {
      const res = await del(ids.otherAdmin, { token: adminToken() })

      expect(res.status).toBe(403)
      expect((await stored(ids.otherAdmin)).isActive).toBe(true)
    })

    it('allows deleting a user with a strictly lower role', async () => {
      const res = await del(ids.staff, { token: adminToken() })

      expect(res.status).toBe(200)
      expect((await stored(ids.staff)).isActive).toBe(false)

      await reactivate(ids.staff)
    })

    it('rejects deleting your own account', async () => {
      const res = await del(ids.admin, { token: adminToken() })

      expect(res.status).toBe(403)
      expect((await stored(ids.admin)).isActive).toBe(true)
    })

    it("rejects a PIN profile deleting its own person on another user's login", async () => {
      // Note: with a current token the profile's role equals its person's role,
      // so the hierarchy refuses this too. The next case isolates the
      // own-account rule.
      const res = await del(ids.admin, {
        token: generateToken(ids.owner, tenantId, 'OWNER'),
        profileToken: generateProfileToken(ids.admin, tenantId, 'ADMIN'),
      })

      expect(res.status).toBe(403)
      expect((await stored(ids.admin)).isActive).toBe(true)
    })

    it("rejects a PIN profile deleting its own person even when the token's role outranks that person's current role", async () => {
      // A profile token carries the role it was issued with. If the person has
      // since been given a lower role, the hierarchy alone would allow this;
      // only the own-account rule refuses it.
      await prisma.user.update({ where: { id: ids.otherAdmin }, data: { role: 'STAFF' } })
      try {
        const res = await del(ids.otherAdmin, {
          token: generateToken(ids.owner, tenantId, 'OWNER'),
          profileToken: generateProfileToken(ids.otherAdmin, tenantId, 'ADMIN'),
        })

        expect(res.status).toBe(403)
        expect((await stored(ids.otherAdmin)).isActive).toBe(true)
      } finally {
        await prisma.user.update({ where: { id: ids.otherAdmin }, data: { role: 'ADMIN', isActive: true } })
      }
    })

    it('rejects a PIN profile deleting the account of the login it is using, even when that role is lower', async () => {
      const res = await del(ids.clinicAdmin, {
        token: generateToken(ids.clinicAdmin, tenantId, 'CLINIC_ADMIN'),
        profileToken: generateProfileToken(ids.admin, tenantId, 'ADMIN'),
      })

      expect(res.status).toBe(403)
      expect((await stored(ids.clinicAdmin)).isActive).toBe(true)
    })
  })
})
