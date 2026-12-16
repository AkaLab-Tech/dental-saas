import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { prisma } from '@dental/database'
import {
  VISIT_STANDS,
  computeFifoAllocation,
  computeOutstandingByPatient,
  getPatientAccountStatement,
  getPatientBalance,
  listBillableItems,
  visitStands,
} from './payment.service.js'
import { createVisitPaymentFixture, type VisitPaymentFixture } from '../test/visit-payment-fixture.js'

/**
 * Task #688 part 2: the executed-work rule, as one set of numbered guards
 * (R-1 .. R-12). Product-lead decision Q1 of 2026-12-15, "Rule A":
 *
 *   A visit's typed cost bills only while the visit stands (active and not
 *   CANCELLED); work confirmed EXECUTED at a visit bills whatever later
 *   happens to that visit; a standing visit's positive cost supersedes the
 *   work executed at it (#590); live links decide, and a link on a deleted
 *   visit is consulted only when the line has no EXECUTED link on a live
 *   visit.
 *
 * One copy of each guard, referenced by number:
 *   R-1   executed at a costless visit, then deleted: the line bills (#608-1)
 *   R-2   same with a typed cost on the deleted visit: line bills, cost does not
 *   R-3   same line on an intact costless visit bills the same figure (#608-2)
 *   R-4   a SCHEDULED-only link on a deleted visit bills nothing (#608-4)
 *   R-5   a deleted visit with no EXECUTED link moves no figure
 *   R-6   live links decide
 *   R-7   a credit loses exactly the restored amount; FIFO order (#608-5)
 *   R-8   one assertion per visit state (#608-6, #609-1..3)
 *   R-9   visitStands(a) agrees with VISIT_STANDS in SQL (#609-4)
 *   R-10  a line billed through a dead link is billed, not projected
 *   R-11  lives in scripts/census-688-executed-work-rule.sql.test.ts (it needs
 *         that file's psql harness): the census A_noC columns equal
 *         getPatientBalance. It retargets the old C-1.
 *   R-12  a patient with no dead link is unchanged (P-3)
 *
 * Rows are written directly: the stranded states are data shapes the rule has
 * to recognise whatever path produced them. Patients are ids and role labels
 * only. Every price is distinct inside a test so a swap cannot hide.
 */

