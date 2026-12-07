import { prisma } from '@dental/database'
import {
  computeFifoAllocation,
  computeReservationUsage,
  getAppointmentEarmarks,
  getBudgetReservations,
  getTotalPaid,
  listBillableItems,
} from './payment.service.js'

// payment.service does not export its integer-cents helpers; these are the same
// two one-liners so budget figures reduce exactly as the account statement does.
const toCents = (dollars: number) => Math.round(dollars * 100)
const fromCents = (cents: number) => cents / 100

export interface BudgetMoney {
  /** Budget.totalAmount as stored. */
  total: number
  /** Sum of this budget's lines that became charges. */
  billed: number
  /** Sum of FIFO-allocated paidAmount over those charges. */
  covered: number
  /** billed - covered. */
  remaining: number
  /** total - billed. */
  notBilled: number
  /** Reservation left unspent while the budget is open, else 0. */
  held: number
  /** covered + held: money already paid toward this budget. */
  paidOnAccount: number
  /** total - paidOnAccount. */
  leftToPay: number
}

/** One paying visit of a budget: what was executed at it and what it charged. */
export interface BudgetVisit {
  appointmentId: string
  /** Appointment startTime, ISO. */
  date: string
  lines: { budgetItemId: string; description: string; notes: string | null }[]
  charged: number
  covered: number
}

type Bucket = { billedCents: number; coveredCents: number; heldCents: number }

type Charge = { item: Awaited<ReturnType<typeof listBillableItems>>[number]; paidCents: number }

async function allocateCharges(
  tenantId: string,
  patientId: string
): Promise<{ charges: Charge[]; heldCentsByBudget: Map<string, number> }> {
  const [items, totalPaid, earmarks, reservations] = await Promise.all([
    listBillableItems(tenantId, patientId),
    getTotalPaid(tenantId, patientId),
    getAppointmentEarmarks(tenantId, patientId),
    getBudgetReservations(tenantId, patientId),
  ])
  const allocations = computeFifoAllocation(items, totalPaid, earmarks, reservations)
  const charges = items.flatMap((item, i) =>
    item.type === 'budgetItem' && item.budgetId
      ? [{ item, paidCents: toCents(allocations[i].paidAmount) }]
      : []
  )
  const heldCentsByBudget = new Map<string, number>()
  if (reservations.size > 0) {
    for (const [budgetId, budget] of computeReservationUsage(items, reservations).budgets) {
      const heldCents = budget.open ? Math.max(0, budget.reservedCents - budget.consumedCents) : 0
      if (heldCents > 0) heldCentsByBudget.set(budgetId, heldCents)
    }
  }
  return { charges, heldCentsByBudget }
}

function bucketsOf(charges: Charge[], heldCentsByBudget: Map<string, number>): Map<string, Bucket> {
  const buckets = new Map<string, Bucket>()
  for (const { item, paidCents } of charges) {
    const bucket = buckets.get(item.budgetId!) ?? { billedCents: 0, coveredCents: 0, heldCents: 0 }
    bucket.billedCents += toCents(item.cost)
    bucket.coveredCents += paidCents
    buckets.set(item.budgetId!, bucket)
  }
  for (const [budgetId, heldCents] of heldCentsByBudget) {
    const bucket = buckets.get(budgetId) ?? { billedCents: 0, coveredCents: 0, heldCents: 0 }
    bucket.heldCents = heldCents
    buckets.set(budgetId, bucket)
  }
  return buckets
}

/**
 * Per-budget billed/covered figures for one patient, from the same FIFO
 * allocation the account statement uses. Returns only budgets that have at least
 * one charge or an open reservation; use `buildBudgetMoney` for the full shape of any budget.
 */
export async function getBudgetMoneyBuckets(
  tenantId: string,
  patientId: string
): Promise<Map<string, Bucket>> {
  const { charges, heldCentsByBudget } = await allocateCharges(tenantId, patientId)
  return bucketsOf(charges, heldCentsByBudget)
}

/**
 * The aggregate and the payments-table rows of ONE budget out of a single
 * allocation. Rows come from the allocated charges (never from the links), so
 * SCHEDULED links, lines superseded by their appointment's own cost and extra
 * EXECUTED links of the same line produce nothing; each billed line lands on
 * exactly one visit, so rows sum to `billed` and `covered`.
 */
export async function getBudgetMoneyDetail(
  tenantId: string,
  patientId: string,
  budgetId: string
): Promise<{ bucket: Bucket | undefined; visits: BudgetVisit[] }> {
  const { charges, heldCentsByBudget } = await allocateCharges(tenantId, patientId)
  const own = charges.filter((c) => c.item.budgetId === budgetId)
  const bucket = bucketsOf(own, heldCentsByBudget).get(budgetId)
  if (own.length === 0) return { bucket, visits: [] }

  const links = await prisma.budgetItemAppointment.findMany({
    where: { role: 'EXECUTED', budgetItemId: { in: own.map((c) => c.item.id) } },
    select: {
      budgetItemId: true,
      appointmentId: true,
      notes: true,
      budgetItem: { select: { description: true } },
    },
  })
  const linkOf = new Map(links.map((l) => [`${l.budgetItemId}:${l.appointmentId}`, l]))

  const rows = new Map<string, { visit: BudgetVisit; chargedCents: number; coveredCents: number }>()
  for (const { item, paidCents } of own) {
    const appointmentId = item.appointmentId!
    const row = rows.get(appointmentId) ?? {
      visit: { appointmentId, date: item.date.toISOString(), lines: [], charged: 0, covered: 0 },
      chargedCents: 0,
      coveredCents: 0,
    }
    const link = linkOf.get(`${item.id}:${appointmentId}`)
    row.visit.lines.push({
      budgetItemId: item.id,
      description: link?.budgetItem.description ?? '',
      notes: link?.notes ?? null,
    })
    row.chargedCents += toCents(item.cost)
    row.coveredCents += paidCents
    rows.set(appointmentId, row)
  }
  const visits = [...rows.values()].map(({ visit, chargedCents, coveredCents }) => ({
    ...visit,
    charged: fromCents(chargedCents),
    covered: fromCents(coveredCents),
  }))
  return { bucket, visits }
}

export function buildBudgetMoney(
  totalAmount: { toNumber(): number },
  bucket: Bucket | undefined
): BudgetMoney {
  const totalCents = toCents(totalAmount.toNumber())
  const billedCents = bucket?.billedCents ?? 0
  const coveredCents = bucket?.coveredCents ?? 0
  const heldCents = bucket?.heldCents ?? 0
  return {
    total: fromCents(totalCents),
    billed: fromCents(billedCents),
    covered: fromCents(coveredCents),
    remaining: fromCents(billedCents - coveredCents),
    notBilled: fromCents(totalCents - billedCents),
    held: fromCents(heldCents),
    paidOnAccount: fromCents(coveredCents + heldCents),
    leftToPay: fromCents(totalCents - coveredCents - heldCents),
  }
}
