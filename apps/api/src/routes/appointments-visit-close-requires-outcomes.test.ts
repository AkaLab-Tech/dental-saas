/**
 * Task #729, PR 6: a visit cannot be closed while work scheduled at it is
 * unanswered.
 *
 * States are reached through the real routes. The two direct prisma writes are
 * flagged where they occur: forcing a visit to COMPLETED to build a visit that
 * was closed before this rule existed (the routes can no longer produce it),
 * and the census query, which reads the table on purpose. Synthetic figures only.
 *
 *   AC 3     - each completion path refuses an unanswered close and leaves no census row
 *   AC 1     - every required work answered closes; one missing is refused with nothing written
 *   AC 4     - an already-COMPLETED visit with a null-outcome link is not refused when re-saved
 *   decision 9 - an already-COMPLETED visit takes no new work; a transition may carry work
 *              executed at another active visit
 *   shared definition - work EXECUTED on an active visit is not required; on a deleted visit it is
 *   legacy ids - executedBudgetItemIds counts as an EXECUTED answer
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { api } from '../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword } from '../services/auth.service.js'
import { generateToken } from '../test/tokens.js'

describe('Task #729: closing a visit requires an answer for every scheduled work', () => {
  let tenantId: string
  let adminToken: string
  let doctorId: string
  let dayOffset = 1
  let patientSeq = 0
  const suffix = Date.now()

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({
      data: { name: 'Test Clinic Visit Close', slug: `test-clinic-visit-close-${suffix}` },
    })
    tenantId = tenant.id
    const admin = await prisma.user.create({
      data: {
        email: `admin-visit-close-${suffix}@test.com`,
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
          firstName: 'Dr. Close',
          lastName: 'Doctor',
          email: `doctor-visit-close-${suffix}@test.com`,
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

  const auth = (r: ReturnType<ReturnType<typeof api>['put']>) => r.set('Authorization', `Bearer ${adminToken}`)
  const post = (path: string, body: Record<string, unknown>) => auth(api().post(path)).send(body)
  const put = (path: string, body: Record<string, unknown>) => auth(api().put(path)).send(body)
  const del = (path: string) => auth(api().delete(path))

  async function newPatient(): Promise<string> {
    patientSeq += 1
    return (
      await prisma.patient.create({
        data: { tenantId, firstName: 'Fixture', lastName: `Close${suffix}-${patientSeq}` },
      })
    ).id
  }

  function slot() {
    const start = new Date()
    start.setDate(start.getDate() + dayOffset++)
    start.setHours(10, 0, 0, 0)
    return { startTime: start.toISOString(), endTime: new Date(start.getTime() + 30 * 60 * 1000).toISOString() }
  }

  async function seedItems(patientId: string, prices: number[]): Promise<string[]> {
    const budget = await prisma.budget.create({
      data: { tenantId, patientId, status: 'APPROVED', isActive: true },
    })
    const ids: string[] = []
    for (const [i, price] of prices.entries()) {
      ids.push(
        (
          await prisma.budgetItem.create({
            data: {
              budgetId: budget.id,
              description: `item ${i} ${price}`,
              unitPrice: price,
              totalPrice: price,
              quantity: 1,
              order: i,
              status: 'PENDING',
            },
          })
        ).id
      )
    }
    return ids
  }

  async function newVisit(patientId: string, extra: Record<string, unknown> = {}): Promise<string> {
    const res = await post('/api/appointments', { patientId, doctorId, ...slot(), ...extra })
    expect(res.status).toBe(201)
    return res.body.data.id as string
  }

  /** A visit with `prices.length` works scheduled at it (association through the real PUT). */
  async function scheduledVisit(prices: number[]) {
    const patientId = await newPatient()
    const items = await seedItems(patientId, prices)
    const appointmentId = await newVisit(patientId)
    expect((await put(`/api/appointments/${appointmentId}`, { budgetItemIds: items })).status).toBe(200)
    return { patientId, appointmentId, items }
  }

  /** Schedule an item that already has a budget onto one more visit of the same patient. */
  async function scheduleAlso(patientId: string, items: string[]) {
    const appointmentId = await newVisit(patientId)
    expect((await put(`/api/appointments/${appointmentId}`, { budgetItemIds: items })).status).toBe(200)
    return appointmentId
  }

  const itemStatus = async (id: string) => (await prisma.budgetItem.findUniqueOrThrow({ where: { id } })).status
  const visitRow = (id: string) => prisma.appointment.findUniqueOrThrow({ where: { id } })
  const linksOf = (appointmentId: string) =>
    prisma.budgetItemAppointment.findMany({
      where: { appointmentId },
      select: { budgetItemId: true, role: true, outcome: true },
      orderBy: [{ budgetItemId: 'asc' }, { role: 'asc' }],
    })

  /**
   * The census: SCHEDULED links with no stated outcome (an answered PENDING / IN_PROGRESS
   * link is not unanswered) on a COMPLETED active visit of this tenant whose item
   * holds no EXECUTED link on any active appointment. Direct read, on purpose.
   */
  async function censusUnansweredCount(): Promise<number> {
    const links = await prisma.budgetItemAppointment.findMany({
      where: { role: 'SCHEDULED', outcome: null, appointment: { tenantId, isActive: true, status: 'COMPLETED' } },
      select: { budgetItemId: true },
    })
    let unanswered = 0
    for (const { budgetItemId } of links) {
      const executed = await prisma.budgetItemAppointment.count({
        where: { budgetItemId, role: 'EXECUTED', appointment: { isActive: true } },
      })
      if (!executed) unanswered += 1
    }
    return unanswered
  }

  /** Build a visit closed before this rule existed. Direct write: no route can produce it now. */
  async function forceCompleted(appointmentId: string) {
    await prisma.appointment.update({ where: { id: appointmentId }, data: { status: 'COMPLETED' } })
  }

  // ==========================================================================
  // AC 3 - no completion path leaves unanswered work on a COMPLETED visit
  // ==========================================================================
  describe('AC 3: each completion path refuses an unanswered close', () => {
    it('bare mark-done with no outcomes: 400 VISIT_OUTCOMES_REQUIRED, nothing closed', async () => {
      const { appointmentId, items } = await scheduledVisit([2500, 1500])

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {})

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')
      expect(await censusUnansweredCount()).toBe(0)
      expect((await visitRow(appointmentId)).status).not.toBe('COMPLETED')
      expect(await itemStatus(items[0])).toBe('SCHEDULED')
    })

    it('transaction-branch mark-done with a partial set: 400, census 0, nothing written', async () => {
      const { appointmentId, items } = await scheduledVisit([2500, 1500])

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
        outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }],
      })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')
      expect(await censusUnansweredCount()).toBe(0)
      expect((await visitRow(appointmentId)).status).not.toBe('COMPLETED')
    })

    it("PUT /:id to COMPLETED with the edit form's payload (status + full budgetItemIds, no outcomes): 400, census 0", async () => {
      const { appointmentId, items } = await scheduledVisit([2500, 1500])

      const res = await put(`/api/appointments/${appointmentId}`, { status: 'COMPLETED', budgetItemIds: items })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')
      expect(await censusUnansweredCount()).toBe(0)
      expect((await visitRow(appointmentId)).status).not.toBe('COMPLETED')
    })

    it('POST / with status COMPLETED and budgetItemIds: 400, census 0, no visit created', async () => {
      const patientId = await newPatient()
      const items = await seedItems(patientId, [2500, 1500])

      const res = await post('/api/appointments', {
        patientId,
        doctorId,
        ...slot(),
        status: 'COMPLETED',
        budgetItemIds: items,
      })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')
      expect(await censusUnansweredCount()).toBe(0)
      expect(await prisma.appointment.count({ where: { tenantId, patientId } })).toBe(0)
      expect(await prisma.budgetItemAppointment.count({ where: { budgetItemId: { in: items } } })).toBe(0)
    })
  })

  // ==========================================================================
  // AC 1 - every required work answered closes; one missing is refused whole
  // ==========================================================================
  describe('AC 1: outcomes cover every required work', () => {
    it('an outcome for every scheduled work closes the visit', async () => {
      const { appointmentId, items } = await scheduledVisit([2500, 1500, 900])

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
        outcomes: [
          { itemId: items[0], outcome: 'EXECUTED' },
          { itemId: items[1], outcome: 'IN_PROGRESS' },
          { itemId: items[2], outcome: 'PENDING' },
        ],
      })

      expect(res.status).toBe(200)
      expect((await visitRow(appointmentId)).status).toBe('COMPLETED')
      expect(await itemStatus(items[0])).toBe('EXECUTED')
      expect(await itemStatus(items[1])).toBe('IN_PROGRESS')
      expect(await itemStatus(items[2])).toBe('PENDING')
    })

    it('one work missing: refused, the visit is not COMPLETED, no outcome and no item status was written', async () => {
      const { appointmentId, items } = await scheduledVisit([2500, 1500, 900])
      const before = await linksOf(appointmentId)

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
        outcomes: [
          { itemId: items[0], outcome: 'EXECUTED' },
          { itemId: items[1], outcome: 'IN_PROGRESS' },
        ],
      })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')
      expect((await visitRow(appointmentId)).status).not.toBe('COMPLETED')
      expect(await linksOf(appointmentId)).toEqual(before)
      expect(before.every((l) => l.role === 'SCHEDULED' && l.outcome === null)).toBe(true)
      expect(await Promise.all(items.map(itemStatus))).toEqual(['SCHEDULED', 'SCHEDULED', 'SCHEDULED'])
    })
  })

  // ==========================================================================
  // AC 4 - a visit closed before this rule keeps saving
  // ==========================================================================
  describe('AC 4: an already-COMPLETED visit with a null-outcome link is not refused (green before and after)', () => {
    it('saving it with status COMPLETED and its unchanged budgetItemIds succeeds', async () => {
      const { appointmentId, items } = await scheduledVisit([2500])
      await forceCompleted(appointmentId)

      const res = await put(`/api/appointments/${appointmentId}`, {
        status: 'COMPLETED',
        budgetItemIds: items,
        notes: 'edited after close',
      })

      expect(res.status).toBe(200)
      const row = await visitRow(appointmentId)
      expect(row.status).toBe('COMPLETED')
      expect(row.notes).toBe('edited after close')
      expect(await linksOf(appointmentId)).toEqual([
        { budgetItemId: items[0], role: 'SCHEDULED', outcome: null },
      ])
    })

    it('removing a work from it is not refused', async () => {
      const { appointmentId, items } = await scheduledVisit([2500, 1500])
      await forceCompleted(appointmentId)

      const res = await put(`/api/appointments/${appointmentId}`, {
        status: 'COMPLETED',
        budgetItemIds: [items[0]],
      })

      expect(res.status).toBe(200)
      expect((await linksOf(appointmentId)).map((l) => l.budgetItemId)).toEqual([items[0]])
    })
  })

  // ==========================================================================
  // Decision 9
  // ==========================================================================
  describe('decision 9: no new work on a COMPLETED visit', () => {
    it('adding a work is refused with VISIT_ALREADY_COMPLETED and changes nothing', async () => {
      const { patientId, appointmentId, items } = await scheduledVisit([2500])
      const [extra] = await seedItems(patientId, [700])
      await forceCompleted(appointmentId)
      const rowBefore = await visitRow(appointmentId)
      const linksBefore = await linksOf(appointmentId)

      const res = await put(`/api/appointments/${appointmentId}`, {
        status: 'COMPLETED',
        notes: 'must not be saved',
        budgetItemIds: [...items, extra],
      })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VISIT_ALREADY_COMPLETED')
      const rowAfter = await visitRow(appointmentId)
      expect(rowAfter.status).toBe('COMPLETED')
      expect(rowAfter.notes).toBe(rowBefore.notes)
      expect(rowAfter.updatedAt).toEqual(rowBefore.updatedAt)
      expect(await linksOf(appointmentId)).toEqual(linksBefore)
      expect(await itemStatus(extra)).toBe('PENDING')
    })

    it('a transition (status was not COMPLETED) carrying a work executed at another active visit succeeds, with no partial write', async () => {
      const { patientId, appointmentId: first, items } = await scheduledVisit([2500, 1500])
      // The same two works are also scheduled at a second visit, then executed at the first.
      const second = await scheduleAlso(patientId, items)
      expect(
        (
          await put(`/api/appointments/${first}/mark-done`, {
            outcomes: [
              { itemId: items[0], outcome: 'EXECUTED' },
              { itemId: items[1], outcome: 'EXECUTED' },
            ],
          })
        ).status
      ).toBe(200)
      expect((await visitRow(second)).status).not.toBe('COMPLETED')

      const res = await put(`/api/appointments/${second}`, {
        status: 'COMPLETED',
        notes: 'closed at the second visit',
        budgetItemIds: items,
      })

      expect(res.status).toBe(200)
      const row = await visitRow(second)
      expect(row.status).toBe('COMPLETED')
      expect(row.notes).toBe('closed at the second visit')
      expect((await linksOf(second)).map((l) => l.role)).toEqual(['SCHEDULED', 'SCHEDULED'])
      expect(await censusUnansweredCount()).toBe(0)
    })
  })

  // Found by probing: the replace-set is refused AFTER updateAppointment has written.
  describe('decision 9: a refused replace-set must not leave the visit COMPLETED', () => {
    it('a transition whose replace-set swaps scheduled work for an ineligible executed one leaves no COMPLETED visit with unanswered work', async () => {
      const { patientId, appointmentId: first, items: executed } = await scheduledVisit([2500, 1500])
      expect(
        (
          await put(`/api/appointments/${first}/mark-done`, {
            outcomes: [
              { itemId: executed[0], outcome: 'EXECUTED' },
              { itemId: executed[1], outcome: 'PENDING' },
            ],
          })
        ).status
      ).toBe(200)
      // A second visit holds a still-unanswered work.
      const [open] = await seedItems(patientId, [900])
      const second = await newVisit(patientId)
      expect((await put(`/api/appointments/${second}`, { budgetItemIds: [open] })).status).toBe(200)

      // Replace-set: drop the open work, add one executed elsewhere (refused by the association rule).
      const res = await put(`/api/appointments/${second}`, {
        status: 'COMPLETED',
        notes: 'must not stick',
        budgetItemIds: [executed[0]],
      })

      expect(res.status).toBe(400)
      expect(await censusUnansweredCount()).toBe(0)
      const row = await visitRow(second)
      expect(row.status).not.toBe('COMPLETED')
      expect(row.notes).not.toBe('must not stick')
      expect((await linksOf(second)).map((l) => l.budgetItemId)).toEqual([open])
    })
  })

  // ==========================================================================
  // Shared definition of "already executed"
  // ==========================================================================
  describe('shared definition: executed on an ACTIVE visit is not required, on a deleted one it is', () => {
    /** Two works scheduled at two visits; the first visit executes only `items[0]`'s twin below. */
    async function twoVisitsOneExecuted() {
      const { patientId, appointmentId: first, items } = await scheduledVisit([2500, 1500])
      const second = await scheduleAlso(patientId, items)
      // Work 0 is executed at the first visit; work 1 is answered there as not done.
      expect(
        (
          await put(`/api/appointments/${first}/mark-done`, {
            outcomes: [
              { itemId: items[0], outcome: 'EXECUTED' },
              { itemId: items[1], outcome: 'PENDING' },
            ],
          })
        ).status
      ).toBe(200)
      return { first, second, items }
    }

    it('bare mark-done: the work executed at the other active visit does not block; the other work does', async () => {
      const { second, items } = await twoVisitsOneExecuted()

      // Work 1 is still required at the second visit: a bare close is refused.
      const refused = await put(`/api/appointments/${second}/mark-done`, {})
      expect(refused.status).toBe(400)
      expect(refused.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')

      // Answering only work 1 is enough: work 0 (executed elsewhere) is not required.
      const ok = await put(`/api/appointments/${second}/mark-done`, {
        outcomes: [{ itemId: items[1], outcome: 'PENDING' }],
      })
      expect(ok.status).toBe(200)
      expect((await visitRow(second)).status).toBe('COMPLETED')
    })

    it('a visit whose only work was executed elsewhere closes bare', async () => {
      const { patientId, appointmentId: first, items } = await scheduledVisit([2500])
      const second = await scheduleAlso(patientId, items)
      expect(
        (await put(`/api/appointments/${first}/mark-done`, { outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }] }))
          .status
      ).toBe(200)

      const res = await put(`/api/appointments/${second}/mark-done`, {})

      expect(res.status).toBe(200)
      expect((await visitRow(second)).status).toBe('COMPLETED')
    })

    it('PUT /:id to COMPLETED: the work executed at another active visit does not block', async () => {
      const { patientId, appointmentId: first, items } = await scheduledVisit([2500])
      const second = await scheduleAlso(patientId, items)
      expect(
        (await put(`/api/appointments/${first}/mark-done`, { outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }] }))
          .status
      ).toBe(200)

      const res = await put(`/api/appointments/${second}`, { status: 'COMPLETED', budgetItemIds: items })

      expect(res.status).toBe(200)
      expect((await visitRow(second)).status).toBe('COMPLETED')
    })

    it('POST / to COMPLETED: the pre-check does not name executed-elsewhere work as the reason (the association rule still applies)', async () => {
      const { appointmentId: first, patientId, items } = await scheduledVisit([2500])
      expect(
        (await put(`/api/appointments/${first}/mark-done`, { outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }] }))
          .status
      ).toBe(200)

      const res = await post('/api/appointments', {
        patientId,
        doctorId,
        ...slot(),
        status: 'COMPLETED',
        budgetItemIds: items,
      })

      // Not VISIT_OUTCOMES_REQUIRED: the budget is COMPLETED once its only item is
      // executed, and the association rule (which predates this change) refuses it.
      expect(res.status).toBe(400)
      expect(res.body.error.code).not.toBe('VISIT_OUTCOMES_REQUIRED')
      expect(res.body.error.code).toBe('BUDGET_NOT_ASSOCIABLE')
    })

    it('with the executing visit soft-deleted the work IS required again (mark-done and PUT)', async () => {
      const { patientId, appointmentId: first, items } = await scheduledVisit([2500])
      const second = await scheduleAlso(patientId, items)
      const third = await scheduleAlso(patientId, items)
      expect(
        (await put(`/api/appointments/${first}/mark-done`, { outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }] }))
          .status
      ).toBe(200)
      expect((await del(`/api/appointments/${first}`)).status).toBe(200)
      // The EXECUTED link stays on the inactive visit, so it no longer counts.
      expect(
        await prisma.budgetItemAppointment.count({
          where: { budgetItemId: items[0], role: 'EXECUTED', appointment: { isActive: true } },
        })
      ).toBe(0)

      const viaMarkDone = await put(`/api/appointments/${second}/mark-done`, {})
      expect(viaMarkDone.status).toBe(400)
      expect(viaMarkDone.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')

      const viaPut = await put(`/api/appointments/${third}`, { status: 'COMPLETED', budgetItemIds: items })
      expect(viaPut.status).toBe(400)
      expect(viaPut.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')
      expect((await visitRow(second)).status).not.toBe('COMPLETED')
      expect((await visitRow(third)).status).not.toBe('COMPLETED')
    })
  })

  // ==========================================================================
  // Tenant scoping and inactive visits: the close check must not leak state
  // ==========================================================================
  describe('close check is answered only for an active visit of the caller tenant', () => {
    let otherTenantId = ''
    const otherSuffix = `${suffix}-other`

    afterEach(async () => {
      if (!otherTenantId) return
      await prisma.appointment.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.budget.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.patient.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.doctor.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.tenant.delete({ where: { id: otherTenantId } }).catch(() => {})
      otherTenantId = ''
    })

    /** A visit of ANOTHER tenant with two unanswered scheduled works. Direct writes: the caller cannot build it. */
    async function foreignScheduledVisit() {
      const tenant = await prisma.tenant.create({
        data: { name: 'Test Clinic Other', slug: `test-clinic-other-${otherSuffix}` },
      })
      otherTenantId = tenant.id
      const otherDoctor = await prisma.doctor.create({
        data: {
          tenantId: otherTenantId,
          firstName: 'Dr. Other',
          lastName: 'Doctor',
          email: `doctor-other-${otherSuffix}@test.com`,
          specialty: 'General Dentistry',
        },
      })
      const patient = await prisma.patient.create({
        data: { tenantId: otherTenantId, firstName: 'Fixture', lastName: `Other${otherSuffix}` },
      })
      const budget = await prisma.budget.create({
        data: { tenantId: otherTenantId, patientId: patient.id, status: 'APPROVED', isActive: true },
      })
      const items: string[] = []
      for (const [i, price] of [2500, 1500].entries()) {
        items.push(
          (
            await prisma.budgetItem.create({
              data: {
                budgetId: budget.id,
                description: `other item ${i}`,
                unitPrice: price,
                totalPrice: price,
                quantity: 1,
                order: i,
                status: 'SCHEDULED',
              },
            })
          ).id
        )
      }
      const { startTime, endTime } = slot()
      const visit = await prisma.appointment.create({
        data: {
          tenantId: otherTenantId,
          patientId: patient.id,
          doctorId: otherDoctor.id,
          startTime: new Date(startTime),
          endTime: new Date(endTime),
        },
      })
      for (const budgetItemId of items) {
        await prisma.budgetItemAppointment.create({
          data: { budgetItemId, appointmentId: visit.id, role: 'SCHEDULED' },
        })
      }
      return { appointmentId: visit.id, items }
    }

    it("a bare mark-done on another tenant's visit with unanswered work answers 404 and writes nothing", async () => {
      const { appointmentId, items } = await foreignScheduledVisit()
      const rowBefore = await visitRow(appointmentId)
      const linksBefore = await linksOf(appointmentId)
      expect(linksBefore).toHaveLength(2)

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {})

      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('NOT_FOUND')
      expect(await visitRow(appointmentId)).toEqual(rowBefore)
      expect(await linksOf(appointmentId)).toEqual(linksBefore)
      expect(await Promise.all(items.map(itemStatus))).toEqual(['SCHEDULED', 'SCHEDULED'])
    })

    it("the transaction branch (outcomes / legacy ids) on another tenant's visit answers 404 and writes nothing", async () => {
      const { appointmentId, items } = await foreignScheduledVisit()
      const rowBefore = await visitRow(appointmentId)
      const linksBefore = await linksOf(appointmentId)

      const viaOutcomes = await put(`/api/appointments/${appointmentId}/mark-done`, {
        outcomes: [{ itemId: items[0], outcome: 'EXECUTED' }],
      })
      const viaLegacy = await put(`/api/appointments/${appointmentId}/mark-done`, {
        executedBudgetItemIds: [items[0]],
      })

      expect(viaOutcomes.status).toBe(404)
      expect(viaLegacy.status).toBe(404)
      expect(await visitRow(appointmentId)).toEqual(rowBefore)
      expect(await linksOf(appointmentId)).toEqual(linksBefore)
      expect(await Promise.all(items.map(itemStatus))).toEqual(['SCHEDULED', 'SCHEDULED'])
    })

    it('a bare mark-done on a soft-deleted visit of the own tenant with unanswered work answers ALREADY_INACTIVE, not VISIT_OUTCOMES_REQUIRED', async () => {
      const { appointmentId } = await scheduledVisit([2500, 1500])
      // Direct write: the DELETE route also drops the scheduled links, and the case under
      // test is a deleted visit that still holds them (e.g. restored data).
      await prisma.appointment.update({ where: { id: appointmentId }, data: { isActive: false } })
      expect(await linksOf(appointmentId)).toHaveLength(2)

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {})

      expect(res.body.error.code).toBe('ALREADY_INACTIVE')
      expect(res.status).toBe(400)
      expect((await visitRow(appointmentId)).status).not.toBe('COMPLETED')
    })
  })

  // ==========================================================================
  // Legacy executedBudgetItemIds
  // ==========================================================================
  describe('legacy executedBudgetItemIds counts as an EXECUTED answer', () => {
    it('sending only the checked ids is refused for the unchecked ones, and nothing is executed', async () => {
      const { appointmentId, items } = await scheduledVisit([2500, 1500])

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, { executedBudgetItemIds: [items[0]] })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')
      expect((await visitRow(appointmentId)).status).not.toBe('COMPLETED')
      expect(await itemStatus(items[0])).toBe('SCHEDULED')
      expect(await prisma.budgetItemAppointment.count({ where: { appointmentId, role: 'EXECUTED' } })).toBe(0)
    })

    it('checked ids plus an outcome for the rest closes the visit', async () => {
      const { appointmentId, items } = await scheduledVisit([2500, 1500])

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, {
        executedBudgetItemIds: [items[0]],
        outcomes: [{ itemId: items[1], outcome: 'PENDING' }],
      })

      expect(res.status).toBe(200)
      expect(await itemStatus(items[0])).toBe('EXECUTED')
      expect(await itemStatus(items[1])).toBe('PENDING')
    })

    it('every work ticked through the legacy ids alone closes the visit', async () => {
      const { appointmentId, items } = await scheduledVisit([2500, 1500])

      const res = await put(`/api/appointments/${appointmentId}/mark-done`, { executedBudgetItemIds: items })

      expect(res.status).toBe(200)
      expect(await itemStatus(items[0])).toBe('EXECUTED')
      expect(await itemStatus(items[1])).toBe('EXECUTED')
    })
  })
})
