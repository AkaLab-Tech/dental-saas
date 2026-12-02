/**
 * Task #729, PR 3 of 7: persist the outcome stated for each work scheduled at a
 * visit (a close without `outcomes` is refused while work is scheduled since PR 6).
 *
 * Every state here is reached through the real routes: association is
 * `PUT /api/appointments/:id { budgetItemIds }`, resolution is `outcomes` on
 * create / update / mark-done. Direct prisma writes are scaffolding (tenant,
 * patient, doctor, budget) plus the one flagged perturbation in guard 5.
 * Synthetic figures only.
 *
 *   guard 1 — EXECUTED goes through confirmExecutedBudgetItems: exactly one charge
 *   guard 2 — PENDING / IN_PROGRESS write the link outcome and the item status, no charge
 *   guard 3 — a link with no outcome behaves as on origin/main (fixture built the old way)
 *   guard 4 — an outcome for an item not associated to the visit is refused
 *   guard 5 — re-sending an outcome for a resolved link does not resolve it twice
 *   AC 2    — a payment on file, work marked EXECUTED: the balance falls by its price,
 *             in the write response as well as in the aggregate
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword } from '../services/auth.service.js'
import { generateToken } from '../test/tokens.js'
import { getPatientBalance, listBillableItems } from '../services/payment.service.js'

interface ItemsAggregate {
  count: number
  cost: number
  paidAmount: number
  outstanding: number
}

interface VisitBody {
  id: string
  status: string
  budgetItems?: ItemsAggregate
}

describe('Task #729: persisted outcome of each work scheduled at a visit', () => {
  let tenantId: string
  let adminToken: string
  let doctorId: string
  let dayOffset = 1
  let patientSeq = 0
  const suffix = Date.now()

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: { name: 'Test Clinic Visit Outcomes', slug: `test-clinic-visit-outcomes-${suffix}` },
    })
    tenantId = tenant.id
    const admin = await prisma.user.create({
      data: {
        email: `admin-visit-outcomes-${suffix}@test.com`,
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
          firstName: 'Dr. Outcomes',
          lastName: 'Doctor',
          email: `doctor-visit-outcomes-${suffix}@test.com`,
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

  // --------------------------------------------------------------------------
  // Fixture helpers
  // --------------------------------------------------------------------------

  function post(path: string, body: Record<string, unknown>) {
    return api().post(path).set('Authorization', `Bearer ${adminToken}`).send(body)
  }

  function put(path: string, body: Record<string, unknown>) {
    return api().put(path).set('Authorization', `Bearer ${adminToken}`).send(body)
  }

  async function newPatient(): Promise<string> {
    patientSeq += 1
    return (
      await prisma.patient.create({
        data: { tenantId, firstName: 'Fixture', lastName: `Outcomes${suffix}-${patientSeq}` },
      })
    ).id
  }

  function slot() {
    const start = new Date()
    start.setDate(start.getDate() + dayOffset++)
    start.setHours(10, 0, 0, 0)
    return { start, end: new Date(start.getTime() + 30 * 60 * 1000) }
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

  async function createAppointment(patientId: string): Promise<string> {
    const { start, end } = slot()
    const res = await post('/api/appointments', {
      patientId,
      doctorId,
      startTime: start.toISOString(),
      endTime: end.toISOString(),
    })
    expect(res.status).toBe(201)
    return res.body.data.id as string
  }

  /** A costless visit with `prices.length` items SCHEDULED to it, built the old way (no outcomes). */
  async function scheduledVisit(prices: number[]) {
    const patientId = await newPatient()
    const items: string[] = []
    for (const p of prices) items.push(await seedPendingItem(patientId, p))
    const appointmentId = await createAppointment(patientId)
    const assoc = await put(`/api/appointments/${appointmentId}`, { budgetItemIds: items })
    expect(assoc.status).toBe(200)
    return { patientId, appointmentId, items }
  }

  async function linkOf(appointmentId: string, itemId: string, role: 'SCHEDULED' | 'EXECUTED') {
    return prisma.budgetItemAppointment.findFirst({
      where: { appointmentId, budgetItemId: itemId, role },
    })
  }

  async function itemStatus(itemId: string) {
    return (await prisma.budgetItem.findUniqueOrThrow({ where: { id: itemId } })).status
  }

  async function executedLinkCount(appointmentId: string) {
    return prisma.budgetItemAppointment.count({ where: { appointmentId, role: 'EXECUTED' } })
  }

  async function balance(patientId: string) {
    const b = await getPatientBalance(tenantId, patientId)
    if (!b.success) throw new Error(`getPatientBalance failed: ${b.code}`)
    return b.data
  }

  // ==========================================================================
  // GUARD 1 — EXECUTED produces exactly one charge
  // ==========================================================================
  describe('guard 1: an EXECUTED outcome routes through confirmExecutedBudgetItems and charges once', () => {
    it('mark-done: the EXECUTED item gets one EXECUTED link and one 2500 billable line; the PENDING sibling gets none', async () => {
      const { patientId, appointmentId, items } = await scheduledVisit([2500, 1500])
      const [done, left] = items

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
        outcomes: [
          { itemId: done, outcome: 'EXECUTED' },
          { itemId: left, outcome: 'PENDING' },
        ],
      })
      expect(res.status).toBe(200)

      expect(await executedLinkCount(appointmentId)).toBe(1)
      expect(await linkOf(appointmentId, done, 'EXECUTED')).not.toBeNull()
      expect(await itemStatus(done)).toBe('EXECUTED')
      expect((await linkOf(appointmentId, done, 'SCHEDULED'))!.outcome).toBe('EXECUTED')

      const billable = await listBillableItems(tenantId, patientId)
      expect(billable.map((b) => b.cost)).toEqual([2500])
      expect(await balance(patientId)).toEqual({
        totalDebt: 2500,
        totalPaid: 0,
        outstanding: 2500,
        credit: 0,
      })
    })

    it('update: the same single charge through PUT /:id with outcomes', async () => {
      const { patientId, appointmentId, items } = await scheduledVisit([2500])

      const res = await put(`/api/appointments/${appointmentId}`, {
        outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }],
      })
      expect(res.status).toBe(200)

      expect(await executedLinkCount(appointmentId)).toBe(1)
      expect(await itemStatus(items[0])).toBe('EXECUTED')
      expect((await balance(patientId)).totalDebt).toBe(2500)
    })
  })

  // ==========================================================================
  // GUARD 2 — PENDING / IN_PROGRESS: outcome + status, no charge
  // ==========================================================================
  describe('guard 2: PENDING and IN_PROGRESS persist outcome and item status without a charge', () => {
    it.each(['PENDING', 'IN_PROGRESS'] as const)(
      'mark-done with %s: link outcome and item status are %s, no EXECUTED link, no debt',
      async (outcome) => {
        const { patientId, appointmentId, items } = await scheduledVisit([2500])
        // Pre-state: the association left the item SCHEDULED with no outcome.
        expect(await itemStatus(items[0])).toBe('SCHEDULED')
        expect((await linkOf(appointmentId, items[0], 'SCHEDULED'))!.outcome).toBeNull()

        const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
          outcomes: [{ itemId: items[0], outcome }],
        })
        expect(res.status).toBe(200)

        // The no-charge axis first: an assertion placed after a failing one in
        // the same it() never runs, and a wrongly-charged item also has the
        // wrong status.
        expect(await executedLinkCount(appointmentId)).toBe(0)
        expect(await listBillableItems(tenantId, patientId)).toEqual([])
        expect((await balance(patientId)).totalDebt).toBe(0)
        expect((await linkOf(appointmentId, items[0], 'SCHEDULED'))!.outcome).toBe(outcome)
        expect(await itemStatus(items[0])).toBe(outcome)
      }
    )

    it('create: outcomes on POST persist too, and the 201 body carries the item outcome', async () => {
      const patientId = await newPatient()
      const itemId = await seedPendingItem(patientId, 2500)
      const first = await createAppointment(patientId)
      expect((await put(`/api/appointments/${first}`, { budgetItemIds: [itemId] })).status).toBe(200)
      // Replacement visit built with the item already stated IN_PROGRESS.
      const { start, end } = slot()
      const res = await post('/api/appointments', {
        patientId,
        doctorId,
        startTime: start.toISOString(),
        endTime: end.toISOString(),
        budgetItemIds: [itemId],
        outcomes: [{ itemId, outcome: 'IN_PROGRESS' }],
      })
      expect(res.status).toBe(201)
      const newId = res.body.data.id as string
      expect((await linkOf(newId, itemId, 'SCHEDULED'))!.outcome).toBe('IN_PROGRESS')
      expect(await itemStatus(itemId)).toBe('IN_PROGRESS')
      expect(await executedLinkCount(newId)).toBe(0)
    })

    it('GET /:id/budget-items reports the persisted outcome per item (null where none was stated)', async () => {
      const { appointmentId, items } = await scheduledVisit([2500, 1500])
      expect(
        (
          await put(`/api/appointments/${appointmentId}`, {
            outcomes: [{ itemId: items[0], outcome: 'IN_PROGRESS' }],
          })
        ).status
      ).toBe(200)

      const res = await api()
        .get(`/api/appointments/${appointmentId}/budget-items`)
        .set('Authorization', `Bearer ${adminToken}`)
      expect(res.status).toBe(200)
      const byId = new Map(
        (res.body.data as Array<{ id: string; outcome: string | null }>).map((i) => [i.id, i.outcome])
      )
      expect(byId.get(items[0])).toBe('IN_PROGRESS')
      expect(byId.get(items[1])).toBeNull()
    })
  })

  // ==========================================================================
  // GUARD 3 — null outcome behaves as on origin/main
  // ==========================================================================
  describe('guard 3: a link without an outcome behaves exactly as before (no outcomes in the request)', () => {
    it('association alone leaves outcome null and the item SCHEDULED', async () => {
      const { appointmentId, items } = await scheduledVisit([2500])
      expect((await linkOf(appointmentId, items[0], 'SCHEDULED'))!.outcome).toBeNull()
      expect(await itemStatus(items[0])).toBe('SCHEDULED')
    })

    it('a plain mark-done is refused (400 VISIT_OUTCOMES_REQUIRED, #729): the visit stays open, the item SCHEDULED, outcome null, no charge', async () => {
      const { patientId, appointmentId, items } = await scheduledVisit([2500])
      const res = await put(`/api/appointments/${appointmentId}/mark-done`, { notes: 'sin resultados' })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')

      expect((await prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId } })).status).not.toBe('COMPLETED')
      expect((await linkOf(appointmentId, items[0], 'SCHEDULED'))!.outcome).toBeNull()
      expect(await itemStatus(items[0])).toBe('SCHEDULED')
      expect(await executedLinkCount(appointmentId)).toBe(0)
      expect((await balance(patientId)).totalDebt).toBe(0)
    })

    it('the old executedBudgetItemIds close still executes and charges once, with the link outcome left null', async () => {
      // One scheduled work: a legacy close must answer every scheduled work (#729).
      const { patientId, appointmentId, items } = await scheduledVisit([2500])
      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
        executedBudgetItemIds: [items[0]],
      })
      expect(res.status).toBe(200)

      expect(await executedLinkCount(appointmentId)).toBe(1)
      expect(await itemStatus(items[0])).toBe('EXECUTED')
      expect((await linkOf(appointmentId, items[0], 'SCHEDULED'))!.outcome).toBeNull()
      expect((await balance(patientId)).totalDebt).toBe(2500)
    })

    it('an update without outcomes does not touch outcomes of any link', async () => {
      const { appointmentId, items } = await scheduledVisit([2500])
      const res = await put(`/api/appointments/${appointmentId}`, { notes: 'solo una nota' })
      expect(res.status).toBe(200)
      expect((await linkOf(appointmentId, items[0], 'SCHEDULED'))!.outcome).toBeNull()
      expect(await itemStatus(items[0])).toBe('SCHEDULED')
    })
  })

  // ==========================================================================
  // GUARD 4 — outcome for an unassociated item is refused
  // ==========================================================================
  describe('guard 4: an outcome for an item not associated to the visit is refused', () => {
    it('mark-done: 400 ITEM_NOT_ASSOCIATED, the visit stays SCHEDULED, the stray item is untouched', async () => {
      const { patientId, appointmentId, items } = await scheduledVisit([2500])
      const stray = await seedPendingItem(patientId, 1500)

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
        outcomes: [
          { itemId: items[0], outcome: 'EXECUTED' },
          { itemId: stray, outcome: 'EXECUTED' },
        ],
      })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('ITEM_NOT_ASSOCIATED')

      const stored = await prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId } })
      expect(stored.status).toBe('SCHEDULED')
      expect(await executedLinkCount(appointmentId)).toBe(0)
      expect(await itemStatus(items[0])).toBe('SCHEDULED')
      expect(await itemStatus(stray)).toBe('PENDING')
      expect(await linkOf(appointmentId, stray, 'EXECUTED')).toBeNull()
    })

    it('update: 400 ITEM_NOT_ASSOCIATED and nothing is written', async () => {
      const { patientId, appointmentId, items } = await scheduledVisit([2500])
      const stray = await seedPendingItem(patientId, 1500)

      const res = await put(`/api/appointments/${appointmentId}`, {
        outcomes: [{ itemId: stray, outcome: 'IN_PROGRESS' }],
      })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('ITEM_NOT_ASSOCIATED')
      expect(await itemStatus(stray)).toBe('PENDING')
      expect((await linkOf(appointmentId, items[0], 'SCHEDULED'))!.outcome).toBeNull()
    })
  })

  // ==========================================================================
  // GUARD 5 — re-sending a resolved outcome is a no-op
  // ==========================================================================
  describe('guard 5: re-sending an outcome for a resolved link does not resolve it twice', () => {
    it('EXECUTED twice: still one EXECUTED link, one charge, and the second call answers 200', async () => {
      const { patientId, appointmentId, items } = await scheduledVisit([2500])
      const body = { outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }] }

      expect((await put(`/api/appointments/${appointmentId}`, body)).status).toBe(200)
      const second = await put(`/api/appointments/${appointmentId}`, body)
      expect(second.status).toBe(200)

      expect(await executedLinkCount(appointmentId)).toBe(1)
      expect(await listBillableItems(tenantId, patientId)).toHaveLength(1)
      expect((await balance(patientId)).totalDebt).toBe(2500)
    })

    it('PENDING twice: the second call writes no item status (a status moved in between survives)', async () => {
      const { appointmentId, items } = await scheduledVisit([2500])
      const body = { outcomes: [{ itemId: items[0], outcome: 'PENDING' }] }
      expect((await put(`/api/appointments/${appointmentId}`, body)).status).toBe(200)
      expect(await itemStatus(items[0])).toBe('PENDING')

      // Scaffolding: move the status behind the API's back so a second status
      // write would be visible. The link keeps its PENDING outcome.
      await prisma.budgetItem.update({ where: { id: items[0] }, data: { status: 'IN_PROGRESS' } })

      expect((await put(`/api/appointments/${appointmentId}`, body)).status).toBe(200)
      expect(await itemStatus(items[0])).toBe('IN_PROGRESS')
      expect((await linkOf(appointmentId, items[0], 'SCHEDULED'))!.outcome).toBe('PENDING')
    })

    it('EXECUTED then a conflicting re-send of PENDING: the first resolution stands', async () => {
      const { patientId, appointmentId, items } = await scheduledVisit([2500])
      expect(
        (
          await put(`/api/appointments/${appointmentId}`, {
            outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }],
          })
        ).status
      ).toBe(200)
      const again = await put(`/api/appointments/${appointmentId}`, {
        outcomes: [{ itemId: items[0], outcome: 'PENDING' }],
      })
      expect(again.status).toBe(200)
      expect(await itemStatus(items[0])).toBe('EXECUTED')
      expect((await linkOf(appointmentId, items[0], 'SCHEDULED'))!.outcome).toBe('EXECUTED')
      expect((await balance(patientId)).totalDebt).toBe(2500)
    })
  })

  // ==========================================================================
  // AC 2 — a payment on file, the work marked EXECUTED: the balance falls
  // ==========================================================================
  describe('AC 2: with a 4000 payment on file, marking a 2500 work EXECUTED drops the balance by 2500', () => {
    async function withAdvance() {
      const fx = await scheduledVisit([2500])
      const pay = await post(`/api/patients/${fx.patientId}/payments`, {
        amount: 4000,
        date: new Date().toISOString(),
      })
      expect(pay.status).toBe(201)
      // Pre-state: the work is not billable yet, so the whole advance is credit.
      expect(await balance(fx.patientId)).toEqual({
        totalDebt: 0,
        totalPaid: 4000,
        outstanding: 0,
        credit: 4000,
      })
      return fx
    }

    it('mark-done: the write response reports the work covered (2500 paid / 0 outstanding) and the credit falls 4000 -> 1500', async () => {
      const { patientId, appointmentId, items } = await withAdvance()
      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
        outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }],
      })
      expect(res.status).toBe(200)

      const body = res.body.data as VisitBody
      expect(body.budgetItems).toEqual({ count: 1, cost: 2500, paidAmount: 2500, outstanding: 0 })

      expect(await balance(patientId)).toEqual({
        totalDebt: 2500,
        totalPaid: 4000,
        outstanding: 0,
        credit: 1500,
      })
    })

    it('update: the write response carries the same figures and the aggregate agrees', async () => {
      const { patientId, appointmentId, items } = await withAdvance()
      const res = await put(`/api/appointments/${appointmentId}`, {
        outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }],
      })
      expect(res.status).toBe(200)

      const body = res.body.data as VisitBody
      expect(body.budgetItems).toEqual({ count: 1, cost: 2500, paidAmount: 2500, outstanding: 0 })
      expect((await balance(patientId)).credit).toBe(1500)
    })

    it('discrimination: a PENDING outcome with the same advance leaves the credit at 4000', async () => {
      const { patientId, appointmentId, items } = await withAdvance()
      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
        outcomes: [{ itemId: items[0], outcome: 'PENDING' }],
      })
      expect(res.status).toBe(200)
      expect(res.body.data.budgetItems).toBeUndefined()
      expect((await balance(patientId)).credit).toBe(4000)
    })
  })

  // ==========================================================================
  // PR 4 — association guards on setAppointmentBudgetItems
  // ==========================================================================
  describe("PR 4 guard 1: an item from another patient's budget is refused", () => {
    it('PUT budgetItemIds with a foreign item: 4xx ITEM_NOT_FOUND, no link, the item stays PENDING', async () => {
      const owner = await newPatient()
      const foreignItem = await seedPendingItem(owner, 1800)
      const visitor = await newPatient()
      const appointmentId = await createAppointment(visitor)

      const res = await put(`/api/appointments/${appointmentId}`, { budgetItemIds: [foreignItem] })

      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(JSON.stringify(res.body)).toContain('ITEM_NOT_FOUND')
      expect(
        await prisma.budgetItemAppointment.count({ where: { budgetItemId: foreignItem } })
      ).toBe(0)
      expect(await itemStatus(foreignItem)).toBe('PENDING')
    })
  })

  describe('PR 4 guards 2 and 3: IN_PROGRESS is re-associable and un-association restores the right status', () => {
    /** Visit A closes the item IN_PROGRESS (or the given outcome); returns the pieces for a follow-up. */
    async function itemLeftBy(outcome: 'IN_PROGRESS' | 'PENDING') {
      const fx = await scheduledVisit([2500])
      const done = await put(`/api/appointments/${fx.appointmentId}/mark-done`, {
        outcomes: [{ itemId: fx.items[0], outcome }],
      })
      expect(done.status).toBe(200)
      expect(await itemStatus(fx.items[0])).toBe(outcome)
      const followUp = await createAppointment(fx.patientId)
      return { ...fx, followUp }
    }

    it('guard 2: an IN_PROGRESS item is associated to a follow-up visit (200) and becomes SCHEDULED', async () => {
      const { items, followUp } = await itemLeftBy('IN_PROGRESS')
      const res = await put(`/api/appointments/${followUp}`, { budgetItemIds: [items[0]] })
      expect(res.status).toBe(200)
      expect(await linkOf(followUp, items[0], 'SCHEDULED')).not.toBeNull()
      expect(await itemStatus(items[0])).toBe('SCHEDULED')
    })

    it('guard 3a: un-associating restores IN_PROGRESS when the earlier visit holds an IN_PROGRESS outcome', async () => {
      const { items, followUp } = await itemLeftBy('IN_PROGRESS')
      expect(
        (await put(`/api/appointments/${followUp}`, { budgetItemIds: [items[0]] })).status
      ).toBe(200)
      const res = await put(`/api/appointments/${followUp}`, { budgetItemIds: [] })
      expect(res.status).toBe(200)
      expect(await linkOf(followUp, items[0], 'SCHEDULED')).toBeNull()
      expect(await itemStatus(items[0])).toBe('IN_PROGRESS')
    })

    it('guard 3b: un-associating gives PENDING when no visit holds an IN_PROGRESS outcome (earlier outcome PENDING)', async () => {
      const { items, followUp } = await itemLeftBy('PENDING')
      expect(
        (await put(`/api/appointments/${followUp}`, { budgetItemIds: [items[0]] })).status
      ).toBe(200)
      expect(await itemStatus(items[0])).toBe('SCHEDULED')
      const res = await put(`/api/appointments/${followUp}`, { budgetItemIds: [] })
      expect(res.status).toBe(200)
      expect(await itemStatus(items[0])).toBe('PENDING')
    })

    it('guard 3c: a link with a null outcome un-associates to PENDING as before', async () => {
      const { appointmentId, items } = await scheduledVisit([2500])
      expect((await linkOf(appointmentId, items[0], 'SCHEDULED'))!.outcome).toBeNull()
      expect((await put(`/api/appointments/${appointmentId}`, { budgetItemIds: [] })).status).toBe(
        200
      )
      expect(await itemStatus(items[0])).toBe('PENDING')
    })
  })

  describe('PR 4 AC 2, production shape: the visit has no cost and its own paidAmount', () => {
    it('work marked EXECUTED through outcomes: the balance falls by its price, in the response and in the aggregate', async () => {
      const patientId = await newPatient()
      const itemId = await seedPendingItem(patientId, 2500)
      const { start, end } = slot()
      // Created the way the clinic does: no cost, a paidAmount on the visit itself.
      const created = await post('/api/appointments', {
        patientId,
        doctorId,
        startTime: start.toISOString(),
        endTime: end.toISOString(),
        paidAmount: 4000,
        budgetItemIds: [itemId],
      })
      expect(created.status).toBe(201)
      const appointmentId = created.body.data.id as string

      // The route recorded the paidAmount as a kind=APPOINTMENT payment.
      const payments = await prisma.patientPayment.findMany({ where: { tenantId, patientId } })
      expect(payments.map((p) => [p.kind, Number(p.amount)])).toEqual([['APPOINTMENT', 4000]])
      // Pre-state: the work is not billable, nothing is owed.
      expect(await balance(patientId)).toEqual({
        totalDebt: 0,
        totalPaid: 4000,
        outstanding: 0,
        credit: 4000,
      })

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
        outcomes: [{ itemId, outcome: 'EXECUTED' }],
      })
      expect(res.status).toBe(200)

      expect((res.body.data as VisitBody).budgetItems).toEqual({
        count: 1,
        cost: 2500,
        paidAmount: 2500,
        outstanding: 0,
      })
      expect(await balance(patientId)).toEqual({
        totalDebt: 2500,
        totalPaid: 4000,
        outstanding: 0,
        credit: 1500,
      })
    })
  })
})
