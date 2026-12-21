import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '@dental/database'
import { listBillableItems } from './payment.service.js'
import { createVisitPaymentFixture, type VisitPaymentFixture } from '../test/visit-payment-fixture.js'

/**
 * Task #796: FIFO order is total. Billable items that share a date (budget
 * items executed at one visit always do) sort by type (appointment, labwork,
 * budgetItem) and then by id, so the allocation, and therefore the persisted
 * isPaid flags, do not depend on the row order the database returns.
 *
 * Row order cannot be forced, so the rows are written in an order that is the
 * opposite of the expected one (explicit ids, inserted descending): a sort that
 * only compared dates would hand them back in insertion order and fail.
 */
// Per-run prefix: a killed run cannot leave rows that collide with the next run.
// Fixed length, so relative id order is the same in every run.
const P = `tie796-${randomUUID().slice(0, 8)}-`

describe('billable item order: ties on date (#796)', () => {
  let fx: VisitPaymentFixture
  let tenantId: string

  beforeAll(async () => {
    fx = await createVisitPaymentFixture('fifo-tie-796')
    tenantId = fx.tenantId
  })
  afterAll(async () => {
    await fx.destroy()
  })
  beforeEach(async () => {
    await fx.wipe()
  })

  it('lines executed at one visit come back in ascending id order, whatever the insertion order', async () => {
    const patientId = await fx.newPatient('tie-lines')
    const budgetId = await fx.budget(patientId, { status: 'APPROVED' })
    const visit = await fx.appointment(patientId, 5, null)
    const ids = [`${P}e`, `${P}b`, `${P}d`, `${P}a`, `${P}c`]
    for (const [i, id] of ids.entries()) {
      await prisma.budgetItem.create({
        data: { id, budgetId, description: 'Item', quantity: 1, unitPrice: 100 + i, totalPrice: 100 + i, status: 'EXECUTED' },
      })
      await fx.link(id, visit, 'EXECUTED')
    }

    const billable = await listBillableItems(tenantId, patientId)

    expect(billable.map((b) => b.id)).toEqual([`${P}a`, `${P}b`, `${P}c`, `${P}d`, `${P}e`])
    expect(new Set(billable.map((b) => b.date.getTime())).size).toBe(1)
  })

  it('on one date a visit comes first, then a labwork, then a budget item; ids order within each type', async () => {
    const patientId = await fx.newPatient('tie-types')
    const budgetId = await fx.budget(patientId, { status: 'APPROVED' })
    // Everything sits at the same instant: day 6, 10:00.
    const at = fx.thisMonth(6)
    const lineId = await fx.item(budgetId, 1300, 'EXECUTED')
    await fx.link(lineId, await fx.appointment(patientId, 6, null, { isActive: false }), 'EXECUTED')
    for (const id of [`${P}lab-z`, `${P}lab-m`]) {
      await prisma.labwork.create({ data: { id, tenantId, patientId, lab: 'Lab 796', date: at, price: 40 } })
    }
    const visitB = await fx.appointment(patientId, 6, 300, { id: `${P}visit-z` })
    const visitA = await fx.appointment(patientId, 6, 200, { id: `${P}visit-m` })

    const billable = await listBillableItems(tenantId, patientId)

    expect(billable.map((b) => [b.type, b.id])).toEqual([
      ['appointment', visitA],
      ['appointment', visitB],
      ['labwork', `${P}lab-m`],
      ['labwork', `${P}lab-z`],
      ['budgetItem', lineId],
    ])
  })
})
