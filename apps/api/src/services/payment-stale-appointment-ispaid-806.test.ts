import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { prisma } from '@dental/database'

import { recalculatePaidStatus } from './payment.service.js'
import { deleteAppointment, updateAppointment } from './appointment.service.js'
import { getOverviewStats } from './stats.service.js'
import { createCancelledFixture, type CancelledFixture } from '../test/cancelled-fixture.js'

/**
 * Task #806: an appointment that bills nothing does not keep isPaid=true.
 * Labworks outside the billable set keep whatever flag they have.
 *
 * Flags are always read from the database.
 */
describe('stale appointment isPaid (#806)', () => {
  let fx: CancelledFixture

  beforeEach(async () => {
    fx = await createCancelledFixture('stale-806')
  })
  afterEach(async () => {
    await fx.destroy()
  })

  const appointmentPaid = async (id: string) =>
    (await prisma.appointment.findUniqueOrThrow({ where: { id } })).isPaid
  const labworkPaid = async (id: string) => (await prisma.labwork.findUniqueOrThrow({ where: { id } })).isPaid

  async function labwork(patientId: string, price: number, data: Record<string, unknown> = {}) {
    return (
      await prisma.labwork.create({
        data: { tenantId: fx.tenantId, patientId, lab: 'Lab 806', date: fx.thisMonth(12), price, ...data },
      })
    ).id
  }

  /** A standing visit that the real allocation marks paid. */
  async function paidVisit(cost: number) {
    const patientId = await fx.newPatient('paid')
    const id = await fx.appointment(patientId, 10, cost)
    await fx.payment(patientId, cost)
    await recalculatePaidStatus(fx.tenantId, patientId)
    expect(await appointmentPaid(id)).toBe(true)
    return { patientId, id }
  }

  it('deleting a paid appointment leaves it unpaid', async () => {
    const { id } = await paidVisit(300)

    const result = await deleteAppointment(fx.tenantId, id, null)

    expect(result.error).toBeUndefined()
    expect(await appointmentPaid(id)).toBe(false)
  })

  it.each([
    ['0', 0],
    ['null', null],
  ])('changing a paid appointment cost to %s leaves it unpaid', async (_label, cost) => {
    const { id } = await paidVisit(300)

    const result = await updateAppointment(fx.tenantId, id, { cost }, null)

    expect(result.error).toBeUndefined()
    expect(result.appointment!.isPaid).toBe(false)
    expect(await appointmentPaid(id)).toBe(false)
  })

  it('clears a stale flag on an active cancelled visit, and the accrual drops by exactly its cost', async () => {
    const { patientId, id: standing } = await paidVisit(200)
    // Cancelled through the edit form before #596: still flagged, no earmark.
    const cancelled = await fx.appointment(patientId, 11, 150, { status: 'CANCELLED', isPaid: true })
    const accrual = async () => (await getOverviewStats(fx.tenantId)).monthlyBilledPaid
    expect(await accrual()).toBe(350)

    await recalculatePaidStatus(fx.tenantId, patientId)

    expect(await appointmentPaid(cancelled)).toBe(false)
    expect(await appointmentPaid(standing)).toBe(true)
    expect(await accrual()).toBe(200)
  })

  it('touches nothing but the appointments of this patient that bill nothing', async () => {
    const patientId = await fx.newPatient('scope')
    const other = await fx.newPatient('other')
    const standing = await fx.appointment(patientId, 8, 100, { isPaid: true })
    const stale = await fx.appointment(patientId, 9, 80, { status: 'CANCELLED', isPaid: true })
    const manualPaid = await labwork(patientId, 0, { isPaid: true })
    const manualUnpaid = await labwork(patientId, 0, { isPaid: false })
    const included = await labwork(patientId, 90, { priceIncludedInAppointment: true, isPaid: true })
    const deletedPriced = await labwork(patientId, 400, { isActive: false, isPaid: true })
    const otherStale = await fx.appointment(other, 9, 70, { status: 'CANCELLED', isPaid: true })
    await fx.payment(patientId, 100)

    const result = await recalculatePaidStatus(fx.tenantId, patientId)

    // The sweep ran, so the untouched rows below are not green for want of it.
    expect(await appointmentPaid(stale)).toBe(false)
    expect(result).toEqual({
      appointmentChanges: 0,
      labworkChanges: 0,
      budgetItemChanges: 0,
      staleAppointmentChanges: 1,
    })
    expect(await appointmentPaid(standing)).toBe(true)
    expect(await labworkPaid(manualPaid)).toBe(true)
    expect(await labworkPaid(manualUnpaid)).toBe(false)
    expect(await labworkPaid(included)).toBe(true)
    expect(await labworkPaid(deletedPriced)).toBe(true)
    expect(await appointmentPaid(otherStale)).toBe(true)
  })

  it('counts the sweep apart from appointmentChanges, and a dry run writes none of it', async () => {
    const patientId = await fx.newPatient('dry')
    const unpaidStanding = await fx.appointment(patientId, 5, 50, { isPaid: false })
    const stale = [
      await fx.appointment(patientId, 6, 80, { status: 'CANCELLED', isPaid: true }),
      await fx.appointment(patientId, 7, 90, { isActive: false, isPaid: true }),
      await fx.appointment(patientId, 8, null, { isPaid: true }),
      await fx.appointment(patientId, 9, 0, { isPaid: true }),
    ]
    await fx.payment(patientId, 50)
    const expected = { appointmentChanges: 1, labworkChanges: 0, budgetItemChanges: 0, staleAppointmentChanges: 4 }
    const flags = () => Promise.all([unpaidStanding, ...stale].map(appointmentPaid))

    expect(await recalculatePaidStatus(fx.tenantId, patientId, { dryRun: true })).toEqual(expected)
    expect(await flags()).toEqual([false, true, true, true, true])

    expect(await recalculatePaidStatus(fx.tenantId, patientId)).toEqual(expected)
    expect(await flags()).toEqual([true, false, false, false, false])

    expect(await recalculatePaidStatus(fx.tenantId, patientId, { dryRun: true })).toEqual({
      appointmentChanges: 0,
      labworkChanges: 0,
      budgetItemChanges: 0,
      staleAppointmentChanges: 0,
    })
  })
})
