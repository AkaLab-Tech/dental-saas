import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { prisma } from '@dental/database'
import {
  computeOutstandingByPatient,
  getPatientAccountStatement,
  getPatientBalance,
  listBillableItems,
  type PatientAccountStatement,
} from './payment.service.js'
import { createBudget, recalculateBudgetAggregates } from './budget.service.js'
import {
  deleteAppointment,
  getAppointmentById,
  restoreAppointment,
  updateAppointment,
  type UpdateAppointmentInput,
} from './appointment.service.js'
import { confirmExecutedBudgetItems, setAppointmentBudgetItems } from './budget-appointment.service.js'

/**
 * Task #679: `remainingBudgetProjection` must be the exact complement of what
 * getBillableItems charges, so no budget item is ever billed and projected at
 * the same time.
 *
 * The signal is the EXECUTED link on a live, non-superseded appointment, never
 * BudgetItem.status: an item can leave EXECUTED while its link stays, and the
 * link is what bills. Every guard below names, per perturbation site (item
 * status / link presence / appointment isActive / appointment cost /
 * appointment status), which half of the statement moves.
 *
 * The item reaches "EXECUTED with a live EXECUTED link" through
 * setAppointmentBudgetItems -> confirmExecutedBudgetItems, the real services.
 * The last step, "PENDING while the EXECUTED link stands", is written directly
 * with prisma: until #688 part 3 updateBudgetItem({ status: 'PENDING' })
 * produced it, and now that call deletes the links, so the state is legacy-only
 * (it is what production rows hold) and these guards still measure how it bills
 * and projects. Other direct prisma writes are scaffolding (tenant, patient,
 * doctor, appointment) and the appointment-level perturbations, which never
 * touch an item's status or its links.
 *
 * Prices are DISTINCT per item inside a patient: coinciding amounts would hide
 * a swap, and each projection total below is read back as the exact sum of the
 * prices that must survive the filter.
 */

const DAY = 24 * 60 * 60 * 1000
const BASE = new Date('2026-04-06T15:00:00.000Z').getTime()
const at = (days: number) => new Date(BASE + days * DAY)

