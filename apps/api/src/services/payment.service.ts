import { prisma, Prisma, PatientPaymentKind } from '@dental/database'
import { logger } from '../utils/logger.js'
import { resolveActors, type ActorView } from './actor.service.js'

// Fields to include in payment responses
const PAYMENT_SELECT = {
  id: true,
  tenantId: true,
  patientId: true,
  amount: true,
  date: true,
  note: true,
  createdBy: true,
  kind: true,
  appointmentId: true,
  budgetId: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const

export type SafePayment = {
  id: string
  tenantId: string
  patientId: string
  amount: Prisma.Decimal
  date: Date
  note: string | null
  createdBy: string | null
  kind: PatientPaymentKind
  appointmentId: string | null
  /** Task #529: set when the advance is reserved to a budget. */
  budgetId: string | null
  isActive: boolean
  createdAt: Date
  updatedAt: Date
  /**
   * Task #392: present only when listPayments was asked for reversed rows.
   * `null` on a row that is still active; absent entirely otherwise, so a
   * caller that did not ask cannot accidentally read a half-populated field.
   */
  reversal?: PaymentReversal | null
}

export type PaymentErrorCode =
  | 'NOT_FOUND'
  | 'PATIENT_NOT_FOUND'
  | 'ALREADY_INACTIVE'
  | 'EXCEEDS_BALANCE'
  | 'BUDGET_NOT_FOUND'
  | 'BUDGET_NOT_OPEN'
  | 'BUDGET_RESERVATION_CONFLICT'

export interface CreatePaymentInput {
  amount: number
  date: Date
  note?: string
  createdBy?: string
  kind?: PatientPaymentKind
  appointmentId?: string
  /** Task #529: reserve this advance to a budget of the same patient. */
  budgetId?: string
}

export interface ListPaymentsOptions {
  limit?: number
  offset?: number
  kind?: PatientPaymentKind
  /**
   * Task #392: include reversed (isActive=false) payments, marked, instead of
   * hiding them. Opt-in rather than the default because every existing caller
   * means "the payments that count", and silently widening that would change
   * what they display without anyone asking for it.
   *
   * This is the ONLY payment `isActive` filter in this service that may be
   * relaxed. The balance-side ones — getTotalPaid, the account statement, the
   * outstanding computations — must keep excluding reversed rows, and there is
   * a test asserting a reversed payment still contributes nothing to any of
   * them. A reversed payment becomes visible here; it never becomes money.
   */
  includeReversed?: boolean
}

/** Task #392: the reversal metadata a marked row needs, or null if not reversed. */
export interface PaymentReversal {
  at: Date
  /** Task #461: who reversed it, resolved for display; null when never recorded. */
  actor: ActorView | null
  reason: string | null
}

// Money arithmetic in this service runs in integer cents. `cost`/`price`/
// `amount` are Decimal(10,2) at the source, so cents are always whole numbers
// and the conversion at the boundary is lossless — no IEEE-754 double can
// introduce fractional-cent drift into a chain of integer +/- ops (unlike the
// equivalent chain in dollars, where subtract-then-re-add round-trips are not
// exact).
const toCents = (dollars: number) => Math.round(dollars * 100)
const fromCents = (cents: number) => cents / 100

/**
 * THE RULE, stated once (#688, closes #609): a visit's typed cost bills only
 * while the visit stands (active and not CANCELLED); work confirmed EXECUTED at
 * a visit bills whatever later happens to that visit; a standing visit's
 * positive cost supersedes the work executed at it (#590); live links decide,
 * and a link on a deleted visit is consulted only when the line has no EXECUTED
 * link on a live visit.
 *
 * VISIT_STANDS / visitStands are the one definition of "the visit stands", in
 * SQL and in JS. `status: { not: 'CANCELLED' }` is deliberate over an
 * allow-list so a status added later bills by default.
 */
export const VISIT_STANDS = { isActive: true, status: { not: 'CANCELLED' as const } } satisfies Prisma.AppointmentWhereInput

export function visitStands(appointment: { isActive: boolean; status: string }): boolean {
  return appointment.isActive && appointment.status !== 'CANCELLED'
}

/**
 * APPOINTMENT_COST_IS_THE_AUTHORITY (task #590): a budget item holding an
 * EXECUTED link does NOT create its own charge when the appointment it is
 * executed on STANDS (visitStands) and carries a cost above zero. That
 * appointment's cost IS the charge for the visit, and it is the operator's
 * single editable figure. When the appointment has no cost, the executed item
 * bills exactly as it did before.
 *
 * The rule is deliberately conditional. The unconditional version ("executed
 * items never bill") was rejected: every historical executed item on a
 * costless appointment would stop billing on the first deploy, dropping the
 * debt of every patient with budget work. The conditional rule moves money
 * only for the visits that are charged twice today.
 *
 * A visit that does not stand (CANCELLED or soft-deleted) bills nothing of its
 * own (see BILLABLE_APPOINTMENT_RULE), so its cost supersedes nothing and the
 * executed item keeps its charge, dated at that visit — otherwise cancelling
 * or deleting a visit would silently erase the budget work done at it.
 *
 * Three sites apply the rule and must stay in step: the EXECUTED-link query in
 * getBillableItems (per link, in memory), and ITEM_BILLS_BY_EXECUTED_WORK in
 * getPatientBalance, getPatientAccountStatement and computeOutstandingByPatient
 * (in SQL, via NOT_SUPERSEDED_BY_APPOINTMENT_COST).
 */
export function appointmentCostSupersedesItems(appointment: {
  isActive: boolean
  status: string
  cost: Prisma.Decimal | number | null
}): boolean {
  if (!visitStands(appointment)) return false
  if (appointment.cost === null) return false
  const cost =
    typeof appointment.cost === 'number' ? appointment.cost : appointment.cost.toNumber()
  return cost > 0
}

/**
 * The SQL half of APPOINTMENT_COST_IS_THE_AUTHORITY: an `appointment` filter
 * matching exactly the appointments whose cost does NOT supersede their
 * executed items — the complement of appointmentCostSupersedesItems. Spelled as
 * an explicit OR, never NOT { AND [VISIT_STANDS, cost > 0] }: SQL three-valued
 * logic would drop the rows whose cost is null.
 */
export const NOT_SUPERSEDED_BY_APPOINTMENT_COST = {
  OR: [
    { cost: null },
    { cost: { lte: 0 } },
    { status: 'CANCELLED' as const },
    { isActive: false },
  ],
} satisfies Prisma.AppointmentWhereInput

/**
 * The SQL form of "this budget line bills by executed work" (#688, rule above):
 * (a) some EXECUTED link on a live visit that does not supersede it, or (b) no
 * EXECUTED link on a live visit and some EXECUTED link on a deleted one. Live
 * links decide, so a line whose live links are all superseded bills nothing.
 * Shared by getPatientBalance, computeOutstandingByPatient and (negated) the
 * statement projection, so a line is never billed and projected at once.
 */
export const ITEM_BILLS_BY_EXECUTED_WORK: Prisma.BudgetItemWhereInput = {
  OR: [
    {
      appointments: {
        some: {
          role: 'EXECUTED',
          appointment: { isActive: true, ...NOT_SUPERSEDED_BY_APPOINTMENT_COST },
        },
      },
    },
    {
      AND: [
        { appointments: { none: { role: 'EXECUTED', appointment: { isActive: true } } } },
        { appointments: { some: { role: 'EXECUTED', appointment: { isActive: false } } } },
      ],
    },
  ],
}

/**
 * The three sources of a charge. Declared once and shared by BillableItem and
 * FifoAllocation: the union used to be written out in both interfaces, so
 * widening one silently left the other narrow.
 */
export type BillableItemType = 'appointment' | 'labwork' | 'budgetItem'

/**
 * Billable item (appointment, labwork or executed budget item) used for FIFO
 * allocation
 */
export interface BillableItem {
  id: string
  type: BillableItemType
  cost: number
  date: Date
  isPaid: boolean
  /**
   * budgetItem only: the appointment the charge is attributed to (the one that
   * supplies `date`). Display aggregation reads this; the allocation ignores it.
   */
  appointmentId?: string
  /**
   * budgetItem only: the budget the charge belongs to. The allocation reads it
   * to match the charge against advances reserved to that budget (task #529).
   */
  budgetId?: string
}

/**
 * Task #529: the money of one patient reserved to one budget, as the allocation
 * needs it. `amount` is the sum of the active advances carrying that budgetId.
 * `open` is false once the budget is complete, cancelled or deleted — the
 * moment a leftover stops being reserved.
 */
export interface BudgetReservation {
  amount: number
  open: boolean
}

export type BudgetReservations = ReadonlyMap<string, BudgetReservation>

/**
 * Per-item result of FIFO allocation. paidAmount is what the patient's
 * total payments cover for this specific item; outstanding is what is
 * still owed. isPaid is true only when the item is fully covered.
 */
export interface FifoAllocation {
  id: string
  type: BillableItemType
  appointmentId?: string
  cost: number
  paidAmount: number
  outstanding: number
  isPaid: boolean
}

/**
 * Allocate a patient's total active payments across their billable items
 * in FIFO order (oldest first). When a payment partially covers an item,
 * the remainder is applied as a partial payment to that item and stops —
 * later items receive paidAmount=0 even if a smaller item could have been
 * fully covered. This keeps the model coherent with how patients reason
 * about their debt: pagos cubren deudas en orden de antigüedad sin
 * "saltearlas".
 *
 * `earmarks` (billable-item id -> amount) lets a payment recorded directly
 * against an item (a kind=APPOINTMENT consultation payment) claim its own
 * item first, up to that item's cost, before the remainder joins the FIFO
 * pool. The pool is derived by subtraction (totalPaid - sum(earmarked)),
 * never by re-summing leftovers — that is what makes "no earmarked money is
 * stranded" true by construction, and it handles over-cost earmarks and
 * earmarks pointing at items absent from `items` (cost null/0/inactive) for
 * free, with no special-casing. Called without `earmarks`, the output is
 * byte-identical to the pre-earmark behaviour.
 */
export function computeFifoAllocation(
  items: BillableItem[],
  totalPaid: number,
  earmarks?: ReadonlyMap<string, number>,
  reservations?: BudgetReservations
): FifoAllocation[] {
  // Run the whole allocation in integer cents (see toCents at module scope;
  // this is the isPaid regression that motivated it). Comparisons, capping,
  // and the no-skip FIFO walk all happen here in cents; only the final
  // FifoAllocation is converted back to dollars, once per item.
  const costCents = items.map((item) => toCents(item.cost))
  const earmarkedCents = items.map((item, i) =>
    costCents[i] > 0 ? Math.min(toCents(earmarks?.get(item.id) ?? 0), costCents[i]) : 0
  )
  const totalEarmarkedCents = earmarkedCents.reduce((sum, cents) => sum + cents, 0)

  // Task #529: money reserved to a budget. Without reservations every term
  // below is 0 and the walk is exactly the pre-#529 one — that is what keeps
  // an unreserved patient's figures from moving.
  //
  // DECIDED RULES (chosen by the product lead on 2026-10-09; they did NOT come
  // from the clinic and do NOT follow from the domain, so do not "fix" them):
  //  1. Excess: once a reserved advance's budget is complete (not `open`), what
  //     its charges did not consume becomes ordinary credit and rejoins the
  //     general pool. While the budget is still open the leftover stays held.
  //  2. Overflow: a charge larger than the reserved balance is covered by the
  //     reservation up to that balance; the rest is ordinary debt, payable from
  //     the general pool like any other. The reservation neither stretches to
  //     cover it nor blocks the charge.
  const usage =
    reservations && reservations.size > 0 ? computeReservationUsage(items, reservations) : null
  let reservedCents = 0
  let releasedCents = 0
  if (usage) {
    for (const budget of usage.budgets.values()) {
      reservedCents += budget.reservedCents
      if (!budget.open) releasedCents += budget.reservedCents - budget.consumedCents
    }
  }

  // Clamp to 0: totalPaid and earmarks come from separate, non-transactional
  // reads (see buildPatientAllocationMap's Promise.all), so a payment
  // inserted between them can make totalEarmarked outgrow the totalPaid
  // snapshot. Without the clamp that would go negative here.
  let remainingCents = Math.max(
    0,
    toCents(totalPaid) - totalEarmarkedCents - reservedCents + releasedCents
  )
  const result: FifoAllocation[] = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const fromReservationCents = usage?.itemCents[i] ?? 0
    const capacityCents = costCents[i] - earmarkedCents[i] - fromReservationCents
    const fromPoolCents = Math.min(remainingCents, capacityCents)
    remainingCents = Math.max(0, remainingCents - capacityCents)
    const paidAmountCents = earmarkedCents[i] + fromReservationCents + fromPoolCents
    result.push({
      id: item.id,
      type: item.type,
      appointmentId: item.appointmentId,
      cost: item.cost,
      paidAmount: paidAmountCents / 100,
      outstanding: Math.max(0, costCents[i] - paidAmountCents) / 100,
      isPaid: costCents[i] > 0 && paidAmountCents >= costCents[i],
    })
  }
  return result
}

