/**
 * getOverviewStats — dashboard "pending payments" (task #396).
 *
 * These tests are DB-backed on purpose: the headline acceptance criterion is
 * that the dashboard figure and the debtors screen can never disagree, and
 * that can only be shown by running BOTH real queries over one seeded tenant.
 *
 * They live in this sibling file rather than inside stats.service.test.ts
 * because that file mocks the whole `@dental/database` module (a hoisted,
 * file-scoped `vi.mock` exposing only doctor/appointment/labwork.findMany),
 * so no real Prisma call — and therefore no cross-check against listDebtors —
 * is reachable from it. stats.service.test.ts is left untouched.
 *
 * Money fixtures are 2-decimal clinic amounts (178.30 / 165.95, not round
 * hundreds) so that a cents-level drift in the aggregation would actually
 * fail an assertion; the one exception is the explicit 1000/600 -> 400
 * headline case from the acceptance criteria.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { prisma } from '@dental/database'
import { getOverviewStats } from './stats.service.js'
import { listDebtors, recalculatePaidStatus } from './payment.service.js'
import { deleteAppointment } from './appointment.service.js'
import { deleteLabwork } from './labwork.service.js'

describe('stats.service — getOverviewStats pendingPayments (#396)', () => {
  let tenantId: string
  let doctorId: string
  let partialId: string
  let settledId: string
  let unpaidId: string
  let creditId: string
  const suffix = Date.now()

  async function seedAppointment(
    forPatientId: string,
    cost: number | null,
    overrides: Record<string, unknown> = {}
  ) {
    return prisma.appointment.create({
      data: {
        tenantId,
        patientId: forPatientId,
        doctorId,
        startTime: new Date(Date.now() + 3600_000),
        endTime: new Date(Date.now() + 5400_000),
        duration: 30,
        cost,
        ...overrides,
      },
    })
  }

  async function seedPayment(
    forPatientId: string,
    amount: number,
    overrides: Record<string, unknown> = {}
  ) {
    return prisma.patientPayment.create({
      data: {
        tenantId,
        patientId: forPatientId,
        amount,
        date: new Date(),
        kind: 'ADVANCE',
        ...overrides,
      },
    })
  }

  async function seedLabwork(forPatientId: string, price: number, overrides: Record<string, unknown> = {}) {
    return prisma.labwork.create({
      data: {
        tenantId,
        patientId: forPatientId,
        lab: 'Lab Central',
        date: new Date(),
        price,
        ...overrides,
      },
    })
  }

  function sumOutstanding(debtors: { outstanding: number }[]): number {
    return debtors.reduce((sum, d) => sum + d.outstanding, 0)
  }

  beforeAll(async () => {
    let freePlan = await prisma.plan.findUnique({ where: { name: 'free' } })
    if (!freePlan) {
      freePlan = await prisma.plan.create({
        data: { name: 'free', displayName: 'Free', price: 0, maxAdmins: 1, maxDoctors: 3, maxPatients: 50 },
      })
    }
    const tenant = await prisma.tenant.create({
      data: { name: 'Overview Svc', slug: `overview-svc-${suffix}` },
    })
    tenantId = tenant.id
    await prisma.subscription.create({
      data: {
        tenantId,
        planId: freePlan.id,
        status: 'ACTIVE',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    })
    doctorId = (
      await prisma.doctor.create({
        data: { tenantId, firstName: 'Overview', lastName: 'Doctor', email: `overview-doc-${suffix}@test.com` },
      })
    ).id
    partialId = (await prisma.patient.create({ data: { tenantId, firstName: 'Partial', lastName: 'Uno' } })).id
    settledId = (await prisma.patient.create({ data: { tenantId, firstName: 'Settled', lastName: 'Dos' } })).id
    unpaidId = (await prisma.patient.create({ data: { tenantId, firstName: 'Unpaid', lastName: 'Tres' } })).id
    creditId = (await prisma.patient.create({ data: { tenantId, firstName: 'Credit', lastName: 'Cuatro' } })).id
  })

  afterAll(async () => {
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
    await prisma.labwork.deleteMany({ where: { tenantId } })
    await prisma.appointment.deleteMany({ where: { tenantId } })
    await prisma.patient.deleteMany({ where: { tenantId } })
    await prisma.doctor.deleteMany({ where: { tenantId } })
    await prisma.subscription.deleteMany({ where: { tenantId } })
    await prisma.tenant.delete({ where: { id: tenantId } })
  })

  beforeEach(async () => {
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
    await prisma.labwork.deleteMany({ where: { tenantId } })
    await prisma.appointment.deleteMany({ where: { tenantId } })
  })

  it('equals the sum of the debtors screen outstanding column, exactly, over a mixed tenant', async () => {
    // One tenant containing every shape at once: partially paid, fully paid,
    // unpaid, a patient in credit, and a billable labwork.
    await seedAppointment(partialId, 178.3)
    await seedPayment(partialId, 165.95) // -> 12.35
    await seedLabwork(partialId, 43.75) // -> partial patient now 56.10
    await seedAppointment(settledId, 210.45)
    await seedPayment(settledId, 210.45) // -> 0
    await seedAppointment(unpaidId, 99.99) // -> 99.99
    await seedAppointment(creditId, 45.6)
    await seedPayment(creditId, 120.0) // -> 0, 74.40 credit that must not offset anyone

    const [overview, debtors] = await Promise.all([getOverviewStats(tenantId), listDebtors(tenantId)])

    // 56.10 + 0 + 99.99 + 0 = 156.09. toBe, not toBeCloseTo: the two figures
    // are produced by the same cents-based aggregation, so anything other
    // than bit-identical equality is the defect this task exists to prevent.
    expect(overview.pendingPayments).toBe(156.09)
    expect(overview.pendingPayments).toBe(sumOutstanding(debtors))
    expect(debtors.map((d) => d.patientId).sort()).toEqual([partialId, unpaidId].sort())
  })

  it('reports 400 for a 1000 appointment with 600 paid (the acceptance-criteria headline case)', async () => {
    await seedAppointment(partialId, 1000)
    await seedPayment(partialId, 600)

    const overview = await getOverviewStats(tenantId)

    expect(overview.pendingPayments).toBe(400)
    expect(overview.pendingPayments).toBe(sumOutstanding(await listDebtors(tenantId)))
  })

  it('is null when the overview is doctor-scoped (payments carry no doctor attribution)', async () => {
    await seedAppointment(partialId, 178.3)
    await seedPayment(partialId, 165.95)

    const overview = await getOverviewStats(tenantId, doctorId)

    expect(overview.pendingPayments).toBeNull()
    // The rest of the doctor-scoped overview is still computed.
    expect(overview.totalAppointments).toBe(1)
  })

  it('stays consistent with listDebtors after an appointment is cancelled (post-#391 ADVANCE conversion)', async () => {
    // deleteAppointment converts the linked kind=APPOINTMENT payment to
    // ADVANCE inside its transaction and then recalculates isPaid. The
    // money is still the patient's, so cancelling must remove the
    // appointment's cost from the debt WITHOUT dropping the payment.
    const cancelled = await seedAppointment(partialId, 88.4)
    await seedPayment(partialId, 88.4, { kind: 'APPOINTMENT', appointmentId: cancelled.id, note: 'Pago en consulta' })
    await seedAppointment(partialId, 178.3)

    const before = await getOverviewStats(tenantId)
    expect(before.pendingPayments).toBe(178.3) // (88.40 + 178.30) - 88.40

    const result = await deleteAppointment(tenantId, cancelled.id, 'actor-392b')
    expect(result.error).toBeUndefined()

    const converted = await prisma.patientPayment.findFirstOrThrow({
      where: { tenantId, appointmentId: cancelled.id },
    })
    expect(converted.kind).toBe('ADVANCE')
    expect(converted.isActive).toBe(true)

    const [after, debtors] = await Promise.all([getOverviewStats(tenantId), listDebtors(tenantId)])
    // 178.30 still billed, 88.40 still paid (now as an advance) -> 89.90.
    expect(after.pendingPayments).toBe(89.9)
    expect(after.pendingPayments).toBe(sumOutstanding(debtors))
  })

  it('reports exactly 0 with no fractional residue when a 2-decimal balance settles precisely', async () => {
    // 120.30 appointment + 0.43 labwork, settled by three separate
    // 2-decimal payments. Summed in dollars this chain lands a few ULPs off
    // and would report a fractional-cent residue instead of 0.
    await seedAppointment(settledId, 120.3)
    await seedLabwork(settledId, 0.43)
    await seedPayment(settledId, 40.1)
    await seedPayment(settledId, 80.2)
    await seedPayment(settledId, 0.43)

    const overview = await getOverviewStats(tenantId)

    expect(overview.pendingPayments).toBe(0)
    expect(await listDebtors(tenantId)).toEqual([])
  })

  it('excludes soft-deleted labworks from the pending and unpaid labwork counts (#809)', async () => {
    await seedLabwork(partialId, 43.75, { isDelivered: false, isPaid: false })
    const deleted = await seedLabwork(partialId, 61.2, { isDelivered: false, isPaid: false })
    await seedLabwork(partialId, 27.9, { isDelivered: true, isPaid: true })

    const result = await deleteLabwork(tenantId, deleted.id)
    expect(result.success).toBe(true)

    const overview = await getOverviewStats(tenantId)

    expect(overview).toMatchObject({ pendingLabworks: 1, unpaidLabworks: 1 })
  })
})

/**
 * Task #395 — the dashboard's monthly figure is CASH collected, on a contra-entry
 * basis, and is immune to allocation changes.
 *
 * The old figure summed appointment `cost` bucketed by `startTime` and gated on
 * the cached `isPaid`, so it answered a different question and moved whenever FIFO
 * allocation moved. The two cases below are the ones the two bases disagree on.
 */