describe('Rule A: executed work bills whatever later happens to the visit (#688)', () => {
  let fx: VisitPaymentFixture
  let tenantId: string

  beforeAll(async () => {
    fx = await createVisitPaymentFixture('rule-688')
    tenantId = fx.tenantId
  })
  afterAll(async () => {
    await fx.destroy()
  })
  beforeEach(async () => {
    await fx.wipe()
  })

  const deleted = { isActive: false }

  /** A patient with one APPROVED budget and one line per price. */
  async function patientWithLines(
    role: string,
    prices: number[],
    status: 'EXECUTED' | 'PENDING' | 'SCHEDULED' = 'EXECUTED'
  ) {
    const patientId = await fx.newPatient(role)
    const budgetId = await fx.budget(patientId, { status: 'APPROVED' })
    const itemIds: string[] = []
    for (const price of prices) itemIds.push(await fx.item(budgetId, price, status))
    return { patientId, budgetId, itemIds }
  }

  async function readAll(patientId: string) {
    return read(tenantId, patientId)
  }

  const day = (d: number) => fx.thisMonth(d)

  // ------------------------------------------------------------------
  // R-1 (#608-1) - THE DEFECT. A line EXECUTED at a costless visit that is
  // then soft-deleted stops billing in every reader. Rule A: it bills, dated at
  // the deleted visit's startTime.
  // ------------------------------------------------------------------
  it('R-1: a line executed at a costless visit that is then soft-deleted bills its price in all three readers, dated at that visit', async () => {
    const { patientId, itemIds } = await patientWithLines('R1', [1300])
    const visit = await fx.appointment(patientId, 5, null, deleted)
    await fx.link(itemIds[0], visit, 'EXECUTED')

    const got = await readAll(patientId)
    expect(got.billable).toEqual([
      { id: itemIds[0], type: 'budgetItem', cost: 1300, appointmentId: visit, date: day(5).toISOString() },
    ])
    expect(got.balance).toEqual({ totalDebt: 1300, totalPaid: 0, outstanding: 1300, credit: 0 })
    expect(got.outstanding).toEqual({ totalDebt: 1300, totalPaid: 0, outstanding: 1300 })
  })

  // ------------------------------------------------------------------
  // R-2 - the same with a positive typed cost on the deleted visit. The visit
  // does not stand, so its cost bills nothing and supersedes nothing.
  // ------------------------------------------------------------------
  it('R-2: a deleted visit with a typed cost of 450: the line bills 1400, the cost does not, and supersedes nothing', async () => {
    const { patientId, itemIds } = await patientWithLines('R2', [1400])
    const visit = await fx.appointment(patientId, 6, 450, deleted)
    await fx.link(itemIds[0], visit, 'EXECUTED')

    const got = await readAll(patientId)
    expect(got.billable.map((b) => [b.type, b.id, b.cost])).toEqual([['budgetItem', itemIds[0], 1400]])
    expect(got.balance).toEqual({ totalDebt: 1400, totalPaid: 0, outstanding: 1400, credit: 0 })
    expect(got.outstanding).toEqual({ totalDebt: 1400, totalPaid: 0, outstanding: 1400 })
  })

  // ------------------------------------------------------------------
  // R-3 (#608-2) - the discriminator. The same line on an INTACT costless visit
  // bills the same figure: the delete does not change what the work is worth.
  // ------------------------------------------------------------------
  it('R-3: the same 1500 line on an intact costless visit bills the same figure as on a deleted one', async () => {
    const intact = await patientWithLines('R3-intact', [1500])
    const intactVisit = await fx.appointment(intact.patientId, 7, null, { status: 'COMPLETED' })
    await fx.link(intact.itemIds[0], intactVisit, 'EXECUTED')
    const dead = await patientWithLines('R3-dead', [1500])
    const deadVisit = await fx.appointment(dead.patientId, 7, null, { ...deleted, status: 'COMPLETED' })
    await fx.link(dead.itemIds[0], deadVisit, 'EXECUTED')

    const a = await readAll(intact.patientId)
    const b = await readAll(dead.patientId)
    expect(a.balance).toEqual({ totalDebt: 1500, totalPaid: 0, outstanding: 1500, credit: 0 })
    expect(b.balance).toEqual(a.balance)
    expect(b.outstanding).toEqual(a.outstanding)
    expect(b.billable.map((x) => [x.type, x.cost, x.date])).toEqual(a.billable.map((x) => [x.type, x.cost, x.date]))
    expect(a.billable).toHaveLength(1)
  })

  // ------------------------------------------------------------------
  // R-4 (#608-4) - nothing confirmed the work: a SCHEDULED link on a deleted
  // visit bills nothing, whatever the item's own status says.
  // ------------------------------------------------------------------
  it('R-4: a SCHEDULED-only link on a soft-deleted visit bills nothing', async () => {
    const { patientId, itemIds } = await patientWithLines('R4', [1600], 'SCHEDULED')
    const visit = await fx.appointment(patientId, 8, null, deleted)
    await fx.link(itemIds[0], visit, 'SCHEDULED')

    const got = await readAll(patientId)
    expect(got.billable).toEqual([])
    expect(got.balance).toEqual({ totalDebt: 0, totalPaid: 0, outstanding: 0, credit: 0 })
    expect(got.outstanding).toEqual({ totalDebt: 0, totalPaid: 0, outstanding: 0 })
    expect(got.statement.totalBilled).toBe(0)
  })

  // ------------------------------------------------------------------
  // R-5 - a deleted visit with no EXECUTED link moves no figure: neither its
  // own cost nor a SCHEDULED link on it counts, and a patient with money
  // elsewhere keeps exactly the same figures before and after.
  // ------------------------------------------------------------------
  it('R-5: deleted visits with no EXECUTED link (cost only, SCHEDULED only) leave every figure unchanged', async () => {
    const { patientId, itemIds } = await patientWithLines('R5', [1700], 'SCHEDULED')
    await fx.appointment(patientId, 4, 900, { status: 'COMPLETED' })
    await fx.payment(patientId, 300)

    const before = await readAll(patientId)
    expect(before.balance).toEqual({ totalDebt: 900, totalPaid: 300, outstanding: 600, credit: 0 })
    expect(before.billable.map((b) => [b.type, b.cost])).toEqual([['appointment', 900]])

    await fx.appointment(patientId, 9, 650, deleted) // cost only
    const scheduledOnly = await fx.appointment(patientId, 10, null, deleted)
    await fx.link(itemIds[0], scheduledOnly, 'SCHEDULED')

    const after = await readAll(patientId)
    expect(after).toEqual(before)
  })

  // ------------------------------------------------------------------
  // R-6 - LIVE LINKS DECIDE. A dead link is consulted only when the line has
  // no EXECUTED link on a live visit.
  // ------------------------------------------------------------------
  describe('R-6: live links decide', () => {
    it('(a) executed at a live COSTED visit and at a deleted one: bills once, through the cost, and the line adds nothing', async () => {
      const { patientId, itemIds } = await patientWithLines('R6a', [1800])
      const dead = await fx.appointment(patientId, 3, null, deleted)
      const live = await fx.appointment(patientId, 8, 500, { status: 'COMPLETED' })
      await fx.link(itemIds[0], dead, 'EXECUTED')
      await fx.link(itemIds[0], live, 'EXECUTED')

      const got = await readAll(patientId)
      expect(got.billable.map((b) => [b.type, b.id, b.cost])).toEqual([['appointment', live, 500]])
      expect(got.balance).toEqual({ totalDebt: 500, totalPaid: 0, outstanding: 500, credit: 0 })
      expect(got.outstanding).toEqual({ totalDebt: 500, totalPaid: 0, outstanding: 500 })
    })

    it('(b) executed at a live COSTLESS visit and at an EARLIER deleted one: bills once, at the live link date', async () => {
      const { patientId, itemIds } = await patientWithLines('R6b', [1900])
      const dead = await fx.appointment(patientId, 3, null, deleted)
      const live = await fx.appointment(patientId, 8, null, { status: 'COMPLETED' })
      await fx.link(itemIds[0], dead, 'EXECUTED')
      await fx.link(itemIds[0], live, 'EXECUTED')

      const got = await readAll(patientId)
      expect(got.billable).toEqual([
        { id: itemIds[0], type: 'budgetItem', cost: 1900, appointmentId: live, date: day(8).toISOString() },
      ])
      expect(got.balance).toEqual({ totalDebt: 1900, totalPaid: 0, outstanding: 1900, credit: 0 })
      expect(got.outstanding).toEqual({ totalDebt: 1900, totalPaid: 0, outstanding: 1900 })
    })

    it('(c) two dead links and no live one: bills once, at the earliest dead visit', async () => {
      const { patientId, itemIds } = await patientWithLines('R6c', [2000])
      const later = await fx.appointment(patientId, 12, null, deleted)
      const earlier = await fx.appointment(patientId, 2, null, deleted)
      await fx.link(itemIds[0], later, 'EXECUTED')
      await fx.link(itemIds[0], earlier, 'EXECUTED')

      const got = await readAll(patientId)
      expect(got.billable).toEqual([
        { id: itemIds[0], type: 'budgetItem', cost: 2000, appointmentId: earlier, date: day(2).toISOString() },
      ])
      expect(got.balance.totalDebt).toBe(2000)
      expect(got.outstanding.totalDebt).toBe(2000)
    })
  })

  // ------------------------------------------------------------------
  // R-7 (#608-5) - the money consequence. A patient holding credit loses
  // exactly the restored amount, and the returning line goes AHEAD of a later
  // charge in FIFO because it is dated at its own (earlier) visit.
  // ------------------------------------------------------------------
  describe('R-7: the restored charge consumes credit by exactly its amount and keeps its place in FIFO', () => {
    it('a 2500 credit with a 900 line becoming billable ends at a 1600 credit', async () => {
      const { patientId, itemIds } = await patientWithLines('R7a', [900])
      await fx.payment(patientId, 2500)
      expect((await getBalance(patientId)).credit).toBe(2500) // vacuity: the credit is really there first

      const visit = await fx.appointment(patientId, 5, null, deleted)
      await fx.link(itemIds[0], visit, 'EXECUTED')

      expect(await getBalance(patientId)).toEqual({ totalDebt: 900, totalPaid: 2500, outstanding: 0, credit: 1600 })
      expect((await computeOutstandingByPatient(tenantId)).get(patientId)).toEqual({
        totalDebt: 900,
        totalPaid: 2500,
        outstanding: 0,
      })
    })

    it('FIFO: the returning 900 line (day 3) is paid ahead of a later 1000 visit (day 10)', async () => {
      const { patientId, itemIds } = await patientWithLines('R7b', [900])
      const dead = await fx.appointment(patientId, 3, null, deleted)
      await fx.link(itemIds[0], dead, 'EXECUTED')
      const later = await fx.appointment(patientId, 10, 1000, { status: 'COMPLETED' })
      await fx.payment(patientId, 1000)

      const billable = await listBillableItems(tenantId, patientId)
      expect(computeFifoAllocation(billable, 1000)).toEqual([
        { id: itemIds[0], type: 'budgetItem', appointmentId: dead, cost: 900, paidAmount: 900, outstanding: 0, isPaid: true },
        { id: later, type: 'appointment', cost: 1000, paidAmount: 100, outstanding: 900, isPaid: false },
      ])
      expect(await getBalance(patientId)).toEqual({ totalDebt: 1900, totalPaid: 1000, outstanding: 900, credit: 0 })
    })
  })

  // ------------------------------------------------------------------
  // R-8 (#608-6, #609-1..3) - one assertion per visit state. isActive and
  // status are varied separately.
  // ------------------------------------------------------------------
  describe('R-8: one assertion per visit state', () => {
    async function executedAt(role: string, price: number, cost: number | null, overrides: Record<string, unknown>) {
      const { patientId, itemIds } = await patientWithLines(role, [price])
      const visit = await fx.appointment(patientId, 6, cost, overrides)
      await fx.link(itemIds[0], visit, 'EXECUTED')
      return { patientId, item: itemIds[0], visit }
    }

    it('CANCELLED but active, cost 0: the item bills 2100 (unchanged from the #588 rule)', async () => {
      const f = await executedAt('R8-cancelled', 2100, 0, { status: 'CANCELLED' })
      const got = await readAll(f.patientId)
      expect(got.billable.map((b) => [b.type, b.id, b.cost])).toEqual([['budgetItem', f.item, 2100]])
      expect(got.balance.totalDebt).toBe(2100)
    })

    it('CANCELLED but active, cost 800: the cost bills nothing and supersedes nothing, the item bills 2150 (unchanged)', async () => {
      const f = await executedAt('R8-cancelled-cost', 2150, 800, { status: 'CANCELLED' })
      const got = await readAll(f.patientId)
      expect(got.billable.map((b) => [b.type, b.id, b.cost])).toEqual([['budgetItem', f.item, 2150]])
      expect(got.balance.totalDebt).toBe(2150)
      expect(got.outstanding.totalDebt).toBe(2150)
    })

    it('soft-deleted, cost 0: the item bills 2200 (CHANGED by #688: it billed 0 before)', async () => {
      const f = await executedAt('R8-deleted', 2200, 0, { isActive: false })
      const got = await readAll(f.patientId)
      expect(got.billable.map((b) => [b.type, b.id, b.cost])).toEqual([['budgetItem', f.item, 2200]])
      expect(got.balance.totalDebt).toBe(2200)
      expect(got.outstanding.totalDebt).toBe(2200)
    })

    it('COMPLETED, cost 0: the item bills 2300 (unchanged)', async () => {
      const f = await executedAt('R8-completed', 2300, 0, { status: 'COMPLETED' })
      const got = await readAll(f.patientId)
      expect(got.billable.map((b) => [b.type, b.id, b.cost])).toEqual([['budgetItem', f.item, 2300]])
      expect(got.balance.totalDebt).toBe(2300)
    })

    it('COMPLETED, cost 650: the cost bills and supersedes the 2350 item (unchanged)', async () => {
      const f = await executedAt('R8-completed-cost', 2350, 650, { status: 'COMPLETED' })
      const got = await readAll(f.patientId)
      expect(got.billable.map((b) => [b.type, b.id, b.cost])).toEqual([['appointment', f.visit, 650]])
      expect(got.balance.totalDebt).toBe(650)
      expect(got.outstanding.totalDebt).toBe(650)
    })

    it('RESCHEDULED, cost 600: the cost bills and supersedes the item (unchanged)', async () => {
      const f = await executedAt('R8-rescheduled', 2400, 600, { status: 'RESCHEDULED' })
      const got = await readAll(f.patientId)
      expect(got.billable.map((b) => [b.type, b.id, b.cost])).toEqual([['appointment', f.visit, 600]])
      expect(got.balance.totalDebt).toBe(600)
      expect(got.outstanding.totalDebt).toBe(600)
    })

    // isActive x status, each axis varied on its own, a typed cost of 700 on
    // every row so that the cost and the item can be told apart.
    it.each([
      { isActive: true, status: 'SCHEDULED', billsCost: true },
      { isActive: true, status: 'CANCELLED', billsCost: false },
      { isActive: false, status: 'SCHEDULED', billsCost: false },
      { isActive: false, status: 'CANCELLED', billsCost: false },
    ] as const)(
      'isActive=$isActive status=$status with cost 700 and a 2500 line: billsCost=$billsCost',
      async ({ isActive, status, billsCost }) => {
        const f = await executedAt(`R8-grid-${isActive}-${status}`, 2500, 700, { isActive, status })
        const got = await readAll(f.patientId)
        const expected = billsCost ? 700 : 2500
        expect(got.billable.map((b) => b.cost)).toEqual([expected])
        expect(got.balance.totalDebt).toBe(expected)
        expect(got.outstanding.totalDebt).toBe(expected)
      }
    )
  })

  // ------------------------------------------------------------------
  // R-9 (#609-4) - the JS predicate and the SQL where are one definition.
  // ------------------------------------------------------------------
  describe('R-9: visitStands(a) agrees with VISIT_STANDS in SQL', () => {
    it.each([
      { isActive: true, status: 'CANCELLED', cost: 100, stands: false },
      { isActive: false, status: 'CANCELLED', cost: 100, stands: false },
      { isActive: true, status: 'COMPLETED', cost: 100, stands: true },
      { isActive: false, status: 'COMPLETED', cost: 100, stands: false },
      { isActive: true, status: 'SCHEDULED', cost: null, stands: true },
    ] as const)(
      'isActive=$isActive status=$status cost=$cost -> stands=$stands',
      async ({ isActive, status, cost, stands }) => {
        const patientId = await fx.newPatient('R9')
        const id = await fx.appointment(patientId, 11, cost, { isActive, status })

        const inSql = (await prisma.appointment.count({ where: { id, ...VISIT_STANDS } })) === 1
        expect(visitStands({ isActive, status })).toBe(stands)
        expect(inSql).toBe(stands)
        expect(inSql).toBe(visitStands({ isActive, status }))
      }
    )
  })

  // ------------------------------------------------------------------
  // R-10 - a line billed through a dead link is billed and not projected, so
  // it is never on both sides. The line is PENDING (left EXECUTED, kept its
  // link) because an item with status EXECUTED is never projected anyway.
  // ------------------------------------------------------------------
  it('R-10: a PENDING line with an EXECUTED link on a deleted visit is in totalBilled (1400) and not in remainingBudgetProjection (2100)', async () => {
    const { patientId, itemIds } = await patientWithLines('R10', [1400, 2100], 'PENDING')
    const visit = await fx.appointment(patientId, 5, null, deleted)
    await fx.link(itemIds[0], visit, 'EXECUTED')

    const { statement } = await readAll(patientId)
    expect(statement.totalBilled).toBe(1400)
    expect(statement.appointmentsDebt).toBe(1400)
    expect(statement.remainingBudgetProjection).toBe(2100)
    expect(statement.totalBilled + statement.remainingBudgetProjection).toBe(3500)
  })

  // ------------------------------------------------------------------
  // R-12 (P-3) - a patient with no dead link is untouched by the rule. The
  // literals are what the code produced before #688, so this holds on both
  // sides of the change. Every live shape is present: a costed standing visit
  // superseding its item, a cancelled-but-active visit that does not, a
  // costless executed line, a pending line, a payment and a labwork.
  // ------------------------------------------------------------------
  it('R-12: a patient with no dead link has identical balance, statement and outstanding', async () => {
    const { patientId, itemIds } = await patientWithLines('R12', [3100, 3200, 3300, 3400], 'EXECUTED')
    const [superseded, onCancelled, costless, pending] = itemIds
    await prisma.budgetItem.update({ where: { id: pending }, data: { status: 'PENDING' } })

    const costed = await fx.appointment(patientId, 2, 500, { status: 'COMPLETED' })
    await fx.link(superseded, costed, 'EXECUTED')
    const cancelled = await fx.appointment(patientId, 4, 0, { status: 'CANCELLED' })
    await fx.link(onCancelled, cancelled, 'EXECUTED')
    const free = await fx.appointment(patientId, 6, null, { status: 'COMPLETED' })
    await fx.link(costless, free, 'EXECUTED')
    await fx.payment(patientId, 4000)
    await prisma.labwork.create({
      data: { tenantId, patientId, lab: 'Lab R12', date: day(3), price: 250 },
    })

    // Billed: visit 500 (day 2), labwork 250 (day 3), cancelled-visit line 3200
    // (day 4), costless line 3300 (day 6). Not billed: the superseded 3100 and
    // the pending 3400 (projected).
    const got = await readAll(patientId)
    expect(got.billable.map((b) => [b.type, b.cost])).toEqual([
      ['appointment', 500],
      ['labwork', 250],
      ['budgetItem', 3200],
      ['budgetItem', 3300],
    ])
    expect(got.balance).toEqual({ totalDebt: 7250, totalPaid: 4000, outstanding: 3250, credit: 0 })
    expect(got.outstanding).toEqual({ totalDebt: 7250, totalPaid: 4000, outstanding: 3250 })
    expect(got.statement).toMatchObject({
      totalBilled: 7250,
      appointmentsDebt: 3250,
      totalPaid: 4000,
      advancesCredit: 0,
      // The superseded 3100 is billed by nobody (the visit's 500 is its charge)
      // and the item is still EXECUTED, so only the pending 3400 is projected.
      remainingBudgetProjection: 3400,
    })
  })
})

async function getBalance(patientId: string) {
  // The tenant id comes from the per-run fixture; read it off the patient.
  const patient = await prisma.patient.findUniqueOrThrow({ where: { id: patientId }, select: { tenantId: true } })
  const result = await getPatientBalance(patient.tenantId, patientId)
  if (!result.success) throw new Error(`getPatientBalance failed: ${result.code}`)
  return result.data
}

/** All three readers (plus the statement) for one patient, as plain literals. */
async function read(tenantId: string, patientId: string) {
  const billable = (await listBillableItems(tenantId, patientId)).map((b) => ({
    id: b.id,
    type: b.type as string,
    cost: b.cost,
    appointmentId: b.appointmentId,
    date: b.date.toISOString(),
  }))
  const balance = await getBalance(patientId)
  const byPatient = await computeOutstandingByPatient(tenantId)
  const statementResult = await getPatientAccountStatement(tenantId, patientId)
  if (!statementResult.success) throw new Error(`getPatientAccountStatement failed: ${statementResult.code}`)
  return {
    billable,
    balance,
    outstanding: byPatient.get(patientId) ?? { totalDebt: 0, totalPaid: 0, outstanding: 0 },
    statement: statementResult.data,
  }
}