describe('remainingBudgetProjection excludes exactly what the EXECUTED link bills (#679)', () => {
  let tenantId: string
  let doctorId: string
  const suffix = Date.now()
  let seq = 0

  beforeAll(async () => {
    let freePlan = await prisma.plan.findUnique({ where: { name: 'free' } })
    if (!freePlan) {
      freePlan = await prisma.plan.create({
        data: {
          name: 'free',
          displayName: 'Free',
          price: 0,
          maxAdmins: 1,
          maxDoctors: 3,
          maxPatients: 50,
        },
      })
    }
    const tenant = await prisma.tenant.create({
      data: { name: 'Exec Link Projection', slug: `exec-link-projection-${suffix}` },
    })
    tenantId = tenant.id
    await prisma.subscription.create({
      data: {
        tenantId,
        planId: freePlan.id,
        status: 'ACTIVE',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * DAY),
      },
    })
    doctorId = (
      await prisma.doctor.create({
        data: {
          tenantId,
          firstName: 'Projection',
          lastName: 'Doctor',
          email: `projection-doc-${suffix}@test.com`,
        },
      })
    ).id
  })

  afterAll(async () => {
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
    await prisma.labwork.deleteMany({ where: { tenantId } })
    await prisma.appointment.deleteMany({ where: { tenantId } })
    await prisma.budget.deleteMany({ where: { tenantId } })
    await prisma.patient.deleteMany({ where: { tenantId } })
    await prisma.doctor.deleteMany({ where: { tenantId } })
    await prisma.subscription.deleteMany({ where: { tenantId } })
    await prisma.tenant.delete({ where: { id: tenantId } })
  })

  async function newPatient(label: string): Promise<string> {
    seq += 1
    return (
      await prisma.patient.create({ data: { tenantId, firstName: label, lastName: `P${seq}` } })
    ).id
  }

  async function seedAppointment(patientId: string, cost: number | null): Promise<string> {
    const startTime = at(0)
    return (
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime,
          endTime: new Date(startTime.getTime() + 30 * 60_000),
          duration: 30,
          cost,
        },
      })
    ).id
  }

  async function statement(patientId: string): Promise<PatientAccountStatement> {
    const result = await getPatientAccountStatement(tenantId, patientId)
    if (!result.success) throw new Error(`getPatientAccountStatement failed: ${result.code}`)
    return result.data
  }

  async function balance(patientId: string) {
    const result = await getPatientBalance(tenantId, patientId)
    if (!result.success) throw new Error(`getPatientBalance failed: ${result.code}`)
    return result.data
  }

  async function executedLinkCount(itemId: string): Promise<number> {
    return prisma.budgetItemAppointment.count({ where: { budgetItemId: itemId, role: 'EXECUTED' } })
  }

  /**
   * The legacy "left EXECUTED but kept its link" state: the status moves to PENDING
   * and the budget aggregates follow (as the old service did), the EXECUTED
   * links stay.
   */
  async function legacyBackToPending(budgetId: string, itemId: string): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await tx.budgetItem.update({ where: { id: itemId }, data: { status: 'PENDING' } })
      await recalculateBudgetAggregates(tx, budgetId)
    })
  }

  /**
   * Builds the state at the heart of #679 for ONE item: PENDING status, a live
   * `role: 'EXECUTED'` link, reached only through the real services. A second
   * item on the same budget is never associated to anything, so every
   * projection total below is a sum of two distinct prices and a filter that
   * swallowed everything could not pass.
   */
  async function buildExecutedThenPendingCase(opts: {
    label: string
    linkedPrice: number
    unlinkedPrice: number
    appointmentCost: number | null
  }): Promise<{
    patientId: string
    budgetId: string
    linkedItemId: string
    unlinkedItemId: string
    appointmentId: string
  }> {
    const patientId = await newPatient(opts.label)
    const appointmentId = await seedAppointment(patientId, opts.appointmentCost)

    const created = await createBudget(tenantId, patientId, {
      items: [
        { description: `linked ${opts.linkedPrice}`, quantity: 1, unitPrice: opts.linkedPrice },
        { description: `unlinked ${opts.unlinkedPrice}`, quantity: 1, unitPrice: opts.unlinkedPrice },
      ],
    })
    if (!created.success) throw new Error(`fixture: createBudget failed: ${created.code}`)
    const budgetId = created.data.id

    const items = await prisma.budgetItem.findMany({
      where: { budgetId },
      orderBy: { order: 'asc' },
      select: { id: true, totalPrice: true },
    })
    expect(items.map((i) => i.totalPrice.toNumber())).toEqual([
      opts.linkedPrice,
      opts.unlinkedPrice,
    ])
    const linkedItemId = items[0].id
    const unlinkedItemId = items[1].id

    // PENDING -> SCHEDULED, with a role=SCHEDULED link.
    const associated = await setAppointmentBudgetItems(tenantId, appointmentId, [linkedItemId], null)
    if (!associated.success) {
      throw new Error(`fixture: setAppointmentBudgetItems failed: ${associated.code}`)
    }
    // SCHEDULED -> EXECUTED, with a role=EXECUTED link.
    const confirmed = await confirmExecutedBudgetItems(tenantId, appointmentId, [linkedItemId], null)
    if (!confirmed.success) {
      throw new Error(`fixture: confirmExecutedBudgetItems failed: ${confirmed.code}`)
    }
    // EXECUTED -> PENDING with the EXECUTED link kept. Since #688 part 3 the
    // service no longer produces this: sending an executed line back to Pendiente
    // deletes its EXECUTED links. The state survives only as legacy rows, so it is
    // written directly, which is what these guards measure (billing and projection
    // of a line whose status is PENDING while its EXECUTED link stands).
    await legacyBackToPending(budgetId, linkedItemId)

    // The fixture state, asserted per perturbation site before any guard reads
    // a figure off it.
    const linked = await prisma.budgetItem.findUniqueOrThrow({
      where: { id: linkedItemId },
      select: { status: true },
    })
    expect(linked.status).toBe('PENDING')
    expect(await executedLinkCount(linkedItemId)).toBe(1)

    const unlinked = await prisma.budgetItem.findUniqueOrThrow({
      where: { id: unlinkedItemId },
      select: { status: true },
    })
    expect(unlinked.status).toBe('PENDING')
    expect(
      await prisma.budgetItemAppointment.count({ where: { budgetItemId: unlinkedItemId } })
    ).toBe(0)

    // Vacuity check: the projection's own budget filter excludes DRAFT and
    // CANCELLED budgets, so a budget that drifted into either would make every
    // guard below pass on an empty aggregate.
    const budget = await prisma.budget.findUniqueOrThrow({
      where: { id: budgetId },
      select: { status: true, isActive: true },
    })
    expect(budget.status).toBe('APPROVED')
    expect(budget.isActive).toBe(true)

    return { patientId, budgetId, linkedItemId, unlinkedItemId, appointmentId }
  }

  // ------------------------------------------------------------------
  // G1 - THE DEFECT. Item A: PENDING, live EXECUTED link, appointment
  // active / non-CANCELLED / no cost. A is billed, so A must NOT be
  // projected. Before the fix the projection read A's status and counted it.
  // ------------------------------------------------------------------
  describe('G1: an item that left EXECUTED but kept its link is billed, so it is not projected', () => {
    let fixture: Awaited<ReturnType<typeof buildExecutedThenPendingCase>>

    beforeAll(async () => {
      fixture = await buildExecutedThenPendingCase({
        label: 'G1',
        linkedPrice: 1100,
        unlinkedPrice: 2200,
        appointmentCost: null,
      })
    })

    it('billing half: the live EXECUTED link bills item A at 1100 although its status is PENDING', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.linkedItemId,
        type: 'budgetItem',
        cost: 1100,
        appointmentId: fixture.appointmentId,
      })
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 1100,
        totalPaid: 0,
        outstanding: 1100,
        credit: 0,
      })
    })

    it("projection half: the projection is exactly the unlinked 2200 and excludes A's 1100", async () => {
      expect((await statement(fixture.patientId)).remainingBudgetProjection).toBe(2200)
    })

    it('the statement bills A once: totalBilled 1100 against a projection of 2200, never 3300 on either side', async () => {
      const data = await statement(fixture.patientId)
      expect(data.totalBilled).toBe(1100)
      expect(data.appointmentsDebt).toBe(1100)
      expect(data.totalBilled + data.remainingBudgetProjection).toBe(3300)
    })
  })

  // ------------------------------------------------------------------
  // G2 - THE isActive CLAUSE, REWRITTEN BY #688 Rule A (product-lead decision
  // Q1 of 2026-12-15). Same state as G1, then the appointment is soft-deleted.
  // Before #688 nobody billed A and A came BACK into the projection. Rule A:
  // work confirmed EXECUTED at a visit bills whatever later happens to that
  // visit, so A still bills, dated at the deleted visit, and stays OUT of the
  // projection. The invariant this guard keeps is the one #679 exists for: the
  // item is on exactly one side. Dropping the dead-link branch of
  // ITEM_BILLS_BY_EXECUTED_WORK from the projection complement would put A on
  // both sides (3700 + 1300); dropping it from the billing side would remove A
  // from both (production: 7 items, 86,500.00, measured 2026-11-12).
  // ------------------------------------------------------------------
  describe('G2: a soft-deleted appointment keeps billing the executed item, so the item stays out of the projection (#688 Rule A)', () => {
    let fixture: Awaited<ReturnType<typeof buildExecutedThenPendingCase>>

    beforeAll(async () => {
      fixture = await buildExecutedThenPendingCase({
        label: 'G2',
        linkedPrice: 1300,
        unlinkedPrice: 2400,
        appointmentCost: null,
      })
      await prisma.appointment.update({
        where: { id: fixture.appointmentId },
        data: { isActive: false },
      })
      // Only the appointment moved: the item is still PENDING with its link.
      expect(await executedLinkCount(fixture.linkedItemId)).toBe(1)
      expect(
        (
          await prisma.budgetItem.findUniqueOrThrow({
            where: { id: fixture.linkedItemId },
            select: { status: true },
          })
        ).status
      ).toBe('PENDING')
    })

    it('billing half: the item still bills 1300, dated at the deleted visit (#688 Rule A)', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.linkedItemId,
        type: 'budgetItem',
        cost: 1300,
        appointmentId: fixture.appointmentId,
        date: at(0),
      })
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 1300,
        totalPaid: 0,
        outstanding: 1300,
        credit: 0,
      })
    })

    it('projection half: the item is NOT projected, exactly the unlinked 2400 remains (#688 Rule A)', async () => {
      const data = await statement(fixture.patientId)
      expect(data.remainingBudgetProjection).toBe(2400)
      expect(data.totalBilled).toBe(1300)
    })
  })

  // ------------------------------------------------------------------
  // G2-R / G2-R-COST - THE INVERSE OF G2 (#685; fixture updated for #688
  // Rule A: the deleted-visit state bills the item). Start from G2's state (item
  // PENDING, live EXECUTED link, appointment soft-deleted), then restore the
  // appointment through the real restoreAppointment (writes isActive true,
  // status SCHEDULED). The two cases differ on ONE axis: the typed
  // appointment cost. Everything else, including the order of operations, is
  // identical.
  // ------------------------------------------------------------------
  async function buildSoftDeletedThenRestored(opts: {
    label: string
    linkedPrice: number
    unlinkedPrice: number
    appointmentCost: number | null
  }) {
    const fixture = await buildExecutedThenPendingCase(opts)
    // G2's state: only the appointment moves, the item keeps status and link.
    // Every fixture seeds at(0) for the one shared doctor, and restoring runs
    // checkTimeConflict against the other cases' active visits, so this
    // appointment gets a slot of its own first (a slot is not an axis here).
    seq += 1
    const slot = at(100 + seq)
    await prisma.appointment.update({
      where: { id: fixture.appointmentId },
      data: { isActive: false, startTime: slot, endTime: new Date(slot.getTime() + 30 * 60_000) },
    })
    // #688 Rule A (product-lead decision Q1 of 2026-12-15): while the visit is
    // soft-deleted the executed item still bills, through the dead link, so
    // the restore below is a move between two billing sources, not out of
    // nothing.
    const whileDeleted = await listBillableItems(tenantId, fixture.patientId)
    expect(whileDeleted).toHaveLength(1)
    expect(whileDeleted[0]).toMatchObject({
      id: fixture.linkedItemId,
      type: 'budgetItem',
      cost: opts.linkedPrice,
      date: slot,
    })

    const restored = await restoreAppointment(tenantId, fixture.appointmentId, null)
    if (restored.error) throw new Error(`fixture: restoreAppointment failed: ${restored.error.code}`)

    const appointment = await prisma.appointment.findUniqueOrThrow({
      where: { id: fixture.appointmentId },
      select: { isActive: true, status: true, cost: true },
    })
    expect(appointment.isActive).toBe(true)
    expect(appointment.status).toBe('SCHEDULED')
    expect(appointment.cost?.toNumber() ?? null).toBe(opts.appointmentCost)
    // The item itself was not touched by the restore.
    expect(await executedLinkCount(fixture.linkedItemId)).toBe(1)
    expect(
      (
        await prisma.budgetItem.findUniqueOrThrow({
          where: { id: fixture.linkedItemId },
          select: { status: true },
        })
      ).status
    ).toBe('PENDING')
    return fixture
  }

  describe('G2-R: restoring the soft-deleted appointment moves the item from the projection into totalBilled', () => {
    let fixture: Awaited<ReturnType<typeof buildExecutedThenPendingCase>>

    beforeAll(async () => {
      fixture = await buildSoftDeletedThenRestored({
        label: 'G2-R',
        linkedPrice: 1700,
        unlinkedPrice: 2300,
        appointmentCost: null,
      })
    })

    it('billing half: the item bills 1700 again through its EXECUTED link', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.linkedItemId,
        type: 'budgetItem',
        cost: 1700,
        appointmentId: fixture.appointmentId,
      })
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 1700,
        totalPaid: 0,
        outstanding: 1700,
        credit: 0,
      })
    })

    it('projection half: the item leaves the projection, which is exactly the unlinked 2300', async () => {
      expect((await statement(fixture.patientId)).remainingBudgetProjection).toBe(2300)
    })

    it('the statement moves 1700 into totalBilled and never counts it on both sides', async () => {
      const data = await statement(fixture.patientId)
      expect(data.totalBilled).toBe(1700)
      expect(data.totalBilled + data.remainingBudgetProjection).toBe(4000)
    })
  })

  describe('G2-R-COST: restoring with a typed appointment cost bills the visit, not the item (#590)', () => {
    let fixture: Awaited<ReturnType<typeof buildExecutedThenPendingCase>>

    beforeAll(async () => {
      fixture = await buildSoftDeletedThenRestored({
        label: 'G2-R-COST',
        linkedPrice: 1700,
        unlinkedPrice: 2300,
        appointmentCost: 1500,
      })
    })

    it("billing half: the visit's own 1500 bills, as an appointment", async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.appointmentId,
        type: 'appointment',
        cost: 1500,
      })
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 1500,
        totalPaid: 0,
        outstanding: 1500,
        credit: 0,
      })
    })

    it('billing half: the item does not bill, superseded by the typed cost', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable.map((i) => i.id)).not.toContain(fixture.linkedItemId)
      expect(billable.filter((i) => i.type === 'budgetItem')).toEqual([])
    })

    it('projection half: the item stays projected — 1700 + 2300 = 4000 — while totalBilled is 1500', async () => {
      const data = await statement(fixture.patientId)
      expect(data.remainingBudgetProjection).toBe(4000)
      expect(data.totalBilled).toBe(1500)
    })
  })

  // ------------------------------------------------------------------
  // G3 - THE #590 CLAUSE (NOT_SUPERSEDED_BY_APPOINTMENT_COST). Item C holds a
  // live EXECUTED link on an active, non-CANCELLED appointment with cost > 0.
  // The visit's own cost is the charge, so C is NOT billed as an item and must
  // stay projected. Dropping the clause un-projects C while nobody bills it.
  // ------------------------------------------------------------------
  describe('G3: the visit cost supersedes the item, so the item is not billed and stays projected', () => {
    let fixture: Awaited<ReturnType<typeof buildExecutedThenPendingCase>>

    beforeAll(async () => {
      fixture = await buildExecutedThenPendingCase({
        label: 'G3',
        linkedPrice: 3300,
        unlinkedPrice: 2600,
        appointmentCost: 700,
      })
      const appointment = await prisma.appointment.findUniqueOrThrow({
        where: { id: fixture.appointmentId },
        select: { isActive: true, status: true, cost: true },
      })
      expect(appointment.isActive).toBe(true)
      expect(appointment.status).toBe('SCHEDULED')
      expect(appointment.cost?.toNumber()).toBe(700)
    })

    it("billing half: the appointment's own 700 is the only charge; item C is not billed", async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.appointmentId,
        type: 'appointment',
        cost: 700,
      })
      expect(billable.map((i) => i.id)).not.toContain(fixture.linkedItemId)
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 700,
        totalPaid: 0,
        outstanding: 700,
        credit: 0,
      })
    })

    it('projection half: C stays projected — 3300 + 2600 = 5900', async () => {
      const data = await statement(fixture.patientId)
      expect(data.remainingBudgetProjection).toBe(5900)
      expect(data.totalBilled).toBe(700)
    })
  })

  // ------------------------------------------------------------------
  // G4 - CANCELLED-BUT-ACTIVE MUST STILL BE EXCLUDED. Item D's link sits on an
  // appointment with isActive true, status CANCELLED and cost > 0. CANCELLED is
  // a member of NOT_SUPERSEDED_BY_APPOINTMENT_COST, so the cost supersedes
  // nothing and D IS billed - hence D must be excluded from the projection.
  // Adding `appointment: { status: { not: 'CANCELLED' } }` here would bill and
  // project D at once: the double count this task removes.
  // ------------------------------------------------------------------
  describe('G4: a link on a cancelled-but-active costed visit still bills, so the item is excluded', () => {
    let fixture: Awaited<ReturnType<typeof buildExecutedThenPendingCase>>

    beforeAll(async () => {
      fixture = await buildExecutedThenPendingCase({
        label: 'G4',
        linkedPrice: 4400,
        unlinkedPrice: 2800,
        appointmentCost: 900,
      })
      await prisma.appointment.update({
        where: { id: fixture.appointmentId },
        data: { status: 'CANCELLED' },
      })
      const appointment = await prisma.appointment.findUniqueOrThrow({
        where: { id: fixture.appointmentId },
        select: { isActive: true, status: true, cost: true },
      })
      expect(appointment.isActive).toBe(true)
      expect(appointment.status).toBe('CANCELLED')
      expect(appointment.cost?.toNumber()).toBe(900)
    })

    it('billing half: the cancelled visit bills nothing of its own, and item D bills 4400', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.linkedItemId,
        type: 'budgetItem',
        cost: 4400,
        appointmentId: fixture.appointmentId,
      })
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 4400,
        totalPaid: 0,
        outstanding: 4400,
        credit: 0,
      })
    })

    it('projection half: D is excluded — the projection is exactly the unlinked 2800', async () => {
      const data = await statement(fixture.patientId)
      expect(data.remainingBudgetProjection).toBe(2800)
      expect(data.totalBilled).toBe(4400)
    })
  })

  // ------------------------------------------------------------------
  // G5 - VACUITY. An item with no link at all is not billed and must be
  // projected: the filter above must not swallow ordinary planned work.
  // ------------------------------------------------------------------
  describe('G5: an item with no link at all is projected', () => {
    let patientId: string
    let itemId: string

    beforeAll(async () => {
      patientId = await newPatient('G5')
      const created = await createBudget(tenantId, patientId, {
        items: [{ description: 'planned 2900', quantity: 1, unitPrice: 2900 }],
      })
      if (!created.success) throw new Error(`fixture: createBudget failed: ${created.code}`)
      const item = await prisma.budgetItem.findFirstOrThrow({
        where: { budgetId: created.data.id },
        select: { id: true, status: true, totalPrice: true },
      })
      itemId = item.id
      expect(item.status).toBe('PENDING')
      expect(item.totalPrice.toNumber()).toBe(2900)
      expect(await prisma.budgetItemAppointment.count({ where: { budgetItemId: itemId } })).toBe(0)
      expect(
        (
          await prisma.budget.findUniqueOrThrow({
            where: { id: created.data.id },
            select: { status: true },
          })
        ).status
      ).toBe('APPROVED')
    })

    it('billing half: an unlinked item is not billed', async () => {
      expect(await listBillableItems(tenantId, patientId)).toEqual([])
      expect((await balance(patientId)).totalDebt).toBe(0)
    })

    it('projection half: the unlinked item is projected at 2900', async () => {
      const data = await statement(patientId)
      expect(data.remainingBudgetProjection).toBe(2900)
      expect(data.totalBilled).toBe(0)
    })
  })

  // ==================================================================
  // #685 PART 2. The four guards below are the part-2 plan's G3, G4, G5
  // and G8. Three of those four labels were ALREADY TAKEN above by
  // unrelated guards of #679, so the plan's names are carried in each
  // test name in parentheses and the local labels continue the file's
  // own sequence. The mapping, which the PR body and #685 both cite:
  //
  //   plan G3 -> G10   a second EXECUTED link does not double-charge
  //   plan G4 -> G11   the route is refused in the right order
  //   plan G5 -> G12   the typed cost is what blocks recovery
  //   plan G8 -> G13   clearing the cost after the restore leaves the
  //                    payment the restore converted intact
  //
  // No existing guard is renamed, renumbered or altered: a label that
  // means two things is two things to keep true. plan G6 is deliberately
  // not written here (the #602 block in budget-appointment.service.test.ts
  // already covers it), and plan G7 is not written at all — it is gated on
  // a production dry-run this chain cannot run, so it is deferred for an
  // unevaluated condition, not judged unnecessary.
  // ==================================================================

  /** The third money reader of the plan's G3, beside listBillableItems and getPatientBalance. */
  async function outstandingFor(patientId: string) {
    const byPatient = await computeOutstandingByPatient(tenantId)
    return byPatient.get(patientId) ?? { totalDebt: 0, totalPaid: 0, outstanding: 0 }
  }

  /**
   * Every fixture in this file seeds at(0) for the one shared doctor. The
   * part-2 guards call the real restoreAppointment, whose checkTimeConflict
   * runs against the other cases' active visits, so each of them needs a slot
   * of its own. A slot is scaffolding here, never an axis — except in G11,
   * where the collision IS the axis and is built deliberately.
   */
  async function moveAppointment(appointmentId: string, slot: Date): Promise<void> {
    await prisma.appointment.update({
      where: { id: appointmentId },
      data: { startTime: slot, endTime: new Date(slot.getTime() + 30 * 60_000) },
    })
  }

  // ------------------------------------------------------------------
  // G10 (plan G3) - A SECOND EXECUTED LINK MUST NOT DOUBLE-CHARGE.
  // getBillableItems keys budgetCharges by ITEM (BUDGET_ITEM_ONCE_PER_ITEM)
  // and its link query filters appointment.isActive, while getPatientBalance
  // and computeOutstandingByPatient use item-level `some` filters. Measured
  // anyway, on two axes varied SEPARATELY:
  //   (a) number of EXECUTED links on one item: 1 (G10-A) vs 2 (G10-B)
  //   (b) the second link's appointment isActive: true (G10-B) vs false (G10-C)
  // The second visit is deliberately EARLIER than the first, so "the date of
  // the earliest ACTIVE link" is a real discriminator: with both active the
  // charge must carry the second visit's date, and with the second one
  // deactivated it must fall back to the first's.
  // G10-D is the both-links-dead control. It was "not billed AT ALL" until
  // #688 Rule A (decision Q1 of 2026-12-15); it now pins "billed ONCE, at the
  // earliest dead visit", so "does not double-charge" cannot stay green on a
  // fixture where nothing billed, the trap part 1 fell into.
  // ------------------------------------------------------------------
  async function buildSecondExecutedLink(opts: {
    label: string
    linkedPrice: number
    unlinkedPrice: number
  }) {
    const fixture = await buildExecutedThenPendingCase({
      label: opts.label,
      linkedPrice: opts.linkedPrice,
      unlinkedPrice: opts.unlinkedPrice,
      appointmentCost: null,
    })
    seq += 1
    const firstStart = at(200 + seq)
    await moveAppointment(fixture.appointmentId, firstStart)

    // The SECOND visit, earlier in time, reaches its own EXECUTED link on the
    // SAME item through the real services: setAppointmentBudgetItems only
    // touches SCHEDULED links of its own appointment, so the first visit's
    // EXECUTED link survives this and the item ends with two.
    seq += 1
    const secondStart = at(100 + seq)
    const secondAppointmentId = (
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId: fixture.patientId,
          doctorId,
          startTime: secondStart,
          endTime: new Date(secondStart.getTime() + 30 * 60_000),
          duration: 30,
          cost: null,
        },
      })
    ).id
    const associated = await setAppointmentBudgetItems(
      tenantId,
      secondAppointmentId,
      [fixture.linkedItemId],
      null
    )
    if (!associated.success) {
      throw new Error(`fixture: setAppointmentBudgetItems failed: ${associated.code}`)
    }
    const confirmed = await confirmExecutedBudgetItems(
      tenantId,
      secondAppointmentId,
      [fixture.linkedItemId],
      null
    )
    if (!confirmed.success) {
      throw new Error(`fixture: confirmExecutedBudgetItems failed: ${confirmed.code}`)
    }
    // Legacy state, written directly (#688 part 3: the service now deletes the
    // EXECUTED links when a line goes back to Pendiente).
    await legacyBackToPending(fixture.budgetId, fixture.linkedItemId)

    expect(await executedLinkCount(fixture.linkedItemId)).toBe(2)
    expect(secondStart.getTime()).toBeLessThan(firstStart.getTime())
    // Vacuity check on the projection's own budget filter: a budget that
    // drifted into DRAFT or CANCELLED would make every figure below pass on an
    // empty aggregate.
    const budget = await prisma.budget.findUniqueOrThrow({
      where: { id: fixture.budgetId },
      select: { status: true, isActive: true },
    })
    expect(['APPROVED', 'PARTIAL']).toContain(budget.status)
    expect(budget.isActive).toBe(true)

    return { ...fixture, secondAppointmentId, firstStart, secondStart }
  }

  describe('G10-A (plan G3): the control — ONE EXECUTED link bills the item exactly once', () => {
    let fixture: Awaited<ReturnType<typeof buildExecutedThenPendingCase>>
    let start: Date

    beforeAll(async () => {
      fixture = await buildExecutedThenPendingCase({
        label: 'G10-A',
        linkedPrice: 5100,
        unlinkedPrice: 2100,
        appointmentCost: null,
      })
      seq += 1
      start = at(200 + seq)
      await moveAppointment(fixture.appointmentId, start)
      expect(await executedLinkCount(fixture.linkedItemId)).toBe(1)
    })

    it('all three money readers charge 5100 once, dated by the only link', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.linkedItemId,
        type: 'budgetItem',
        cost: 5100,
        appointmentId: fixture.appointmentId,
      })
      expect(billable[0].date.getTime()).toBe(start.getTime())
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 5100,
        totalPaid: 0,
        outstanding: 5100,
        credit: 0,
      })
      expect(await outstandingFor(fixture.patientId)).toEqual({
        totalDebt: 5100,
        totalPaid: 0,
        outstanding: 5100,
      })
    })

    it('the statement bills 5100 against a projection of exactly the unlinked 2100', async () => {
      const data = await statement(fixture.patientId)
      expect(data.totalBilled).toBe(5100)
      expect(data.remainingBudgetProjection).toBe(2100)
    })
  })

  describe('G10-B (plan G3): TWO active EXECUTED links still bill the item once, at the earlier link', () => {
    let fixture: Awaited<ReturnType<typeof buildSecondExecutedLink>>

    beforeAll(async () => {
      fixture = await buildSecondExecutedLink({
        label: 'G10-B',
        linkedPrice: 5200,
        unlinkedPrice: 2200,
      })
    })

    it('all three money readers charge 5200 ONCE, never 10400', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({ id: fixture.linkedItemId, cost: 5200 })
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 5200,
        totalPaid: 0,
        outstanding: 5200,
        credit: 0,
      })
      expect(await outstandingFor(fixture.patientId)).toEqual({
        totalDebt: 5200,
        totalPaid: 0,
        outstanding: 5200,
      })
    })

    it('the charge carries the EARLIER active link: its date and its appointment', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable[0].appointmentId).toBe(fixture.secondAppointmentId)
      expect(billable[0].date.getTime()).toBe(fixture.secondStart.getTime())
    })

    it('the statement counts 5200 once, with a projection of exactly the unlinked 2200', async () => {
      const data = await statement(fixture.patientId)
      expect(data.totalBilled).toBe(5200)
      expect(data.remainingBudgetProjection).toBe(2200)
      expect(data.totalBilled + data.remainingBudgetProjection).toBe(7400)
    })
  })

  describe('G10-C (plan G3): with the SECOND link’s visit deleted, the charge falls back to the first', () => {
    let fixture: Awaited<ReturnType<typeof buildSecondExecutedLink>>

    beforeAll(async () => {
      fixture = await buildSecondExecutedLink({
        label: 'G10-C',
        linkedPrice: 5300,
        unlinkedPrice: 2300,
      })
      // ONE perturbation: the second visit goes inactive. The link itself stays.
      await prisma.appointment.update({
        where: { id: fixture.secondAppointmentId },
        data: { isActive: false },
      })
      expect(await executedLinkCount(fixture.linkedItemId)).toBe(2)
    })

    it('still exactly one charge of 5300 in all three readers', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({ id: fixture.linkedItemId, cost: 5300 })
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 5300,
        totalPaid: 0,
        outstanding: 5300,
        credit: 0,
      })
      expect(await outstandingFor(fixture.patientId)).toEqual({
        totalDebt: 5300,
        totalPaid: 0,
        outstanding: 5300,
      })
    })

    it('the charge now carries the FIRST visit, the only active one', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable[0].appointmentId).toBe(fixture.appointmentId)
      expect(billable[0].date.getTime()).toBe(fixture.firstStart.getTime())
    })

    it('the projection is still exactly the unlinked 2300', async () => {
      expect((await statement(fixture.patientId)).remainingBudgetProjection).toBe(2300)
    })
  })

  // G10-D, rewritten for #688 Rule A (product-lead decision Q1 of 2026-12-15).
  // It used to be the vacuity control "both links inactive -> nothing bills".
  // Under Rule A work executed at a visit bills whatever later happens to the
  // visit, so with both links on deleted visits the item bills ONCE, through
  // the earliest dead link (the second visit, which is earlier in time). The
  // vacuity role is kept by the explicit "billed once, not twice" figures: a
  // dead-link branch that counted every link would read 10800, one that
  // counted none would read 0.
  describe('G10-D (plan G3): with BOTH links on deleted visits the item bills ONCE, at the earliest dead visit (#688 Rule A)', () => {
    let fixture: Awaited<ReturnType<typeof buildSecondExecutedLink>>

    beforeAll(async () => {
      fixture = await buildSecondExecutedLink({
        label: 'G10-D',
        linkedPrice: 5400,
        unlinkedPrice: 2400,
      })
      await prisma.appointment.updateMany({
        where: { id: { in: [fixture.appointmentId, fixture.secondAppointmentId] } },
        data: { isActive: false },
      })
      expect(await executedLinkCount(fixture.linkedItemId)).toBe(2)
    })

    it('the item bills 5400 once, dated at the earlier deleted visit, in all three money readers', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.linkedItemId,
        type: 'budgetItem',
        cost: 5400,
        appointmentId: fixture.secondAppointmentId,
      })
      expect(billable[0].date.getTime()).toBe(fixture.secondStart.getTime())
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 5400,
        totalPaid: 0,
        outstanding: 5400,
        credit: 0,
      })
      expect(await outstandingFor(fixture.patientId)).toEqual({
        totalDebt: 5400,
        totalPaid: 0,
        outstanding: 5400,
      })
    })

    it('and the item stays out of the projection — exactly the unlinked 2400', async () => {
      const data = await statement(fixture.patientId)
      expect(data.remainingBudgetProjection).toBe(2400)
      expect(data.totalBilled).toBe(5400)
    })
  })

  // ------------------------------------------------------------------
  // G11 (plan G4) - THE ROUTE WORKS, AND IS REFUSED IN THE RIGHT ORDER.
  // Through the real services, from G2's state: restoreAppointment returns
  // TIME_CONFLICT while the re-creation is active, and succeeds once that
  // re-creation is soft-deleted. ONE axis, the replacement's isActive, and
  // two outcomes on the SAME record — which is what makes step 1 of the
  // runbook (soft-delete the empty duplicate FIRST) load-bearing rather than
  // a precaution.
  // ------------------------------------------------------------------
  describe('G11 (plan G4): restore is refused while the re-creation is active and succeeds once it is deleted', () => {
    let fixture: Awaited<ReturnType<typeof buildExecutedThenPendingCase>>
    let replacementId: string
    let slot: Date

    beforeAll(async () => {
      fixture = await buildExecutedThenPendingCase({
        label: 'G11',
        linkedPrice: 6100,
        unlinkedPrice: 2600,
        appointmentCost: null,
      })
      seq += 1
      slot = at(300 + seq)
      await moveAppointment(fixture.appointmentId, slot)

      // The original is soft-deleted through the real service, so this is the
      // production state and not a hand-written one.
      const deleted = await deleteAppointment(tenantId, fixture.appointmentId, null)
      if (deleted.error) throw new Error(`fixture: deleteAppointment failed: ${deleted.error.code}`)
      // #688 Rule A: the executed item keeps billing through the deleted visit.
      const whileDeleted = await listBillableItems(tenantId, fixture.patientId)
      expect(whileDeleted).toHaveLength(1)
      expect(whileDeleted[0]).toMatchObject({
        id: fixture.linkedItemId,
        type: 'budgetItem',
        cost: 6100,
        date: slot,
      })

      // The re-creation: same patient, same doctor, same minute, active and
      // empty of money — the shape the production dry-run measures in (N1).
      replacementId = (
        await prisma.appointment.create({
          data: {
            tenantId,
            patientId: fixture.patientId,
            doctorId,
            startTime: slot,
            endTime: new Date(slot.getTime() + 30 * 60_000),
            duration: 30,
            status: 'SCHEDULED',
            cost: null,
          },
        })
      ).id
    })

    it('with the re-creation ACTIVE, restoreAppointment refuses with TIME_CONFLICT', async () => {
      const refused = await restoreAppointment(tenantId, fixture.appointmentId, null)
      expect(refused.error?.code).toBe('TIME_CONFLICT')
      expect(refused.appointment).toBeUndefined()
      // The refusal left the record alone: still deleted, still billing the
      // item through the dead link (#688 Rule A), and nothing else.
      expect(
        (
          await prisma.appointment.findUniqueOrThrow({
            where: { id: fixture.appointmentId },
            select: { isActive: true },
          })
        ).isActive
      ).toBe(false)
      const stillBilling = await listBillableItems(tenantId, fixture.patientId)
      expect(stillBilling.map((i) => ({ id: i.id, cost: i.cost }))).toEqual([
        { id: fixture.linkedItemId, cost: 6100 },
      ])
    })

    it('with the re-creation SOFT-DELETED, the same call succeeds and the item bills 6100 again', async () => {
      const removed = await deleteAppointment(tenantId, replacementId, null)
      if (removed.error) throw new Error(`deleteAppointment failed: ${removed.error.code}`)

      const restored = await restoreAppointment(tenantId, fixture.appointmentId, null)
      expect(restored.error).toBeUndefined()
      expect(restored.appointment?.isActive).toBe(true)
      expect(restored.appointment?.status).toBe('SCHEDULED')

      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.linkedItemId,
        type: 'budgetItem',
        cost: 6100,
        appointmentId: fixture.appointmentId,
      })
      expect((await balance(fixture.patientId)).totalDebt).toBe(6100)
    })
  })

  // ------------------------------------------------------------------
  // G12 (plan G5) - THE TYPED COST IS WHAT BLOCKS RECOVERY, and clearing it
  // is what finishes the route. From the restored state of G2-R-COST: with
  // cost = 1500 the item reads 0 and the visit bills; with the cost cleared
  // through the real updateAppointment (the payload
  // AppointmentFormModal sends for an emptied field is cost: null) the item
  // bills and the visit does not. ONE axis: the cost. The pre-clearing
  // assertions are their own test, so the post-clearing ones cannot be green
  // on a fixture where nothing ever billed.
  // ------------------------------------------------------------------
  describe('G12 (plan G5): the item bills once the typed visit cost is cleared, and not before', () => {
    let fixture: Awaited<ReturnType<typeof buildExecutedThenPendingCase>>

    beforeAll(async () => {
      fixture = await buildSoftDeletedThenRestored({
        label: 'G12',
        linkedPrice: 7100,
        unlinkedPrice: 2700,
        appointmentCost: 1500,
      })
    })

    it('BEFORE: the typed 1500 is the charge and the item reads 0', async () => {
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.appointmentId,
        type: 'appointment',
        cost: 1500,
      })
      expect(billable.filter((i) => i.type === 'budgetItem')).toEqual([])
      expect((await balance(fixture.patientId)).totalDebt).toBe(1500)
      expect((await statement(fixture.patientId)).remainingBudgetProjection).toBe(9800)
    })

    describe('after clearing the Costo field through updateAppointment', () => {
      beforeAll(async () => {
        const cleared = await updateAppointment(tenantId, fixture.appointmentId, { cost: null }, null)
        if (cleared.error) throw new Error(`updateAppointment failed: ${cleared.error.code}`)
        expect(
          (
            await prisma.appointment.findUniqueOrThrow({
              where: { id: fixture.appointmentId },
              select: { cost: true },
            })
          ).cost
        ).toBeNull()
      })

      it('AFTER: the item bills 7100 and the visit bills nothing of its own', async () => {
        const billable = await listBillableItems(tenantId, fixture.patientId)
        expect(billable).toHaveLength(1)
        expect(billable[0]).toMatchObject({
          id: fixture.linkedItemId,
          type: 'budgetItem',
          cost: 7100,
          appointmentId: fixture.appointmentId,
        })
        expect(billable.filter((i) => i.type === 'appointment')).toEqual([])
      })

      it('AFTER: the balance is the item price, and the projection is exactly the unlinked 2700', async () => {
        expect(await balance(fixture.patientId)).toEqual({
          totalDebt: 7100,
          totalPaid: 0,
          outstanding: 7100,
          credit: 0,
        })
        const data = await statement(fixture.patientId)
        expect(data.totalBilled).toBe(7100)
        expect(data.remainingBudgetProjection).toBe(2700)
      })
    })
  })

  // ------------------------------------------------------------------
  // G13 (plan G8) - CLEARING THE COST AFTER THE RESTORE MUST NOT DISTURB THE
  // PAYMENT THE RESTORE JUST CONVERTED. This is the one thing in the part-2
  // plan that is not read off the code, and it is the #639 shape: a
  // correct-looking write that stripped charges while payments stayed.
  // Sequence, all through the real services on ONE record: a stranded item on
  // an appointment that carries a typed cost AND a payment earmarked to it ->
  // deleteAppointment (convertAppointmentPaymentsToAdvance turns it into an
  // ADVANCE) -> restoreAppointment (restoreAppointmentPaymentsFromAdvance
  // turns it back) -> clear the cost.
  // Axes varied SEPARATELY, because "a payment is present" and "the record is
  // paid" are co-present if the payment always covers the cost:
  //   (a) converted payment present (G13-A, G13-B) vs absent (G13-C)
  //   (b) isPaid true (G13-A: payment == cost) vs false with a payment
  //       present (G13-B: payment < cost)
  // The pre-clearing state is asserted in its own test in every case, which
  // is the vacuity control the plan asks for: a green after the clearing
  // cannot come from nothing having moved, because the before-state is
  // measured and is different.
  // FALSIFIER: any payment that disappears, deactivates, changes amount or
  // reverts to ADVANCE means step 3 is not safe in this order and the route
  // goes back to the product lead.
  // ------------------------------------------------------------------
  async function buildConvertedPaymentThenRestored(opts: {
    label: string
    linkedPrice: number
    unlinkedPrice: number
    appointmentCost: number
    paidAmount: number | null
  }) {
    const fixture = await buildExecutedThenPendingCase({
      label: opts.label,
      linkedPrice: opts.linkedPrice,
      unlinkedPrice: opts.unlinkedPrice,
      appointmentCost: opts.appointmentCost,
    })
    seq += 1
    const slot = at(400 + seq)
    await moveAppointment(fixture.appointmentId, slot)

    if (opts.paidAmount !== null) {
      // The real auto-payment path: updateAppointment records a
      // kind=APPOINTMENT payment linked to this appointment.
      const paid = await updateAppointment(
        tenantId,
        fixture.appointmentId,
        { paidAmount: opts.paidAmount },
        null
      )
      if (paid.error) throw new Error(`fixture: updateAppointment failed: ${paid.error.code}`)
      const seeded = await prisma.patientPayment.findFirstOrThrow({
        where: { tenantId, appointmentId: fixture.appointmentId },
        select: { kind: true, isActive: true, amount: true },
      })
      expect(seeded).toMatchObject({ kind: 'APPOINTMENT', isActive: true })
      expect(seeded.amount.toNumber()).toBe(opts.paidAmount)
    }

    const deleted = await deleteAppointment(tenantId, fixture.appointmentId, null)
    if (deleted.error) throw new Error(`fixture: deleteAppointment failed: ${deleted.error.code}`)
    if (opts.paidAmount !== null) {
      // The conversion the restore will have to undo.
      const converted = await prisma.patientPayment.findFirstOrThrow({
        where: { tenantId, appointmentId: fixture.appointmentId },
        select: { kind: true, isActive: true },
      })
      expect(converted).toMatchObject({ kind: 'ADVANCE', isActive: true })
    }

    const restored = await restoreAppointment(tenantId, fixture.appointmentId, null)
    if (restored.error) throw new Error(`fixture: restoreAppointment failed: ${restored.error.code}`)

    const appointment = await prisma.appointment.findUniqueOrThrow({
      where: { id: fixture.appointmentId },
      select: { isActive: true, status: true, cost: true, isPaid: true },
    })
    expect(appointment.isActive).toBe(true)
    expect(appointment.cost?.toNumber()).toBe(opts.appointmentCost)

    // The row's IDENTITY, read before the clearing write. kind/amount/isActive
    // cannot tell "left alone" from "deleted and re-created with the same
    // values", and a re-created row loses its id, its createdAt and — by
    // cascade — its PatientPaymentEvent audit trail, which is the
    // strip-and-restate shape of #639 the falsifier has to catch.
    const paymentAfterRestore =
      opts.paidAmount === null
        ? null
        : await prisma.patientPayment.findFirstOrThrow({
            where: { tenantId, appointmentId: fixture.appointmentId },
            select: { id: true, createdAt: true },
          })
    const eventsAfterRestore = paymentAfterRestore
      ? await prisma.patientPaymentEvent.count({ where: { paymentId: paymentAfterRestore.id } })
      : 0

    return {
      ...fixture,
      isPaidAfterRestore: appointment.isPaid,
      paymentAfterRestore,
      eventsAfterRestore,
    }
  }

  async function paymentRowFor(appointmentId: string) {
    const payment = await prisma.patientPayment.findFirst({
      where: { tenantId, appointmentId },
      select: { kind: true, isActive: true, amount: true, appointmentId: true },
    })
    return payment
      ? {
          kind: payment.kind,
          isActive: payment.isActive,
          amount: payment.amount.toNumber(),
          appointmentId: payment.appointmentId,
        }
      : null
  }

  describe('G13-A (plan G8): payment present and equal to the cost (isPaid true)', () => {
    let fixture: Awaited<ReturnType<typeof buildConvertedPaymentThenRestored>>

    beforeAll(async () => {
      fixture = await buildConvertedPaymentThenRestored({
        label: 'G13-A',
        linkedPrice: 8100,
        unlinkedPrice: 2800,
        appointmentCost: 1500,
        paidAmount: 1500,
      })
    })

    it('BEFORE the clearing: the restore gave the payment back as kind APPOINTMENT and the visit bills 1500', async () => {
      expect(await paymentRowFor(fixture.appointmentId)).toEqual({
        kind: 'APPOINTMENT',
        isActive: true,
        amount: 1500,
        appointmentId: fixture.appointmentId,
      })
      expect(fixture.isPaidAfterRestore).toBe(true)
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 1500,
        totalPaid: 1500,
        outstanding: 0,
        credit: 0,
      })
    })

    describe('after clearing the Costo field', () => {
      beforeAll(async () => {
        const cleared = await updateAppointment(tenantId, fixture.appointmentId, { cost: null }, null)
        // A cost-only payload is NOT refused on an already-paid record:
        // CANNOT_UNMARK_PAID needs an explicit isPaid: false, which this
        // payload does not carry. What the FULL edit-modal payload does on a
        // paid record is the plan's G7, deferred for an unevaluated condition.
        if (cleared.error) throw new Error(`updateAppointment failed: ${cleared.error.code}`)
      })

      it('the payment is untouched: same row, still active, still 1500, still kind APPOINTMENT', async () => {
        expect(await paymentRowFor(fixture.appointmentId)).toEqual({
          kind: 'APPOINTMENT',
          isActive: true,
          amount: 1500,
          appointmentId: fixture.appointmentId,
        })
        expect(
          await prisma.patientPayment.count({ where: { tenantId, patientId: fixture.patientId } })
        ).toBe(1)
      })

      it('the payment is the SAME ROW: same id and same createdAt, not a re-created copy', async () => {
        const row = await prisma.patientPayment.findFirstOrThrow({
          where: { tenantId, appointmentId: fixture.appointmentId },
          select: { id: true, createdAt: true },
        })
        expect(row.id).toBe(fixture.paymentAfterRestore?.id)
        expect(row.createdAt.getTime()).toBe(fixture.paymentAfterRestore?.createdAt.getTime())
      })

      it('the payment keeps its audit trail: the same PatientPaymentEvent rows, and there were some', async () => {
        // Vacuity first: a count of 0 before the clearing would make the
        // equality below pass on an empty trail.
        expect(fixture.eventsAfterRestore).toBeGreaterThan(0)
        expect(
          await prisma.patientPaymentEvent.count({
            where: { paymentId: fixture.paymentAfterRestore?.id },
          })
        ).toBe(fixture.eventsAfterRestore)
      })

      it('the balance moved by exactly the item price minus the cleared cost: 8100 - 1500 = 6600', async () => {
        expect(await balance(fixture.patientId)).toEqual({
          totalDebt: 8100,
          totalPaid: 1500,
          outstanding: 6600,
          credit: 0,
        })
        const billable = await listBillableItems(tenantId, fixture.patientId)
        expect(billable).toHaveLength(1)
        expect(billable[0]).toMatchObject({ id: fixture.linkedItemId, cost: 8100 })
      })
    })
  })

  describe('G13-B (plan G8): payment present but SMALLER than the cost (isPaid false)', () => {
    let fixture: Awaited<ReturnType<typeof buildConvertedPaymentThenRestored>>

    beforeAll(async () => {
      fixture = await buildConvertedPaymentThenRestored({
        label: 'G13-B',
        linkedPrice: 8200,
        unlinkedPrice: 2900,
        appointmentCost: 1500,
        paidAmount: 500,
      })
    })

    it('BEFORE the clearing: the payment is back as kind APPOINTMENT at 500 and the record is NOT paid', async () => {
      expect(await paymentRowFor(fixture.appointmentId)).toEqual({
        kind: 'APPOINTMENT',
        isActive: true,
        amount: 500,
        appointmentId: fixture.appointmentId,
      })
      expect(fixture.isPaidAfterRestore).toBe(false)
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 1500,
        totalPaid: 500,
        outstanding: 1000,
        credit: 0,
      })
    })

    describe('after clearing the Costo field', () => {
      beforeAll(async () => {
        const cleared = await updateAppointment(tenantId, fixture.appointmentId, { cost: null }, null)
        if (cleared.error) throw new Error(`updateAppointment failed: ${cleared.error.code}`)
      })

      it('the payment is untouched: still active, still 500, still kind APPOINTMENT', async () => {
        expect(await paymentRowFor(fixture.appointmentId)).toEqual({
          kind: 'APPOINTMENT',
          isActive: true,
          amount: 500,
          appointmentId: fixture.appointmentId,
        })
      })

      it('the payment is the SAME ROW: same id and same createdAt, not a re-created copy', async () => {
        const row = await prisma.patientPayment.findFirstOrThrow({
          where: { tenantId, appointmentId: fixture.appointmentId },
          select: { id: true, createdAt: true },
        })
        expect(row.id).toBe(fixture.paymentAfterRestore?.id)
        expect(row.createdAt.getTime()).toBe(fixture.paymentAfterRestore?.createdAt.getTime())
      })

      it('the payment keeps its audit trail: the same PatientPaymentEvent rows, and there were some', async () => {
        // Vacuity first: a count of 0 before the clearing would make the
        // equality below pass on an empty trail.
        expect(fixture.eventsAfterRestore).toBeGreaterThan(0)
        expect(
          await prisma.patientPaymentEvent.count({
            where: { paymentId: fixture.paymentAfterRestore?.id },
          })
        ).toBe(fixture.eventsAfterRestore)
      })

      it('the balance moved by exactly 8200 - 1500 = 6700 of debt, with the 500 still paid', async () => {
        expect(await balance(fixture.patientId)).toEqual({
          totalDebt: 8200,
          totalPaid: 500,
          outstanding: 7700,
          credit: 0,
        })
      })
    })
  })

  describe('G13-C (plan G8): no payment at all — the other end of the presence axis', () => {
    let fixture: Awaited<ReturnType<typeof buildConvertedPaymentThenRestored>>

    beforeAll(async () => {
      fixture = await buildConvertedPaymentThenRestored({
        label: 'G13-C',
        linkedPrice: 8300,
        unlinkedPrice: 3000,
        appointmentCost: 1500,
        paidAmount: null,
      })
    })

    it('BEFORE the clearing: there is no payment to convert, and the visit bills 1500 unpaid', async () => {
      expect(await paymentRowFor(fixture.appointmentId)).toBeNull()
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: 1500,
        totalPaid: 0,
        outstanding: 1500,
        credit: 0,
      })
    })

    describe('after clearing the Costo field', () => {
      beforeAll(async () => {
        const cleared = await updateAppointment(tenantId, fixture.appointmentId, { cost: null }, null)
        if (cleared.error) throw new Error(`updateAppointment failed: ${cleared.error.code}`)
      })

      it('no payment is invented by the clearing write', async () => {
        expect(await paymentRowFor(fixture.appointmentId)).toBeNull()
        expect(
          await prisma.patientPayment.count({ where: { tenantId, patientId: fixture.patientId } })
        ).toBe(0)
      })

      it('the balance moved by exactly 8300 - 1500 = 6800', async () => {
        expect(await balance(fixture.patientId)).toEqual({
          totalDebt: 8300,
          totalPaid: 0,
          outstanding: 8300,
          credit: 0,
        })
      })
    })
  })

  // ==================================================================
  // #685 PART 3. G7 — THE SCREEN'S OWN PAYLOAD, not `{ cost: null }`.
  //
  // Part 2 left plan G7 unwritten and said so above: it was gated on a
  // production dry-run this chain could not run. The dry-run has now run
  // (part 2, `6b40c30`), and record 2 of the recovery is a stranded
  // EXECUTED item (3000) on a soft-deleted appointment that carries a
  // typed cost of 1500 AND is isPaid. Step 3 of its recovery is "clear
  // the Costo field", and the clinic does that from
  // AppointmentFormModal, which does NOT send `{ cost: null }`: it sends
  // the whole form. G13-A measured the cost-only payload. G7 measures
  // what the screen sends.
  //
  // The modal's handleFormSubmit is the specification of EDIT_MODAL_PAYLOAD
  // below: patientId, doctorId, startTime, endTime, type, notes, cost,
  // status and budgetItemIds always; paidAmount only when the operator
  // typed one; isPaid NEVER — the field does not exist in the form. The
  // route (PUT /api/appointments/:id) then runs updateAppointment first
  // and setAppointmentBudgetItems after, and that ordering is reproduced
  // by routePutAppointment, because a half-applied record (cost cleared,
  // link write refused) would only appear in that order.
  //
  // Axes varied SEPARATELY, each watched failing on its own variant:
  //   (a) payload shape:      full modal payload (G7-A) vs cost-only (G7-B)
  //   (b) isPaid:             true (G7-A) vs false with a payment present (G7-C)
  //   (c) budgetItemIds `[]`: no SCHEDULED link to lose (G7-A) vs a live
  //                           SCHEDULED link on the other item, which the
  //                           replace-set DOES remove (G7-D) — the known
  //                           positive without which G7-A's `[]` is vacuous
  //   (d) status:             SCHEDULED (G7-A) vs CANCELLED (G7-E), the
  //                           route's release branch
  //   plus the paidAmount axis: absent (G7-F) vs typed (G7-G), measured on a
  //   record whose hasRecordedPayment is FALSE — which is record 2's own
  //   shape in production (its APPOINTMENT-kind payment is inactive /
  //   REVERSED), so the Pagado field is EDITABLE there and "leave it empty"
  //   is a load-bearing instruction rather than something the UI enforces.
  //   `register()`'s `disabled` is keyed on hasRecordedPayment, never on
  //   isAlreadyPaid, so an isPaid record does not lock that field by itself.
  //
  // G7-H is the vacuity control: with the clearing write OMITTED, the
  // "the item bills 3000" assertion of G7-A reads 0 instead.
  //
  // FALSIFIER: if the full payload is refused, or the cost survives, or any
  // payment moves, deactivates, changes amount or reverts to ADVANCE on the
  // SCHEDULED write, then the clinic cannot perform step 3 on record 2 and
  // record 2 leaves this task. That is reported, never relaxed here.
  // ==================================================================

  /** Record 2's two figures. The item is what must end up billing. */
  const RECORD_2_ITEM_PRICE = 3000
  const RECORD_2_TYPED_COST = 1500

  type EditModalPayload = UpdateAppointmentInput & { budgetItemIds?: string[] }

  async function scheduledLinkCount(itemId: string): Promise<number> {
    return prisma.budgetItemAppointment.count({
      where: { budgetItemId: itemId, role: 'SCHEDULED' },
    })
  }

  /** What listBillableItems charges for ONE item, 0 when it charges nothing. */
  async function itemChargeFor(patientId: string, itemId: string): Promise<number> {
    const billable = await listBillableItems(tenantId, patientId)
    const charge = billable.find((i) => i.type === 'budgetItem' && i.id === itemId)
    return charge ? charge.cost : 0
  }

  async function paymentIdentityFor(appointmentId: string) {
    return prisma.patientPayment.findFirst({
      where: { tenantId, appointmentId },
      select: { id: true, createdAt: true },
    })
  }

  /**
   * The payload AppointmentFormModal sends for an edit whose Costo field was
   * emptied. Built from the row itself because the form is pre-filled from it:
   * the modal always re-sends patient, doctor and the time window, so
   * updateAppointment's checkTimeConflict runs on this write too.
   *
   * No `isPaid` key: the form has no such field. `paidAmount` only when
   * `typedPaidAmount` is given, because `data.paidAmount ? parseFloat(...) :
   * undefined` drops an empty field.
   */
  async function editModalPayload(opts: {
    appointmentId: string
    status: 'SCHEDULED' | 'CANCELLED'
    budgetItemIds: string[]
    typedPaidAmount?: number
  }): Promise<EditModalPayload> {
    const row = await prisma.appointment.findUniqueOrThrow({
      where: { id: opts.appointmentId },
      select: { patientId: true, startTime: true, endTime: true },
    })
    const payload: EditModalPayload = {
      patientId: row.patientId,
      doctorId,
      startTime: row.startTime,
      endTime: row.endTime,
      type: 'Control',
      notes: 'Costo corregido',
      cost: null,
      status: opts.status,
      budgetItemIds: opts.budgetItemIds,
    }
    if (opts.typedPaidAmount !== undefined) payload.paidAmount = opts.typedPaidAmount
    expect('isPaid' in payload).toBe(false)
    return payload
  }

  /**
   * PUT /api/appointments/:id, in the route's own order: updateAppointment,
   * then the budgetItemIds replace-set, then — only for a CANCELLED status —
   * the release set. Returns the refusal code instead of throwing, because
   * "the write is not refused" is one of G7's assertions.
   */
  async function routePutAppointment(
    appointmentId: string,
    payload: EditModalPayload
  ): Promise<{ refused: string | null }> {
    const { budgetItemIds, ...appointmentData } = payload
    const result = await updateAppointment(tenantId, appointmentId, appointmentData, null)
    if (result.error) return { refused: result.error.code }
    if (budgetItemIds !== undefined) {
      const linkResult = await setAppointmentBudgetItems(
        tenantId,
        appointmentId,
        budgetItemIds,
        null
      )
      if (!linkResult.success) return { refused: linkResult.code }
    }
    if (appointmentData.status === 'CANCELLED') {
      const releaseResult = await setAppointmentBudgetItems(tenantId, appointmentId, [], null)
      if (!releaseResult.success) return { refused: releaseResult.code }
    }
    return { refused: null }
  }

  /**
   * Record 2's shape, reached through the real services only.
   *
   * The delete half is the ROUTE's delete, not just the service's:
   * DELETE /api/appointments/:id runs deleteAppointment and then
   * setAppointmentBudgetItems(id, []), and that release is why the seven
   * stranded items of #681 hold no SCHEDULED link today
   * (scheduled_links = 41 = 48 - 7). Without it the fixture would keep a
   * SCHEDULED link the production record does not have, and axis (c) would
   * measure the wrong state.
   */
  async function buildRecord2Shape(opts: {
    label: string
    unlinkedPrice: number
    /** null: no payment at all, so hasRecordedPayment is false. */
    paidAmount: number | null
    /** Gives the OTHER item a live SCHEDULED link for axis (c)/(d). */
    scheduleUnlinkedItem: boolean
  }) {
    const fixture = await buildExecutedThenPendingCase({
      label: opts.label,
      linkedPrice: RECORD_2_ITEM_PRICE,
      unlinkedPrice: opts.unlinkedPrice,
      appointmentCost: RECORD_2_TYPED_COST,
    })
    seq += 1
    const slot = at(600 + seq)
    await moveAppointment(fixture.appointmentId, slot)

    if (opts.paidAmount !== null) {
      const paid = await updateAppointment(
        tenantId,
        fixture.appointmentId,
        { paidAmount: opts.paidAmount },
        null
      )
      if (paid.error) throw new Error(`fixture: updateAppointment failed: ${paid.error.code}`)
    }

    const deleted = await deleteAppointment(tenantId, fixture.appointmentId, null)
    if (deleted.error) throw new Error(`fixture: deleteAppointment failed: ${deleted.error.code}`)
    const released = await setAppointmentBudgetItems(tenantId, fixture.appointmentId, [], null)
    if (!released.success) throw new Error(`fixture: release failed: ${released.code}`)
    // Record 2's shape: the EXECUTED link survived the release, the SCHEDULED
    // one did not, and the item is PENDING (asserted by the inner builder).
    expect(await executedLinkCount(fixture.linkedItemId)).toBe(1)
    expect(await scheduledLinkCount(fixture.linkedItemId)).toBe(0)

    const restored = await restoreAppointment(tenantId, fixture.appointmentId, null)
    if (restored.error) throw new Error(`fixture: restoreAppointment failed: ${restored.error.code}`)

    if (opts.scheduleUnlinkedItem) {
      // A live SCHEDULED link that a replace-set is able to destroy. It sits
      // on the OTHER item of the same budget, which is the shape the clinic
      // would face with a second planned line on the same budget.
      const scheduled = await setAppointmentBudgetItems(
        tenantId,
        fixture.appointmentId,
        [fixture.unlinkedItemId],
        null
      )
      if (!scheduled.success) throw new Error(`fixture: schedule failed: ${scheduled.code}`)
      expect(await scheduledLinkCount(fixture.unlinkedItemId)).toBe(1)
      expect(await scheduledLinkCount(fixture.linkedItemId)).toBe(0)
      expect(await executedLinkCount(fixture.linkedItemId)).toBe(1)
    }

    const before = await prisma.appointment.findUniqueOrThrow({
      where: { id: fixture.appointmentId },
      select: { isActive: true, status: true, cost: true, isPaid: true },
    })
    expect(before.isActive).toBe(true)
    // The precondition of updateAppointment's `restoredNow` branch, measured
    // rather than assumed: it needs existing.status === 'CANCELLED', and after
    // the restore the row is SCHEDULED, so the only money-moving branch
    // reachable without a paidAmount cannot fire on the clearing write.
    expect(before.status).toBe('SCHEDULED')
    expect(before.cost?.toNumber()).toBe(RECORD_2_TYPED_COST)

    // Read BEFORE the clearing write, because every G7 case runs that write in
    // its own beforeAll: a test body can only ever see the after-state.
    const itemChargeBefore = await itemChargeFor(fixture.patientId, fixture.linkedItemId)
    const recorded = await getAppointmentById(tenantId, fixture.appointmentId)
    const paymentBefore = await paymentIdentityFor(fixture.appointmentId)
    const eventsBefore = paymentBefore
      ? await prisma.patientPaymentEvent.count({ where: { paymentId: paymentBefore.id } })
      : 0
    const paymentCountBefore = await prisma.patientPayment.count({
      where: { tenantId, patientId: fixture.patientId },
    })

    return {
      ...fixture,
      isPaidBefore: before.isPaid,
      itemChargeBefore,
      hasRecordedPaymentBefore: !!recorded?.hasRecordedPayment,
      paymentBefore,
      eventsBefore,
      paymentCountBefore,
    }
  }

  type Record2Fixture = Awaited<ReturnType<typeof buildRecord2Shape>>

  /** The falsifier, as assertions: nothing about the payment may have moved. */
  async function expectPaymentUntouched(fixture: Record2Fixture, expectedAmount: number | null) {
    const row = await paymentRowFor(fixture.appointmentId)
    if (expectedAmount === null) {
      expect(row).toBeNull()
    } else {
      expect(row).toEqual({
        kind: 'APPOINTMENT',
        isActive: true,
        amount: expectedAmount,
        appointmentId: fixture.appointmentId,
      })
    }
    // No payment invented, and none destroyed.
    expect(
      await prisma.patientPayment.count({ where: { tenantId, patientId: fixture.patientId } })
    ).toBe(fixture.paymentCountBefore)
    // Nothing reverted to ADVANCE: that is what a `cancelledNow` would do, and
    // it is the money move the SCHEDULED write must not make.
    expect(
      await prisma.patientPayment.count({
        where: { tenantId, patientId: fixture.patientId, kind: 'ADVANCE' },
      })
    ).toBe(0)
    if (fixture.paymentBefore) {
      // IDENTITY, not field values: a deleted-and-recreated field-identical row
      // already left this suite green once in this task.
      const identity = await prisma.patientPayment.findFirstOrThrow({
        where: { tenantId, appointmentId: fixture.appointmentId },
        select: { id: true, createdAt: true },
      })
      expect(identity.id).toBe(fixture.paymentBefore.id)
      expect(identity.createdAt.getTime()).toBe(fixture.paymentBefore.createdAt.getTime())
      expect(fixture.eventsBefore).toBeGreaterThan(0)
      expect(
        await prisma.patientPaymentEvent.count({ where: { paymentId: fixture.paymentBefore.id } })
      ).toBe(fixture.eventsBefore)
    }
  }

  /** The cost is gone and the item bills — the two halves of step 3 itself. */
  async function expectStepThreeApplied(fixture: Record2Fixture) {
    expect(
      (
        await prisma.appointment.findUniqueOrThrow({
          where: { id: fixture.appointmentId },
          select: { cost: true },
        })
      ).cost
    ).toBeNull()
    expect(await itemChargeFor(fixture.patientId, fixture.linkedItemId)).toBe(RECORD_2_ITEM_PRICE)
    expect(await executedLinkCount(fixture.linkedItemId)).toBe(1)
  }

  describe('G7-A: the full edit-modal payload clears the Costo of a paid restored visit (record 2)', () => {
    let fixture: Record2Fixture
    let refused: string | null

    beforeAll(async () => {
      fixture = await buildRecord2Shape({
        label: 'G7-A',
        unlinkedPrice: 3100,
        paidAmount: RECORD_2_TYPED_COST,
        scheduleUnlinkedItem: false,
      })
      const payload = await editModalPayload({
        appointmentId: fixture.appointmentId,
        status: 'SCHEDULED',
        budgetItemIds: [],
      })
      refused = (await routePutAppointment(fixture.appointmentId, payload)).refused
    })

    it('BEFORE: the record really is record 2 — isPaid, typed 1500 billing, item at 0', () => {
      expect(fixture.isPaidBefore).toBe(true)
      expect(fixture.itemChargeBefore).toBe(0)
      expect(fixture.paymentCountBefore).toBe(1)
    })

    it('the full payload is NOT refused: no CANNOT_UNMARK_PAID, no link error', () => {
      expect(refused).toBeNull()
    })

    it('the cost is null afterwards and the item bills 3000 through its surviving EXECUTED link', async () => {
      await expectStepThreeApplied(fixture)
    })

    it('the paid payment is the SAME ROW, still APPOINTMENT at 1500, with its events intact', async () => {
      await expectPaymentUntouched(fixture, RECORD_2_TYPED_COST)
    })

    it('neither money-moving branch fired: the row stayed SCHEDULED, and the costless visit reads unpaid', async () => {
      const after = await prisma.appointment.findUniqueOrThrow({
        where: { id: fixture.appointmentId },
        select: { status: true, isPaid: true },
      })
      // `cancelledNow` would have written an ADVANCE and a CANCELLED status;
      // `restoredNow` needs a CANCELLED row to start from. The status here and
      // the untouched payment above show neither ran. isPaid is false for a
      // different reason: the visit no longer has a cost, so the recalculation
      // clears its flag (#806).
      expect(after.status).toBe('SCHEDULED')
      expect(after.isPaid).toBe(false)
    })

    it('the balance is the item price against the same 1500 paid: 3000 - 1500 = 1500 outstanding', async () => {
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: RECORD_2_ITEM_PRICE,
        totalPaid: RECORD_2_TYPED_COST,
        outstanding: 1500,
        credit: 0,
      })
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({ id: fixture.linkedItemId, type: 'budgetItem' })
    })
  })

  describe('G7-B (axis a): the cost-only payload reaches the same end state', () => {
    let fixture: Record2Fixture
    let refused: string | null

    beforeAll(async () => {
      fixture = await buildRecord2Shape({
        label: 'G7-B',
        unlinkedPrice: 3200,
        paidAmount: RECORD_2_TYPED_COST,
        scheduleUnlinkedItem: false,
      })
      const result = await updateAppointment(
        tenantId,
        fixture.appointmentId,
        { cost: null },
        null
      )
      refused = result.error?.code ?? null
    })

    it('not refused, cost null, item bills 3000 — the full payload of G7-A is no worse', async () => {
      expect(refused).toBeNull()
      await expectStepThreeApplied(fixture)
    })

    it('and the payment is equally untouched', async () => {
      await expectPaymentUntouched(fixture, RECORD_2_TYPED_COST)
    })
  })

  describe('G7-C (axis b): isPaid FALSE with a payment present — the full payload still applies', () => {
    let fixture: Record2Fixture
    let refused: string | null

    beforeAll(async () => {
      fixture = await buildRecord2Shape({
        label: 'G7-C',
        unlinkedPrice: 3300,
        paidAmount: 500,
        scheduleUnlinkedItem: false,
      })
      const payload = await editModalPayload({
        appointmentId: fixture.appointmentId,
        status: 'SCHEDULED',
        budgetItemIds: [],
      })
      refused = (await routePutAppointment(fixture.appointmentId, payload)).refused
    })

    it('BEFORE: a payment of 500 is present, the record is NOT paid, and the item reads 0', () => {
      expect(fixture.isPaidBefore).toBe(false)
      expect(fixture.paymentCountBefore).toBe(1)
      expect(fixture.itemChargeBefore).toBe(0)
    })

    it('not refused, cost null, item bills 3000, payment of 500 untouched', async () => {
      expect(refused).toBeNull()
      await expectStepThreeApplied(fixture)
      await expectPaymentUntouched(fixture, 500)
    })

    it('the balance is 3000 of debt against the 500 paid', async () => {
      expect(await balance(fixture.patientId)).toEqual({
        totalDebt: RECORD_2_ITEM_PRICE,
        totalPaid: 500,
        outstanding: 2500,
        credit: 0,
      })
    })
  })

  describe('G7-D (axis c): with a live SCHEDULED link, budgetItemIds [] DOES remove it', () => {
    let fixture: Record2Fixture
    let refused: string | null

    beforeAll(async () => {
      fixture = await buildRecord2Shape({
        label: 'G7-D',
        unlinkedPrice: 3400,
        paidAmount: RECORD_2_TYPED_COST,
        scheduleUnlinkedItem: true,
      })
      const payload = await editModalPayload({
        appointmentId: fixture.appointmentId,
        status: 'SCHEDULED',
        budgetItemIds: [],
      })
      refused = (await routePutAppointment(fixture.appointmentId, payload)).refused
    })

    it('KNOWN POSITIVE: the empty replace-set really is read — the SCHEDULED link is gone and its item is PENDING again', async () => {
      expect(refused).toBeNull()
      expect(await scheduledLinkCount(fixture.unlinkedItemId)).toBe(0)
      expect(
        (
          await prisma.budgetItem.findUniqueOrThrow({
            where: { id: fixture.unlinkedItemId },
            select: { status: true },
          })
        ).status
      ).toBe('PENDING')
    })

    it('and the stranded EXECUTED link survives it, so the item still bills 3000', async () => {
      await expectStepThreeApplied(fixture)
    })

    it('the payment is untouched by the link write either', async () => {
      await expectPaymentUntouched(fixture, RECORD_2_TYPED_COST)
    })
  })

  describe('G7-E (axis d): status CANCELLED fires the release branch and moves the money', () => {
    let fixture: Record2Fixture
    let refused: string | null

    beforeAll(async () => {
      fixture = await buildRecord2Shape({
        label: 'G7-E',
        unlinkedPrice: 3500,
        paidAmount: RECORD_2_TYPED_COST,
        scheduleUnlinkedItem: true,
      })
      // The set PRESERVES the SCHEDULED link, so anything that removes it
      // below can only be the route's CANCELLED release branch.
      const payload = await editModalPayload({
        appointmentId: fixture.appointmentId,
        status: 'CANCELLED',
        budgetItemIds: [fixture.unlinkedItemId],
      })
      refused = (await routePutAppointment(fixture.appointmentId, payload)).refused
    })

    it('the release branch FIRED: the SCHEDULED link the payload asked to keep is gone', async () => {
      expect(refused).toBeNull()
      expect(await scheduledLinkCount(fixture.unlinkedItemId)).toBe(0)
    })

    it('and even so the EXECUTED link survives: the branch touches SCHEDULED links only', async () => {
      expect(await executedLinkCount(fixture.linkedItemId)).toBe(1)
    })

    it('THIS is the variant that moves money: the payment reverts to ADVANCE and isPaid is cleared', async () => {
      const row = await paymentRowFor(fixture.appointmentId)
      expect(row).toEqual({
        kind: 'ADVANCE',
        isActive: true,
        amount: RECORD_2_TYPED_COST,
        appointmentId: fixture.appointmentId,
      })
      expect(
        (
          await prisma.appointment.findUniqueOrThrow({
            where: { id: fixture.appointmentId },
            select: { status: true, isPaid: true },
          })
        ).isPaid
      ).toBe(false)
      // So G7-A's "still APPOINTMENT" assertion is not green because nothing in
      // this code path can ever change that column.
    })
  })

  describe('G7-F (paidAmount axis, absent): on a record with hasRecordedPayment FALSE, no payment is invented', () => {
    let fixture: Record2Fixture
    let refused: string | null

    beforeAll(async () => {
      fixture = await buildRecord2Shape({
        label: 'G7-F',
        unlinkedPrice: 3600,
        paidAmount: null,
        scheduleUnlinkedItem: false,
      })
      const payload = await editModalPayload({
        appointmentId: fixture.appointmentId,
        status: 'SCHEDULED',
        budgetItemIds: [],
      })
      refused = (await routePutAppointment(fixture.appointmentId, payload)).refused
    })

    it('BEFORE: hasRecordedPayment is false, so the Pagado field is NOT locked by the API', () => {
      // The input registers { disabled: !!appointment.hasRecordedPayment }.
      // Record 2's APPOINTMENT-kind payment is inactive/REVERSED in
      // production, so this is its real state: the field is editable and
      // leaving it empty is the operator's doing, not the UI's.
      expect(fixture.hasRecordedPaymentBefore).toBe(false)
      expect(fixture.paymentCountBefore).toBe(0)
    })

    it('with the paidAmount key ABSENT the write creates nothing and clears the cost', async () => {
      expect(refused).toBeNull()
      await expectStepThreeApplied(fixture)
      await expectPaymentUntouched(fixture, null)
    })
  })

  describe('G7-G (paidAmount axis, typed): a typed Pagado DOES create a payment — the hazard', () => {
    let fixture: Record2Fixture
    let refused: string | null

    beforeAll(async () => {
      fixture = await buildRecord2Shape({
        label: 'G7-G',
        unlinkedPrice: 3700,
        paidAmount: null,
        scheduleUnlinkedItem: false,
      })
      const payload = await editModalPayload({
        appointmentId: fixture.appointmentId,
        status: 'SCHEDULED',
        budgetItemIds: [],
        typedPaidAmount: 500,
      })
      refused = (await routePutAppointment(fixture.appointmentId, payload)).refused
    })

    it('a payment of 500 appears, which is why the runbook must say to leave the field empty', async () => {
      expect(refused).toBeNull()
      expect(
        await prisma.patientPayment.count({ where: { tenantId, patientId: fixture.patientId } })
      ).toBe(1)
      expect(await paymentRowFor(fixture.appointmentId)).toEqual({
        kind: 'APPOINTMENT',
        isActive: true,
        amount: 500,
        appointmentId: fixture.appointmentId,
      })
      // So G7-F's "no payment invented" is not green for want of a code path
      // that could invent one.
    })

    it('the cost clearing itself still applies on this variant', async () => {
      await expectStepThreeApplied(fixture)
    })
  })

  describe('G7-H: VACUITY — with the clearing write omitted, the item does not bill 3000', () => {
    let fixture: Record2Fixture

    beforeAll(async () => {
      fixture = await buildRecord2Shape({
        label: 'G7-H',
        unlinkedPrice: 3800,
        paidAmount: RECORD_2_TYPED_COST,
        scheduleUnlinkedItem: false,
      })
      // Deliberately NO updateAppointment: only the link half of the route's
      // sequence runs, so nothing clears the typed cost.
      const released = await setAppointmentBudgetItems(tenantId, fixture.appointmentId, [], null)
      expect(released.success).toBe(true)
    })

    it('the same reader G7-A uses returns 0 for the item, and the typed 1500 is the charge', async () => {
      expect(await itemChargeFor(fixture.patientId, fixture.linkedItemId)).toBe(0)
      expect(
        (
          await prisma.appointment.findUniqueOrThrow({
            where: { id: fixture.appointmentId },
            select: { cost: true },
          })
        ).cost?.toNumber()
      ).toBe(RECORD_2_TYPED_COST)
      const billable = await listBillableItems(tenantId, fixture.patientId)
      expect(billable).toHaveLength(1)
      expect(billable[0]).toMatchObject({
        id: fixture.appointmentId,
        type: 'appointment',
        cost: RECORD_2_TYPED_COST,
      })
    })
  })
})
