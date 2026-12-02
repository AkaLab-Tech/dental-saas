import {
  prisma,
  Prisma,
  type BudgetItemAppointmentRole,
  type BudgetItemStatus,
} from '@dental/database'
import { isBudgetAssociable } from '@dental/shared'
import { logger } from '../utils/logger.js'
import { recalculateBudgetAggregates } from './budget.service.js'
import { recalculatePaidStatus } from './payment.service.js'

const BUDGET_ITEM_SUMMARY_SELECT = {
  id: true,
  budgetId: true,
  description: true,
  toothNumber: true,
  quantity: true,
  unitPrice: true,
  totalPrice: true,
  plannedAppointmentType: true,
  status: true,
  notes: true,
  order: true,
} as const satisfies Prisma.BudgetItemSelect

export type BudgetAppointmentErrorCode =
  | 'APPOINTMENT_NOT_FOUND'
  | 'ITEM_NOT_FOUND'
  | 'ITEM_NOT_ELIGIBLE'
  | 'BUDGET_NOT_ASSOCIABLE'
  | 'ITEM_NOT_ASSOCIATED'
  | 'VISIT_OUTCOMES_REQUIRED'
  | 'VISIT_ALREADY_COMPLETED'

export type AppointmentBudgetItemSummary = Prisma.BudgetItemGetPayload<{
  select: typeof BUDGET_ITEM_SUMMARY_SELECT
}> & {
  roles: BudgetItemAppointmentRole[]
  outcome: BudgetItemStatus | null
  /** An EXECUTED link on any active appointment, this visit included. */
  executedElsewhere: boolean
}

/** Internal control-flow error carrying a BudgetAppointmentErrorCode out of a $transaction rollback. */
class BudgetAppointmentServiceError extends Error {
  constructor(public readonly code: BudgetAppointmentErrorCode) {
    super(code)
    this.name = 'BudgetAppointmentServiceError'
  }
}

