/**
 * Task #629: the appointment form stops offering the cost input on a visit
 * with work. The stored `cost` keeps billing, and saving that form never
 * touches it.
 *
 * Two promises are pinned here, each through the real routes:
 *
 *   guard 3   a costed appointment with no payment still shows its debt on
 *             GET /api/patients/:id/balance (and on the statement). Retiring
 *             the input must not retire the charge it used to feed.
 *   guard 3b  a PUT /api/appointments/:id carrying the payload the new form
 *             sends (no `cost` key at all) leaves both `cost` and the balance
 *             exactly as they were. The same PUT with `cost: null` does not,
 *             which is what makes the absence of the key load-bearing.
 *
 * The frontend halves (no `cost` key in the submitted payload, guard 3c) live
 * in apps/app/src/components/appointments/AppointmentFormModal.test.tsx. The
 * #590 billing rules themselves stay in
 * appointments-cost-is-the-authority.test.ts.
 *
 * Fixtures: synthetic names, round figures; every link is created through the
 * production two-step flow (link, then mark-done), never by hand.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword } from '../services/auth.service.js'
import { generateToken } from '../test/tokens.js'

describe('Task #629: a retired cost input does not retire the stored cost', () => {
  let tenantId: string
  let adminToken: string
  let doctorId: string
  let dayOffset = 1
  const suffix = Date.now()

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: { name: 'Test Clinic Cost Retired', slug: `test-clinic-cost-retired-${suffix}` },
    })
    tenantId = tenant.id
    const admin = await prisma.user.create({
      data: {
        email: `admin-cost-retired-${suffix}@test.com`,
        passwordHash: await hashPassword('AdminPass123!'),
        firstName: 'Admin',
        lastName: 'User',
        role: 'ADMIN',
        tenantId,
      },
    })
    adminToken = generateToken(admin.id, tenantId, 'ADMIN')
    doctorId = (
      await prisma.doctor.create({
        data: {
          tenantId,
          firstName: 'Dr. Retired',
          lastName: 'Doctor',
          email: `doctor-cost-retired-${suffix}@test.com`,
          specialty: 'General Dentistry',
        },
      })
    ).id
  })

  afterAll(async () => {
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
    await prisma.appointment.deleteMany({ where: { tenantId } })
    await prisma.budget.deleteMany({ where: { tenantId } })
    await prisma.patient.deleteMany({ where: { tenantId } })
    await prisma.doctor.deleteMany({ where: { tenantId } })
    await prisma.refreshToken.deleteMany({ where: { user: { tenantId } } })
    await prisma.user.deleteMany({ where: { tenantId } })
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {})
  })

  beforeEach(async () => {
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
    await prisma.appointment.deleteMany({ where: { tenantId } })
    await prisma.budget.deleteMany({ where: { tenantId } })
    await prisma.patient.deleteMany({ where: { tenantId } })
    dayOffset = 1
  })

  let patientSeq = 0
  async function newPatient(): Promise<string> {
    patientSeq += 1
    return (
      await prisma.patient.create({
        data: { tenantId, firstName: 'Fixture', lastName: `Retired${suffix}-${patientSeq}` },
      })
    ).id
  }

  function slot() {
    const start = new Date()
    start.setDate(start.getDate() + dayOffset++)
    start.setHours(10, 0, 0, 0)
    return { start, end: new Date(start.getTime() + 30 * 60 * 1000) }
  }

  const auth = () => ({ Authorization: `Bearer ${adminToken}` })
  const post = (path: string, body: Record<string, unknown>) => api().post(path).set(auth()).send(body)
  const put = (path: string, body: Record<string, unknown>) => api().put(path).set(auth()).send(body)
  const get = (path: string) => api().get(path).set(auth())

  async function createAppointment(patientId: string, body: Record<string, unknown> = {}) {
    const { start, end } = slot()
    const res = await post('/api/appointments', {
      patientId,
      doctorId,
      startTime: start.toISOString(),
      endTime: end.toISOString(),
      ...body,
    })
    expect(res.status).toBe(201)
    return { id: res.body.data.id as string, start, end }
  }

  async function seedPendingItem(patientId: string, price: number): Promise<string> {
    const budget = await prisma.budget.create({
      data: { tenantId, patientId, status: 'APPROVED', isActive: true },
    })
    return (
      await prisma.budgetItem.create({
        data: {
          budgetId: budget.id,
          description: `item ${price}`,
          unitPrice: price,
          totalPrice: price,
          quantity: 1,
          status: 'PENDING',
        },
      })
    ).id
  }

  async function executeItems(appointmentId: string, itemIds: string[]) {
    expect((await put(`/api/appointments/${appointmentId}`, { budgetItemIds: itemIds })).status).toBe(200)
    expect(
      (await put(`/api/appointments/${appointmentId}/mark-done`, { executedBudgetItemIds: itemIds })).status
    ).toBe(200)
    const links = await prisma.budgetItemAppointment.findMany({
      where: { appointmentId, role: 'EXECUTED' },
    })
    expect(links).toHaveLength(itemIds.length)
  }

  async function balance(patientId: string) {
    const res = await get(`/api/patients/${patientId}/balance`)
    expect(res.status).toBe(200)
    return res.body.data as { totalDebt: number; totalPaid: number; outstanding: number; credit: number }
  }

  async function statement(patientId: string) {
    const res = await get(`/api/patients/${patientId}/statement`)
    expect(res.status).toBe(200)
    return res.body.data as { totalBilled: number; appointmentsDebt: number }
  }

  async function storedCost(appointmentId: string): Promise<number | null> {
    const row = await prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId } })
    return row.cost === null ? null : Number(row.cost)
  }

  // ==========================================================================
  // GUARD 3 — a costed appointment with no payment still shows its debt
  // ==========================================================================
  describe('guard 3: cost 1500, no payment', () => {
    it('balance: totalDebt and outstanding are 1500, nothing paid, no credit', async () => {
      const patientId = await newPatient()
      await createAppointment(patientId, { cost: 1500 })
      expect(await balance(patientId)).toEqual({
        totalDebt: 1500,
        totalPaid: 0,
        outstanding: 1500,
        credit: 0,
      })
    })

    it('statement: totalBilled is 1500', async () => {
      const patientId = await newPatient()
      await createAppointment(patientId, { cost: 1500 })
      expect((await statement(patientId)).totalBilled).toBe(1500)
    })

    it('vacuity: the same patient with a costless appointment owes nothing', async () => {
      const patientId = await newPatient()
      await createAppointment(patientId)
      expect(await balance(patientId)).toEqual({ totalDebt: 0, totalPaid: 0, outstanding: 0, credit: 0 })
    })
  })

  // ==========================================================================
  // GUARD 3b — saving the new form's payload leaves cost and balance alone
  // ==========================================================================
  describe('guard 3b: PUT with the new form payload (no cost key)', () => {
    /** A 1500 visit that also holds an EXECUTED item of 5400 (the work case). */
    async function costedVisitWithWork() {
      const patientId = await newPatient()
      const itemId = await seedPendingItem(patientId, 5400)
      const appt = await createAppointment(patientId, { cost: 1500 })
      await executeItems(appt.id, [itemId])
      return { patientId, appt }
    }

    /** What AppointmentFormModal submits for an edit with the input hidden. */
    const formPayload = (appt: { start: Date; end: Date }) => ({
      doctorId,
      startTime: appt.start.toISOString(),
      endTime: appt.end.toISOString(),
      notes: 'edited from the form',
    })

    it('fixture: the work is superseded by the stored cost, so the balance reads 1500', async () => {
      const { patientId } = await costedVisitWithWork()
      expect((await balance(patientId)).totalDebt).toBe(1500)
    })

    it('balance is identical before and after the save', async () => {
      const { patientId, appt } = await costedVisitWithWork()
      const before = await balance(patientId)

      const res = await put(`/api/appointments/${appt.id}`, formPayload(appt))
      expect(res.status).toBe(200)
      expect(res.body.data.notes).toBe('edited from the form')

      expect(await balance(patientId)).toEqual(before)
      expect(before).toEqual({ totalDebt: 1500, totalPaid: 0, outstanding: 1500, credit: 0 })
    })

    it('cost is identical before and after the save', async () => {
      const { appt } = await costedVisitWithWork()
      expect(await storedCost(appt.id)).toBe(1500)

      const res = await put(`/api/appointments/${appt.id}`, formPayload(appt))
      expect(res.status).toBe(200)

      expect(await storedCost(appt.id)).toBe(1500)
      expect(Number(res.body.data.cost)).toBe(1500)
    })

    it('contrast: the same PUT with cost null clears the cost and moves the balance to 5400', async () => {
      const { patientId, appt } = await costedVisitWithWork()
      const res = await put(`/api/appointments/${appt.id}`, { ...formPayload(appt), cost: null })
      expect(res.status).toBe(200)

      expect(await storedCost(appt.id)).toBeNull()
      expect((await balance(patientId)).totalDebt).toBe(5400)
    })
  })
})
