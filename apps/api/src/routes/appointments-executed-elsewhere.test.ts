/**
 * Task #729, PR 5b: GET /api/appointments/:id/budget-items reports, per work,
 * whether it was already executed at ANOTHER active visit (`executedElsewhere`).
 * The close modal uses it to stop asking about work that is already done.
 *
 * The predicate is the one resolveVisitWork applies when it refuses an outcome:
 * an EXECUTED link on an appointment with isActive = true. The last test pins
 * both sides to each other. Synthetic figures only.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword } from '../services/auth.service.js'
import { generateToken } from '../test/tokens.js'

interface SummaryRow {
  id: string
  roles: string[]
  executedElsewhere: boolean
}

describe('Task #729: executedElsewhere on the appointment budget-items summary', () => {
  let tenantId: string
  let adminToken: string
  let doctorId: string
  let dayOffset = 1
  const suffix = Date.now()

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: { name: 'Test Clinic Executed Elsewhere', slug: `test-clinic-executed-elsewhere-${suffix}` },
    })
    tenantId = tenant.id
    const admin = await prisma.user.create({
      data: {
        email: `admin-executed-elsewhere-${suffix}@test.com`,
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
          firstName: 'Dr. Elsewhere',
          lastName: 'Doctor',
          email: `doctor-executed-elsewhere-${suffix}@test.com`,
          specialty: 'General Dentistry',
        },
      })
    ).id
  })

  async function wipe() {
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
    await prisma.appointment.deleteMany({ where: { tenantId } })
    await prisma.budget.deleteMany({ where: { tenantId } })
    await prisma.patient.deleteMany({ where: { tenantId } })
  }

  afterAll(async () => {
    await wipe()
    await prisma.doctor.deleteMany({ where: { tenantId } })
    await prisma.refreshToken.deleteMany({ where: { user: { tenantId } } })
    await prisma.user.deleteMany({ where: { tenantId } })
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {})
  })

  beforeEach(async () => {
    await wipe()
    dayOffset = 1
  })

  function auth<T extends { set: (k: string, v: string) => T }>(req: T): T {
    return req.set('Authorization', `Bearer ${adminToken}`)
  }

  async function createAppointment(patientId: string): Promise<string> {
    const start = new Date()
    start.setDate(start.getDate() + dayOffset++)
    start.setHours(10, 0, 0, 0)
    const res = await auth(api().post('/api/appointments')).send({
      patientId,
      doctorId,
      startTime: start.toISOString(),
      endTime: new Date(start.getTime() + 30 * 60 * 1000).toISOString(),
    })
    expect(res.status).toBe(201)
    return res.body.data.id as string
  }

  /**
   * Visit A with one work scheduled at it (through the real route), and a second
   * visit B on which the same work is EXECUTED. The EXECUTED link on B is the one
   * direct write (scaffolding): the association route refuses to schedule a work
   * that is already executed, which is the very state under test.
   */
  async function workScheduledHereExecutedAt(options: { executingActive: boolean }) {
    const patient = await prisma.patient.create({
      data: { tenantId, firstName: 'Fixture', lastName: `Elsewhere${suffix}` },
    })
    const budget = await prisma.budget.create({
      data: { tenantId, patientId: patient.id, status: 'APPROVED', isActive: true },
    })
    const item = await prisma.budgetItem.create({
      data: {
        budgetId: budget.id,
        description: 'synthetic work',
        unitPrice: 1000,
        totalPrice: 1000,
        quantity: 1,
        status: 'PENDING',
      },
    })
    const here = await createAppointment(patient.id)
    const assoc = await auth(api().put(`/api/appointments/${here}`)).send({ budgetItemIds: [item.id] })
    expect(assoc.status).toBe(200)

    const there = await createAppointment(patient.id)
    await prisma.budgetItemAppointment.create({
      data: { budgetItemId: item.id, appointmentId: there, role: 'EXECUTED' },
    })
    await prisma.budgetItem.update({ where: { id: item.id }, data: { status: 'EXECUTED' } })
    if (!options.executingActive) {
      await prisma.appointment.update({ where: { id: there }, data: { isActive: false } })
    }
    return { here, there, itemId: item.id }
  }

  async function summaryOf(appointmentId: string): Promise<SummaryRow[]> {
    const res = await auth(api().get(`/api/appointments/${appointmentId}/budget-items`))
    expect(res.status).toBe(200)
    return res.body.data as SummaryRow[]
  }

  it('a work with no EXECUTED link anywhere: executedElsewhere is false', async () => {
    const patient = await prisma.patient.create({
      data: { tenantId, firstName: 'Fixture', lastName: `Plain${suffix}` },
    })
    const budget = await prisma.budget.create({
      data: { tenantId, patientId: patient.id, status: 'APPROVED', isActive: true },
    })
    const item = await prisma.budgetItem.create({
      data: { budgetId: budget.id, description: 'synthetic work', unitPrice: 1000, totalPrice: 1000, quantity: 1 },
    })
    const here = await createAppointment(patient.id)
    expect((await auth(api().put(`/api/appointments/${here}`)).send({ budgetItemIds: [item.id] })).status).toBe(200)

    const rows = await summaryOf(here)
    expect(rows).toHaveLength(1)
    expect(rows[0].roles).toEqual(['SCHEDULED'])
    expect(rows[0].executedElsewhere).toBe(false)
  })

  it('an EXECUTED link on another ACTIVE appointment: executedElsewhere is true', async () => {
    const { here, itemId } = await workScheduledHereExecutedAt({ executingActive: true })

    const rows = await summaryOf(here)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(itemId)
    expect(rows[0].roles).toEqual(['SCHEDULED'])
    expect(rows[0].executedElsewhere).toBe(true)
  })

  it('the only EXECUTED link is on a SOFT-DELETED appointment: executedElsewhere is false', async () => {
    const { here, itemId } = await workScheduledHereExecutedAt({ executingActive: false })

    // Non-vacuity: the EXECUTED link is still there, only its appointment is inactive.
    expect(await prisma.budgetItemAppointment.count({ where: { budgetItemId: itemId, role: 'EXECUTED' } })).toBe(1)

    const rows = await summaryOf(here)
    expect(rows).toHaveLength(1)
    expect(rows[0].executedElsewhere).toBe(false)
  })

  it('agrees with the server: true means mark-done refuses an outcome, false means it accepts one', async () => {
    const active = await workScheduledHereExecutedAt({ executingActive: true })
    expect((await summaryOf(active.here))[0].executedElsewhere).toBe(true)
    const refused = await auth(api().put(`/api/appointments/${active.here}/mark-done`)).send({
      outcomes: [{ itemId: active.itemId, outcome: 'PENDING' }],
    })
    expect(refused.status).toBeGreaterThanOrEqual(400)

    await wipe()
    const deleted = await workScheduledHereExecutedAt({ executingActive: false })
    expect((await summaryOf(deleted.here))[0].executedElsewhere).toBe(false)
    const accepted = await auth(api().put(`/api/appointments/${deleted.here}/mark-done`)).send({
      outcomes: [{ itemId: deleted.itemId, outcome: 'PENDING' }],
    })
    expect(accepted.status).toBe(200)
    const link = await prisma.budgetItemAppointment.findFirstOrThrow({
      where: { appointmentId: deleted.here, budgetItemId: deleted.itemId, role: 'SCHEDULED' },
    })
    expect(link.outcome).toBe('PENDING')
  })
})