/**
 * Task #529: how much of each reservation the charges of its budget consume.
 * Items arrive oldest-first, so within a budget the reservation is spent in
 * the same order the general pool would be. A charge takes at most its own
 * cost and at most what is still unspent in its budget's reservation; a
 * budget no charge matches consumes nothing. Pure and independent of
 * earmarks and of the general pool, so the account statement can reuse it to
 * report each reservation's balance.
 */
export function computeReservationUsage(
  items: BillableItem[],
  reservations: BudgetReservations
): {
  itemCents: number[]
  budgets: Map<string, { reservedCents: number; consumedCents: number; open: boolean }>
} {
  const budgets = new Map<string, { reservedCents: number; consumedCents: number; open: boolean }>()
  for (const [budgetId, reservation] of reservations) {
    budgets.set(budgetId, {
      reservedCents: toCents(reservation.amount),
      consumedCents: 0,
      open: reservation.open,
    })
  }
  const itemCents = items.map((item) => {
    const budget = item.budgetId ? budgets.get(item.budgetId) : undefined
    if (!budget) return 0
    const takenCents = Math.min(budget.reservedCents - budget.consumedCents, toCents(item.cost))
    budget.consumedCents += takenCents
    return takenCents
  })
  return { itemCents, budgets }
}

/**
 * Task #562: the share of a patient's payments that is still held for their
 * reservations and therefore cannot pay down any other debt. The account
 * statement has always held it back (its `heldCents`); the aggregate readers
 * (getPatientBalance, computeOutstandingByPatient) did not, so a reserved
 * advance paid down general debt there. This is the single rule all four now
 * apply, so they cannot drift apart.
 *
 * A closed budget holds nothing: its leftover has already become ordinary
 * credit and rejoined the pool (release rule 1 in computeFifoAllocation).
 *
 * Takes computeReservationUsage's own per-budget shape. A caller working from
 * aggregates instead of items supplies `consumedCents` as
 * min(reservedCents, chargedCents) — the same value the item walk reaches,
 * since each charge takes at most what is left of the reservation.
 */
export function computeHeldCents(
  budgets: Iterable<{ reservedCents: number; consumedCents: number; open: boolean }>
): number {
  let heldCents = 0
  for (const budget of budgets) {
    if (budget.open) heldCents += Math.max(0, budget.reservedCents - budget.consumedCents)
  }
  return heldCents
}

/**
 * Task #562: computeHeldCents for a reader that works from aggregates — it has
 * each budget's reservation and the total cost its charges carry, but no item
 * list to walk. The aggregate readers need this because walking items
 * per patient would make computeOutstandingByPatient an N+1 loop.
 */
export function computeHeldFromCharges(
  reservations: BudgetReservations,
  chargedCentsByBudget: ReadonlyMap<string, number>
): number {
  return computeHeldCents(
    [...reservations].map(([budgetId, reservation]) => {
      const reservedCents = toCents(reservation.amount)
      return {
        reservedCents,
        consumedCents: Math.min(reservedCents, chargedCentsByBudget.get(budgetId) || 0),
        open: reservation.open,
      }
    })
  )
}

/**
 * Task #529: the patient's active advances reserved to a budget, summed per
 * budget. Empty for a patient with none — the caller then passes it straight
 * to computeFifoAllocation, which treats an empty map as no reservations.
 */
export async function getBudgetReservations(
  tenantId: string,
  patientId: string
): Promise<Map<string, BudgetReservation>> {
  const [explicit, visit] = await Promise.all([
    getExplicitBudgetReservations(tenantId, patientId),
    getVisitPaymentReservations(tenantId, { patientId }),
  ])
  const visitReservations = visit.byPatient.get(patientId)
  return visitReservations ? mergeVisitPaymentReservations(explicit, visitReservations) : explicit
}

async function getExplicitBudgetReservations(
  tenantId: string,
  patientId: string
): Promise<Map<string, BudgetReservation>> {
  const grouped = await prisma.patientPayment.groupBy({
    by: ['budgetId'],
    where: { tenantId, patientId, isActive: true, budgetId: { not: null } },
    _sum: { amount: true },
  })
  const reservations = new Map<string, BudgetReservation>()
  if (grouped.length === 0) return reservations

  const budgets = await prisma.budget.findMany({
    where: { tenantId, patientId, id: { in: grouped.map((g) => g.budgetId as string) } },
    select: { id: true, status: true, isActive: true },
  })
  const openById = new Map(
    budgets.map((b) => [b.id, b.isActive && b.status !== 'COMPLETED' && b.status !== 'CANCELLED'])
  )
  for (const row of grouped) {
    const budgetId = row.budgetId as string
    reservations.set(budgetId, {
      amount: row._sum.amount?.toNumber() || 0,
      open: openById.get(budgetId) ?? false,
    })
  }
  return reservations
}

/**
 * Task #562: getBudgetReservations for the whole tenant at once, keyed by
 * patient. Two queries for every patient of the tenant, which is what keeps
 * computeOutstandingByPatient free of a per-patient query. Applies the same
 * ownership and open tests: a reservation whose budget is not that same
 * patient's own live budget is reported as not open, so it holds nothing.
 */
async function getBudgetReservationsByPatient(
  tenantId: string
): Promise<Map<string, Map<string, BudgetReservation>>> {
  const [explicit, visit] = await Promise.all([
    getExplicitBudgetReservationsByPatient(tenantId),
    getVisitPaymentReservations(tenantId),
  ])
  for (const [patientId, visitReservations] of visit.byPatient) {
    explicit.set(
      patientId,
      mergeVisitPaymentReservations(explicit.get(patientId) ?? new Map(), visitReservations)
    )
  }
  return explicit
}

