import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import crypto from 'crypto'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword, verifyPassword } from '../services/auth.service.js'
import { generateToken, generateProfileToken } from '../test/tokens.js'
import { burstBehindTableLock } from '../test/table-lock-barrier.js'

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

// Task #780: a tenant keeps at least one ACTIVE OWNER. Every case here builds
// its own tenant: the shared fixture above holds two OWNERs and several tests
// lower them, so reusing it would either hide the "last OWNER" state or leak
// into those tests. Each rejection asserts the status, the code AND the stored
// row, because a 409 alone would still pass if the write had happened first.
describe('keeping one active OWNER per tenant (#780)', () => {
  const run = crypto.randomBytes(4).toString('hex')
  const LAST_OWNER_MESSAGE = 'The clinic must keep at least one active owner'
  const tenantIds: string[] = []
  const planIds: string[] = []
  let passwordHash: string

  beforeAll(async () => {
    passwordHash = await hashPassword('Password123!')
  })

  afterAll(async () => {
    for (const id of tenantIds) {
      await prisma.refreshToken.deleteMany({ where: { user: { tenantId: id } } })
      await prisma.subscription.deleteMany({ where: { tenantId: id } })
      await prisma.user.deleteMany({ where: { tenantId: id } })
      await prisma.tenant.delete({ where: { id } }).catch(() => {})
    }
    for (const id of planIds) await prisma.plan.delete({ where: { id } }).catch(() => {})
  })

  type Spec = { role: 'OWNER' | 'ADMIN' | 'CLINIC_ADMIN' | 'DOCTOR' | 'STAFF'; isActive?: boolean; pinHash?: string }

  /** A fresh tenant with one user per spec entry, keyed by the entry's name. */
  async function makeTenant<K extends string>(
    label: string,
    users: Record<K, Spec>,
    opts: { maxAdmins?: number; maxDoctors?: number } = {}
  ) {
    const tenant = await prisma.tenant.create({
      data: { name: `Last owner ${label}`, slug: `last-owner-${label}-${run}` },
    })
    tenantIds.push(tenant.id)
    if (opts.maxAdmins || opts.maxDoctors) {
      const plan = await prisma.plan.create({
        data: {
          name: `last-owner-${label}-${run}`,
          displayName: `Last owner ${label}`,
          price: 0,
          maxAdmins: opts.maxAdmins ?? 5,
          maxDoctors: opts.maxDoctors ?? 3,
          maxPatients: 50,
        },
      })
      planIds.push(plan.id)
      await prisma.subscription.create({
        data: {
          tenantId: tenant.id,
          planId: plan.id,
          status: 'ACTIVE',
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      })
    }
    const ids = {} as Record<K, string>
    for (const [key, spec] of Object.entries<Spec>(users)) {
      const user = await prisma.user.create({
        data: {
          tenantId: tenant.id,
          email: `${key}-${label}-${run}@last-owner.test`,
          firstName: key,
          lastName: 'LastOwner',
          passwordHash,
          role: spec.role,
          isActive: spec.isActive ?? true,
          pinHash: spec.pinHash,
        },
      })
      ids[key as K] = user.id
    }
    return { tenantId: tenant.id, ids }
  }

  const stored = (id: string) =>
    prisma.user.findUniqueOrThrow({ where: { id }, select: { role: true, isActive: true, firstName: true } })

  function putRole(tenantId: string, actorId: string, id: string, role: string, profile?: { id: string; role: string }) {
    const req = api()
      .put(`/api/users/${id}/role`)
      .set('Authorization', `Bearer ${generateToken(actorId, tenantId, 'OWNER')}`)
    if (profile) req.set('X-Profile-Token', generateProfileToken(profile.id, tenantId, profile.role))
    return req.send({ role })
  }

  function putUser(tenantId: string, actorId: string, id: string, body: object) {
    return api()
      .put(`/api/users/${id}`)
      .set('Authorization', `Bearer ${generateToken(actorId, tenantId, 'OWNER')}`)
      .send(body)
  }

  function expectLastOwner(res: {
    status: number
    body: { success: boolean; error: { code: string; message: string } }
  }) {
    expect(res.status).toBe(409)
    expect(res.body.success).toBe(false)
    expect(res.body.error.code).toBe('LAST_OWNER')
    expect(res.body.error.message).toBe(LAST_OWNER_MESSAGE)
  }

  describe('PUT /api/users/:id/role', () => {
    it('rejects the only active OWNER lowering their own role and keeps OWNER', async () => {
      const { tenantId, ids } = await makeTenant('role-sole', { owner: { role: 'OWNER' }, staff: { role: 'STAFF' } })

      const res = await putRole(tenantId, ids.owner, ids.owner, 'STAFF')

      expectLastOwner(res)
      expect((await stored(ids.owner)).role).toBe('OWNER')
    })

    it('does not count an inactive second OWNER: lowering the only active OWNER is still rejected', async () => {
      const { tenantId, ids } = await makeTenant('role-inactive-second', {
        owner: { role: 'OWNER' },
        gone: { role: 'OWNER', isActive: false },
      })

      const res = await putRole(tenantId, ids.owner, ids.owner, 'DOCTOR')

      expectLastOwner(res)
      expect((await stored(ids.owner)).role).toBe('OWNER')
    })

    it('rejects the rule through a PIN profile acting on another user login', async () => {
      // The terminal is signed in as an ADMIN; the sole OWNER has unlocked
      // their profile on it and lowers their own role.
      const { tenantId, ids } = await makeTenant('role-profile', {
        owner: { role: 'OWNER' },
        admin: { role: 'ADMIN' },
      })

      const res = await putRole(tenantId, ids.admin, ids.owner, 'STAFF', { id: ids.owner, role: 'OWNER' })

      expectLastOwner(res)
      expect((await stored(ids.owner)).role).toBe('OWNER')
    })

    it('answers LAST_OWNER, not the plan-limit error, for a sole OWNER on a full doctor plan picking DOCTOR', async () => {
      // One doctor place, already taken: DOCTOR would be refused by the limit if it were reached.
      const { tenantId, ids } = await makeTenant(
        'role-full-doctors',
        { owner: { role: 'OWNER' }, doc: { role: 'DOCTOR' } },
        { maxDoctors: 1 }
      )

      const res = await putRole(tenantId, ids.owner, ids.owner, 'DOCTOR')

      expectLastOwner(res)
      expect(res.body.error.message).not.toMatch(/limit/i)
      expect((await stored(ids.owner)).role).toBe('OWNER')
    })

    it('allows OWNER to OWNER on the only OWNER', async () => {
      const { tenantId, ids } = await makeTenant('role-same', { owner: { role: 'OWNER' } })

      const res = await putRole(tenantId, ids.owner, ids.owner, 'OWNER')

      expect(res.status).toBe(200)
      expect((await stored(ids.owner)).role).toBe('OWNER')
    })

    it('allows a role change on an inactive OWNER when no other OWNER is active', async () => {
      const { tenantId, ids } = await makeTenant('role-inactive-target', {
        owner: { role: 'OWNER', isActive: false },
        admin: { role: 'ADMIN' },
      })

      const res = await putRole(tenantId, ids.admin, ids.owner, 'STAFF', { id: ids.admin, role: 'OWNER' })

      expect(res.status).toBe(200)
      expect((await stored(ids.owner)).role).toBe('STAFF')
    })

    it('does not apply to a non-OWNER target', async () => {
      const { tenantId, ids } = await makeTenant('role-non-owner', { owner: { role: 'OWNER' }, staff: { role: 'STAFF' } })

      const res = await putRole(tenantId, ids.owner, ids.staff, 'DOCTOR')

      expect(res.status).toBe(200)
      expect((await stored(ids.staff)).role).toBe('DOCTOR')
    })

    it('allows an OWNER to lower their own role when another OWNER is active', async () => {
      const { tenantId, ids } = await makeTenant('role-two-self', { owner: { role: 'OWNER' }, other: { role: 'OWNER' } })

      const res = await putRole(tenantId, ids.owner, ids.owner, 'DOCTOR')

      expect(res.status).toBe(200)
      expect((await stored(ids.owner)).role).toBe('DOCTOR')
      expect((await stored(ids.other)).role).toBe('OWNER')
    })

    it("allows an OWNER to lower the other OWNER's role when two are active", async () => {
      const { tenantId, ids } = await makeTenant('role-two-other', { owner: { role: 'OWNER' }, other: { role: 'OWNER' } })

      const res = await putRole(tenantId, ids.owner, ids.other, 'DOCTOR')

      expect(res.status).toBe(200)
      expect((await stored(ids.other)).role).toBe('DOCTOR')
      expect((await stored(ids.owner)).role).toBe('OWNER')
    })

    it('support path: lower one OWNER to STAFF, reset their PIN, restore OWNER, all 200', async () => {
      // The plan allows several admins, so restoring OWNER is not stopped by the limit.
      const { tenantId, ids } = await makeTenant(
        'support',
        { owner: { role: 'OWNER' }, other: { role: 'OWNER' } },
        { maxAdmins: 5 }
      )

      const lowered = await putRole(tenantId, ids.owner, ids.other, 'STAFF')
      const pin = await api()
        .put(`/api/users/${ids.other}/pin`)
        .set('Authorization', `Bearer ${generateToken(ids.owner, tenantId, 'OWNER')}`)
        .send({ pin: '7482' })
      const restored = await putRole(tenantId, ids.owner, ids.other, 'OWNER')

      expect([lowered.status, pin.status, restored.status]).toEqual([200, 200, 200])
      const row = await prisma.user.findUniqueOrThrow({ where: { id: ids.other }, select: { role: true, pinHash: true } })
      expect(row.role).toBe('OWNER')
      expect(await verifyPassword('7482', row.pinHash!)).toBe(true)
    })
  })

  // Task #783: OWNER, ADMIN and CLINIC_ADMIN share one limit. A refused role
  // change answers 403 PLAN_LIMIT_EXCEEDED with the count and the limit, and the
  // stored role does not change. An ACTIVE user moving inside that group does not
  // change the count, so it is not refused.
  describe('PUT /api/users/:id/role and the plan limit (#783)', () => {
    function expectLimit(
      res: { status: number; body: { success: boolean; error: { code: string; currentCount: number; limit: number } } },
      currentCount: number,
      limit: number
    ) {
      expect(res.status).toBe(403)
      expect(res.body.success).toBe(false)
      expect(res.body.error.code).toBe('PLAN_LIMIT_EXCEEDED')
      expect(res.body.error.currentCount).toBe(currentCount)
      expect(res.body.error.limit).toBe(limit)
    }

    it('refuses STAFF to ADMIN with every admin place used, naming the limit, and keeps STAFF', async () => {
      const { tenantId, ids } = await makeTenant(
        'limit-staff-admin',
        { owner: { role: 'OWNER' }, admin: { role: 'ADMIN' }, staff: { role: 'STAFF' } },
        { maxAdmins: 2 }
      )

      const res = await putRole(tenantId, ids.owner, ids.staff, 'ADMIN')

      expectLimit(res, 2, 2)
      expect((await stored(ids.staff)).role).toBe('STAFF')
    })

    it('refuses STAFF to OWNER with every admin place used', async () => {
      const { tenantId, ids } = await makeTenant(
        'limit-staff-owner',
        { owner: { role: 'OWNER' }, admin: { role: 'ADMIN' }, staff: { role: 'STAFF' } },
        { maxAdmins: 2 }
      )

      const res = await putRole(tenantId, ids.owner, ids.staff, 'OWNER')

      expectLimit(res, 2, 2)
      expect((await stored(ids.staff)).role).toBe('STAFF')
    })

    it('promotes an active ADMIN to OWNER with every admin place used', async () => {
      const { tenantId, ids } = await makeTenant(
        'limit-admin-owner',
        { owner: { role: 'OWNER' }, admin: { role: 'ADMIN' } },
        { maxAdmins: 2 }
      )

      const res = await putRole(tenantId, ids.owner, ids.admin, 'OWNER')

      expect(res.status).toBe(200)
      expect((await stored(ids.admin)).role).toBe('OWNER')
    })

    it('promotes an active CLINIC_ADMIN to OWNER with every admin place used', async () => {
      const { tenantId, ids } = await makeTenant(
        'limit-clinic-admin-owner',
        { owner: { role: 'OWNER' }, ca: { role: 'CLINIC_ADMIN' } },
        { maxAdmins: 2 }
      )

      const res = await putRole(tenantId, ids.owner, ids.ca, 'OWNER')

      expect(res.status).toBe(200)
      expect((await stored(ids.ca)).role).toBe('OWNER')
    })

    it('does not exempt an INACTIVE ADMIN: promoting it to OWNER is refused on a full plan', async () => {
      const { tenantId, ids } = await makeTenant(
        'limit-inactive-admin',
        { owner: { role: 'OWNER' }, admin: { role: 'ADMIN' }, gone: { role: 'ADMIN', isActive: false } },
        { maxAdmins: 2 }
      )

      const res = await putRole(tenantId, ids.owner, ids.gone, 'OWNER')

      expectLimit(res, 2, 2)
      expect((await stored(ids.gone)).role).toBe('ADMIN')
    })

    it('refuses STAFF to DOCTOR with every doctor place used, naming the doctor limit', async () => {
      const { tenantId, ids } = await makeTenant(
        'limit-staff-doctor',
        { owner: { role: 'OWNER' }, doc: { role: 'DOCTOR' }, staff: { role: 'STAFF' } },
        { maxDoctors: 1 }
      )

      const res = await putRole(tenantId, ids.owner, ids.staff, 'DOCTOR')

      expectLimit(res, 1, 1)
      expect(res.body.error).toMatchObject({ message: expect.stringContaining('Doctor limit reached') })
      expect((await stored(ids.staff)).role).toBe('STAFF')
    })

    it('does not exempt an active ADMIN moving out of the group to a full DOCTOR limit', async () => {
      const { tenantId, ids } = await makeTenant(
        'limit-admin-doctor',
        { owner: { role: 'OWNER' }, admin: { role: 'ADMIN' }, doc: { role: 'DOCTOR' } },
        { maxDoctors: 1 }
      )

      const res = await putRole(tenantId, ids.owner, ids.admin, 'DOCTOR')

      expectLimit(res, 1, 1)
      expect((await stored(ids.admin)).role).toBe('ADMIN')
    })

    it('still lets an ADMIN actor, who may not promote to OWNER, get the hierarchy error before the limit', async () => {
      const { tenantId, ids } = await makeTenant(
        'limit-admin-actor',
        { owner: { role: 'OWNER' }, admin: { role: 'ADMIN' }, staff: { role: 'STAFF' } },
        { maxAdmins: 2 }
      )

      const res = await api()
        .put(`/api/users/${ids.staff}/role`)
        .set('Authorization', `Bearer ${generateToken(ids.admin, tenantId, 'ADMIN')}`)
        .send({ role: 'OWNER' })

      expect(res.status).toBe(403)
      expect(res.body.error.code).not.toBe('PLAN_LIMIT_EXCEEDED')
      expect((await stored(ids.staff)).role).toBe('STAFF')
    })
  })

  describe('POST /api/users never creates an OWNER (#783)', () => {
    it('rejects role OWNER for a user and for a profile with 400 and creates nothing', async () => {
      const { tenantId, ids } = await makeTenant('create-owner', { owner: { role: 'OWNER' } }, { maxAdmins: 5 })
      const before = await prisma.user.count({ where: { tenantId } })
      const auth = `Bearer ${generateToken(ids.owner, tenantId, 'OWNER')}`

      const user = await api()
        .post('/api/users')
        .set('Authorization', auth)
        .send({ email: `new-${run}@last-owner.test`, password: 'Password123!', firstName: 'N', lastName: 'N', role: 'OWNER' })
      const profile = await api()
        .post('/api/users')
        .set('Authorization', auth)
        .send({ profileOnly: true, firstName: 'N', lastName: 'N', role: 'OWNER' })

      expect([user.status, profile.status]).toEqual([400, 400])
      expect(user.body.error.code).toBe('INVALID_PAYLOAD')
      expect(profile.body.error.code).toBe('INVALID_PAYLOAD')
      expect(await prisma.user.count({ where: { tenantId } })).toBe(before)
    })
  })

  describe('PUT /api/users/:id with isActive: false', () => {
    it('rejects the only active OWNER deactivating themselves and stores no field of the request', async () => {
      const { tenantId, ids } = await makeTenant('active-sole', { owner: { role: 'OWNER' } })

      const res = await putUser(tenantId, ids.owner, ids.owner, { isActive: false, firstName: 'Renamed' })

      expectLastOwner(res)
      expect(await stored(ids.owner)).toEqual({ role: 'OWNER', isActive: true, firstName: 'owner' })
    })

    it('does not count an inactive second OWNER', async () => {
      const { tenantId, ids } = await makeTenant('active-inactive-second', {
        owner: { role: 'OWNER' },
        gone: { role: 'OWNER', isActive: false },
      })

      const res = await putUser(tenantId, ids.owner, ids.owner, { isActive: false })

      expectLastOwner(res)
      expect((await stored(ids.owner)).isActive).toBe(true)
    })

    it('rejects the rule through a PIN profile acting on another user login', async () => {
      const { tenantId, ids } = await makeTenant('active-profile', {
        owner: { role: 'OWNER' },
        admin: { role: 'ADMIN' },
      })

      const res = await api()
        .put(`/api/users/${ids.owner}`)
        .set('Authorization', `Bearer ${generateToken(ids.admin, tenantId, 'ADMIN')}`)
        .set('X-Profile-Token', generateProfileToken(ids.owner, tenantId, 'OWNER'))
        .send({ isActive: false })

      expectLastOwner(res)
      expect((await stored(ids.owner)).isActive).toBe(true)
    })

    it('allows an OWNER to deactivate themselves when another OWNER is active', async () => {
      const { tenantId, ids } = await makeTenant('active-two', { owner: { role: 'OWNER' }, other: { role: 'OWNER' } })

      const res = await putUser(tenantId, ids.owner, ids.owner, { isActive: false })

      expect(res.status).toBe(200)
      expect((await stored(ids.owner)).isActive).toBe(false)
    })

    it('allows deactivating an inactive OWNER (no change in the active count)', async () => {
      const { tenantId, ids } = await makeTenant('active-already-off', {
        owner: { role: 'OWNER', isActive: false },
        admin: { role: 'ADMIN' },
      })

      const res = await putUser(tenantId, ids.owner, ids.owner, { isActive: false })

      expect(res.status).toBe(200)
      expect((await stored(ids.owner)).isActive).toBe(false)
    })
  })

  describe('concurrency', () => {
    it('two simultaneous demotions of the only two OWNERs give one 200, one 409 and one active OWNER', async () => {
      // Each OWNER lowers the other. Without a lock both read "the other is
      // still an OWNER" and both write, leaving the tenant with none. The
      // barrier holds the users writes until both requests are waiting on
      // something (the users table or the tenant row), then releases them
      // together: the worst-case interleaving, every time.
      const { tenantId, ids } = await makeTenant('race', { a: { role: 'OWNER' }, b: { role: 'OWNER' } })

      const { results, parkedAtRelease } = await burstBehindTableLock(
        'users',
        2,
        (i) => (i === 0 ? putRole(tenantId, ids.a, ids.b, 'STAFF') : putRole(tenantId, ids.b, ids.a, 'STAFF')),
        { countAnyLockWait: true }
      )

      // Both requests were held back before release; otherwise they ran one
      // after the other and the assertions below would pass for the wrong reason.
      expect(parkedAtRelease).toBe(2)
      expect(results.map((r) => r.status).sort()).toEqual([200, 409])
      expect(results.find((r) => r.status === 409)!.body.error.code).toBe('LAST_OWNER')
      expect(await prisma.user.count({ where: { tenantId, role: 'OWNER', isActive: true } })).toBe(1)
    })
  })
})
