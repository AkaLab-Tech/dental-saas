/**
 * Task #813: GET /api/labworks and GET /api/labworks/export order rows that
 * share a date by descending id, so offset pages are stable.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '@dental/database'
import { api } from '../test/http.js'
import { generateToken } from '../test/tokens.js'
import { hashPassword } from '../services/auth.service.js'

describe('Labworks ordering on tied dates (task #813)', () => {
  let tenantId: string
  let token: string
  const stamp = Date.now()

  // Date first, then id descending: the newer row has the lowest id and the
  // older one the highest, so date stays the first key.
  const expected = ['Newer a', 'Tied f', 'Tied e', 'Tied d', 'Tied c', 'Tied b', 'Older g']

  const get = (url: string) => api().get(url).set('Authorization', `Bearer ${token}`)

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: {
        name: 'Labworks Order Clinic',
        slug: `test-labworks-order-${stamp}`,
        currency: 'USD',
        timezone: 'America/New_York',
      },
    })
    tenantId = tenant.id

    const user = await prisma.user.create({
      data: {
        tenantId,
        email: `admin-${stamp}@labworks-order-test.com`,
        firstName: 'Admin',
        lastName: 'User',
        passwordHash: await hashPassword('password123'),
        role: 'ADMIN',
      },
    })
    token = generateToken(user.id, tenantId, 'ADMIN')

    // Inserted one by one, in an order that is neither ascending nor descending by id.
    const rows = [
      ['d', 'Tied', '2026-03-02'],
      ['b', 'Tied', '2026-03-02'],
      ['f', 'Tied', '2026-03-02'],
      ['g', 'Older', '2026-03-01'],
      ['c', 'Tied', '2026-03-02'],
      ['a', 'Newer', '2026-03-03'],
      ['e', 'Tied', '2026-03-02'],
    ]
    for (const [key, group, date] of rows) {
      await prisma.labwork.create({
        data: { id: `order-${stamp}-${key}`, tenantId, lab: `${group} ${key}`, date: new Date(date), price: 10 },
      })
    }
  })

  afterAll(async () => {
    await prisma.labwork.deleteMany({ where: { tenantId } })
    await prisma.user.deleteMany({ where: { tenantId } })
    await prisma.tenant.deleteMany({ where: { id: tenantId } })
  })

  it('lists tied dates by descending id across pages', async () => {
    const labs: string[] = []
    for (let offset = 0; offset < expected.length; offset += 2) {
      const response = await get(`/api/labworks?limit=2&offset=${offset}`)
      expect(response.status).toBe(200)
      labs.push(...response.body.data.map((l: { lab: string }) => l.lab))
    }

    expect(labs).toEqual(expected)
  })

  it('exports tied dates by descending id', async () => {
    const response = await get('/api/labworks/export')

    expect(response.status).toBe(200)
    expect(response.text.match(/(Newer|Tied|Older) [a-g]/g)).toEqual(expected)
  })
})