async function getExplicitBudgetReservationsByPatient(
  tenantId: string
): Promise<Map<string, Map<string, BudgetReservation>>> {
  const byPatient = new Map<string, Map<string, BudgetReservation>>()
  const grouped = await prisma.patientPayment.groupBy({
    by: ['patientId', 'budgetId'],
    where: { tenantId, isActive: true, budgetId: { not: null } },
    _sum: { amount: true },
  })
  if (grouped.length === 0) return byPatient

  const budgets = await prisma.budget.findMany({
    where: { tenantId, id: { in: grouped.map((g) => g.budgetId as string) } },
    select: { id: true, patientId: true, status: true, isActive: true },
  })
  const budgetById = new Map(budgets.map((b) => [b.id, b]))
  for (const row of grouped) {
    const budgetId = row.budgetId as string
    const budget = budgetById.get(budgetId)
    const open =
      !!budget &&
      budget.patientId === row.patientId &&
      budget.isActive &&
      budget.status !== 'COMPLETED' &&
      budget.status !== 'CANCELLED'
    const reservations = byPatient.get(row.patientId) ?? new Map<string, BudgetReservation>()
    reservations.set(budgetId, { amount: row._sum.amount?.toNumber() || 0, open })
    byPatient.set(row.patientId, reservations)
  }
  return byPatient
}

/**
 * Task #757, VISIT_PAYMENT_ON_ACCOUNT: derived when the data is read, never
 * stored. An active kind=APPOINTMENT payment with budgetId = null counts as
 * reserved to budget B when its appointment (active, not CANCELLED):
 *   1. bills nothing of its own: cost null or <= 0, and no EXECUTED link on an
 *      item that bills (totalPrice > 0 on an active budget of the patient —
 *      the per-link complement of appointmentCostSupersedesItems, which with a
 *      cost <= 0 supersedes nothing). That keeps the rule disjoint from
 *      getAppointmentEarmarks;
 *   2. has SCHEDULED-role links reaching non-CANCELLED items of exactly one
 *      budget B, an active budget of the same patient. DRAFT counts, with the
 *      same open test as #529. The rule reads the link, not BudgetItem.status.
 *      A link counts only when its outcome is IN_PROGRESS or PENDING: a link
 *      with a null outcome is a historical association and reserves nothing;
 *   3. a visit whose links reach more than one budget reserves nothing: the
 *      payment stays in the general pool and is reported as ambiguous.
 * Merged into getBudgetReservations / getBudgetReservationsByPatient.
 */
export interface VisitPaymentAmbiguity {
  patientId: string
  appointmentId: string
  paymentIds: string[]
  amount: number
  budgetIds: string[]
}

export interface VisitPaymentReservations {
  byPatient: Map<string, Map<string, BudgetReservation>>
  ambiguous: VisitPaymentAmbiguity[]
}

export async function getVisitPaymentReservations(
  tenantId: string,
  options: { patientId?: string } = {}
): Promise<VisitPaymentReservations> {
  const result: VisitPaymentReservations = { byPatient: new Map(), ambiguous: [] }
  const payments = await prisma.patientPayment.findMany({
    where: {
      tenantId,
      ...(options.patientId ? { patientId: options.patientId } : {}),
      isActive: true,
      kind: 'APPOINTMENT',
      budgetId: null,
      appointmentId: { not: null },
      appointment: {
        isActive: true,
        status: { not: 'CANCELLED' },
        OR: [{ cost: null }, { cost: { lte: 0 } }],
      },
    },
    select: {
      id: true,
      patientId: true,
      appointmentId: true,
      amount: true,
      appointment: {
        select: {
          budgetItemAppointments: {
            select: {
              role: true,
              outcome: true,
              budgetItem: {
                select: {
                  status: true,
                  totalPrice: true,
                  budgetId: true,
                  budget: { select: { patientId: true, isActive: true, status: true } },
                },
              },
            },
          },
        },
      },
    },
    orderBy: [{ patientId: 'asc' }, { appointmentId: 'asc' }, { id: 'asc' }],
  })

  const byAppointment = new Map<string, typeof payments>()
  for (const payment of payments) {
    const key = payment.appointmentId as string
    byAppointment.set(key, [...(byAppointment.get(key) ?? []), payment])
  }

  for (const [appointmentId, visitPayments] of byAppointment) {
    const { patientId } = visitPayments[0]
    const links = visitPayments[0].appointment!.budgetItemAppointments
    const bills = links.some(
      (l) =>
        l.role === 'EXECUTED' &&
        l.budgetItem.totalPrice.toNumber() > 0 &&
        l.budgetItem.budget.isActive &&
        l.budgetItem.budget.patientId === patientId
    )
    if (bills) continue

    const scheduled = links.filter(
      (l) =>
        l.role === 'SCHEDULED' &&
        (l.outcome === 'IN_PROGRESS' || l.outcome === 'PENDING') &&
        l.budgetItem.status !== 'CANCELLED'
    )
    const budgets = new Map(scheduled.map((l) => [l.budgetItem.budgetId, l.budgetItem.budget]))
    if (budgets.size === 0) continue

    const amountCents = visitPayments.reduce((sum, p) => sum + toCents(p.amount.toNumber()), 0)
    if (budgets.size > 1) {
      result.ambiguous.push({
        patientId,
        appointmentId,
        paymentIds: visitPayments.map((p) => p.id),
        amount: fromCents(amountCents),
        budgetIds: [...budgets.keys()].sort(),
      })
      continue
    }

    const [[budgetId, budget]] = budgets
    if (!budget.isActive || budget.patientId !== patientId) continue
    const open = budget.status !== 'COMPLETED' && budget.status !== 'CANCELLED'
    const reservations = result.byPatient.get(patientId) ?? new Map<string, BudgetReservation>()
    const current = reservations.get(budgetId)
    reservations.set(budgetId, {
      amount: fromCents(toCents(current?.amount ?? 0) + amountCents),
      open,
    })
    result.byPatient.set(patientId, reservations)
  }
  return result
}

/**
 * Task #757: merge one patient's visit-payment reservations into their
 * explicit (budgetId-carrying) ones, summing per budget in cents. `open`
 * keeps the explicit side's value when both exist: it is the same budget, so
 * both sides computed the same test. Pure; neither input is mutated.
 */
export function mergeVisitPaymentReservations(
  explicit: ReadonlyMap<string, BudgetReservation>,
  visit: ReadonlyMap<string, BudgetReservation>
): Map<string, BudgetReservation> {
  const merged = new Map<string, BudgetReservation>(explicit)
  for (const [budgetId, reservation] of visit) {
    const current = merged.get(budgetId)
    merged.set(budgetId, {
      amount: fromCents(toCents(current?.amount ?? 0) + toCents(reservation.amount)),
      open: current ? current.open : reservation.open,
    })
  }
  return merged
}

/**
 * Get all billable items for a patient, ordered by date ASC (for FIFO).
 * Exported so callers (e.g. appointment.service) can compute the
 * allocation without duplicating the query.
 */
export async function listBillableItems(
  tenantId: string,
  patientId: string
): Promise<BillableItem[]> {
  return getBillableItems(tenantId, patientId)
}

/**
 * Get total active payments for a patient.
 */
export async function getTotalPaid(tenantId: string, patientId: string): Promise<number> {
  const aggregate = await prisma.patientPayment.aggregate({
    where: { tenantId, patientId, isActive: true },
    _sum: { amount: true },
  })
  return aggregate._sum.amount?.toNumber() || 0
}

/**
 * Get earmarked amounts per appointment: the sum of active kind=APPOINTMENT
 * payments linked to each appointment, keyed by appointment id. Uses
 * groupBy (not findFirst) because an appointment can carry more than one
 * active linked payment after a re-edit or a reversal-then-re-record, and
 * all of them are earmarked to it. Appointment cuids never collide with
 * labwork ids in the shared billable-item space.
 */
export async function getAppointmentEarmarks(
  tenantId: string,
  patientId: string
): Promise<Map<string, number>> {
  const grouped = await prisma.patientPayment.groupBy({
    by: ['appointmentId'],
    where: { tenantId, patientId, isActive: true, kind: 'APPOINTMENT', appointmentId: { not: null } },
    _sum: { amount: true },
  })

  const earmarks = new Map<string, number>()
  for (const row of grouped) {
    if (row.appointmentId) {
      earmarks.set(row.appointmentId, row._sum.amount?.toNumber() || 0)
    }
  }
  return earmarks
}

/**
 * Get all billable items for a patient, ordered by date ASC (for FIFO)
 */
