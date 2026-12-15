/**
 * Task #587: the day's agenda could not show a partial payment. A costed row of
 * GET /api/appointments carried no FIFO figure, so a visit of 2300 with 1800
 * charged read as unpaid. Each read below is asserted against its own literal
 * figures, never against the other read.
 *
 * Figures and synthetic ids only, no real patient data.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword } from '../services/auth.service.js'
import { generateToken } from '../test/tokens.js'

interface Row {
  id: string
  cost: number | string | null
  isPaid: boolean
  paidAmount?: number
  outstanding?: number
  recordedPaidAmount?: number
}

describe('Task #587: a partly paid costed visit shows its applied amount in the agenda', () => {
  let tenantId: string
  let adminToken: string
  let doctorId: string
  let patientId: string
  let appointmentId: string
  const suffix = Date.now()

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: { name: 'Test Clinic Agenda Partial', slug: `test-clinic-agenda-partial-${suffix}` },
    })
    tenantId = tenant.id
    const admin = await prisma.user.create({
      data: {
        email: `admin-agenda-partial-${suffix}@test.com`,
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
          firstName: 'Dr. Partial',
          lastName: 'Doctor',
          email: `doctor-agenda-partial-${suffix}@test.com`,
          specialty: 'General Dentistry',
        },
      })
    ).id
  })

  async function clean() {
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
    await prisma.appointment.deleteMany({ where: { tenantId } })
    await prisma.patient.deleteMany({ where: { tenantId } })
  }

  afterAll(async () => {
    await clean()
    await prisma.doctor.deleteMany({ where: { tenantId } })
    await prisma.refreshToken.deleteMany({ where: { user: { tenantId } } })
    await prisma.user.deleteMany({ where: { tenantId } })
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {})
  })

  beforeEach(async () => {
    await clean()
    patientId = (
      await prisma.patient.create({
        data: { tenantId, firstName: 'Fixture', lastName: `Partial${suffix}` },
      })
    ).id
    const start = new Date()
    start.setDate(start.getDate() + 1)
    start.setHours(10, 0, 0, 0)
    appointmentId = (
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: start,
          endTime: new Date(start.getTime() + 30 * 60 * 1000),
          duration: 30,
          cost: 2300,
        },
      })
    ).id
    await prisma.patientPayment.create({
      data: {
        tenantId,
        patientId,
        amount: 1800,
        date: start,
        kind: 'APPOINTMENT',
        appointmentId,
      },
    })
  })

  function get(path: string) {
    return api().get(path).set('Authorization', `Bearer ${adminToken}`)
  }

  it('GET /api/appointments reports paidAmount 1800, outstanding 500, not paid, 1800 recorded', async () => {
    const res = await get('/api/appointments')
    expect(res.status).toBe(200)
    const row = (res.body.data as Row[]).find((a) => a.id === appointmentId)!
    expect(Number(row.cost)).toBe(2300)
    expect(row.paidAmount).toBe(1800)
    expect(row.outstanding).toBe(500)
    expect(row.isPaid).toBe(false)
    expect(row.recordedPaidAmount).toBe(1800)
  })

  it('GET /api/appointments/by-patient/:id reports paidAmount 1800, not paid, 1800 recorded', async () => {
    const res = await get(`/api/appointments/by-patient/${patientId}`)
    expect(res.status).toBe(200)
    const row = (res.body.data as Row[]).find((a) => a.id === appointmentId)!
    expect(Number(row.cost)).toBe(2300)
    expect(row.paidAmount).toBe(1800)
    expect(row.outstanding).toBe(500)
    expect(row.isPaid).toBe(false)
    expect(row.recordedPaidAmount).toBe(1800)
  })

  it('a costed visit of another patient with no payment reads paidAmount 0 on the same page', async () => {
    const other = await prisma.patient.create({
      data: { tenantId, firstName: 'Fixture', lastName: `Other${suffix}` },
    })
    const start = new Date()
    start.setDate(start.getDate() + 2)
    start.setHours(10, 0, 0, 0)
    const unpaid = await prisma.appointment.create({
      data: {
        tenantId,
        patientId: other.id,
        doctorId,
        startTime: start,
        endTime: new Date(start.getTime() + 30 * 60 * 1000),
        duration: 30,
        cost: 700,
      },
    })
    const res = await get('/api/appointments')
    const rows = res.body.data as Row[]
    const row = rows.find((a) => a.id === unpaid.id)!
    expect(row.paidAmount).toBe(0)
    expect(row.outstanding).toBe(700)
    expect(row.isPaid).toBe(false)
    // The partly paid one is unaffected by its neighbour.
    expect(rows.find((a) => a.id === appointmentId)!.paidAmount).toBe(1800)
  })
})
