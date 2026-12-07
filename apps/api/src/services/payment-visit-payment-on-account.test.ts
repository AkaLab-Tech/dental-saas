import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { prisma } from '@dental/database'
import { fileURLToPath } from 'node:url'
import {
  computeOutstandingByPatient,
  getPatientAccountStatement,
  getPatientBalance,
  getVisitPaymentReservations,
  mergeVisitPaymentReservations,
  type BudgetReservation,
} from './payment.service.js'
import { getBudgetMoneyBuckets } from './budget-money.service.js'
import { createVisitPaymentFixture, type VisitPaymentFixture } from '../test/visit-payment-fixture.js'

/**
 * Task #757 (PR 1), VISIT_PAYMENT_ON_ACCOUNT: getVisitPaymentReservations and
 * mergeVisitPaymentReservations. The rule is derived at read time and, since
 * part 2, wired into every reader through getBudgetReservations; the last
 * blocks pin the outcome filter (amendment 4) and the reader figures.
 */

const reservationOf = (
  result: Awaited<ReturnType<typeof getVisitPaymentReservations>>,
  patientId: string
) => result.byPatient.get(patientId)

describe('getVisitPaymentReservations (#757)', () => {
  let fx: VisitPaymentFixture

  beforeAll(async () => {
    fx = await createVisitPaymentFixture('visit-payment-757')
  })
  afterAll(async () => {
    await fx.destroy()
  })
  beforeEach(async () => {
    await fx.wipe()
  })

  /** The measured shape: 36,000 item, one SCHEDULED/IN_PROGRESS link on a costless visit paid 5,000. */
  async function measuredShape() {
    const patientId = await fx.newPatient('measured')
    const budgetId = await fx.budget(patientId, { status: 'APPROVED' })
    const itemId = await fx.item(budgetId, 36000, 'IN_PROGRESS')
    const earlier = await fx.appointment(patientId, 2, 1500, { status: 'COMPLETED', isPaid: true })
    await fx.payment(patientId, 1500, { kind: 'APPOINTMENT', appointmentId: earlier })
    const visit = await fx.appointment(patientId, 3, null, { status: 'COMPLETED' })
    await fx.link(itemId, visit, 'SCHEDULED', 'IN_PROGRESS')
    const paymentId = await fx.payment(patientId, 5000, { kind: 'APPOINTMENT', appointmentId: visit })
    return { patientId, budgetId, itemId, earlier, visit, paymentId }
  }

  describe('the measured shape', () => {
    it('reserves exactly the 5,000 visit payment to the budget, open, and reports nothing ambiguous', async () => {
      const s = await measuredShape()
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect([...result.byPatient.keys()]).toEqual([s.patientId])
      expect([...reservationOf(result, s.patientId)!]).toEqual([[s.budgetId, { amount: 5000, open: true }]])
      expect(result.ambiguous).toEqual([])
    })

    it('vacuity: the costless visit is what reserves it; giving the visit a cost removes the reservation', async () => {
      const s = await measuredShape()
      expect((await getVisitPaymentReservations(fx.tenantId)).byPatient.size).toBe(1)
      await prisma.appointment.update({
        where: { id: s.visit },
        data: { cost: 100 },
      })
      expect((await getVisitPaymentReservations(fx.tenantId)).byPatient.size).toBe(0)
    })

    it('a costless visit with cost 0 (not null) reserves too', async () => {
      const patientId = await fx.newPatient('zero-cost')
      const budgetId = await fx.budget(patientId)
      const itemId = await fx.item(budgetId, 900)
      const visit = await fx.appointment(patientId, 4, 0)
      await fx.link(itemId, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 250, { kind: 'APPOINTMENT', appointmentId: visit })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(reservationOf(result, patientId)!.get(budgetId)).toEqual({ amount: 250, open: true })
    })
  })

  describe('visits that bill something of their own reserve nothing', () => {
    it('a costed visit with a SCHEDULED link', async () => {
      const patientId = await fx.newPatient('costed')
      const budgetId = await fx.budget(patientId)
      const itemId = await fx.item(budgetId, 5000)
      const visit = await fx.appointment(patientId, 5, 300)
      await fx.link(itemId, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 300, { kind: 'APPOINTMENT', appointmentId: visit })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(result.byPatient.size).toBe(0)
      expect(result.ambiguous).toEqual([])
    })

    it('a costless visit with a billing EXECUTED link (totalPrice > 0), even next to a SCHEDULED link', async () => {
      const patientId = await fx.newPatient('executed-bills')
      const budgetId = await fx.budget(patientId)
      const done = await fx.item(budgetId, 400, 'EXECUTED')
      const next = await fx.item(budgetId, 900)
      const visit = await fx.appointment(patientId, 6, null)
      await fx.link(done, visit, 'EXECUTED')
      await fx.link(next, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 400, { kind: 'APPOINTMENT', appointmentId: visit })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(result.byPatient.size).toBe(0)
      expect(result.ambiguous).toEqual([])
    })

    it('boundary: an EXECUTED link on a zero-price item bills nothing, so the visit still reserves', async () => {
      const patientId = await fx.newPatient('executed-zero')
      const budgetId = await fx.budget(patientId)
      const free = await fx.item(budgetId, 0, 'EXECUTED')
      const next = await fx.item(budgetId, 900)
      const visit = await fx.appointment(patientId, 7, null)
      await fx.link(free, visit, 'EXECUTED')
      await fx.link(next, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 120, { kind: 'APPOINTMENT', appointmentId: visit })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(reservationOf(result, patientId)!.get(budgetId)).toEqual({ amount: 120, open: true })
    })

    it('an EXECUTED link on an item of an inactive budget does not bill, so the visit still reserves', async () => {
      const patientId = await fx.newPatient('executed-inactive')
      const dead = await fx.budget(patientId, { isActive: false })
      const deadItem = await fx.item(dead, 400, 'EXECUTED')
      const live = await fx.budget(patientId)
      const next = await fx.item(live, 900)
      const visit = await fx.appointment(patientId, 8, null)
      await fx.link(deadItem, visit, 'EXECUTED')
      await fx.link(next, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 90, { kind: 'APPOINTMENT', appointmentId: visit })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(reservationOf(result, patientId)!.get(live)).toEqual({ amount: 90, open: true })
    })
  })

  describe('a visit linked to more than one budget is ambiguous', () => {
    it('reserves nothing and reports the visit, both payments summed and both budgets sorted', async () => {
      const patientId = await fx.newPatient('ambiguous')
      const b1 = await fx.budget(patientId)
      const b2 = await fx.budget(patientId, { status: 'DRAFT' })
      const i1 = await fx.item(b1, 1000)
      const i2 = await fx.item(b2, 2000)
      const visit = await fx.appointment(patientId, 9, null)
      await fx.link(i1, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.link(i2, visit, 'SCHEDULED', 'IN_PROGRESS')
      const p1 = await fx.payment(patientId, 300, { kind: 'APPOINTMENT', appointmentId: visit })
      const p2 = await fx.payment(patientId, 200.5, { kind: 'APPOINTMENT', appointmentId: visit })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(result.byPatient.size).toBe(0)
      expect(result.ambiguous).toEqual([
        {
          patientId,
          appointmentId: visit,
          paymentIds: [p1, p2].sort(),
          amount: 500.5,
          budgetIds: [b1, b2].sort(),
        },
      ])
    })

    it('a second budget reached only through a CANCELLED item does not make the visit ambiguous', async () => {
      const patientId = await fx.newPatient('cancelled-item')
      const b1 = await fx.budget(patientId)
      const b2 = await fx.budget(patientId)
      const i1 = await fx.item(b1, 1000)
      const i2 = await fx.item(b2, 2000, 'CANCELLED')
      const visit = await fx.appointment(patientId, 10, null)
      await fx.link(i1, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.link(i2, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 75, { kind: 'APPOINTMENT', appointmentId: visit })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(reservationOf(result, patientId)!.get(b1)).toEqual({ amount: 75, open: true })
      expect(result.ambiguous).toEqual([])
    })
  })

  describe('payments and visits that are out of the rule', () => {
    it('a cancelled visit whose payment became ADVANCE reserves nothing and is not ambiguous', async () => {
      const patientId = await fx.newPatient('cancelled-advance')
      const b1 = await fx.budget(patientId)
      const b2 = await fx.budget(patientId)
      const i1 = await fx.item(b1, 1000)
      const i2 = await fx.item(b2, 2000)
      const visit = await fx.appointment(patientId, 11, null, { status: 'CANCELLED' })
      await fx.link(i1, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.link(i2, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 400, { kind: 'ADVANCE', appointmentId: visit, note: 'Adelanto (cita cancelada)' })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(result.byPatient.size).toBe(0)
      expect(result.ambiguous).toEqual([])
    })

    it('a cancelled visit still carrying a kind=APPOINTMENT payment reserves nothing', async () => {
      const patientId = await fx.newPatient('cancelled-appointment-kind')
      const b1 = await fx.budget(patientId)
      const i1 = await fx.item(b1, 1000)
      const visit = await fx.appointment(patientId, 12, null, { status: 'CANCELLED' })
      await fx.link(i1, visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 400, { kind: 'APPOINTMENT', appointmentId: visit })
      expect((await getVisitPaymentReservations(fx.tenantId)).byPatient.size).toBe(0)
    })

    it('a soft-deleted visit, a reversed payment and a payment already carrying a budgetId are left out', async () => {
      const patientId = await fx.newPatient('left-out')
      const budgetId = await fx.budget(patientId)
      const itemId = await fx.item(budgetId, 1000)
      const deleted = await fx.appointment(patientId, 13, null, { isActive: false })
      const live = await fx.appointment(patientId, 14, null)
      await fx.link(itemId, deleted, 'SCHEDULED', 'IN_PROGRESS')
      await fx.link(itemId, live, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 10, { kind: 'APPOINTMENT', appointmentId: deleted })
      await fx.payment(patientId, 20, { kind: 'APPOINTMENT', appointmentId: live, isActive: false })
      await fx.payment(patientId, 30, { kind: 'APPOINTMENT', appointmentId: live, budgetId })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(result.byPatient.size).toBe(0)
      expect(result.ambiguous).toEqual([])
    })

    it('a costless visit with no SCHEDULED link, or only a SCHEDULED link on a CANCELLED item, reserves nothing', async () => {
      const patientId = await fx.newPatient('no-link')
      const budgetId = await fx.budget(patientId)
      const cancelledItem = await fx.item(budgetId, 1000, 'CANCELLED')
      const bare = await fx.appointment(patientId, 15, null)
      const linkedCancelled = await fx.appointment(patientId, 16, null)
      await fx.link(cancelledItem, linkedCancelled, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 10, { kind: 'APPOINTMENT', appointmentId: bare })
      await fx.payment(patientId, 20, { kind: 'APPOINTMENT', appointmentId: linkedCancelled })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(result.byPatient.size).toBe(0)
      expect(result.ambiguous).toEqual([])
    })

    it('a budget that is inactive or belongs to another patient reserves nothing', async () => {
      const patientId = await fx.newPatient('foreign-budget')
      const other = await fx.newPatient('foreign-owner')
      const inactive = await fx.budget(patientId, { isActive: false })
      const foreign = await fx.budget(other)
      const i1 = await fx.item(inactive, 1000)
      const i2 = await fx.item(foreign, 1000)
      const v1 = await fx.appointment(patientId, 17, null)
      const v2 = await fx.appointment(patientId, 18, null)
      await fx.link(i1, v1, 'SCHEDULED', 'IN_PROGRESS')
      await fx.link(i2, v2, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 10, { kind: 'APPOINTMENT', appointmentId: v1 })
      await fx.payment(patientId, 20, { kind: 'APPOINTMENT', appointmentId: v2 })
      expect((await getVisitPaymentReservations(fx.tenantId)).byPatient.size).toBe(0)
    })
  })

  describe('open / closed and what the link means', () => {
    it('DRAFT counts as open; COMPLETED and CANCELLED budgets are reserved but not open', async () => {
      const patientId = await fx.newPatient('statuses')
      const ids: Record<string, string> = {}
      let day = 19
      for (const status of ['DRAFT', 'PARTIAL', 'COMPLETED', 'CANCELLED'] as const) {
        const budgetId = await fx.budget(patientId, { status })
        const itemId = await fx.item(budgetId, 1000)
        const visit = await fx.appointment(patientId, day++, null)
        await fx.link(itemId, visit, 'SCHEDULED', 'IN_PROGRESS')
        await fx.payment(patientId, 10, { kind: 'APPOINTMENT', appointmentId: visit })
        ids[status] = budgetId
      }
      const reservations = reservationOf(await getVisitPaymentReservations(fx.tenantId), patientId)!
      expect(reservations.get(ids.DRAFT)).toEqual({ amount: 10, open: true })
      expect(reservations.get(ids.PARTIAL)).toEqual({ amount: 10, open: true })
      expect(reservations.get(ids.COMPLETED)).toEqual({ amount: 10, open: false })
      expect(reservations.get(ids.CANCELLED)).toEqual({ amount: 10, open: false })
    })

    it('reads the link, not BudgetItem.status: a PENDING item with a SCHEDULED link reserves', async () => {
      const patientId = await fx.newPatient('link-not-status')
      const budgetId = await fx.budget(patientId)
      const itemId = await fx.item(budgetId, 1000, 'PENDING')
      const visit = await fx.appointment(patientId, 23, null)
      await fx.link(itemId, visit, 'SCHEDULED', 'PENDING')
      await fx.payment(patientId, 55, { kind: 'APPOINTMENT', appointmentId: visit })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(reservationOf(result, patientId)!.get(budgetId)).toEqual({ amount: 55, open: true })
    })

    it('sums several payments and several visits of the same budget in cents', async () => {
      const patientId = await fx.newPatient('sums')
      const budgetId = await fx.budget(patientId)
      const itemId = await fx.item(budgetId, 9000)
      const v1 = await fx.appointment(patientId, 24, null)
      const v2 = await fx.appointment(patientId, 25, null)
      await fx.link(itemId, v1, 'SCHEDULED', 'IN_PROGRESS')
      await fx.link(itemId, v2, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 0.1, { kind: 'APPOINTMENT', appointmentId: v1 })
      await fx.payment(patientId, 0.2, { kind: 'APPOINTMENT', appointmentId: v1 })
      await fx.payment(patientId, 100.05, { kind: 'APPOINTMENT', appointmentId: v2 })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(reservationOf(result, patientId)!.get(budgetId)).toEqual({ amount: 100.35, open: true })
    })

    it('the patientId option scopes the result to that patient', async () => {
      const a = await fx.newPatient('scope-a')
      const b = await fx.newPatient('scope-b')
      for (const [patientId, day] of [[a, 26], [b, 27]] as const) {
        const budgetId = await fx.budget(patientId)
        const itemId = await fx.item(budgetId, 1000)
        const visit = await fx.appointment(patientId, day, null)
        await fx.link(itemId, visit, 'SCHEDULED', 'IN_PROGRESS')
        await fx.payment(patientId, 5, { kind: 'APPOINTMENT', appointmentId: visit })
      }
      expect([...(await getVisitPaymentReservations(fx.tenantId)).byPatient.keys()].sort()).toEqual([a, b].sort())
      expect([...(await getVisitPaymentReservations(fx.tenantId, { patientId: a })).byPatient.keys()]).toEqual([a])
    })
  })

  describe('a SCHEDULED link counts only while its outcome is IN_PROGRESS or PENDING (amendment 4)', () => {
    it('a link with a NULL outcome is historical: the visit payment reserves nothing and the visit is not ambiguous', async () => {
      const patientId = await fx.newPatient('null-outcome')
      const budgetId = await fx.budget(patientId)
      const itemId = await fx.item(budgetId, 1000)
      const visit = await fx.appointment(patientId, 29, null)
      await fx.link(itemId, visit, 'SCHEDULED', null)
      await fx.payment(patientId, 55, { kind: 'APPOINTMENT', appointmentId: visit })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(result.byPatient.size).toBe(0)
      expect(result.ambiguous).toEqual([])
    })

    it.each(['SCHEDULED', 'EXECUTED', 'CANCELLED'] as const)('an outcome of %s does not count either', async (outcome) => {
      const patientId = await fx.newPatient(`outcome-${outcome}`)
      const budgetId = await fx.budget(patientId)
      const itemId = await fx.item(budgetId, 1000)
      const visit = await fx.appointment(patientId, 30, null)
      await fx.link(itemId, visit, 'SCHEDULED', outcome)
      await fx.payment(patientId, 55, { kind: 'APPOINTMENT', appointmentId: visit })
      expect((await getVisitPaymentReservations(fx.tenantId)).byPatient.size).toBe(0)
    })

    it('a NULL-outcome link to a second budget does not make a visit ambiguous: only the counted link decides', async () => {
      const patientId = await fx.newPatient('null-second-budget')
      const b1 = await fx.budget(patientId)
      const b2 = await fx.budget(patientId)
      const visit = await fx.appointment(patientId, 31, null)
      await fx.link(await fx.item(b1, 1000), visit, 'SCHEDULED', 'PENDING')
      await fx.link(await fx.item(b2, 1000), visit, 'SCHEDULED', null)
      await fx.payment(patientId, 40, { kind: 'APPOINTMENT', appointmentId: visit })
      const result = await getVisitPaymentReservations(fx.tenantId)
      expect(reservationOf(result, patientId)!.get(b1)).toEqual({ amount: 40, open: true })
      expect(result.ambiguous).toEqual([])
    })
  })

  describe('the rule is wired into every reader', () => {
    it('balance, statement, debtors row and budget money all read the measured shape as money on account', async () => {
      const s = await measuredShape()

      // debt 1,500, paid 6,500, 5,000 held for the budget: nothing owed, no credit.
      expect(await getPatientBalance(fx.tenantId, s.patientId)).toEqual({
        success: true,
        data: { totalDebt: 1500, totalPaid: 6500, outstanding: 0, credit: 0 },
      })

      expect(await getPatientAccountStatement(fx.tenantId, s.patientId)).toEqual({
        success: true,
        data: {
          appointmentsDebt: 0,
          advancesCredit: 0,
          remainingBudgetProjection: 36000,
          totalBilled: 1500,
          totalPaid: 6500,
          advancesTotal: 0,
          advancesHeld: 5000,
          reservedAdvances: [{ budgetId: s.budgetId, reserved: 5000, consumed: 0, remaining: 5000, open: true }],
        },
      })

      expect((await computeOutstandingByPatient(fx.tenantId)).get(s.patientId)).toEqual({
        totalDebt: 1500,
        totalPaid: 6500,
        outstanding: 0,
      })

      expect((await getBudgetMoneyBuckets(fx.tenantId, s.patientId)).get(s.budgetId)).toEqual({
        billedCents: 0,
        coveredCents: 0,
        heldCents: 500000,
      })
    })

    it('the ambiguous fixture leaves every reader as it was: the payment stays in the pool', async () => {
      const patientId = await fx.newPatient('ambiguous-readers')
      const b1 = await fx.budget(patientId)
      const b2 = await fx.budget(patientId)
      const visit = await fx.appointment(patientId, 28, null)
      await fx.link(await fx.item(b1, 1000), visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.link(await fx.item(b2, 1000), visit, 'SCHEDULED', 'IN_PROGRESS')
      await fx.payment(patientId, 700, { kind: 'APPOINTMENT', appointmentId: visit })
      expect(await getPatientBalance(fx.tenantId, patientId)).toEqual({
        success: true,
        data: { totalDebt: 0, totalPaid: 700, outstanding: 0, credit: 700 },
      })
    })

    it('every reader reaches the rule through the two budget reservation readers: no other production module calls the helpers', () => {
      const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
      const offenders: string[] = []
      let scanned = 0
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const full = join(dir, name)
          if (statSync(full).isDirectory()) walk(full)
          else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
            scanned += 1
            if (name === 'payment.service.ts') continue
            if (/getVisitPaymentReservations\(|mergeVisitPaymentReservations\(/.test(readFileSync(full, 'utf8'))) {
              offenders.push(full.slice(srcRoot.length))
            }
          }
        }
      }
      walk(srcRoot)
      expect(scanned).toBeGreaterThan(50)
      expect(offenders).toEqual([])
      const payment = readFileSync(join(srcRoot, 'services', 'payment.service.ts'), 'utf8')
      expect(payment.match(/mergeVisitPaymentReservations\(/g)?.length).toBe(3) // 2 call sites + declaration
    })
  })
})

describe('mergeVisitPaymentReservations (#757)', () => {
  const r = (amount: number, open: boolean): BudgetReservation => ({ amount, open })

  it('returns the explicit reservations when the visit side is empty, and the visit ones when explicit is empty', () => {
    const explicit = new Map([['b1', r(100, true)]])
    expect([...mergeVisitPaymentReservations(explicit, new Map())]).toEqual([['b1', r(100, true)]])
    expect([...mergeVisitPaymentReservations(new Map(), explicit)]).toEqual([['b1', r(100, true)]])
    expect(mergeVisitPaymentReservations(new Map(), new Map()).size).toBe(0)
  })

  it('keeps disjoint budgets side by side', () => {
    const merged = mergeVisitPaymentReservations(new Map([['b1', r(100, true)]]), new Map([['b2', r(50, false)]]))
    expect(merged).toEqual(new Map([['b1', r(100, true)], ['b2', r(50, false)]]))
  })

  it('sums the same budget in cents (no IEEE residue)', () => {
    const merged = mergeVisitPaymentReservations(new Map([['b1', r(0.1, true)]]), new Map([['b1', r(0.2, true)]]))
    expect(merged.get('b1')).toEqual(r(0.3, true))
  })

  it('takes open from the explicit side when both have the budget', () => {
    expect(
      mergeVisitPaymentReservations(new Map([['b1', r(10, false)]]), new Map([['b1', r(5, true)]])).get('b1')
    ).toEqual(r(15, false))
    expect(
      mergeVisitPaymentReservations(new Map([['b1', r(10, true)]]), new Map([['b1', r(5, false)]])).get('b1')
    ).toEqual(r(15, true))
  })

  it('does not mutate either input', () => {
    const explicit = new Map([['b1', r(10, true)]])
    const visit = new Map([['b1', r(5, true)], ['b2', r(7, true)]])
    mergeVisitPaymentReservations(explicit, visit)
    expect(explicit).toEqual(new Map([['b1', r(10, true)]]))
    expect(visit).toEqual(new Map([['b1', r(5, true)], ['b2', r(7, true)]]))
  })
})
