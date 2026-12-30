/**
 * Task #813: `deleted=true` on GET /api/labworks and GET /api/labworks/export
 * returns only soft-deleted lab works.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '@dental/database'
import { api } from '../test/http.js'
import { generateToken } from '../test/tokens.js'
import { hashPassword } from '../services/auth.service.js'

describe('Labworks deleted=true (task #813)', () => {
  let tenantId: string
  let otherTenantId: string
  let token: string
  let restorableId: string
  const stamp = Date.now()

  async function createTenant(slug: string) {
    const tenant = await prisma.tenant.create({
      data: { name: 'Deleted Labworks Clinic', slug, currency: 'USD', timezone: 'America/New_York' },
    })
    return tenant.id
  }

  async function labwork(tenant: string, lab: string, date: string, isActive: boolean) {
    const row = await prisma.labwork.create({
      data: { tenantId: tenant, lab, date: new Date(date), price: 10, isActive },
    })
    return row.id
  }

  const get = (url: string) => api().get(url).set('Authorization', `Bearer ${token}`)

  const labsOf = (body: { data: { lab: string }[] }) => body.data.map((l) => l.lab)

  /** Lab column of a CSV export, without the header row. */
  const csvLabs = (text: string) =>
    ['Active Alpha', 'Active Beta', 'Deleted Alpha', 'Deleted Beta', 'Deleted Elsewhere'].filter((lab) =>
      text.includes(lab)
    )

  beforeAll(async () => {
    tenantId = await createTenant(`test-labworks-deleted-${stamp}`)
    otherTenantId = await createTenant(`test-labworks-deleted-other-${stamp}`)

    const user = await prisma.user.create({
      data: {
        tenantId,
        email: `admin-${stamp}@labworks-deleted-test.com`,
        firstName: 'Admin',
        lastName: 'User',
        passwordHash: await hashPassword('password123'),
        role: 'ADMIN',
      },
    })
    token = generateToken(user.id, tenantId, 'ADMIN')

    await labwork(tenantId, 'Active Alpha', '2026-03-01', true)
    await labwork(tenantId, 'Active Beta', '2026-03-02', true)
    restorableId = await labwork(tenantId, 'Deleted Alpha', '2026-03-03', false)
    await labwork(tenantId, 'Deleted Beta', '2026-03-04', false)
    await labwork(otherTenantId, 'Deleted Elsewhere', '2026-03-05', false)
  })

  afterAll(async () => {
    const tenants = { in: [tenantId, otherTenantId] }
    await prisma.labwork.deleteMany({ where: { tenantId: tenants } })
    await prisma.user.deleteMany({ where: { tenantId: tenants } })
    await prisma.tenant.deleteMany({ where: { id: tenants } })
  })

  it('lists only the deleted rows of this tenant, newest first, with their total', async () => {
    const response = await get('/api/labworks?deleted=true')

    expect(response.status).toBe(200)
    expect(labsOf(response.body)).toEqual(['Deleted Beta', 'Deleted Alpha'])
    expect(response.body.data.map((l: { isActive: boolean }) => l.isActive)).toEqual([false, false])
    expect(response.body.pagination.total).toBe(2)
  })

  it('counts every deleted row in total when the page holds only one', async () => {
    const response = await get('/api/labworks?deleted=true&limit=1')

    expect(labsOf(response.body)).toEqual(['Deleted Beta'])
    expect(response.body.pagination.total).toBe(2)
  })

  it('wins over includeInactive=true', async () => {
    const response = await get('/api/labworks?deleted=true&includeInactive=true')

    expect(labsOf(response.body)).toEqual(['Deleted Beta', 'Deleted Alpha'])
    expect(response.body.pagination.total).toBe(2)
  })

  it('combines with search', async () => {
    const response = await get('/api/labworks?deleted=true&search=Alpha')

    expect(labsOf(response.body)).toEqual(['Deleted Alpha'])
    expect(response.body.pagination.total).toBe(1)
  })

  it.each(['', '?deleted=false', '?deleted=1'])('returns only active rows for "%s"', async (query) => {
    const response = await get(`/api/labworks${query}`)

    expect(labsOf(response.body)).toEqual(['Active Beta', 'Active Alpha'])
    expect(response.body.pagination.total).toBe(2)
  })

  it('leaves includeInactive=true returning active and deleted rows together', async () => {
    const response = await get('/api/labworks?includeInactive=true')

    expect(labsOf(response.body)).toEqual(['Deleted Beta', 'Deleted Alpha', 'Active Beta', 'Active Alpha'])
    expect(response.body.pagination.total).toBe(4)
  })

  it('exports only the deleted rows of this tenant', async () => {
    const response = await get('/api/labworks/export?deleted=true')

    expect(response.status).toBe(200)
    expect(csvLabs(response.text)).toEqual(['Deleted Alpha', 'Deleted Beta'])
  })

  it('combines deleted with search on export', async () => {
    const response = await get('/api/labworks/export?deleted=true&search=Beta')

    expect(csvLabs(response.text)).toEqual(['Deleted Beta'])
  })

  it('still exports only active rows without the parameter', async () => {
    const response = await get('/api/labworks/export')

    expect(csvLabs(response.text)).toEqual(['Active Alpha', 'Active Beta'])
  })

  // Runs last: it changes the fixtures.
  it('moves a restored row out of the deleted list and back into the active one', async () => {
    const restore = await api()
      .put(`/api/labworks/${restorableId}/restore`)
      .set('Authorization', `Bearer ${token}`)
    expect(restore.status).toBe(200)
    expect(restore.body.data.isActive).toBe(true)

    expect(labsOf((await get('/api/labworks?deleted=true')).body)).toEqual(['Deleted Beta'])
    expect(labsOf((await get('/api/labworks')).body)).toEqual(['Deleted Alpha', 'Active Beta', 'Active Alpha'])
  })
})