// BILLABLE_APPOINTMENT_RULE: an appointment's own cost bills only while the
// visit stands (VISIT_STANDS: active and not CANCELLED), the same test in all
// three places. Mirrored in getPatientBalance and computeOutstandingByPatient —
// change all three together. Work EXECUTED at a visit that no longer stands
// still bills through the budget-item branch below (see the rule at
// VISIT_STANDS).
async function getBillableItems(tenantId: string, patientId: string): Promise<BillableItem[]> {
  const [appointments, labworks, executedLinks] = await Promise.all([
    prisma.appointment.findMany({
      where: { tenantId, patientId, ...VISIT_STANDS, cost: { not: null } },
      select: { id: true, cost: true, startTime: true, isPaid: true },
      orderBy: { startTime: 'asc' },
    }),
    prisma.labwork.findMany({
      where: { tenantId, patientId, isActive: true, price: { gt: 0 }, priceIncludedInAppointment: false },
      select: { id: true, price: true, date: true, isPaid: true },
      orderBy: { date: 'asc' },
    }),
    // BUDGET_ITEM_BILLABLE_AUTHORITY: an item is billable because it holds a
    // BudgetItemAppointment link with role EXECUTED. Neither BudgetItem.status
    // nor the mere presence of a link is read: status says what the item is
    // doing, the EXECUTED role says the doctor confirmed it on a dated,
    // appointment, live or since deleted. An item with status EXECUTED but
    // only a SCHEDULED link is not billed; an item with an EXECUTED link but a
    // different status is.
    prisma.budgetItemAppointment.findMany({
      where: {
        role: 'EXECUTED',
        budgetItem: { budget: { tenantId, patientId, isActive: true } },
      },
      select: {
        appointmentId: true,
        // `status`/`cost` feed APPOINTMENT_COST_IS_THE_AUTHORITY below.
        appointment: { select: { startTime: true, isActive: true, status: true, cost: true } },
        budgetItem: { select: { id: true, budgetId: true, totalPrice: true, isPaid: true } },
      },
    }),
  ])

  // BUDGET_ITEM_ONCE_PER_ITEM: bill once per ITEM, never once per link (the
  // unique key is [item, appointment, role], so an item can hold several
  // EXECUTED links). The charge date and the attributed appointment come from
  // the item's EARLIEST EXECUTED link (ties broken by appointment id so the
  // choice is deterministic).
  //
  // BUDGET_ITEM_DATED_BY_DEAD_VISIT: live links decide. An item with an
  // EXECUTED link on a live visit is dated by its earliest live non-superseded
  // link (none, when every live link is superseded: it bills nothing). Only an
  // item with NO live EXECUTED link falls back to its earliest link on a
  // deleted visit, so the work still bills, dated at that visit. An item with
  // no EXECUTED link at all never appears in executedLinks (the query is
  // link-driven): the explicit exclusion rather than an accident of a join.
  const budgetCharges = new Map<
    string,
    { cost: number; isPaid: boolean; date: Date; appointmentId: string; budgetId: string }
  >()
  type BudgetCharge = {
    cost: number
    isPaid: boolean
    date: Date
    appointmentId: string
    budgetId: string
  }
  const deadVisitCharges = new Map<string, BudgetCharge>()
  const itemsWithLiveLink = new Set<string>()
  const keepEarliest = (target: Map<string, BudgetCharge>, itemId: string, charge: BudgetCharge) => {
    const current = target.get(itemId)
    const earlier =
      !current ||
      charge.date.getTime() < current.date.getTime() ||
      (charge.date.getTime() === current.date.getTime() && charge.appointmentId < current.appointmentId)
    if (earlier) target.set(itemId, charge)
  }
  for (const link of executedLinks) {
    const live = link.appointment.isActive
    if (live) itemsWithLiveLink.add(link.budgetItem.id)
    // APPOINTMENT_COST_IS_THE_AUTHORITY (#590): skipped per LINK, not per
    // item, so an item executed on a costed visit and also on a costless one
    // keeps the charge the costless visit gives it instead of losing it.
    if (appointmentCostSupersedesItems(link.appointment)) continue
    const cost = link.budgetItem.totalPrice.toNumber()
    if (cost <= 0) continue
    keepEarliest(live ? budgetCharges : deadVisitCharges, link.budgetItem.id, {
      cost,
      isPaid: link.budgetItem.isPaid,
      date: link.appointment.startTime,
      appointmentId: link.appointmentId,
      budgetId: link.budgetItem.budgetId,
    })
  }
  for (const [itemId, charge] of deadVisitCharges) {
    if (!itemsWithLiveLink.has(itemId)) budgetCharges.set(itemId, charge)
  }

  const items: BillableItem[] = [
    ...appointments
      .filter((a) => a.cost && a.cost.toNumber() > 0)
      .map((a) => ({
        id: a.id,
        type: 'appointment' as const,
        cost: a.cost!.toNumber(),
        date: a.startTime,
        isPaid: a.isPaid,
      })),
    ...labworks.map((l) => ({
      id: l.id,
      type: 'labwork' as const,
      cost: l.price.toNumber(),
      date: l.date,
      isPaid: l.isPaid,
    })),
    ...[...budgetCharges].map(([id, charge]) => ({
      id,
      type: 'budgetItem' as const,
      cost: charge.cost,
      date: charge.date,
      isPaid: charge.isPaid,
      appointmentId: charge.appointmentId,
      budgetId: charge.budgetId,
    })),
  ]

  // Sort by date ASC for FIFO. Ties (budget items executed at one visit always
  // share a date) fall back to type, then id, so the allocation does not
  // depend on the row order the database happens to return.
  const typeOrder = { appointment: 0, labwork: 1, budgetItem: 2 } as const
  items.sort(
    (a, b) =>
      a.date.getTime() - b.date.getTime() ||
      typeOrder[a.type] - typeOrder[b.type] ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )

  return items
}

export interface RecalculatePaidStatusResult {
  appointmentChanges: number
  labworkChanges: number
  budgetItemChanges: number
  /** Appointments that bill nothing and had isPaid cleared; not in appointmentChanges. */
  staleAppointmentChanges: number
}

/**
 * Recalculate isPaid status for all billable items of a patient using FIFO allocation.
 * Total active payments are distributed to items oldest-first, with
 * kind=APPOINTMENT payments earmarked to their own appointment first.
 * Budget items and appointments that no longer bill have their isPaid flag
 * cleared. Labworks that no longer bill keep theirs: on a price-0 labwork it is
 * the operator's manual toggle, one included in the appointment price stays
 * true, and clearing deleted ones would raise the dashboard's unpaid-labworks
 * count, which does not filter on isActive (#809).
 *
 * `options.dryRun` computes the same changes without writing them — used by
 * the recalc-paid-status backfill script to preview counts before applying.
 */
export async function recalculatePaidStatus(
  tenantId: string,
  patientId: string,
  options?: { dryRun?: boolean }
): Promise<RecalculatePaidStatusResult> {
  const dryRun = options?.dryRun ?? false

  const [items, paymentsAggregate, earmarks, reservations] = await Promise.all([
    getBillableItems(tenantId, patientId),
    prisma.patientPayment.aggregate({
      where: { tenantId, patientId, isActive: true },
      _sum: { amount: true },
    }),
    getAppointmentEarmarks(tenantId, patientId),
    getBudgetReservations(tenantId, patientId),
  ])

  const totalPaid = paymentsAggregate._sum.amount?.toNumber() || 0
  const allocations = computeFifoAllocation(items, totalPaid, earmarks, reservations)

  const appointmentUpdates: { id: string; isPaid: boolean }[] = []
  const labworkUpdates: { id: string; isPaid: boolean }[] = []
  const budgetItemUpdates: { id: string; isPaid: boolean }[] = []

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const shouldBePaid = allocations[i].isPaid

    // Only update if status changed
    if (item.isPaid !== shouldBePaid) {
      if (item.type === 'appointment') {
        appointmentUpdates.push({ id: item.id, isPaid: shouldBePaid })
      } else if (item.type === 'labwork') {
        labworkUpdates.push({ id: item.id, isPaid: shouldBePaid })
      } else {
        budgetItemUpdates.push({ id: item.id, isPaid: shouldBePaid })
      }
    }
  }

  // The allocation only visits items that bill, so a flag left on an item that
  // stopped billing has to be cleared separately (inactive budgets included).
  const staleBudgetItems = await prisma.budgetItem.findMany({
    where: {
      budget: { tenantId, patientId },
      isPaid: true,
      id: { notIn: items.filter((i) => i.type === 'budgetItem').map((i) => i.id) },
    },
    select: { id: true },
  })
  for (const { id } of staleBudgetItems) {
    budgetItemUpdates.push({ id, isPaid: false })
  }

  // Same for appointments, deleted ones included.
  const staleAppointments = await prisma.appointment.findMany({
    where: {
      tenantId,
      patientId,
      isPaid: true,
      id: { notIn: items.filter((i) => i.type === 'appointment').map((i) => i.id) },
    },
    select: { id: true },
  })

  // Auto-mark labworks with price included in appointment as paid
  const includedLabworks = await prisma.labwork.findMany({
    where: { tenantId, patientId, isActive: true, priceIncludedInAppointment: true, isPaid: false },
    select: { id: true },
  })

  const result: RecalculatePaidStatusResult = {
    appointmentChanges: appointmentUpdates.length,
    labworkChanges: labworkUpdates.length + includedLabworks.length,
    budgetItemChanges: budgetItemUpdates.length,
    staleAppointmentChanges: staleAppointments.length,
  }

  if (dryRun) {
    return result
  }

  // Batch updates
  const updates: Prisma.PrismaPromise<unknown>[] = []
  for (const u of appointmentUpdates) {
    updates.push(prisma.appointment.update({ where: { id: u.id }, data: { isPaid: u.isPaid } }))
  }
  for (const { id } of staleAppointments) {
    updates.push(prisma.appointment.update({ where: { id }, data: { isPaid: false } }))
  }
  for (const u of labworkUpdates) {
    updates.push(prisma.labwork.update({ where: { id: u.id }, data: { isPaid: u.isPaid } }))
  }
  for (const u of budgetItemUpdates) {
    updates.push(prisma.budgetItem.update({ where: { id: u.id }, data: { isPaid: u.isPaid } }))
  }
  for (const l of includedLabworks) {
    updates.push(prisma.labwork.update({ where: { id: l.id }, data: { isPaid: true } }))
  }

  if (updates.length > 0) {
    await prisma.$transaction(updates)
    logger.info(
      { tenantId, patientId, updatedItems: updates.length },
      'Recalculated paid status for billable items'
    )
  }

  return result
}

/**
 * Get patient balance: total debt, total paid, outstanding
 *
 * Deliberately not earmark-aware: with A = sum(earmarked_i) and
 * P = totalPaid - A, total remaining capacity across items is
 * sum(capacity_i) = totalDebt - A, so total applied
 * = A + min(P, totalDebt - A) = min(A + P, totalDebt) = min(totalPaid, totalDebt)
 * — identical to the plain sum used here. Earmarking redistributes payments
 * *among* items, never changes the aggregate paid/outstanding/credit, so
 * this aggregate query stays correct without earmark data.
 *
 * It IS reservation-aware (task #562), because a reservation does change the
 * aggregate: money held for an open budget cannot pay any other charge, so
 * leaving it in the sum understated outstanding.
 */
