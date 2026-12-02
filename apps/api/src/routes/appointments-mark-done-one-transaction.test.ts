/**
 * Task #729 (part 2): PUT /api/appointments/:id/mark-done runs the visit's
 * status write and the EXECUTED links it confirms in ONE transaction, and
 * recalculatePaidStatus runs only after that transaction has committed.
 *
 * GUARD LIST (numbering is the task's; guards 1 and 2 live in
 * services/budget-appointment-transaction-client.test.ts):
 *   guard 3 — a failure raised after markAppointmentDone has written COMPLETED
 *             leaves the visit at its prior status and creates no EXECUTED
 *             link. Two failure shapes: a failure RESULT and a thrown error.
 *   guard 4 — recalculatePaidStatus does not run while a transaction is open.
 *
 * HOW THE GUARDS DISCRIMINATE.
 *   - Guard 3 makes the confirmation fail AFTER it has done its real writes on
 *     whatever client the route handed it (the wrapper below calls the real
 *     function first, then fails). Anything that escaped the transaction
 *     therefore survives the rollback and is visible in the database: the
 *     COMPLETED status if markAppointmentDone was given no client, or both the
 *     status and the links if the transaction boundary is removed.
 *   - Guard 4 records, at the instant recalculatePaidStatus runs, whether a
 *     prisma.$transaction callback is still open. An assertion on the final
 *     figures cannot tell the difference: run inside the transaction on the
 *     global client it computes the same numbers from pre-commit state and the
 *     persisted caches end up wrong only through a race. The count is asserted
 *     too, so "never ran" cannot pass.
 *
 * Synthetic data only.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword } from '../services/auth.service.js'
import { generateToken } from '../test/tokens.js'

const probe = vi.hoisted(() => ({
  open: 0,
  txCalls: 0,
  recalcs: [] as { patientId: string; txOpen: boolean }[],
  confirmMode: 'real' as 'real' | 'fail-result' | 'throw',
  confirmClients: [] as boolean[],
}))

vi.mock('../services/payment.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/payment.service.js')>()
  return {
    ...actual,
    recalculatePaidStatus: vi.fn(async (...args: Parameters<typeof actual.recalculatePaidStatus>) => {
      probe.recalcs.push({ patientId: args[1], txOpen: probe.open > 0 })
      return actual.recalculatePaidStatus(...args)
    }),
  }
})

vi.mock('../services/budget-appointment.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/budget-appointment.service.js')>()
  return {
    ...actual,
    confirmExecutedBudgetItems: vi.fn(
      async (...args: Parameters<typeof actual.confirmExecutedBudgetItems>) => {
        probe.confirmClients.push(args[4] !== undefined)
        // The REAL writes happen first, on whatever client the route passed.
        const real = await actual.confirmExecutedBudgetItems(...args)
        if (probe.confirmMode === 'fail-result') {
          return { success: false as const, code: 'ITEM_NOT_ELIGIBLE' as const }
        }
        if (probe.confirmMode === 'throw') throw new Error('synthetic failure after the writes')
        return real
      }
    ),
  }
})

describe('Task #729: mark-done is one transaction', () => {
  let tenantId: string
  let adminToken: string
  let doctorId: string
  let dayOffset = 1
  let patientSeq = 0
  const suffix = Date.now()

  let realClient: typeof prisma
  let originalTransaction: unknown

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: { name: 'Test Clinic MarkDone Tx', slug: `test-clinic-markdone-tx-${suffix}` },
    })
    tenantId = tenant.id
    const admin = await prisma.user.create({
      data: {
        email: `admin-markdone-tx-${suffix}@test.com`,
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
          firstName: 'Dr. Tx',
          lastName: 'Doctor',
          email: `doctor-markdone-tx-${suffix}@test.com`,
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

  /** Install the observers AFTER the fixture, so only the request under test is seen. */
  function observe(mode: 'real' | 'fail-result' | 'throw' = 'real') {
    probe.open = 0
    probe.txCalls = 0
    probe.recalcs.length = 0
    probe.confirmClients.length = 0
    probe.confirmMode = mode
    // `prisma` is a lazy Proxy with no set trap; patch the real client behind it.
    const real = (globalThis as { prisma?: typeof prisma }).prisma
    if (!real) throw new Error('the real prisma client is not published on globalThis')
    realClient = real
    originalTransaction = real.$transaction
    const original = originalTransaction as unknown as (...a: unknown[]) => Promise<unknown>
    ;(real as unknown as { $transaction: unknown }).$transaction = (...a: unknown[]) => {
      probe.txCalls += 1
      probe.open += 1
      return original.apply(real, a).finally(() => {
        probe.open -= 1
      })
    }
  }

  afterEach(() => {
    if (originalTransaction) {
      ;(realClient as unknown as { $transaction: unknown }).$transaction = originalTransaction
      originalTransaction = undefined
    }
    probe.confirmMode = 'real'
  })

  function put(path: string, body: Record<string, unknown>) {
    return api().put(path).set('Authorization', `Bearer ${adminToken}`).send(body)
  }

  /** A costless visit with one SCHEDULED item of 900, reached through the real API flow. */
  async function scheduledVisit() {
    patientSeq += 1
    const patientId = (
      await prisma.patient.create({
        data: { tenantId, firstName: 'Fixture', lastName: `Tx${suffix}-${patientSeq}` },
      })
    ).id
    const budget = await prisma.budget.create({
      data: { tenantId, patientId, status: 'APPROVED', isActive: true },
    })
    const itemId = (
      await prisma.budgetItem.create({
        data: {
          budgetId: budget.id,
          description: 'synthetic item',
          unitPrice: 900,
          totalPrice: 900,
          quantity: 1,
          status: 'PENDING',
        },
      })
    ).id
    const start = new Date()
    start.setDate(start.getDate() + dayOffset++)
    start.setHours(10, 0, 0, 0)
    const created = await api()
      .post('/api/appointments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        patientId,
        doctorId,
        startTime: start.toISOString(),
        endTime: new Date(start.getTime() + 30 * 60 * 1000).toISOString(),
      })
    expect(created.status).toBe(201)
    const appointmentId = created.body.data.id as string
    expect((await put(`/api/appointments/${appointmentId}`, { budgetItemIds: [itemId] })).status).toBe(200)

    // PRE-STATE the guards rely on.
    const row = await prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId } })
    expect(row.status).toBe('SCHEDULED')
    expect(row.notes).toBeNull()
    expect((await prisma.budgetItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe('SCHEDULED')
    expect(await prisma.budgetItemAppointment.count({ where: { appointmentId, role: 'EXECUTED' } })).toBe(0)
    return { patientId, appointmentId, itemId }
  }

  /** A visit with no scheduled work: the only visit a close with no outcomes may complete (#729). */
  async function visitWithoutWork() {
    patientSeq += 1
    const patientId = (
      await prisma.patient.create({
        data: { tenantId, firstName: 'Fixture', lastName: `Tx${suffix}-${patientSeq}` },
      })
    ).id
    const start = new Date()
    start.setDate(start.getDate() + dayOffset++)
    start.setHours(10, 0, 0, 0)
    const created = await api()
      .post('/api/appointments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        patientId,
        doctorId,
        startTime: start.toISOString(),
        endTime: new Date(start.getTime() + 30 * 60 * 1000).toISOString(),
      })
    expect(created.status).toBe(201)
    const appointmentId = created.body.data.id as string
    expect(await prisma.budgetItemAppointment.count({ where: { appointmentId } })).toBe(0)
    return { patientId, appointmentId }
  }

  async function expectNothingPersisted(appointmentId: string, itemId: string) {
    const row = await prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId } })
    expect(row.status).toBe('SCHEDULED')
    expect(row.notes).toBeNull()
    expect(await prisma.budgetItemAppointment.count({ where: { appointmentId, role: 'EXECUTED' } })).toBe(0)
    expect((await prisma.budgetItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe('SCHEDULED')
  }

  // --------------------------------------------------------------------------
  // Guard 3
  // --------------------------------------------------------------------------

  it('guard 3: a confirmation FAILURE RESULT after the status write leaves the visit SCHEDULED with no EXECUTED link', async () => {
    const { appointmentId, itemId } = await scheduledVisit()
    observe('fail-result')

    const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
      executedBudgetItemIds: [itemId],
      notes: 'must not persist',
    })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('ITEM_NOT_ELIGIBLE')
    // The confirmation really ran, on a client handed to it by the route.
    expect(probe.confirmClients).toEqual([true])
    expect(probe.txCalls).toBe(1)
    await expectNothingPersisted(appointmentId, itemId)
    // A rolled-back request is not a charge: no recalculation.
    expect(probe.recalcs).toEqual([])
  })

  it('guard 3: a THROWN error after the confirmation wrote leaves the visit SCHEDULED with no EXECUTED link', async () => {
    const { appointmentId, itemId } = await scheduledVisit()
    observe('throw')

    const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
      executedBudgetItemIds: [itemId],
      notes: 'must not persist',
    })

    expect(res.status).toBe(500)
    expect(probe.confirmClients).toEqual([true])
    await expectNothingPersisted(appointmentId, itemId)
    expect(probe.recalcs).toEqual([])
  })

  it('guard 3 (vacuity): the same request with a succeeding confirmation DOES persist COMPLETED, the link, and the note', async () => {
    const { appointmentId, itemId } = await scheduledVisit()
    observe('real')

    const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
      executedBudgetItemIds: [itemId],
      notes: 'persisted',
    })

    expect(res.status).toBe(200)
    expect(res.body.data.status).toBe('COMPLETED')
    const row = await prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId } })
    expect(row.status).toBe('COMPLETED')
    expect(row.notes).toBe('persisted')
    expect(await prisma.budgetItemAppointment.count({ where: { appointmentId, role: 'EXECUTED' } })).toBe(1)
    expect((await prisma.budgetItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe('EXECUTED')
    expect(probe.txCalls).toBe(1)
  })

  // --------------------------------------------------------------------------
  // Guard 4
  // --------------------------------------------------------------------------

  it('guard 4: recalculatePaidStatus runs exactly once, after the transaction has closed', async () => {
    const { patientId, appointmentId, itemId } = await scheduledVisit()
    observe('real')

    const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
      executedBudgetItemIds: [itemId],
    })

    expect(res.status).toBe(200)
    expect(probe.txCalls).toBe(1)
    expect(probe.recalcs).toEqual([{ patientId, txOpen: false }])
  })

  // --------------------------------------------------------------------------
  // Call sites this change does not touch
  // --------------------------------------------------------------------------

  it('a plain mark-done (no executed items) opens no transaction, skips confirmation, and keeps its enriched response', async () => {
    const { appointmentId } = await visitWithoutWork()
    observe('real')

    const res = await put(`/api/appointments/${appointmentId}/mark-done`, { notes: 'plain' })

    expect(res.status).toBe(200)
    expect(res.body.data.status).toBe('COMPLETED')
    expect(res.body.data.notes).toBe('plain')
    expect(probe.txCalls).toBe(0)
    expect(probe.confirmClients).toEqual([])
    expect(probe.recalcs).toEqual([])
    // markAppointmentDone without a client keeps its own enrichment.
    expect(res.body.data.isPaid).toBe(false)
  })

  it('an empty executedBudgetItemIds list is the plain path too: no transaction', async () => {
    const { appointmentId } = await visitWithoutWork()
    observe('real')

    const res = await put(`/api/appointments/${appointmentId}/mark-done`, { executedBudgetItemIds: [] })

    expect(res.status).toBe(200)
    expect(probe.txCalls).toBe(0)
    expect(probe.confirmClients).toEqual([])
  })
})