async function verifyAppointmentInTenant(
  tenantId: string,
  appointmentId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<boolean> {
  const appointment = await db.appointment.findFirst({
    where: { id: appointmentId, tenantId },
    select: { id: true },
  })
  return appointment !== null
}

/**
 * The ids among `itemIds` that hold an EXECUTED link on an active appointment
 * (any appointment, the one being edited included). The single definition of
 * "already executed"; reads through the client it is given.
 */
export async function itemsExecutedOnActiveVisit(
  db: Prisma.TransactionClient | typeof prisma,
  itemIds: string[]
): Promise<Set<string>> {
  if (!itemIds.length) return new Set()
  const links = await db.budgetItemAppointment.findMany({
    where: { budgetItemId: { in: itemIds }, role: 'EXECUTED', appointment: { isActive: true } },
    select: { budgetItemId: true },
  })
  return new Set(links.map((l) => l.budgetItemId))
}

/**
 * Load the budget items currently associated to an appointment, grouped by
 * item with every role (SCHEDULED and/or EXECUTED) they hold for it.
 * Not tenant-scoped on its own — callers must have already verified the
 * appointment belongs to the tenant.
 */
async function loadAppointmentBudgetItems(
  appointmentId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<AppointmentBudgetItemSummary[]> {
  const links = await db.budgetItemAppointment.findMany({
    where: { appointmentId },
    select: {
      role: true,
      outcome: true,
      budgetItem: { select: BUDGET_ITEM_SUMMARY_SELECT },
    },
  })

  const byItem = new Map<string, AppointmentBudgetItemSummary>()
  for (const link of links) {
    const existing = byItem.get(link.budgetItem.id)
    if (existing) {
      if (!existing.roles.includes(link.role)) existing.roles.push(link.role)
      existing.outcome ??= link.outcome
    } else {
      byItem.set(link.budgetItem.id, {
        ...link.budgetItem,
        roles: [link.role],
        outcome: link.outcome,
        executedElsewhere: false,
      })
    }
  }

  for (const id of await itemsExecutedOnActiveVisit(db, Array.from(byItem.keys()))) {
    byItem.get(id)!.executedElsewhere = true
  }

  return Array.from(byItem.values()).sort((a, b) => a.order - b.order)
}

/**
 * Replace-set the SCHEDULED budget-item associations for an appointment.
 *
 * - Items newly present in `itemIds`: must belong to an active budget in the
 *   same tenant and currently be PENDING, SCHEDULED or IN_PROGRESS; promoted to SCHEDULED
 *   and linked with a role=SCHEDULED join row (upsert, so re-sending the same
 *   id is a no-op).
 * - Items previously SCHEDULED-linked to this appointment but absent from
 *   `itemIds`: the SCHEDULED join row is removed; an item still SCHEDULED
 *   (not EXECUTED/CANCELLED via some other path) with no EXECUTED join row
 *   anywhere reverts to IN_PROGRESS when an active visit holds an IN_PROGRESS
 *   outcome for it, else to PENDING — an executed item is never un-executed
 *   by unassociation.
 *
 * All reads/writes run in one transaction; every budget touched by an
 * add or a remove gets its aggregates recalculated in the same transaction.
 */
export async function setAppointmentBudgetItems(
  tenantId: string,
  appointmentId: string,
  itemIds: string[],
  userId: string | null
): Promise<
  | { success: true; data: AppointmentBudgetItemSummary[] }
  | { success: false; code: BudgetAppointmentErrorCode }
> {
  const appointmentExists = await verifyAppointmentInTenant(tenantId, appointmentId)
  if (!appointmentExists) return { success: false, code: 'APPOINTMENT_NOT_FOUND' }

  const desiredIds = Array.from(new Set(itemIds))

  try {
    await prisma.$transaction(async (tx) => {
      const visit = await tx.appointment.findFirstOrThrow({
        where: { id: appointmentId, tenantId },
        select: { patientId: true },
      })
      const currentLinks = await tx.budgetItemAppointment.findMany({
        where: { appointmentId, role: 'SCHEDULED' },
        select: { budgetItemId: true },
      })
      const currentIds = new Set(currentLinks.map((link) => link.budgetItemId))

      const toAdd = desiredIds.filter((id) => !currentIds.has(id))
      const toRemove = [...currentIds].filter((id) => !desiredIds.includes(id))

      const affectedBudgetIds = new Set<string>()
      if (toAdd.length) {
        await tx.$queryRaw`SELECT id FROM budget_items WHERE id IN (${Prisma.join(toAdd)}) ORDER BY id FOR UPDATE`
      }
      for (const itemId of toAdd) {
        const item = await tx.budgetItem.findFirst({
          where: { id: itemId, budget: { tenantId, patientId: visit.patientId, isActive: true } },
          select: { id: true, budgetId: true, status: true, budget: { select: { status: true } } },
        })
        if (!item) throw new BudgetAppointmentServiceError('ITEM_NOT_FOUND')
        if (!isBudgetAssociable(item.budget.status)) {
          throw new BudgetAppointmentServiceError('BUDGET_NOT_ASSOCIABLE')
        }
        if (
          item.status !== 'PENDING' &&
          item.status !== 'SCHEDULED' &&
          item.status !== 'IN_PROGRESS'
        ) {
          throw new BudgetAppointmentServiceError('ITEM_NOT_ELIGIBLE')
        }

        await tx.budgetItem.update({ where: { id: itemId }, data: { status: 'SCHEDULED' } })
        await tx.budgetItemAppointment.upsert({
          where: {
            budgetItemId_appointmentId_role: {
              budgetItemId: itemId,
              appointmentId,
              role: 'SCHEDULED',
            },
          },
          create: { budgetItemId: itemId, appointmentId, role: 'SCHEDULED', createdById: userId },
          update: {},
        })
        affectedBudgetIds.add(item.budgetId)
      }

      for (const itemId of toRemove) {
        const item = await tx.budgetItem.findFirst({
          where: { id: itemId, budget: { tenantId } },
          select: { id: true, budgetId: true, status: true },
        })
        if (!item) continue

        await tx.budgetItemAppointment.deleteMany({
          where: { budgetItemId: itemId, appointmentId, role: 'SCHEDULED' },
        })

        if (item.status === 'SCHEDULED') {
          const hasExecutedRow = await tx.budgetItemAppointment.findFirst({
            where: { budgetItemId: itemId, role: 'EXECUTED' },
            select: { id: true },
          })
          if (!hasExecutedRow) {
            const holdsInProgress = await tx.budgetItemAppointment.count({
              where: {
                budgetItemId: itemId,
                outcome: 'IN_PROGRESS',
                appointment: { isActive: true },
              },
            })
            await tx.budgetItem.update({
              where: { id: itemId },
              data: { status: holdsInProgress ? 'IN_PROGRESS' : 'PENDING' },
            })
          }
        }
        affectedBudgetIds.add(item.budgetId)
      }

      for (const budgetId of affectedBudgetIds) {
        await recalculateBudgetAggregates(tx, budgetId)
      }
    })
  } catch (e) {
    if (e instanceof BudgetAppointmentServiceError) {
      return { success: false, code: e.code }
    }
    throw e
  }

  const data = await loadAppointmentBudgetItems(appointmentId)
  logger.info({ tenantId, appointmentId, itemIds: desiredIds }, 'Appointment budget items updated')
  return { success: true, data }
}

/**
 * Verify that every id in `itemIds` is currently SCHEDULED-linked to
 * `appointmentId` and belongs to a budget in `tenantId`. Throws
 * BudgetAppointmentServiceError('ITEM_NOT_ASSOCIATED' | 'ITEM_NOT_FOUND') on
 * the first violation. Read-only — safe to call with either the module
 * `prisma` client or an open transaction's `tx` client.
 */
async function assertItemsExecutable(
  client: Prisma.TransactionClient,
  tenantId: string,
  appointmentId: string,
  itemIds: string[]
): Promise<void> {
  const links = await client.budgetItemAppointment.findMany({
    where: { appointmentId, role: 'SCHEDULED', budgetItemId: { in: itemIds } },
    select: { budgetItemId: true },
  })
  const linkedIds = new Set(links.map((link) => link.budgetItemId))
  for (const itemId of itemIds) {
    if (!linkedIds.has(itemId)) {
      throw new BudgetAppointmentServiceError('ITEM_NOT_ASSOCIATED')
    }
  }

  for (const itemId of itemIds) {
    const item = await client.budgetItem.findFirst({
      where: { id: itemId, budget: { tenantId } },
      select: { id: true },
    })
    if (!item) throw new BudgetAppointmentServiceError('ITEM_NOT_FOUND')
  }
}

/**
 * Read-only pre-check for confirmExecutedBudgetItems: reports whether every
 * id in `itemIds` is currently SCHEDULED-linked to `appointmentId` (and would
 * therefore be confirmable), without writing anything. Callers that must not
 * leave side effects committed on a failing confirmation (e.g. marking an
 * appointment done) should call this first and only proceed to
 * confirmExecutedBudgetItems once it succeeds.
 */
export async function validateExecutableBudgetItems(
  tenantId: string,
  appointmentId: string,
  itemIds: string[]
): Promise<{ success: true } | { success: false; code: BudgetAppointmentErrorCode }> {
  const appointmentExists = await verifyAppointmentInTenant(tenantId, appointmentId)
  if (!appointmentExists) return { success: false, code: 'APPOINTMENT_NOT_FOUND' }

  const desiredIds = Array.from(new Set(itemIds))
  if (desiredIds.length === 0) return { success: true }

  try {
    await assertItemsExecutable(prisma, tenantId, appointmentId, desiredIds)
  } catch (e) {
    if (e instanceof BudgetAppointmentServiceError) {
      return { success: false, code: e.code }
    }
    throw e
  }

  return { success: true }
}

/**
 * Confirm doctor execution of a subset of the budget items currently
 * SCHEDULED-linked to an appointment: promotes each to EXECUTED and adds a
 * role=EXECUTED join row (upsert, idempotent on repeat calls). Items not
 * listed remain SCHEDULED — there is no auto-execution of the rest.
 * Rejects any id not currently SCHEDULED-linked to this appointment.
 *
 * With `client`, the writes join the caller's transaction instead of opening
 * one, and the paid-status recalculation is left to the caller, which must run
 * it after that transaction commits. A failure result does not roll back the
 * caller's transaction; the caller must abort it.
 */
export async function confirmExecutedBudgetItems(
  tenantId: string,
  appointmentId: string,
  itemIds: string[],
  userId: string | null,
  client?: Prisma.TransactionClient
): Promise<
  | { success: true; data: AppointmentBudgetItemSummary[] }
  | { success: false; code: BudgetAppointmentErrorCode }
> {
  const appointmentExists = await verifyAppointmentInTenant(tenantId, appointmentId, client)
  if (!appointmentExists) return { success: false, code: 'APPOINTMENT_NOT_FOUND' }

  const desiredIds = Array.from(new Set(itemIds))

  if (desiredIds.length > 0) {
    try {
      const run = async (tx: Prisma.TransactionClient) => {
        await assertItemsExecutable(tx, tenantId, appointmentId, desiredIds)

        const affectedBudgetIds = new Set<string>()

        for (const itemId of desiredIds) {
          const item = await tx.budgetItem.findFirst({
            where: { id: itemId, budget: { tenantId } },
            select: { id: true, budgetId: true },
          })
          if (!item) throw new BudgetAppointmentServiceError('ITEM_NOT_FOUND')

          await tx.budgetItem.update({ where: { id: itemId }, data: { status: 'EXECUTED' } })
          await tx.budgetItemAppointment.upsert({
            where: {
              budgetItemId_appointmentId_role: {
                budgetItemId: itemId,
                appointmentId,
                role: 'EXECUTED',
              },
            },
            create: { budgetItemId: itemId, appointmentId, role: 'EXECUTED', createdById: userId },
            update: {},
          })
          affectedBudgetIds.add(item.budgetId)
        }

        for (const budgetId of affectedBudgetIds) {
          await recalculateBudgetAggregates(tx, budgetId)
        }
      }
      if (client) await run(client)
      else await prisma.$transaction(run)
    } catch (e) {
      if (e instanceof BudgetAppointmentServiceError) {
        return { success: false, code: e.code }
      }
      throw e
    }

    // Task #544: an executed item is a new charge, so the patient's credit is
    // consumed and the persisted isPaid caches must follow, outside the
    // transaction like every other recalculatePaidStatus caller.
    if (!client) {
      const appointment = await prisma.appointment.findUnique({
        where: { id: appointmentId },
        select: { patientId: true },
      })
      if (appointment) await recalculatePaidStatus(tenantId, appointment.patientId)
    }
  }

  const data = await loadAppointmentBudgetItems(appointmentId, client)
  logger.info(
    { tenantId, appointmentId, itemIds: desiredIds },
    'Appointment budget items confirmed executed'
  )
  return { success: true, data }
}

/**
 * Return the budget items currently associated (any role) to an appointment,
 * for edit/completion hydration.
 */
export async function getAppointmentBudgetItems(
  tenantId: string,
  appointmentId: string
): Promise<
  | { success: true; data: AppointmentBudgetItemSummary[] }
  | { success: false; code: BudgetAppointmentErrorCode }
> {
  const appointmentExists = await verifyAppointmentInTenant(tenantId, appointmentId)
  if (!appointmentExists) return { success: false, code: 'APPOINTMENT_NOT_FOUND' }

  const data = await loadAppointmentBudgetItems(appointmentId)
  return { success: true, data }
}

/**
 * Re-parent the EXECUTED links stranded on a deleted appointment onto its
 * re-created replacement (same patient, doctor and exact startTime), but only
 * when the replacement holds no links of its own. The existing rows are moved,
 * never re-created: the budget may be DRAFT, which an association would reject,
 * and no item status or budget aggregate changes.
 *
 * Boundary: called from POST /appointments after the budgetItemIds step, because
 * that is when "holds no links of its own" is knowable. A direct
 * createAppointment() service call never carries.
 */
export async function carryExecutedLinksFromReplacedAppointment(
  tenantId: string,
  newAppointmentId: string,
  userId: string | null
): Promise<{ carried: number; fromAppointmentId: string | null }> {
  const none = { carried: 0, fromAppointmentId: null }

  const result = await prisma.$transaction(async (tx) => {
    const created = await tx.appointment.findFirst({
      where: { id: newAppointmentId, tenantId, isActive: true },
      select: { patientId: true, doctorId: true, startTime: true },
    })
    if (!created) return null

    const ownLinks = await tx.budgetItemAppointment.count({
      where: { appointmentId: newAppointmentId },
    })
    if (ownLinks > 0) return null

    const candidates = await tx.appointment.findMany({
      where: {
        tenantId,
        patientId: created.patientId,
        doctorId: created.doctorId,
        startTime: created.startTime,
        isActive: false,
        id: { not: newAppointmentId },
        budgetItemAppointments: { some: { role: 'EXECUTED' } },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    })
    if (candidates.length === 0) return null
    if (candidates.length > 1) {
      logger.warn(
        { tenantId, newAppointmentId, candidateIds: candidates.map((c) => c.id) },
        'Several replaced appointments hold EXECUTED links; carrying the most recent only'
      )
    }

    const fromAppointmentId = candidates[0].id
    const moved = await tx.budgetItemAppointment.updateMany({
      where: { appointmentId: fromAppointmentId, role: 'EXECUTED' },
      data: { appointmentId: newAppointmentId },
    })
    return { carried: moved.count, fromAppointmentId, patientId: created.patientId }
  })

  if (!result) return none

  // Billability changed (the item bills again): refresh the cached isPaid / FIFO.
  await recalculatePaidStatus(tenantId, result.patientId)
  logger.info(
    { tenantId, newAppointmentId, fromAppointmentId: result.fromAppointmentId, userId },
    'EXECUTED budget links carried onto re-created appointment'
  )
  return { carried: result.carried, fromAppointmentId: result.fromAppointmentId }
}