export async function getPatientBalance(
  tenantId: string,
  patientId: string
): Promise<
  | {
      success: true
      data: { totalDebt: number; totalPaid: number; outstanding: number; credit: number }
    }
  | { success: false; code: PaymentErrorCode }
> {
  const patient = await prisma.patient.findFirst({
    where: { id: patientId, tenantId },
    select: { id: true },
  })

  if (!patient) {
    return { success: false, code: 'PATIENT_NOT_FOUND' }
  }

  const [appointmentsAgg, labworksAgg, paymentsAgg, executedBudgetItems, reservations] = await Promise.all([
    prisma.appointment.aggregate({
      where: { tenantId, patientId, ...VISIT_STANDS, cost: { not: null, gt: 0 } },
      _sum: { cost: true },
    }),
    prisma.labwork.aggregate({
      where: { tenantId, patientId, isActive: true, price: { gt: 0 }, priceIncludedInAppointment: false },
      _sum: { price: true },
    }),
    prisma.patientPayment.aggregate({
      where: { tenantId, patientId, isActive: true },
      _sum: { amount: true },
    }),
    // Same rule as getBillableItems (BUDGET_ITEM_* there): one row per item
    // that bills by executed work (ITEM_BILLS_BY_EXECUTED_WORK). `budgetId` is
    // read only to total each budget's charges for computeHeldCents.
    prisma.budgetItem.findMany({
      where: {
        totalPrice: { gt: 0 },
        budget: { tenantId, patientId, isActive: true },
        ...ITEM_BILLS_BY_EXECUTED_WORK,
      },
      select: { totalPrice: true, budgetId: true },
    }),
    getBudgetReservations(tenantId, patientId),
  ])

  // Sum and diff in integer cents (see toCents at module scope, #403): the
  // dollar-space `+`/`-` below used to leave sub-cent IEEE-754 residue in
  // totalDebt/outstanding/credit (e.g. 12.350000000000023).
  const debtCents =
    toCents(appointmentsAgg._sum.cost?.toNumber() || 0) +
    toCents(labworksAgg._sum.price?.toNumber() || 0) +
    executedBudgetItems.reduce((sum, item) => sum + toCents(item.totalPrice.toNumber()), 0)
  const paidCents = toCents(paymentsAgg._sum.amount?.toNumber() || 0)
  // Task #562: what the open reservations hold is not available to pay other
  // debt. totalPaid stays gross — it is the money received, and the account
  // statement reports it the same way.
  const chargedCentsByBudget = new Map<string, number>()
  executedBudgetItems.forEach((item) =>
    addToMap(chargedCentsByBudget, item.budgetId, toCents(item.totalPrice.toNumber()))
  )
  const availableCents = paidCents - computeHeldFromCharges(reservations, chargedCentsByBudget)

  return {
    success: true,
    data: {
      totalDebt: fromCents(debtCents),
      totalPaid: fromCents(paidCents),
      outstanding: fromCents(Math.max(0, debtCents - availableCents)),
      credit: fromCents(Math.max(0, availableCents - debtCents)),
    },
  }
}

/**
 * Three-number account statement for a patient. The numbers are deliberately
 * kept apart: remainingBudgetProjection is a projection of planned work, never
 * debt, and is not folded into any other field.
 */
export interface PatientAccountStatement {
  /**
   * Outstanding on work already performed (appointments with a cost and
   * labworks not included in an appointment — both are billable, so both count
   * as "lo que ya se realizo"). Derived from the same FIFO allocation as
   * getPatientBalance/listDebtors, so the figures never drift.
   */
  appointmentsDebt: number
  /** Unapplied payments left after FIFO, i.e. the "saldo a favor". */
  advancesCredit: number
  /** Planned-but-not-performed budget work. A projection, never debt. */
  remainingBudgetProjection: number
  /** Total cost of the billable items behind appointmentsDebt. */
  totalBilled: number
  /** Total of active payments of any kind. */
  totalPaid: number
  /** Share of totalPaid recorded as entregas (kind = ADVANCE), applied or not. */
  advancesTotal: number
  /**
   * Task #571: the share of totalPaid still held for open reservations — the
   * statement's own `heldCents`, the figure already subtracted from
   * advancesCredit, so the UI names it instead of re-deriving it. Present
   * exactly when `reservedAdvances` is: the two come from the same walk, so an
   * absent field never means "held is unknown".
   */
  advancesHeld?: number
  /**
   * Task #529: one row per budget that has advances reserved to it. `remaining`
   * is what the budget's executed work has not consumed yet; it is held for
   * that budget and is NOT part of advancesCredit while the budget is open.
   * Absent (not empty) for a patient with no reserved advance, so their
   * response is byte-identical to the pre-#529 one.
   */
  reservedAdvances?: ReservedAdvanceBalance[]
}

export interface ReservedAdvanceBalance {
  budgetId: string
  reserved: number
  consumed: number
  remaining: number
  /** false once the budget is complete/cancelled/deleted: remaining is then ordinary credit. */
  open: boolean
}

/**
 * Get the three-number account statement for a patient: what is owed on work
 * already performed, what is left over as credit, and what remains planned in
 * live budgets.
 */
export async function getPatientAccountStatement(
  tenantId: string,
  patientId: string
): Promise<
  { success: true; data: PatientAccountStatement } | { success: false; code: PaymentErrorCode }
> {
  const patient = await prisma.patient.findFirst({
    where: { id: patientId, tenantId },
    select: { id: true },
  })

  if (!patient) {
    return { success: false, code: 'PATIENT_NOT_FOUND' }
  }

  const [items, totalPaid, earmarks, reservations, advancesAgg, budgetItemsAgg] = await Promise.all([
    getBillableItems(tenantId, patientId),
    getTotalPaid(tenantId, patientId),
    getAppointmentEarmarks(tenantId, patientId),
    getBudgetReservations(tenantId, patientId),
    prisma.patientPayment.aggregate({
      where: { tenantId, patientId, isActive: true, kind: 'ADVANCE' },
      _sum: { amount: true },
    }),
    // BUDGET_ITEM_PROJECTION_COMPLEMENTS_BILLING: the projection of pending
    // budget work excludes exactly what BUDGET_ITEM_BILLABLE_AUTHORITY (see
    // getBillableItems) charges, so an item is never billed and projected at
    // once. It is the negation of ITEM_BILLS_BY_EXECUTED_WORK, the same
    // constant the balance reads; the signal is the EXECUTED link, never
    // BudgetItem.status (an item can leave EXECUTED while its link stays, and
    // the link is what bills). An item whose only EXECUTED link sits on a
    // standing, costed visit is billed by nobody and so stays projected; an
    // item executed at a deleted visit bills and so leaves the projection.
    // The JS `cost <= 0` skip is unobservable here: such an item contributes 0
    // to either figure.
    // Still a single grouped aggregate: a relation filter adds no query, so
    // the query count stays bounded regardless of how many budgets the
    // patient has.
    prisma.budgetItem.aggregate({
      where: {
        status: { notIn: ['EXECUTED', 'CANCELLED'] },
        NOT: ITEM_BILLS_BY_EXECUTED_WORK,
        budget: {
          tenantId,
          patientId,
          isActive: true,
          status: { notIn: ['DRAFT', 'CANCELLED'] },
        },
      },
      _sum: { totalPrice: true },
    }),
  ])

  const allocations = computeFifoAllocation(items, totalPaid, earmarks, reservations)
  // Reduce and diff in integer cents (see toCents at module scope, #403):
  // the dollar-space reduces/subtraction below used to leave sub-cent
  // IEEE-754 residue in appointmentsDebt/totalBilled/advancesCredit.
  const appointmentsDebtCents = allocations.reduce((sum, a) => sum + toCents(a.outstanding), 0)
  const billedCents = items.reduce((sum, item) => sum + toCents(item.cost), 0)
  const paidCents = toCents(totalPaid)

  const reservedAdvances: ReservedAdvanceBalance[] = []
  let heldCents = 0
  if (reservations.size > 0) {
    const { budgets } = computeReservationUsage(items, reservations)
    // Task #562: the shared rule, so the aggregate readers cannot drift from
    // the figure this statement reports.
    heldCents = computeHeldCents(budgets.values())
    for (const [budgetId, b] of budgets) {
      const remainingCents = b.reservedCents - b.consumedCents
      reservedAdvances.push({
        budgetId,
        reserved: fromCents(b.reservedCents),
        consumed: fromCents(b.consumedCents),
        remaining: fromCents(remainingCents),
        open: b.open,
      })
    }
  }
  // Without reservations this is the pre-#529 expression, untouched. With
  // them, money still held for an open budget is not ordinary credit, and
  // money the engine could not apply to billed work (a reservation's excess
  // does not cover other budgets' charges) is read off the allocation itself.
  const advancesCreditCents =
    reservations.size === 0
      ? Math.max(0, paidCents - billedCents)
      : Math.max(
          0,
          paidCents -
            allocations.reduce((sum, a) => sum + toCents(a.paidAmount), 0) -
            heldCents
        )

  return {
    success: true,
    data: {
      appointmentsDebt: fromCents(appointmentsDebtCents),
      // Whatever FIFO could not apply to performed work. Advances already
      // consumed by an item are part of paidAmount, never counted here.
      advancesCredit: fromCents(advancesCreditCents),
      remainingBudgetProjection: budgetItemsAgg._sum.totalPrice?.toNumber() || 0,
      totalBilled: fromCents(billedCents),
      totalPaid,
      advancesTotal: advancesAgg._sum.amount?.toNumber() || 0,
      ...(reservedAdvances.length > 0
        ? { advancesHeld: fromCents(heldCents), reservedAdvances }
        : {}),
    },
  }
}