describe('stats.service — getOverviewStats monthlyCollected (#395)', () => {
  let tenantId: string
  let patientId: string
  let doctorId: string

  const thisMonth = (day: number, hour = 10) => {
    const now = new Date()
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day, hour, 0, 0))
  }

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: { name: 'Cash Basis Clinic', slug: `cash-basis-${Date.now()}` },
    })
    tenantId = tenant.id
    const doctor = await prisma.doctor.create({
      data: { tenantId, firstName: 'Cash', lastName: 'Doctor', specialty: 'General' },
    })
    doctorId = doctor.id
    const patient = await prisma.patient.create({
      data: { tenantId, firstName: 'Cash', lastName: 'Patient' },
    })
    patientId = patient.id
  })

  afterAll(async () => {
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {
      // Cascades take everything with it.
    })
  })

  beforeEach(async () => {
    await prisma.patientPaymentEvent.deleteMany({ where: { tenantId } })
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
    await prisma.appointment.deleteMany({ where: { tenantId } })
  })

  it('counts a payment in the month it was RECEIVED, not the month of its appointment', async () => {
    // The case the two bases disagree on. The appointment is in a past month;
    // the money arrived this month. Cash says this month.
    const past = new Date(Date.UTC(2026, 0, 15, 10, 0, 0))
    const appointment = await prisma.appointment.create({
      data: {
        tenantId,
        patientId,
        doctorId,
        startTime: past,
        endTime: new Date(past.getTime() + 30 * 60 * 1000),
        duration: 30,
        cost: 500,
        isPaid: true,
      },
    })
    await prisma.patientPayment.create({
      data: {
        tenantId,
        patientId,
        amount: 500,
        date: thisMonth(5),
        kind: 'APPOINTMENT',
        appointmentId: appointment.id,
      },
    })

    const overview = await getOverviewStats(tenantId)
    expect(overview.monthlyCollected).toBe(500)
    // And the accrual figure disagrees, which is the whole point of keeping
    // both and naming them differently: the work was billed in January.
    expect(overview.monthlyBilledPaid).toBe(0)
  })

  it('does not move when FIFO allocation changes', async () => {
    // The regression #395 exists to prevent. Two appointments, one payment:
    // which appointment carries `isPaid` is an allocation decision, and under
    // the old basis it moved the revenue figure with no money moving.
    const older = await prisma.appointment.create({
      data: {
        tenantId,
        patientId,
        doctorId,
        startTime: thisMonth(2),
        endTime: thisMonth(2, 11),
        duration: 30,
        cost: 100,
      },
    })
    const newer = await prisma.appointment.create({
      data: {
        tenantId,
        patientId,
        doctorId,
        startTime: thisMonth(3),
        endTime: thisMonth(3, 11),
        duration: 30,
        cost: 100,
      },
    })
    await prisma.patientPayment.create({
      data: { tenantId, patientId, amount: 100, date: thisMonth(4), kind: 'ADVANCE' },
    })

    const before = await getOverviewStats(tenantId)

    // Flip the allocation: hand the payment to the newer appointment instead,
    // and recompute the cached flags.
    await recalculatePaidStatus(tenantId, patientId)
    const afterFirstRecalc = await getOverviewStats(tenantId)

    const newerBefore = await prisma.appointment.findUniqueOrThrow({ where: { id: newer.id } })

    await prisma.appointment.update({ where: { id: older.id }, data: { isActive: false } })
    await recalculatePaidStatus(tenantId, patientId)
    const afterReallocation = await getOverviewStats(tenantId)

    const newerAfter = await prisma.appointment.findUniqueOrThrow({ where: { id: newer.id } })

    // The money never moved, so the cash figure never moves.
    expect(afterFirstRecalc.monthlyCollected).toBe(before.monthlyCollected)
    expect(afterReallocation.monthlyCollected).toBe(before.monthlyCollected)
    expect(before.monthlyCollected).toBe(100)

    // Sharpened twice, and the second time is the one that works.
    //
    // #451 added the monthlyBilledPaid assertion below, which pins that the
    // FIRST recalc did something. It does not pin the reallocation step: that
    // step could be deleted entirely and this test still passed — the same
    // defect it was added to fix, one step along. Both appointments are
    // in-month, so monthlyBilledPaid cannot distinguish which of them carries
    // the payment.
    //
    // What does distinguish it is the flag itself. The newer appointment goes
    // from unpaid to paid across the reallocation, because the older one
    // leaving the billable set frees the money FIFO had given it.
    expect(newerBefore.isPaid).toBe(false)
    expect(newerAfter.isPaid).toBe(true)
    expect(afterFirstRecalc.monthlyBilledPaid).not.toBe(before.monthlyBilledPaid)
  })

  it('is null when the request is doctor-scoped, rather than a confident zero', async () => {
    // Payments carry no doctorId and advances have no appointment, so a
    // per-doctor cash figure would silently omit every Entrega. Same precedent
    // as pendingPayments: withhold the number instead of publishing a wrong one.
    await prisma.patientPayment.create({
      data: { tenantId, patientId, amount: 70, date: thisMonth(6), kind: 'ADVANCE' },
    })

    const scoped = await getOverviewStats(tenantId, doctorId)
    expect(scoped.monthlyCollected).toBeNull()
    // The accrual figure IS doctor-scopable and stays available.
    expect(typeof scoped.monthlyBilledPaid).toBe('number')
  })
})
