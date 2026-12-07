import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { prisma } from '@dental/database'
import { api } from '../test/http.js'
import { generateToken } from '../test/tokens.js'
import { hashPassword } from '../services/auth.service.js'
import {
  getPatientAccountStatement,
  getPatientBalance,
  listDebtors,
} from '../services/payment.service.js'
import { createVisitPaymentFixture, type VisitPaymentFixture } from '../test/visit-payment-fixture.js'

/**
 * Task #757 part 2: a payment taken on a costless visit whose scheduled work
 * belongs to one open budget reads as money on account of that treatment.
 *
 * The figures are those measured in production (synthetic ids, no patient
 * data): a 36,000 item, a costless COMPLETED visit with a 5,000 visit
 * payment, and 1,500 on an earlier costed visit that is settled.
 */

type TreatmentRow = { budgetId: string; createdAt: string; total: number; paidOnAccount: number; leftToPay: number }
type StatementBody = {
  appointmentsDebt: number
  advancesCredit: number
  totalBilled: number
  totalPaid: number
  advancesHeld?: number
  treatmentsInProgress?: TreatmentRow[]
}

describe('statement and readers: visit payment on account (#757 part 2)', () => {
  let fx: VisitPaymentFixture
  let token: string
  const userIds: string[] = []

  beforeAll(async () => {
    fx = await createVisitPaymentFixture('stmt-757')
    const admin = await prisma.user.create({
      data: {
        email: `admin-stmt-757-${Date.now()}@test.com`,
        passwordHash: await hashPassword('AdminPass123!'),
        firstName: 'Admin',
        lastName: 'Fixture',
        role: 'ADMIN',
        tenantId: fx.tenantId,
      },
    })
    userIds.push(admin.id)
    token = generateToken(admin.id, fx.tenantId, 'ADMIN')
  })
  afterAll(async () => {
    await fx.wipe()
    await prisma.refreshToken.deleteMany({ where: { userId: { in: userIds } } })
    await prisma.user.deleteMany({ where: { id: { in: userIds } } })
    await fx.destroy()
  })
  beforeEach(async () => {
    await fx.wipe()
  })

  const auth = () => ({ Authorization: `Bearer ${token}` })

  async function statementRoute(patientId: string): Promise<StatementBody> {
    const res = await api().get(`/api/patients/${patientId}/statement`).set(auth())
    expect(res.status).toBe(200)
    return res.body.data as StatementBody
  }

  interface Shape {
    budgetStatus?: 'DRAFT' | 'APPROVED' | 'PARTIAL' | 'COMPLETED' | 'CANCELLED'
    visitCost?: number | null
    outcome?: 'IN_PROGRESS' | 'PENDING' | null
    itemStatus?: 'PENDING' | 'IN_PROGRESS' | 'EXECUTED'
    earlier?: number | null
    visitPayment?: number
  }

  /** The measured case, with each axis the guards vary exposed as an option. */
  async function measured(label: string, shape: Shape = {}) {
    const patientId = await fx.newPatient(label)
    const budgetId = await fx.budget(patientId, { status: shape.budgetStatus ?? 'APPROVED' })
    const itemId = await fx.item(budgetId, 36000, shape.itemStatus ?? 'IN_PROGRESS')
    // The budget's own total is a column, not derived from its items.
    await prisma.budget.update({ where: { id: budgetId }, data: { totalAmount: 36000 } })
    const earlierCost = shape.earlier === undefined ? 1500 : shape.earlier
    if (earlierCost) {
      const earlier = await fx.appointment(patientId, 2, earlierCost, { status: 'COMPLETED', isPaid: true })
      await fx.payment(patientId, earlierCost, { kind: 'APPOINTMENT', appointmentId: earlier })
    }
    const visit = await fx.appointment(patientId, 3, shape.visitCost === undefined ? null : shape.visitCost, {
      status: 'COMPLETED',
    })
    await fx.link(itemId, visit, 'SCHEDULED', shape.outcome === undefined ? 'IN_PROGRESS' : shape.outcome)
    await fx.payment(patientId, shape.visitPayment ?? 5000, { kind: 'APPOINTMENT', appointmentId: visit })
    return { patientId, budgetId, itemId, visit }
  }

  describe('guard 1: the measured case reads as on account', () => {
    it('advancesCredit 0, appointmentsDebt 0, totalBilled 1,500 and one treatment row 36,000 / 5,000 / 31,000', async () => {
      const s = await measured('measured')
      const body = await statementRoute(s.patientId)
      expect(body.advancesCredit).toBe(0)
      expect(body.appointmentsDebt).toBe(0)
      expect(body.totalBilled).toBe(1500)
      expect(body.totalPaid).toBe(6500)
      expect(body.advancesHeld).toBe(5000)
      const budget = await prisma.budget.findUniqueOrThrow({ where: { id: s.budgetId } })
      expect(body.treatmentsInProgress).toEqual([
        {
          budgetId: s.budgetId,
          createdAt: budget.createdAt.toISOString(),
          total: 36000,
          paidOnAccount: 5000,
          leftToPay: 31000,
        },
      ])
    })
  })

  describe('guard 2: debt comes only from EXECUTED links', () => {
    it('an unfinished item carries no debt; executing it on a later visit makes 31,000 owed with the 5,000 consumed', async () => {
      const s = await measured('executed-later')
      expect((await statementRoute(s.patientId)).appointmentsDebt).toBe(0)

      const later = await fx.appointment(s.patientId, 4, null, { status: 'COMPLETED' })
      await fx.link(s.itemId, later, 'EXECUTED', 'EXECUTED')
      await prisma.budgetItem.update({ where: { id: s.itemId }, data: { status: 'EXECUTED' } })

      const body = await statementRoute(s.patientId)
      expect(body.appointmentsDebt).toBe(31000)
      expect(body.totalBilled).toBe(37500)
      expect(body.advancesCredit).toBe(0)
      expect(body.advancesHeld).toBe(0)
      expect(body.treatmentsInProgress).toEqual([
        expect.objectContaining({ total: 36000, paidOnAccount: 5000, leftToPay: 31000 }),
      ])
      const balance = await getPatientBalance(fx.tenantId, s.patientId)
      expect(balance).toEqual({
        success: true,
        data: { totalDebt: 37500, totalPaid: 6500, outstanding: 31000, credit: 0 },
      })
    })
  })

  describe('guard 3 (service level): balance, debtors and statement agree', () => {
    it('getPatientBalance, listDebtors and the statement all say nothing owed and nothing spare on the measured case', async () => {
      const s = await measured('agree')
      const balance = await getPatientBalance(fx.tenantId, s.patientId)
      const stmt = await getPatientAccountStatement(fx.tenantId, s.patientId)
      if (!balance.success || !stmt.success) throw new Error('fixture')
      const debtor = (await listDebtors(fx.tenantId)).find((d) => d.patientId === s.patientId)
      expect({
        balanceOutstanding: balance.data.outstanding,
        balanceCredit: balance.data.credit,
        debtorOutstanding: debtor?.outstanding ?? 0,
        statementDebt: stmt.data.appointmentsDebt,
        statementCredit: stmt.data.advancesCredit,
      }).toEqual({
        balanceOutstanding: 0,
        balanceCredit: 0,
        debtorOutstanding: 0,
        statementDebt: 0,
        statementCredit: 0,
      })
    })
  })

  describe('guard 4: it discriminates on the visit charge', () => {
    it('a costed visit bills its own cost, so the payment is not on account: credit appears and no row', async () => {
      const s = await measured('costed-visit', { visitCost: 100, visitPayment: 5000 })
      const body = await statementRoute(s.patientId)
      // paid 6,500 against billed 1,600: 4,900 is ordinary credit.
      expect(body.advancesCredit).toBe(4900)
      expect(body.advancesHeld).toBeUndefined()
      // The treatment is still in progress, but nothing is paid on account of it.
      expect(body.treatmentsInProgress).toEqual([
        expect.objectContaining({ total: 36000, paidOnAccount: 0, leftToPay: 36000 }),
      ])
    })

    it('a costless visit with a billing EXECUTED link bills the item, so nothing is held for the other item', async () => {
      const patientId = await fx.newPatient('billing-executed')
      const budgetId = await fx.budget(patientId)
      const done = await fx.item(budgetId, 400, 'EXECUTED')
      const next = await fx.item(budgetId, 900, 'PENDING')
      const visit = await fx.appointment(patientId, 5, null, { status: 'COMPLETED' })
      await fx.link(done, visit, 'EXECUTED', 'EXECUTED')
      await fx.link(next, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 400, { kind: 'APPOINTMENT', appointmentId: visit })
      const body = await statementRoute(patientId)
      expect(body.advancesHeld).toBeUndefined()
      expect(body.appointmentsDebt).toBe(0)
      expect(body.advancesCredit).toBe(0)
    })

    it('vacuity: the identical fixture with a costless visit does hold the money', async () => {
      const s = await measured('vacuity')
      const body = await statementRoute(s.patientId)
      expect(body.advancesHeld).toBe(5000)
      expect(body.treatmentsInProgress).toHaveLength(1)
    })
  })

  describe('guard 5: two budgets give no reservation', () => {
    it('a visit scheduling items of two budgets leaves the payment in the pool', async () => {
      const s = await measured('two-budgets')
      const other = await fx.budget(s.patientId)
      await fx.link(await fx.item(other, 2000, 'PENDING'), s.visit, 'SCHEDULED', 'IN_PROGRESS')
      const body = await statementRoute(s.patientId)
      expect(body.advancesCredit).toBe(5000)
      expect(body.advancesHeld).toBeUndefined()
      expect(body.appointmentsDebt).toBe(0)
      // The 36,000 item is IN_PROGRESS, but nothing is paid on account.
      expect(body.treatmentsInProgress).toEqual([
        expect.objectContaining({ total: 36000, paidOnAccount: 0, leftToPay: 36000 }),
      ])
    })
  })

  describe('guard 6: a closed budget releases', () => {
    it.each(['COMPLETED', 'CANCELLED'] as const)('a %s budget holds nothing: 5,000 is ordinary credit and no row', async (status) => {
      const s = await measured(`closed-${status}`, { budgetStatus: status })
      const body = await statementRoute(s.patientId)
      expect(body.advancesCredit).toBe(5000)
      expect(body.advancesHeld ?? 0).toBe(0)
      expect(body.treatmentsInProgress).toBeUndefined()
    })

    it('closing the budget leaves the aggregate balance unchanged from a patient with no link at all', async () => {
      const closed = await measured('closed-agg', { budgetStatus: 'COMPLETED' })
      const plain = await fx.newPatient('no-link')
      const e = await fx.appointment(plain, 2, 1500, { status: 'COMPLETED', isPaid: true })
      await fx.payment(plain, 1500, { kind: 'APPOINTMENT', appointmentId: e })
      const v = await fx.appointment(plain, 3, null, { status: 'COMPLETED' })
      await fx.payment(plain, 5000, { kind: 'APPOINTMENT', appointmentId: v })
      const a = await getPatientBalance(fx.tenantId, closed.patientId)
      const b = await getPatientBalance(fx.tenantId, plain)
      expect(a).toEqual({ success: true, data: { totalDebt: 1500, totalPaid: 6500, outstanding: 0, credit: 5000 } })
      expect(a).toEqual(b)
    })
  })

  describe('guard 7: an older unpaid consultation next to the measured payment', () => {
    it('outstanding 1,000 and held 5,000', async () => {
      const s = await measured('older-debt', { earlier: null })
      const consult = await fx.appointment(s.patientId, 1, 1000, { status: 'COMPLETED' })
      expect(consult).toBeTruthy()
      expect(await getPatientBalance(fx.tenantId, s.patientId)).toEqual({
        success: true,
        data: { totalDebt: 1000, totalPaid: 5000, outstanding: 1000, credit: 0 },
      })
      const body = await statementRoute(s.patientId)
      expect(body.appointmentsDebt).toBe(1000)
      expect(body.advancesHeld).toBe(5000)
      expect(body.advancesCredit).toBe(0)
      const debtor = (await listDebtors(fx.tenantId)).find((d) => d.patientId === s.patientId)
      expect(debtor?.outstanding).toBe(1000)
    })
  })

  describe('guard 8: an unaffected patient is untouched', () => {
    it('the route body is byte-identical to the service data and has no treatmentsInProgress key', async () => {
      const patientId = await fx.newPatient('unaffected')
      const e = await fx.appointment(patientId, 2, 800, { status: 'COMPLETED', isPaid: true })
      await fx.payment(patientId, 800, { kind: 'APPOINTMENT', appointmentId: e })
      const res = await api().get(`/api/patients/${patientId}/statement`).set(auth())
      const service = await getPatientAccountStatement(fx.tenantId, patientId)
      if (!service.success) throw new Error('fixture')
      expect(JSON.stringify(res.body.data)).toBe(JSON.stringify(service.data))
      expect(Object.keys(res.body.data)).not.toContain('treatmentsInProgress')
    })

    it('a budget nothing has started on (APPROVED, PENDING items, no money) gives no row either', async () => {
      const patientId = await fx.newPatient('not-started')
      const budgetId = await fx.budget(patientId)
      await fx.item(budgetId, 5000, 'PENDING')
      const body = await statementRoute(patientId)
      expect(Object.keys(body)).not.toContain('treatmentsInProgress')
    })
  })

  describe('amendment 4 through the statement', () => {
    it('a NULL-outcome SCHEDULED link reserves nothing: the 5,000 is credit and there is no hold', async () => {
      const s = await measured('null-outcome', { outcome: null })
      const body = await statementRoute(s.patientId)
      expect(body.advancesCredit).toBe(5000)
      expect(body.advancesHeld).toBeUndefined()
      expect(body.treatmentsInProgress).toEqual([
        expect.objectContaining({ paidOnAccount: 0, leftToPay: 36000 }),
      ])
    })
  })
})