export interface Debtor {
  patientId: string
  name: string
  totalDebt: number
  totalPaid: number
  outstanding: number
}

function addToMap(map: Map<string, number>, patientId: string | null, cents: number): void {
  if (!patientId) return
  map.set(patientId, (map.get(patientId) || 0) + cents)
}

export interface PatientOutstanding {
  totalDebt: number
  totalPaid: number
  outstanding: number
}

/**
 * Outstanding balance per patient for the whole tenant, keyed by patientId.
 *
 * No per-patient N+1: the whole tenant is covered by exactly six tenant-wide
 * queries (appointments, labworks, payments and reserved payments as grouped
 * aggregates, plus one flat read of the executed budget items and one of the
 * reserved budgets) — there is no query inside any loop here, and callers
 * must not add one.
 *
 * Applies the same charge rules as getBillableItems (appointment cost,
 * labwork price, and executed budget items — see BUDGET_ITEM_* there), so the
 * debt figures stay consistent with the per-patient balance view. If one
 * changes, the other must change with it. The payments
 * aggregate deliberately carries no `kind` filter: an ADVANCE is the
 * patient's money just as much as an APPOINTMENT payment is, and that is
 * what keeps the metric stable across the cancel/restore ADVANCE conversion
 * in convertAppointmentPaymentsToAdvance.
 *
 * Deliberately not earmark-aware, for the same reason as getPatientBalance:
 * earmarking only redistributes a patient's payments among their own
 * billable items, it never changes their totalDebt/totalPaid/outstanding
 * sums. Per-patient FIFO here would turn this into an N+1 loop for no
 * change in the numbers.
 *
 * It IS reservation-aware (task #562), for the same reason as
 * getPatientBalance: money held for an open budget pays no other charge, and
 * omitting it understated the debtors column — under-reporting on the screen
 * the clinic collects from.
 *
 * Arithmetic runs in integer cents and `outstanding` is floored at 0 per
 * patient, so a patient in credit contributes exactly 0 and can never
 * offset another patient's debt.
 */
export async function computeOutstandingByPatient(
  tenantId: string
): Promise<Map<string, PatientOutstanding>> {
  const [appointments, labworks, payments, executedBudgetItems, reservationsByPatient] = await Promise.all([
    prisma.appointment.groupBy({
      by: ['patientId'],
      where: { tenantId, ...VISIT_STANDS, cost: { not: null, gt: 0 } },
      _sum: { cost: true },
    }),
    prisma.labwork.groupBy({
      by: ['patientId'],
      where: { tenantId, isActive: true, price: { gt: 0 }, priceIncludedInAppointment: false },
      _sum: { price: true },
    }),
    prisma.patientPayment.groupBy({
      by: ['patientId'],
      where: { tenantId, isActive: true },
      _sum: { amount: true },
    }),
    // One row per ITEM (a relation filter, not a join on links), so an item
    // with several EXECUTED links is counted once — same rule as
    // getBillableItems, through ITEM_BILLS_BY_EXECUTED_WORK.
    prisma.budgetItem.findMany({
      where: {
        totalPrice: { gt: 0 },
        budget: { tenantId, isActive: true },
        ...ITEM_BILLS_BY_EXECUTED_WORK,
      },
      select: { totalPrice: true, budgetId: true, budget: { select: { patientId: true } } },
    }),
    getBudgetReservationsByPatient(tenantId),
  ])

  const debtCentsByPatient = new Map<string, number>()
  appointments.forEach((r) =>
    addToMap(debtCentsByPatient, r.patientId, toCents(r._sum.cost?.toNumber() || 0))
  )
  labworks.forEach((r) =>
    addToMap(debtCentsByPatient, r.patientId, toCents(r._sum.price?.toNumber() || 0))
  )

  executedBudgetItems.forEach((item) =>
    addToMap(debtCentsByPatient, item.budget.patientId, toCents(item.totalPrice.toNumber()))
  )

  const paidCentsByPatient = new Map<string, number>()
  payments.forEach((r) =>
    addToMap(paidCentsByPatient, r.patientId, toCents(r._sum.amount?.toNumber() || 0))
  )

  // Task #562: the cost each budget's charges carry, so a reservation can be
  // netted out of its patient's available money without walking their items.
  const chargedCentsByBudget = new Map<string, number>()
  executedBudgetItems.forEach((item) =>
    addToMap(chargedCentsByBudget, item.budgetId, toCents(item.totalPrice.toNumber()))
  )

  const result = new Map<string, PatientOutstanding>()
  for (const [patientId, debtCents] of debtCentsByPatient) {
    const paidCents = paidCentsByPatient.get(patientId) || 0
    const reservations = reservationsByPatient.get(patientId)
    // totalPaid stays gross: the held money was received, it just cannot be
    // applied to this debt while the budget it is reserved to is open.
    // No reservations means nothing is held back; the helper spreads its
    // argument, so undefined must not reach it.
    const heldCents = reservations
      ? computeHeldFromCharges(reservations, chargedCentsByBudget)
      : 0
    const availableCents = paidCents - heldCents
    result.set(patientId, {
      totalDebt: fromCents(debtCents),
      totalPaid: fromCents(paidCents),
      outstanding: fromCents(Math.max(0, debtCents - availableCents)),
    })
  }
  return result
}

/**
 * Tenant-wide outstanding total: the sum of every patient's own outstanding
 * balance, each floored at 0 (see computeOutstandingByPatient). Summed in
 * cents and converted to dollars once, so it is exactly equal to the sum of
 * listDebtors' outstanding column.
 */
export async function getTenantOutstandingTotal(tenantId: string): Promise<number> {
  const byPatient = await computeOutstandingByPatient(tenantId)
  let totalCents = 0
  for (const { outstanding } of byPatient.values()) {
    totalCents += toCents(outstanding)
  }
  return fromCents(totalCents)
}

/**
 * List all patients with an outstanding balance for the tenant, sorted by
 * outstanding desc. Shares computeOutstandingByPatient with the dashboard's
 * pending-payments metric, so the two can never disagree.
 */
export async function listDebtors(tenantId: string): Promise<Debtor[]> {
  const byPatient = await computeOutstandingByPatient(tenantId)

  const patientIds = [...byPatient.entries()]
    .filter(([, balance]) => balance.outstanding > 0)
    .map(([id]) => id)

  const patients = await prisma.patient.findMany({
    where: { tenantId, id: { in: patientIds } },
    select: { id: true, firstName: true, lastName: true },
  })

  return patients
    .map((patient) => {
      const balance = byPatient.get(patient.id) as PatientOutstanding
      return {
        patientId: patient.id,
        name: `${patient.firstName} ${patient.lastName}`,
        totalDebt: balance.totalDebt,
        totalPaid: balance.totalPaid,
        outstanding: balance.outstanding,
      }
    })
    .sort((a, b) => b.outstanding - a.outstanding)
}

/**
 * Create a new payment and recalculate FIFO allocation
 */
export async function createPayment(
  tenantId: string,
  patientId: string,
  input: CreatePaymentInput
): Promise<{ success: true; data: SafePayment } | { success: false; code: PaymentErrorCode }> {
  // Verify patient exists
  const patient = await prisma.patient.findFirst({
    where: { id: patientId, tenantId },
    select: { id: true },
  })

  if (!patient) {
    return { success: false, code: 'PATIENT_NOT_FOUND' }
  }

  // Task #562: a payment cannot be both earmarked to an appointment and
  // reserved to a budget. Such a row leaves the general pool twice — once as
  // the earmark, once as the reservation — which drives the item's capacity
  // negative and, because the pool is reduced by that capacity, inflates the
  // pool instead of shrinking it: the patient appears to hold money they
  // never paid. Kept next to the reservation rule below so the two read
  // together.
  if (input.budgetId && input.appointmentId) {
    return { success: false, code: 'BUDGET_RESERVATION_CONFLICT' }
  }

  // Task #529: a reservation must point at a budget of this same patient and
  // tenant (a budget of another patient would park this patient's money on
  // someone else's work), and one that can still receive work.
  if (input.budgetId) {
    const budget = await prisma.budget.findFirst({
      where: { id: input.budgetId, tenantId, patientId, isActive: true },
      select: { status: true },
    })
    if (!budget) {
      return { success: false, code: 'BUDGET_NOT_FOUND' }
    }
    if (budget.status === 'COMPLETED' || budget.status === 'CANCELLED') {
      return { success: false, code: 'BUDGET_NOT_OPEN' }
    }
  }

  // Verify patient still exists before writing (balance no longer caps the amount:
  // overpayment is allowed and becomes credit, applied via FIFO on the next charge)
  const balanceResult = await getPatientBalance(tenantId, patientId)
  if (!balanceResult.success) {
    return { success: false, code: balanceResult.code }
  }

  // Create payment
  const payment = await prisma.patientPayment.create({
    data: {
      tenantId,
      patientId,
      amount: input.amount,
      date: input.date,
      note: input.note || null,
      createdBy: input.createdBy || null,
      kind: input.kind ?? 'ADVANCE',
      appointmentId: input.appointmentId || null,
      budgetId: input.budgetId || null,
    },
    select: PAYMENT_SELECT,
  })

  // Recalculate FIFO
  await recalculatePaidStatus(tenantId, patientId)

  logger.info({ paymentId: payment.id, tenantId, patientId, amount: input.amount }, 'Payment created')

  return { success: true, data: payment }
}

