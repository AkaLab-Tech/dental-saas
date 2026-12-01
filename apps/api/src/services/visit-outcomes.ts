import { Prisma } from '@dental/database'
import type { VisitOutcome } from '@dental/shared'
import {
  confirmExecutedBudgetItems,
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

  for (const itemId of open) {
    const outcome = byId.get(itemId)!
    const executedElsewhere = await tx.budgetItemAppointment.count({
      where: { budgetItemId: itemId, role: 'EXECUTED', appointment: { isActive: true } },
    })
    if (executedElsewhere) return { success: false, code: 'ITEM_NOT_ELIGIBLE' }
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
