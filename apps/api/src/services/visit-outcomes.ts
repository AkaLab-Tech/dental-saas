import { Prisma, type prisma } from '@dental/database'
import { isBudgetAssociable, type VisitOutcome } from '@dental/shared'
import {
  confirmExecutedBudgetItems,
  itemsExecutedOnActiveVisit,
  type BudgetAppointmentErrorCode,
} from './budget-appointment.service.js'

/**
 * Persist the outcome stated for each work scheduled at a visit. Runs on the
 * caller's transaction client so the link, the item status and the EXECUTED
 * charge commit or roll back together. A link that already carries an outcome
 * (or an EXECUTED link on this visit) is left alone, so re-sending is a no-op.
 */
export async function resolveVisitWork(
  tx: Prisma.TransactionClient,
  tenantId: string,
  appointmentId: string,
  userId: string | null,
  decisions: { itemId: string; outcome: VisitOutcome }[]
): Promise<{ success: true } | { success: false; code: BudgetAppointmentErrorCode }> {
  const links = await tx.budgetItemAppointment.findMany({
    where: { appointmentId },
    select: { budgetItemId: true, role: true, outcome: true },
  })
  const scheduled = new Map(
    links.filter((l) => l.role === 'SCHEDULED').map((l) => [l.budgetItemId, l.outcome])
  )
  const executedHere = new Set(
    links.filter((l) => l.role === 'EXECUTED').map((l) => l.budgetItemId)
  )

  const byId = new Map<string, VisitOutcome>()
  for (const d of decisions) {
    if (!scheduled.has(d.itemId)) return { success: false, code: 'ITEM_NOT_ASSOCIATED' }
    if (!byId.has(d.itemId)) byId.set(d.itemId, d.outcome)
  }

  const open = [...byId.keys()].filter((id) => !scheduled.get(id) && !executedHere.has(id))
  if (!open.length) return { success: true }

  await tx.$queryRaw`SELECT id FROM budget_items WHERE id IN (${Prisma.join(open)}) ORDER BY id FOR UPDATE`

  if ((await itemsExecutedOnActiveVisit(tx, open)).size) {
    return { success: false, code: 'ITEM_NOT_ELIGIBLE' }
  }

  for (const itemId of open) {
    const outcome = byId.get(itemId)!
    await tx.budgetItemAppointment.update({
      where: {
        budgetItemId_appointmentId_role: { budgetItemId: itemId, appointmentId, role: 'SCHEDULED' },
      },
      data: { outcome },
    })
    if (outcome !== 'EXECUTED') {
      await tx.budgetItem.update({ where: { id: itemId }, data: { status: outcome } })
    }
  }

  const executed = open.filter((id) => byId.get(id) === 'EXECUTED')
  if (!executed.length) return { success: true }
  const confirmed = await confirmExecutedBudgetItems(tenantId, appointmentId, executed, userId, tx)
  return confirmed.success ? { success: true } : confirmed
}

type Db = Prisma.TransactionClient | typeof prisma

/**
 * Work scheduled at a visit that still needs an outcome. `requested` is the
 * request's replace-set (create/update); omitted, the visit's current SCHEDULED
 * links stand in. Work already resolved on this visit or EXECUTED on an active
 * visit is not required. Read-only.
 */
async function requiredVisitWork(
  db: Db,
  appointmentId: string | null,
  requested?: string[]
): Promise<string[]> {
  const links = appointmentId
    ? await db.budgetItemAppointment.findMany({
        where: { appointmentId, role: 'SCHEDULED' },
        select: { budgetItemId: true, outcome: true },
      })
    : []
  const resolved = new Set(links.filter((l) => l.outcome).map((l) => l.budgetItemId))
  const candidates = [
    ...new Set(requested ?? links.filter((l) => !l.outcome).map((l) => l.budgetItemId)),
  ].filter((id) => !resolved.has(id))
  const executed = await itemsExecutedOnActiveVisit(db, candidates)
  return candidates.filter((id) => !executed.has(id))
}

/** Mark-done: the outcomes and legacy executed ids must cover every required work. */
export async function checkVisitCloseCovered(
  db: Db,
  tenantId: string,
  appointmentId: string,
  covered: string[]
): Promise<'VISIT_OUTCOMES_REQUIRED' | null> {
  // Not an active visit of this tenant: markAppointmentDone answers NOT_FOUND / ALREADY_INACTIVE.
  const visit = await db.appointment.count({ where: { id: appointmentId, tenantId, isActive: true } })
  if (!visit) return null
  const coveredIds = new Set(covered)
  const required = await requiredVisitWork(db, appointmentId)
  return required.some((id) => !coveredIds.has(id)) ? 'VISIT_OUTCOMES_REQUIRED' : null
}

/**
 * Update/create pre-check, run before any write. Refuses a transition into
 * COMPLETED with unresolved work, and new work on a visit that was already
 * COMPLETED (removals and the unchanged set pass). On the transition the
 * replace-set's new work must also be associable, so the later replace cannot
 * refuse after the status was written.
 */
export async function checkVisitWrite(
  db: Db,
  tenantId: string,
  patientId: string | undefined,
  appointmentId: string | null,
  existingStatus: string | null,
  newStatus: string | undefined,
  budgetItemIds: string[] | undefined
): Promise<BudgetAppointmentErrorCode | null> {
  if (existingStatus === 'COMPLETED' && appointmentId && budgetItemIds?.length) {
    const current = await db.budgetItemAppointment.findMany({
      where: { appointmentId, role: 'SCHEDULED' },
      select: { budgetItemId: true },
    })
    const currentIds = new Set(current.map((l) => l.budgetItemId))
    if (budgetItemIds.some((id) => !currentIds.has(id))) return 'VISIT_ALREADY_COMPLETED'
  }
  if (newStatus === 'COMPLETED' && existingStatus !== 'COMPLETED') {
    if (budgetItemIds?.length) {
      const current = appointmentId
        ? await db.budgetItemAppointment.findMany({
            where: { appointmentId, role: 'SCHEDULED' },
            select: { budgetItemId: true },
          })
        : []
      const currentIds = new Set(current.map((l) => l.budgetItemId))
      const toAdd = [...new Set(budgetItemIds)].filter((id) => !currentIds.has(id))
      const items = await db.budgetItem.findMany({
        where: { id: { in: toAdd }, budget: { tenantId, patientId, isActive: true } },
        select: { status: true, budget: { select: { status: true } } },
      })
      if (items.length !== toAdd.length) return 'ITEM_NOT_FOUND'
      if (items.some((i) => !isBudgetAssociable(i.budget.status))) return 'BUDGET_NOT_ASSOCIABLE'
      if (items.some((i) => !['PENDING', 'SCHEDULED', 'IN_PROGRESS'].includes(i.status))) {
        return 'ITEM_NOT_ELIGIBLE'
      }
    }
    const required = await requiredVisitWork(db, appointmentId, budgetItemIds)
    if (required.length) return 'VISIT_OUTCOMES_REQUIRED'
  }
  return null
}