/**
 * List payments for a patient
 */
export async function listPayments(
  tenantId: string,
  patientId: string,
  options?: ListPaymentsOptions
): Promise<{ data: SafePayment[]; total: number }> {
  const where: Prisma.PatientPaymentWhereInput = {
    tenantId,
    patientId,
    // Task #392: the one relaxable filter. See ListPaymentsOptions.
    ...(options?.includeReversed ? {} : { isActive: true }),
    ...(options?.kind && { kind: options.kind }),
  }

  const [payments, total] = await Promise.all([
    prisma.patientPayment.findMany({
      where,
      select: {
        ...PAYMENT_SELECT,
        // Only fetched when asked for. The REVERSED event is the one that
        // carries an operator-written reason; the cancellation conversions
        // have none, and showing "reversed by" next to a payment that was
        // merely reclassified would be a false statement about what happened.
        ...(options?.includeReversed
          ? {
              events: {
                where: { type: 'REVERSED' as const },
                select: { occurredAt: true, actorUserId: true, reason: true },
                orderBy: { occurredAt: 'desc' as const },
                take: 1,
              },
            }
          : {}),
      },
      orderBy: { date: 'desc' },
      take: options?.limit || 50,
      skip: options?.offset || 0,
    }),
    prisma.patientPayment.count({ where }),
  ])

  if (!options?.includeReversed) {
    return { data: payments as SafePayment[], total }
  }

  const withEvents = payments as Array<
    SafePayment & { events?: Array<{ occurredAt: Date; actorUserId: string | null; reason: string | null }> }
  >
  // Task #461: one lookup for every actor on the page.
  const actorOf = await resolveActors(
    tenantId,
    withEvents.map((p) => p.events?.[0]?.actorUserId)
  )

  const data: SafePayment[] = withEvents.map(({ events, ...payment }) => {
    const event = events?.[0]
    return {
      ...payment,
      // A pre-#392 reversal has no event. It still renders as reversed, with
      // the metadata absent rather than invented — the actor who reversed it
      // is genuinely unrecoverable, and a placeholder would read as a record.
      reversal: payment.isActive
        ? null
        : { at: event?.occurredAt ?? payment.updatedAt, actor: actorOf(event?.actorUserId), reason: event?.reason ?? null },
    }
  })

  return { data, total }
}

/** Task #453: one row of the patient's payment-movements ledger. */
export type PaymentMovementType =
  | 'RECEIVED'
  | 'REVERSED'
  | 'CONVERTED_TO_ADVANCE'
  | 'RESTORED_TO_APPOINTMENT'

export interface PaymentMovement {
  type: PaymentMovementType
  at: Date
  amount: Prisma.Decimal
  paymentId: string
  /**
   * The appointment the payment is or was linked to. Kept even after a
   * cancellation converts the payment to ADVANCE (see
   * convertAppointmentPaymentsToAdvance), so a conversion/restore row can
   * still point back to its origin appointment.
   */
  appointmentId: string | null
  /**
   * The origin appointment's date, resolved without an `isActive` filter —
   * the appointment a CONVERTED_TO_ADVANCE event points at is soft-deleted
   * (cancelling is what triggers the conversion), and it must still resolve.
   */
  appointmentDate: Date | null
  actor: ActorView | null
  reason: string | null
  /**
   * RECEIVED rows only: an active APPOINTMENT payment whose appointment has no
   * charge of its own (see isChargeLessAppointment). Derived, read-only — the
   * allocation is not affected by it. Always false on non-RECEIVED rows.
   */
  chargeLess: boolean
}

/**
 * True when no billable item with `cost > 0` is attributable to the
 * appointment: neither its own typed cost nor a priced EXECUTED budget-item
 * link billed at that visit. Derived from getBillableItems output so the
 * charge authority stays in one place.
 */
export function isChargeLessAppointment(items: BillableItem[], appointmentId: string): boolean {
  return !items.some(
    (i) =>
      i.cost > 0 &&
      ((i.type === 'appointment' && i.id === appointmentId) ||
        (i.type === 'budgetItem' && i.appointmentId === appointmentId))
  )
}

export interface ListPaymentMovementsOptions {
  from?: Date
  to?: Date
  // Set by the route when `to` arrived as a bare date: `to` is then the
  // *next* day's midnight and the bound must exclude it (`lt`), not include
  // it (`lte`).
  toExclusive?: boolean
}

/**
 * Task #453: an interleaved, chronological ledger of a patient's payments
 * received plus every REVERSED / CONVERTED_TO_ADVANCE / RESTORED_TO_APPOINTMENT
 * transition — the two latter of which #392 recorded but no surface showed.
 *
 * Deliberately NOT a FIFO/allocation view: it reads `PatientPayment.date` and
 * `PatientPaymentEvent.occurredAt` only, never `computeFifoAllocation`.
 *
 * `from`/`to` bound `date` for a RECEIVED row and `occurredAt` for an event
 * row — the two different "when" this ledger cares about. A payment received
 * before the range but converted inside it therefore shows the conversion,
 * not the receipt.
 */
export async function listPaymentMovements(
  tenantId: string,
  patientId: string,
  options?: ListPaymentMovementsOptions
): Promise<PaymentMovement[]> {
  const range =
    options?.from || options?.to
      ? {
          ...(options.from && { gte: options.from }),
          ...(options.to && (options.toExclusive ? { lt: options.to } : { lte: options.to })),
        }
      : undefined

  const [receivedPayments, events, legacyReversals, billableItems] = await Promise.all([
    prisma.patientPayment.findMany({
      where: { tenantId, patientId, ...(range && { date: range }) },
      select: {
        id: true,
        amount: true,
        date: true,
        createdBy: true,
        appointmentId: true,
        kind: true,
        isActive: true,
      },
    }),
    // The event has no patientId of its own (see the model comment on
    // PatientPaymentEvent) — scoped to the patient through its payment.
    prisma.patientPaymentEvent.findMany({
      where: {
        tenantId,
        payment: { patientId },
        type: { in: ['REVERSED', 'CONVERTED_TO_ADVANCE', 'RESTORED_TO_APPOINTMENT'] },
        ...(range && { occurredAt: range }),
      },
      select: {
        type: true,
        occurredAt: true,
        actorUserId: true,
        reason: true,
        paymentId: true,
        payment: { select: { amount: true, appointmentId: true } },
      },
    }),
    // Reversals from before #392 have no event (see getCashCollectedBetween's
    // legacy leg above) — `updatedAt` is the closest thing the row carries to
    // "when it was reversed". Rendered with no invented actor/reason, matching
    // listPayments' fallback for the same rows.
    prisma.patientPayment.findMany({
      where: {
        tenantId,
        patientId,
        isActive: false,
        updatedAt: range,
        events: { none: { type: 'REVERSED' } },
      },
      select: { id: true, amount: true, updatedAt: true, appointmentId: true },
    }),
    getBillableItems(tenantId, patientId),
  ])

  const appointmentIds = [
    ...new Set(
      [
        ...receivedPayments.map((p) => p.appointmentId),
        ...events.map((e) => e.payment.appointmentId),
        ...legacyReversals.map((p) => p.appointmentId),
      ].filter((id): id is string => !!id)
    ),
  ]
  // No `isActive` filter: the origin appointment of a CONVERTED_TO_ADVANCE
  // event is soft-deleted by the same cancellation that created the event.
  const appointments =
    appointmentIds.length === 0
      ? []
      : await prisma.appointment.findMany({
          where: { tenantId, id: { in: appointmentIds } },
          select: { id: true, startTime: true },
        })
  const appointmentDateOf = new Map(appointments.map((a) => [a.id, a.startTime]))

  // Task #461: one actor lookup for every row on the page.
  const actorOf = await resolveActors(tenantId, [
    ...receivedPayments.map((p) => p.createdBy),
    ...events.map((e) => e.actorUserId),
  ])

  const movements: PaymentMovement[] = [
    ...receivedPayments.map(
      (p): PaymentMovement => ({
        type: 'RECEIVED',
        at: p.date,
        amount: p.amount,
        paymentId: p.id,
        appointmentId: p.appointmentId,
        appointmentDate: p.appointmentId ? appointmentDateOf.get(p.appointmentId) ?? null : null,
        actor: actorOf(p.createdBy),
        reason: null,
        chargeLess:
          p.isActive &&
          p.kind === 'APPOINTMENT' &&
          p.appointmentId !== null &&
          isChargeLessAppointment(billableItems, p.appointmentId),
      })
    ),
    ...events.map(
      (e): PaymentMovement => ({
        type: e.type,
        at: e.occurredAt,
        amount: e.payment.amount,
        paymentId: e.paymentId,
        appointmentId: e.payment.appointmentId,
        appointmentDate: e.payment.appointmentId
          ? appointmentDateOf.get(e.payment.appointmentId) ?? null
          : null,
        actor: actorOf(e.actorUserId),
        reason: e.reason,
        chargeLess: false,
      })
    ),
    ...legacyReversals.map(
      (p): PaymentMovement => ({
        type: 'REVERSED',
        at: p.updatedAt,
        amount: p.amount,
        paymentId: p.id,
        appointmentId: p.appointmentId,
        appointmentDate: p.appointmentId ? appointmentDateOf.get(p.appointmentId) ?? null : null,
        actor: null,
        reason: null,
        chargeLess: false,
      })
    ),
  ]

  movements.sort((a, b) => b.at.getTime() - a.at.getTime())
  return movements
}

