import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { prisma } from '@dental/database'
import { getPatientBalance, listBillableItems } from './payment.service.js'
import { updateBudgetItem } from './budget.service.js'
import { confirmExecutedBudgetItems } from './budget-appointment.service.js'
import { createVisitPaymentFixture, type VisitPaymentFixture } from '../test/visit-payment-fixture.js'

/**
 * Task #688 part 3: executed work cannot be cancelled, only sent back to
 * Pendiente, and Pendiente undoes it (removes its EXECUTED links and with them
 * its charge). One copy of each guard, referenced by number:
 *
 *   U-1   CANCELLED on an EXECUTED line is refused; SCHEDULED / IN_PROGRESS too
 *   U-2   CANCELLED on a legacy PENDING line that holds an EXECUTED link is
 *         refused, on a live visit and on a deleted visit, asserted separately
 *   U-3   a never-executed line can still be CANCELLED
 *   U-4   Pendiente on an executed line removes its charge and its links
 *   U-5   after U-4 the SCHEDULED link's outcome is null and re-confirming
 *         EXECUTED bills again
 *   U-6   a description / price edit of an EXECUTED line is accepted
 *
 * The legacy state of U-2 (PENDING status holding an EXECUTED link) cannot be
 * produced through the API any more, so it is written with prisma. Prices are
 * distinct per test so a swap cannot hide.
 */