/**
 * Task #395: cash collected in a period, on a CONTRA-ENTRY basis.
 *
 * "What came in this month" is the sum of payments DATED in the month, minus
 * reversals that HAPPENED in the month. A month, once reported, never changes
 * afterwards.
 *
 * That is why the positive leg deliberately does NOT filter `isActive`. Doing
 * so would make a payment taken in December and reversed in March disappear
 * from December's figure, in March — reintroducing the very defect #395 exists
 * to fix (a revenue number moving with no money moving), just by a different
 * mechanism. The reversal is booked where it happened instead.
 *
 * Immune to FIFO/earmark allocation by construction: it reads amounts and
 * dates, never `Appointment.isPaid`. A change like #390 cannot move it.
 */
export async function getCashCollectedBetween(
  tenantId: string,
  from: Date,
  to: Date
): Promise<number> {
  const [collected, reversals, legacyReversals] = await Promise.all([
    prisma.patientPayment.aggregate({
      where: { tenantId, date: { gte: from, lte: to } },
      _sum: { amount: true },
    }),
    // Reversals booked at the moment they happened (#392 records occurredAt).
    // An aggregate cannot sum across the relation, and the row count here is
    // bounded by how many reversals a clinic performs in a month.
    prisma.patientPaymentEvent.findMany({
      where: { tenantId, type: 'REVERSED', occurredAt: { gte: from, lte: to } },
      select: { payment: { select: { amount: true } } },
    }),
    // Reversals from before #392 have no event, so there is no record of WHEN
    // they happened. `updatedAt` is the closest thing the row carries, and the
    // alternative is worse: without this leg such a payment would count
    // positively in its month forever and never be subtracted anywhere.
    prisma.patientPayment.findMany({
      where: {
        tenantId,
        isActive: false,
        updatedAt: { gte: from, lte: to },
        events: { none: { type: 'REVERSED' } },
      },
      select: { amount: true },
    }),
  ])

  const collectedCents = toCents(collected._sum.amount?.toNumber() ?? 0)
  const reversedCents =
    reversals.reduce((sum, e) => sum + toCents(e.payment.amount.toNumber()), 0) +
    legacyReversals.reduce((sum, p) => sum + toCents(p.amount.toNumber()), 0)

  return fromCents(collectedCents - reversedCents)
}

// Appended to a converted payment's note so it reads as self-explanatory in
// Entregas; stripped back off on restore via a suffix match.
export const CANCELLED_APPOINTMENT_NOTE_SUFFIX = ' (cita cancelada)'

/**
 * Task #449: the actor recorded for a transition no person performed.
 *
 * `PatientPaymentEvent.actorUserId` is nullable, and that null is ALREADY
 * TAKEN: #392 renders a pre-#392 reversal with a null actor precisely because
 * the actor is UNRECOVERABLE. A script writing null would collapse "a system
 * process did this" into "we do not know who did this" — in the one column
 * whose whole purpose is telling those apart. A sentinel says something true;
 * a null says something false by omission.
 *
 * The `system:` prefix is the contract. Keep this the only such constant: the
 * column has no foreign key, so nothing stops a future writer inventing
 * `'system-backfill'` instead, and two spellings of the same idea is how the
 * duplication this task exists to remove got started.
 *
 * Any UI that renders an actor must treat a `system:` value as "system" rather
 * than printing it. Nothing renders conversion events today — that is #453 —
 * so this is a constraint on #453, not a defect now.
 */
export const SYSTEM_ACTOR_BACKFILL_406 = 'system:backfill-406'

/** Task #597: the actor recorded by the repair of edit-cancelled appointments' payments. */
export const SYSTEM_ACTOR_REPAIR_597 = 'system:repair-597'

/**
 * Convert every active kind=APPOINTMENT payment linked to a cancelled
 * appointment into a kind=ADVANCE payment, inside the caller's transaction.
 * appointmentId is deliberately kept (not nulled) — it is the only
 * discriminator restoreAppointmentPaymentsFromAdvance uses to find its way
 * back, and every read of PatientPayment.appointmentId elsewhere in this
 * service filters on kind too, so leaving it set cannot leak into any
 * existing FIFO/earmark computation (getAppointmentEarmarks,
 * hasRecordedAppointmentPayment both require kind='APPOINTMENT').
 *
 * findMany + a per-row update (not a set-based updateMany) because the note
 * suffix must be appended to each row's *existing* note, which SQL-side
 * updateMany cannot express. "Simplifying" this into an updateMany would
 * drop the suffix and silently break the suffix strip that
 * restoreAppointmentPaymentsFromAdvance relies on to restore the original
 * note. findMany (not findFirst) because the loop must cover every matching
 * row even if the single-active-row-per-appointment invariant enforced by
 * hasRecordedAppointmentPayment plus deletePayment's soft-delete were ever
 * violated by a race.
 */
export async function convertAppointmentPaymentsToAdvance(
  tx: Prisma.TransactionClient,
  tenantId: string,
  appointmentId: string,
  actorUserId: string | null
): Promise<void> {
  const payments = await tx.patientPayment.findMany({
    where: { tenantId, appointmentId, kind: 'APPOINTMENT', isActive: true },
    select: { id: true, note: true },
  })

  for (const payment of payments) {
    await tx.patientPayment.update({
      where: { id: payment.id },
      data: {
        kind: 'ADVANCE',
        note: `${payment.note ?? ''}${CANCELLED_APPOINTMENT_NOTE_SUFFIX}`,
      },
    })
    // Task #392: one event per payment, not one per appointment — each
    // payment's history has to stand on its own when a balance is disputed.
    // Written in the caller's transaction, so a cancellation cannot half-land:
    // money changing meaning and the record of it changing are one fact.
    await tx.patientPaymentEvent.create({
      data: { tenantId, paymentId: payment.id, type: 'CONVERTED_TO_ADVANCE', actorUserId },
    })
  }
}

/**
 * Reverse convertAppointmentPaymentsToAdvance on restore: only rows this
 * feature itself converted can match (kind=ADVANCE with a non-null
 * appointmentId), because the only client-facing payment-creation endpoint
 * (POST /api/patients/:id/payments, createPaymentSchema in
 * apps/api/src/routes/patients.ts) accepts just {amount, date, note} — kind
 * always falls to createPayment's 'ADVANCE' default and appointmentId to
 * null. A payment the operator deleted (isActive=false) in the meantime is
 * deliberately excluded: the money was given back, so the restored
 * appointment should read as unpaid again.
 */
export async function restoreAppointmentPaymentsFromAdvance(
  tx: Prisma.TransactionClient,
  tenantId: string,
  appointmentId: string,
  actorUserId: string | null
): Promise<void> {
  const payments = await tx.patientPayment.findMany({
    where: { tenantId, appointmentId, kind: 'ADVANCE', isActive: true },
    select: { id: true, note: true },
  })

  for (const payment of payments) {
    await tx.patientPayment.update({
      where: { id: payment.id },
      data: {
        kind: 'APPOINTMENT',
        note: payment.note?.endsWith(CANCELLED_APPOINTMENT_NOTE_SUFFIX)
          ? payment.note.slice(0, -CANCELLED_APPOINTMENT_NOTE_SUFFIX.length)
          : payment.note,
      },
    })
    // Task #392: the inverse is logged for the same reason the conversion is,
    // and NOT logging it would be worse than logging neither. A ledger holding
    // only the cancel half of a cancel/restore round trip reads as a genuine
    // imbalance and invites someone to investigate a discrepancy the system
    // invented.
    await tx.patientPaymentEvent.create({
      data: { tenantId, paymentId: payment.id, type: 'RESTORED_TO_APPOINTMENT', actorUserId },
    })
  }
}

export interface ReversePaymentInput {
  /**
   * Task #392: who reversed it. The PIN-profile id when a profile is active —
   * the caller passes `profileUserId || userId`, so this answers "who", not
   * "which terminal". Nullable only because the token may carry neither.
   */
  actorUserId: string | null
  /** Why. Required by product decision; free text, no taxonomy. */
  reason: string
}

/**
 * Reverse a payment (soft delete), log the reversal, and recalculate FIFO.
 *
 * Task #392: the payment update and its audit event are written in ONE
 * transaction. Reversing money and recording who reversed it are not two
 * independent facts — a reversal that lands without its event is precisely the
 * silent undo this task exists to remove, and it would be invisible because the
 * balance would still look right.
 *
 * recalculatePaidStatus stays OUTSIDE the transaction, where it already was: it
 * recomputes cached columns across every billable item for the patient, and
 * holding a write transaction open for that is a different trade from the one
 * being made here.
 */
export async function deletePayment(
  tenantId: string,
  paymentId: string,
  input: ReversePaymentInput
): Promise<{ success: true; data: SafePayment } | { success: false; code: PaymentErrorCode }> {
  const payment = await prisma.patientPayment.findFirst({
    where: { id: paymentId, tenantId },
    select: { id: true, patientId: true, isActive: true },
  })

  if (!payment) {
    return { success: false, code: 'NOT_FOUND' }
  }

  if (!payment.isActive) {
    return { success: false, code: 'ALREADY_INACTIVE' }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.patientPayment.update({
      where: { id: paymentId },
      data: { isActive: false },
      select: PAYMENT_SELECT,
    })
    await tx.patientPaymentEvent.create({
      data: {
        tenantId,
        paymentId,
        type: 'REVERSED',
        actorUserId: input.actorUserId,
        reason: input.reason,
      },
    })
    return row
  })

  // Recalculate FIFO after removing payment
  await recalculatePaidStatus(tenantId, payment.patientId)

  logger.info(
    { paymentId, tenantId, patientId: payment.patientId, actorUserId: input.actorUserId },
    'Payment reversed'
  )

  return { success: true, data: updated }
}