describe('executed work: cancel refused, Pendiente undoes it (#688 part 3)', () => {
  let fx: VisitPaymentFixture
  let tenantId: string

  beforeAll(async () => {
    fx = await createVisitPaymentFixture('undo-688')
    tenantId = fx.tenantId
  })
  afterAll(async () => {
    await fx.destroy()
  })
  beforeEach(async () => {
    await fx.wipe()
  })

  async function setup(price: number, status: 'PENDING' | 'EXECUTED' | 'SCHEDULED' = 'EXECUTED') {
    const patientId = await fx.newPatient('U')
    const budgetId = await fx.budget(patientId, { status: 'APPROVED' })
    const itemId = await fx.item(budgetId, price, status)
    return { patientId, budgetId, itemId }
  }

  const statusOf = async (itemId: string) =>
    (await prisma.budgetItem.findUniqueOrThrow({ where: { id: itemId } })).status
  const links = (itemId: string) =>
    prisma.budgetItemAppointment.findMany({
      where: { budgetItemId: itemId },
      orderBy: { role: 'asc' },
    })
  const balance = async (patientId: string) => {
    const r = await getPatientBalance(tenantId, patientId)
    if (!r.success) throw new Error(`getPatientBalance failed: ${r.code}`)
    return r.data
  }

  it('U-1: CANCELLED on an EXECUTED line is refused with ITEM_EXECUTED_CANNOT_BE_CANCELLED and nothing moves', async () => {
    const { patientId, budgetId, itemId } = await setup(1100)
    const visit = await fx.appointment(patientId, 5, null)
    await fx.link(itemId, visit, 'EXECUTED')

    const res = await updateBudgetItem(tenantId, budgetId, itemId, { status: 'CANCELLED' })

    expect(res).toEqual({ success: false, code: 'ITEM_EXECUTED_CANNOT_BE_CANCELLED' })
    expect(await statusOf(itemId)).toBe('EXECUTED')
    expect((await links(itemId)).map((l) => l.role)).toEqual(['EXECUTED'])
    expect((await balance(patientId)).totalDebt).toBe(1100)
  })

  it.each(['SCHEDULED', 'IN_PROGRESS'] as const)(
    'U-1: %s on an EXECUTED line is refused with ITEM_EXECUTED_ONLY_BACK_TO_PENDING',
    async (target) => {
      const { patientId, budgetId, itemId } = await setup(1150)
      const visit = await fx.appointment(patientId, 5, null)
      await fx.link(itemId, visit, 'EXECUTED')

      const res = await updateBudgetItem(tenantId, budgetId, itemId, { status: target })

      expect(res).toEqual({ success: false, code: 'ITEM_EXECUTED_ONLY_BACK_TO_PENDING' })
      expect(await statusOf(itemId)).toBe('EXECUTED')
      expect((await balance(patientId)).totalDebt).toBe(1150)
    }
  )

  it('U-2 (live visit): CANCELLED on a legacy PENDING line holding an EXECUTED link on a live visit is refused', async () => {
    const { patientId, budgetId, itemId } = await setup(1200, 'PENDING')
    const visit = await fx.appointment(patientId, 6, null)
    await fx.link(itemId, visit, 'EXECUTED')

    const res = await updateBudgetItem(tenantId, budgetId, itemId, { status: 'CANCELLED' })

    expect(res).toEqual({ success: false, code: 'ITEM_EXECUTED_CANNOT_BE_CANCELLED' })
    expect(await statusOf(itemId)).toBe('PENDING')
    expect(await links(itemId)).toHaveLength(1)
    expect((await balance(patientId)).totalDebt).toBe(1200)
  })

  it('U-2 (deleted visit): CANCELLED on a legacy PENDING line holding an EXECUTED link on a deleted visit is refused', async () => {
    const { patientId, budgetId, itemId } = await setup(1250, 'PENDING')
    const visit = await fx.appointment(patientId, 6, null, { isActive: false })
    await fx.link(itemId, visit, 'EXECUTED')

    const res = await updateBudgetItem(tenantId, budgetId, itemId, { status: 'CANCELLED' })

    expect(res).toEqual({ success: false, code: 'ITEM_EXECUTED_CANNOT_BE_CANCELLED' })
    expect(await statusOf(itemId)).toBe('PENDING')
    expect(await links(itemId)).toHaveLength(1)
    expect((await balance(patientId)).totalDebt).toBe(1250)
  })

  it('U-3: a never-executed line (no EXECUTED link, even with a SCHEDULED link) can still be CANCELLED', async () => {
    const plain = await setup(1300, 'PENDING')
    const okPlain = await updateBudgetItem(tenantId, plain.budgetId, plain.itemId, {
      status: 'CANCELLED',
    })
    expect(okPlain.success).toBe(true)
    expect(await statusOf(plain.itemId)).toBe('CANCELLED')

    const sched = await setup(1350, 'SCHEDULED')
    const visit = await fx.appointment(sched.patientId, 7, null)
    await fx.link(sched.itemId, visit, 'SCHEDULED')
    const okSched = await updateBudgetItem(tenantId, sched.budgetId, sched.itemId, {
      status: 'CANCELLED',
    })
    expect(okSched.success).toBe(true)
    expect(await statusOf(sched.itemId)).toBe('CANCELLED')
  })

  it('U-4: Pendiente on an executed line removes its charge and its EXECUTED links, live visit', async () => {
    const { patientId, budgetId, itemId } = await setup(1400)
    const visit = await fx.appointment(patientId, 8, null)
    await fx.link(itemId, visit, 'EXECUTED')
    expect((await balance(patientId)).totalDebt).toBe(1400)

    const res = await updateBudgetItem(tenantId, budgetId, itemId, { status: 'PENDING' })

    expect(res.success).toBe(true)
    expect(await statusOf(itemId)).toBe('PENDING')
    expect(await links(itemId)).toEqual([])
    expect(await listBillableItems(tenantId, patientId)).toEqual([])
    expect(await balance(patientId)).toEqual({ totalDebt: 0, totalPaid: 0, outstanding: 0, credit: 0 })
  })

  it('U-4: Pendiente also removes a link on a deleted visit, and a legacy PENDING line holding one', async () => {
    const dead = await setup(1450)
    const deadVisit = await fx.appointment(dead.patientId, 8, null, { isActive: false })
    await fx.link(dead.itemId, deadVisit, 'EXECUTED')
    expect((await balance(dead.patientId)).totalDebt).toBe(1450)
    expect((await updateBudgetItem(tenantId, dead.budgetId, dead.itemId, { status: 'PENDING' })).success).toBe(true)
    expect(await links(dead.itemId)).toEqual([])
    expect((await balance(dead.patientId)).totalDebt).toBe(0)

    const legacy = await setup(1470, 'PENDING')
    const liveVisit = await fx.appointment(legacy.patientId, 9, null)
    await fx.link(legacy.itemId, liveVisit, 'EXECUTED')
    expect((await balance(legacy.patientId)).totalDebt).toBe(1470)
    // A legacy line is undone deliberately: the clinic sets it to EXECUTED, then to Pendiente.
    expect((await updateBudgetItem(tenantId, legacy.budgetId, legacy.itemId, { status: 'EXECUTED' })).success).toBe(true)
    expect((await balance(legacy.patientId)).totalDebt).toBe(1470)
    expect((await updateBudgetItem(tenantId, legacy.budgetId, legacy.itemId, { status: 'PENDING' })).success).toBe(true)
    expect(await statusOf(legacy.itemId)).toBe('PENDING')
    expect(await links(legacy.itemId)).toEqual([])
    expect((await balance(legacy.patientId)).totalDebt).toBe(0)
  })

  it('U-4: a line that was never executed sent to Pendiente deletes nothing (SCHEDULED link kept)', async () => {
    const { patientId, budgetId, itemId } = await setup(1480, 'SCHEDULED')
    const visit = await fx.appointment(patientId, 9, null)
    await fx.link(itemId, visit, 'SCHEDULED')

    const res = await updateBudgetItem(tenantId, budgetId, itemId, { status: 'PENDING' })

    expect(res.success).toBe(true)
    expect((await links(itemId)).map((l) => [l.role, l.outcome])).toEqual([['SCHEDULED', null]])
  })

  it('U-5: after Pendiente the SCHEDULED link outcome is null, and re-confirming EXECUTED bills again', async () => {
    const { patientId, budgetId, itemId } = await setup(1500)
    const visit = await fx.appointment(patientId, 10, null)
    await fx.link(itemId, visit, 'SCHEDULED', 'EXECUTED')
    await fx.link(itemId, visit, 'EXECUTED')
    const other = await fx.appointment(patientId, 11, null)
    await fx.link(itemId, other, 'SCHEDULED', 'PENDING')

    const res = await updateBudgetItem(tenantId, budgetId, itemId, { status: 'PENDING' })
    expect(res.success).toBe(true)

    const after = await links(itemId)
    expect(after.map((l) => [l.appointmentId, l.role, l.outcome]).sort()).toEqual(
      [
        [visit, 'SCHEDULED', null],
        [other, 'SCHEDULED', 'PENDING'],
      ].sort()
    )
    expect((await balance(patientId)).totalDebt).toBe(0)

    const again = await confirmExecutedBudgetItems(tenantId, visit, [itemId], null)
    expect(again.success).toBe(true)
    expect(await statusOf(itemId)).toBe('EXECUTED')
    expect((await balance(patientId)).totalDebt).toBe(1500)
  })

  it('U-6: a description and price edit of an EXECUTED line is accepted, resent EXECUTED included, and keeps the link', async () => {
    const { patientId, budgetId, itemId } = await setup(1600)
    const visit = await fx.appointment(patientId, 12, null)
    await fx.link(itemId, visit, 'EXECUTED')

    const res = await updateBudgetItem(tenantId, budgetId, itemId, {
      description: 'Corregido',
      unitPrice: 1650,
      status: 'EXECUTED',
    })

    expect(res.success).toBe(true)
    const stored = await prisma.budgetItem.findUniqueOrThrow({ where: { id: itemId } })
    expect(stored.description).toBe('Corregido')
    expect(stored.unitPrice.toNumber()).toBe(1650)
    expect(stored.status).toBe('EXECUTED')
    expect(await links(itemId)).toHaveLength(1)
    expect((await balance(patientId)).totalDebt).toBe(1650)
  })

  it('U-6: a description-only edit with no status keeps an EXECUTED line as it was', async () => {
    const { patientId, budgetId, itemId } = await setup(1700)
    const visit = await fx.appointment(patientId, 12, null)
    await fx.link(itemId, visit, 'EXECUTED')

    const res = await updateBudgetItem(tenantId, budgetId, itemId, { description: 'Solo texto' })

    expect(res.success).toBe(true)
    expect(await statusOf(itemId)).toBe('EXECUTED')
    expect(await links(itemId)).toHaveLength(1)
  })

  it('U-7: a description-only save of a legacy PENDING line holding an EXECUTED link that re-sends status PENDING keeps the link and the charge', async () => {
    const { patientId, budgetId, itemId } = await setup(1800, 'PENDING')
    const visit = await fx.appointment(patientId, 13, null)
    await fx.link(itemId, visit, 'EXECUTED')
    expect((await balance(patientId)).totalDebt).toBe(1800)

    const res = await updateBudgetItem(tenantId, budgetId, itemId, {
      description: 'Solo texto',
      status: 'PENDING',
    })

    expect(res.success).toBe(true)
    const stored = await prisma.budgetItem.findUniqueOrThrow({ where: { id: itemId } })
    expect(stored.description).toBe('Solo texto')
    expect(stored.status).toBe('PENDING')
    expect((await links(itemId)).map((l) => l.role)).toEqual(['EXECUTED'])
    expect((await balance(patientId)).totalDebt).toBe(1800)
  })

  it.each(['CANCELLED', 'SCHEDULED', 'IN_PROGRESS'] as const)(
    'U-7: a legacy line whose stored status is %s and holds an EXECUTED link can be edited with that status re-sent, link and charge kept',
    async (status) => {
      const { patientId, budgetId, itemId } = await setup(1850, 'PENDING')
      await prisma.budgetItem.update({ where: { id: itemId }, data: { status } })
      const visit = await fx.appointment(patientId, 13, null)
      await fx.link(itemId, visit, 'EXECUTED')

      const res = await updateBudgetItem(tenantId, budgetId, itemId, {
        description: 'Solo texto',
        status,
      })

      expect(res.success).toBe(true)
      expect(await statusOf(itemId)).toBe(status)
      expect(await links(itemId)).toHaveLength(1)
    }
  )
})
