import { prisma, Prisma, AppointmentStatus } from '@dental/database'
import { logger } from '../utils/logger.js'
import { resolveActors, type ActorView } from './actor.service.js'
import {
  computeFifoAllocation,
  convertAppointmentPaymentsToAdvance,
  createPayment,
  getAppointmentEarmarks,
  getBudgetReservations,
  getTotalPaid,
  listBillableItems,
  recalculatePaidStatus,
  restoreAppointmentPaymentsFromAdvance,
  type PaymentErrorCode,
} from './payment.service.js'
import { getTenantTimezone } from './tenant-timezone.service.js'
import { zonedDayRange, zonedWeekRange } from '../utils/zoned-day.js'

// Fields to include in appointment responses
const APPOINTMENT_SELECT = {
  id: true,
  tenantId: true,
  patientId: true,
  doctorId: true,
  startTime: true,
  endTime: true,
  duration: true,
  status: true,
  type: true,
  notes: true,
  privateNotes: true,
  cost: true,
  isPaid: true,
  isActive: true,
  createdBy: true,
  createdAt: true,
  updatedAt: true,
} as const

const PATIENT_INCLUDE = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
} as const

const DOCTOR_INCLUDE = {
  id: true,
  firstName: true,
  lastName: true,
  specialty: true,
  email: true,
} as const

export type SafeAppointment = {
  id: string
  tenantId: string
  patientId: string
  doctorId: string
  startTime: Date
  endTime: Date
  duration: number
  status: AppointmentStatus
  type: string | null
  notes: string | null
  privateNotes: string | null
  cost: Prisma.Decimal | null
  isPaid: boolean
  isActive: boolean
  createdBy: string | null
  createdAt: Date
  updatedAt: Date
  // FIFO breakdown — present only on endpoints that compute the allocation for
  // the appointment's patient (getAppointmentsByPatient, getAppointmentById,
  // the write paths, and on the appointment list for every row with a cost and
  // for the patients that have an executed budget item on the page). undefined
  // elsewhere.
  paidAmount?: number
  outstanding?: number
  /**
   * Task #544: the executed budget items charged to this appointment, summed
   * for DISPLAY ONLY. Each item is its own charge in the ledger (the budget
   * identity is what lets an advance be reserved to a budget); this is an
   * aggregate, never a merge, and it is kept apart from `cost`/`paidAmount`/
   * `outstanding`.
   *
   * Task #590 narrowed when it appears at all: the field is built from the
   * patient's billable items, and an executed item on an appointment carrying
   * a cost above zero no longer is one (APPOINTMENT_COST_IS_THE_AUTHORITY in
   * payment.service.ts). So this is absent both when the appointment carries
   * no executed item AND when its own cost is the charge for them — a reader
   * must not take its absence for "nothing was executed here".
   */
  budgetItems?: { count: number; cost: number; paidAmount: number; outstanding: number }
  // Actual linked-payment state. paidAmount now agrees with this for the
  // earmarked case (a consultation payment claims its own appointment
  // first); recordedPaidAmount stays a separate field because it is what
  // the "reverse consultation payment" action would undo, which is not
  // necessarily all of paidAmount when older pool money also contributed.
  hasRecordedPayment?: boolean
  recordedPaidAmount?: number
  recordedPaymentId?: string | null
  /**
   * Task #451: consultation payments recorded on this appointment and later
   * reversed. Empty on endpoints that do not compute the payment breakdown.
   * Separate from the fields above on purpose — those describe the money that
   * currently counts, this is history, and conflating them is what would put
   * the reversal control back on an already-reversed payment.
   */
  reversedPayments?: Array<{ amount: number; at: Date; actor: ActorView | null; reason: string | null }>
  patient?: {
    id: string
    firstName: string
    lastName: string
    email: string | null
    phone: string | null
  }
  doctor?: {
    id: string
    firstName: string
    lastName: string
    specialty: string | null
    email: string | null
  }
}

export type AppointmentErrorCode =
  | 'NOT_FOUND'
  | 'ALREADY_INACTIVE'
  | 'ALREADY_ACTIVE'
  | 'INVALID_PATIENT'
  | 'INVALID_DOCTOR'
  | 'TIME_CONFLICT'
  | 'INVALID_TIME_RANGE'
  | 'PAST_APPOINTMENT'
  | 'CANNOT_UNMARK_PAID'
  | 'PAYMENT_FAILED'
  | 'EXCEEDS_BALANCE'

export interface CreateAppointmentInput {
  patientId: string
  doctorId: string
  startTime: Date
  endTime: Date
  duration?: number
  status?: AppointmentStatus
  type?: string
  notes?: string
  privateNotes?: string
  cost?: number
  // Amount paid that day; legacy isPaid=true implies paidAmount = cost when omitted.
  paidAmount?: number
  isPaid?: boolean
  createdBy?: string
}

export interface UpdateAppointmentInput {
  patientId?: string
  doctorId?: string
  startTime?: Date
  endTime?: Date
  duration?: number
  status?: AppointmentStatus
  type?: string | null
  notes?: string | null
  privateNotes?: string | null
  cost?: number | null
  paidAmount?: number
  isPaid?: boolean
}

export interface ListAppointmentsOptions {
  limit?: number
  offset?: number
  includeInactive?: boolean
  doctorId?: string
  patientId?: string
  status?: AppointmentStatus
  from?: Date
  to?: Date
}

export interface CalendarOptions {
  from: Date
  to: Date
  doctorId?: string
  patientId?: string
  status?: AppointmentStatus
  includeInactive?: boolean
}

/**
 * Build the filter shared by listAppointments and countAppointments, so the
 * count can never drift from the rows the list returns.
 */
function buildListAppointmentsWhere(
  tenantId: string,
  options?: Omit<ListAppointmentsOptions, 'limit' | 'offset'>
): Prisma.AppointmentWhereInput {
  const { includeInactive = false, doctorId, patientId, status, from, to } = options || {}

  return {
    tenantId,
    ...(includeInactive ? {} : { isActive: true }),
    ...(doctorId && { doctorId }),
    ...(patientId && { patientId }),
    ...(status && { status }),
    ...(from || to
      ? {
          startTime: {
            ...(from && { gte: from }),
            ...(to && { lte: to }),
          },
        }
      : {}),
  }
}

/**
 * Count appointments matching the same filters as listAppointments
 */
export async function countAppointments(
  tenantId: string,
  options?: Omit<ListAppointmentsOptions, 'limit' | 'offset'>
): Promise<number> {
  return prisma.appointment.count({ where: buildListAppointmentsWhere(tenantId, options) })
}

/**
 * Verify patient belongs to tenant
 */
export async function verifyPatientBelongsToTenant(
  patientId: string,
  tenantId: string
): Promise<boolean> {
  const patient = await prisma.patient.findUnique({
    where: { id: patientId },
    select: { tenantId: true, isActive: true },
  })
  return patient?.tenantId === tenantId && patient?.isActive === true
}

/**
 * Verify doctor belongs to tenant
 */
export async function verifyDoctorBelongsToTenant(
  doctorId: string,
  tenantId: string
): Promise<boolean> {
  const doctor = await prisma.doctor.findUnique({
    where: { id: doctorId },
    select: { tenantId: true, isActive: true },
  })
  return doctor?.tenantId === tenantId && doctor?.isActive === true
}

/**
 * Check for time conflicts with existing appointments
 */
export async function checkTimeConflict(
  tenantId: string,
  doctorId: string,
  startTime: Date,
  endTime: Date,
  excludeAppointmentId?: string
): Promise<{ hasConflict: boolean; conflictingAppointment?: SafeAppointment }> {
  const where: Prisma.AppointmentWhereInput = {
    tenantId,
    doctorId,
    isActive: true,
    status: { notIn: ['CANCELLED', 'NO_SHOW'] },
    // Check for overlapping time ranges
    AND: [{ startTime: { lt: endTime } }, { endTime: { gt: startTime } }],
    ...(excludeAppointmentId && { id: { not: excludeAppointmentId } }),
  }

  const conflicting = await prisma.appointment.findFirst({
    where,
    select: APPOINTMENT_SELECT,
  })

  if (conflicting) {
    return { hasConflict: true, conflictingAppointment: conflicting as SafeAppointment }
  }

  return { hasConflict: false }
}

/**
 * List all appointments for a tenant
 */
export async function listAppointments(
  tenantId: string,
  options?: ListAppointmentsOptions
): Promise<SafeAppointment[]> {
  const { limit = 50, offset = 0, ...filters } = options || {}

  const where = buildListAppointmentsWhere(tenantId, filters)

  const appointments = await prisma.appointment.findMany({
    where,
    select: {
      ...APPOINTMENT_SELECT,
      patient: { select: PATIENT_INCLUDE },
      doctor: { select: DOCTOR_INCLUDE },
    },
    take: limit,
    skip: offset,
    orderBy: { startTime: 'asc' },
  })

  // Task #619: the agenda must show what a visit bills even when the charge
  // comes from executed budget items instead of the appointment's own cost.
  // Task #587: a costed row also needs the FIFO figure, or the agenda cannot
  // tell a partly paid visit from an unpaid one. Only the patients with an
  // executed item or a costed row on this page pay for a FIFO run; rows of
  // other patients stay exactly as they were (no invented paidAmount).
  const fifoPatientIds = await findPatientsBillingByExecutedItems(appointments.map((a) => a.id))
  for (const a of appointments) if (a.cost !== null) fifoPatientIds.add(a.patientId)
  const maps = await buildAllocationMapsForPatients(tenantId, fifoPatientIds)
  const merged = (appointments as SafeAppointment[]).map((a) =>
    fifoPatientIds.has(a.patientId) ? mergeAllocation(a, maps) : a
  )

  return attachRecordedPayments(tenantId, merged)
}

/**
 * Get appointments for calendar view (optimized for date range queries)
 */
export async function getCalendarAppointments(
  tenantId: string,
  options: CalendarOptions
): Promise<SafeAppointment[]> {
  const { from, to, doctorId, patientId, status, includeInactive = false } = options

  const where: Prisma.AppointmentWhereInput = {
    tenantId,
    ...(includeInactive ? {} : { isActive: true }),
    ...(doctorId && { doctorId }),
    ...(patientId && { patientId }),
    ...(status && { status }),
    // Get appointments that overlap with the date range
    AND: [{ startTime: { lt: to } }, { endTime: { gt: from } }],
  }

  const appointments = await prisma.appointment.findMany({
    where,
    select: {
      ...APPOINTMENT_SELECT,
      patient: { select: PATIENT_INCLUDE },
      doctor: { select: DOCTOR_INCLUDE },
    },
    orderBy: { startTime: 'asc' },
  })

  return attachRecordedPayments(tenantId, appointments as SafeAppointment[])
}

/**
 * Get a single appointment by ID
 */
export async function getAppointmentById(
  tenantId: string,
  id: string
): Promise<SafeAppointment | null> {
  const appointment = await prisma.appointment.findUnique({
    where: { id },
    select: {
      ...APPOINTMENT_SELECT,
      patient: { select: PATIENT_INCLUDE },
      doctor: { select: DOCTOR_INCLUDE },
    },
  })

  if (!appointment || appointment.tenantId !== tenantId) {
    return null
  }

  const allocationMap = await buildPatientAllocationMap(tenantId, appointment.patientId)
  const merged = mergeAllocation(appointment as SafeAppointment, allocationMap)
  return (await attachRecordedPayments(tenantId, [merged]))[0]
}

/**
 * Build a map of appointmentId → FifoAllocation for every billable item
 * the patient has, computed against their total active payments. Used by
 * endpoints that need to expose paidAmount/outstanding per appointment.
 */
async function buildPatientAllocationMap(
  tenantId: string,
  patientId: string
): Promise<AllocationMaps> {
  const [items, totalPaid, earmarks, reservations] = await Promise.all([
    listBillableItems(tenantId, patientId),
    getTotalPaid(tenantId, patientId),
    getAppointmentEarmarks(tenantId, patientId),
    getBudgetReservations(tenantId, patientId),
  ])
  const allocations = computeFifoAllocation(items, totalPaid, earmarks, reservations)
  const appointments: AllocationMaps['appointments'] = new Map()
  const budgetItems: AllocationMaps['budgetItems'] = new Map()
  for (const a of allocations) {
    if (a.type === 'appointment') {
      appointments.set(a.id, { paidAmount: a.paidAmount, outstanding: a.outstanding, isPaid: a.isPaid })
    } else if (a.type === 'budgetItem' && a.appointmentId) {
      // BUDGET_ITEMS_DISPLAY_AGGREGATE: sum, in cents, the allocations of the
      // budget items attributed to this appointment. Display only — the
      // allocations themselves stay one per item.
      const sum = budgetItems.get(a.appointmentId) ?? { count: 0, cost: 0, paidAmount: 0, outstanding: 0 }
      budgetItems.set(a.appointmentId, {
        count: sum.count + 1,
        cost: (Math.round(sum.cost * 100) + Math.round(a.cost * 100)) / 100,
        paidAmount: (Math.round(sum.paidAmount * 100) + Math.round(a.paidAmount * 100)) / 100,
        outstanding: (Math.round(sum.outstanding * 100) + Math.round(a.outstanding * 100)) / 100,
      })
    }
    // labwork allocations are intentionally not surfaced per appointment.
  }
  return { appointments, budgetItems }
}

/**
 * The response shape a write path returns: the appointment with its patient's
 * FIFO allocation (paidAmount/outstanding/budgetItems) and its recorded
 * payments. The store swaps a write response into the list wholesale, so a
 * write that skipped this would drop the figures from the row it replaces.
 */
async function withAllocationAndPayments(
  tenantId: string,
  appointment: SafeAppointment
): Promise<SafeAppointment> {
  const maps = await buildPatientAllocationMap(tenantId, appointment.patientId)
  return (await attachRecordedPayments(tenantId, [mergeAllocation(appointment, maps)]))[0]
}

/**
 * Which of the given appointments' patients have an EXECUTED budget item on
 * this page. A filter on who needs the FIFO run, not a second derivation of
 * the amount: the figure itself still comes from buildPatientAllocationMap.
 * The ids are already tenant-scoped by the caller's query.
 */
async function findPatientsBillingByExecutedItems(
  appointmentIds: string[]
): Promise<Set<string>> {
  if (appointmentIds.length === 0) return new Set()
  const links = await prisma.budgetItemAppointment.findMany({
    where: { role: 'EXECUTED', appointmentId: { in: appointmentIds } },
    select: { appointment: { select: { patientId: true } } },
  })
  return new Set(links.map((l) => l.appointment.patientId))
}

/**
 * The allocation maps of several patients, merged. One FIFO run per distinct
 * patient — the same run the account statement uses.
 */
async function buildAllocationMapsForPatients(
  tenantId: string,
  patientIds: Iterable<string>
): Promise<AllocationMaps> {
  const merged: AllocationMaps = { appointments: new Map(), budgetItems: new Map() }
  const allMaps = await Promise.all(
    [...patientIds].map((patientId) => buildPatientAllocationMap(tenantId, patientId))
  )
  for (const maps of allMaps) {
    for (const [id, value] of maps.appointments) merged.appointments.set(id, value)
    for (const [id, value] of maps.budgetItems) merged.budgetItems.set(id, value)
  }
  return merged
}

type AllocationMaps = {
  appointments: Map<string, { paidAmount: number; outstanding: number; isPaid: boolean }>
  budgetItems: Map<string, { count: number; cost: number; paidAmount: number; outstanding: number }>
}

/**
 * Attach paidAmount/outstanding to an appointment using the patient's FIFO
 * allocation map. Also overrides isPaid with the FIFO-derived value so the
 * client always sees a consistent view (the persisted column is a cache
 * that may briefly lag if a write skipped recalc).
 *
 * Appointments not present in the map (cost null/0) get paidAmount=0 and
 * the persisted isPaid, which recalculatePaidStatus keeps false for a visit
 * that bills nothing.
 */
function mergeAllocation(appointment: SafeAppointment, maps: AllocationMaps): SafeAppointment {
  const budgetItems = maps.budgetItems.get(appointment.id)
  const withBudgetItems = budgetItems ? { ...appointment, budgetItems } : appointment
  const split = maps.appointments.get(appointment.id)
  if (!split) {
    return { ...withBudgetItems, paidAmount: 0, outstanding: 0 }
  }
  return {
    ...withBudgetItems,
    paidAmount: split.paidAmount,
    outstanding: split.outstanding,
    isPaid: split.isPaid,
  }
}

async function attachRecordedPayments(
  tenantId: string,
  appointments: SafeAppointment[]
): Promise<SafeAppointment[]> {
  if (appointments.length === 0) return appointments
  const appointmentIds = appointments.map((a) => a.id)

  // Task #451: two queries, not one relaxed filter.
  //
  // The `isActive: true` below is what makes `hasRecordedPayment` mean "there
  // is a payment here that can be reversed" — three behaviours hang off it: the
  // reversal control, #402's disclosure line, and the cancel warning. Relaxing
  // it to pick up reversed rows would resurrect the reversal control on a
  // payment the API already answers ALREADY_INACTIVE for, and would move
  // recordedPaidAmount and paidAmount, which are money figures. So reversed
  // rows are fetched separately and land in a separate field.
  //
  // The two lookups are deliberately shaped differently and must stay that way:
  // at most ONE payment can be active on an appointment, but any number can
  // have been reversed over its life.
  const [payments, reversed] = await Promise.all([
    prisma.patientPayment.findMany({
      where: {
        tenantId,
        appointmentId: { in: appointmentIds },
        kind: 'APPOINTMENT',
        isActive: true,
      },
      select: { id: true, appointmentId: true, amount: true },
    }),
    prisma.patientPayment.findMany({
      where: {
        tenantId,
        appointmentId: { in: appointmentIds },
        kind: 'APPOINTMENT',
        isActive: false,
      },
      select: {
        appointmentId: true,
        amount: true,
        updatedAt: true,
        // One round trip for the whole page, not one per appointment.
        events: {
          where: { type: 'REVERSED' },
          select: { occurredAt: true, actorUserId: true, reason: true },
          orderBy: { occurredAt: 'desc' },
          take: 1,
        },
      },
      orderBy: { date: 'desc' },
    }),
  ])

  // Task #461: one lookup for every actor on the page.
  const actorOf = await resolveActors(
    tenantId,
    reversed.map((p) => p.events[0]?.actorUserId)
  )

  return appointments.map((a) => {
    const payment = payments.find((p) => p.appointmentId === a.id)
    return {
      ...a,
      recordedPaidAmount: payment?.amount.toNumber() ?? 0,
      hasRecordedPayment: !!payment,
      recordedPaymentId: payment?.id ?? null,
      reversedPayments: reversed
        .filter((p) => p.appointmentId === a.id)
        .map((p) => ({
          amount: p.amount.toNumber(),
          // A reversal recorded before #392 has no event. `updatedAt` is the
          // closest date the row carries; actor and reason stay null rather
          // than being invented, matching what listPayments does for the
          // Entregas surface.
          at: p.events[0]?.occurredAt ?? p.updatedAt,
          actor: actorOf(p.events[0]?.actorUserId),
          reason: p.events[0]?.reason ?? null,
        })),
    }
  })
}

/**
 * Create a new appointment
 */
export async function createAppointment(
  tenantId: string,
  data: CreateAppointmentInput
): Promise<{ appointment?: SafeAppointment; error?: { code: AppointmentErrorCode; message: string } }> {
  // Validate time range
  if (data.startTime >= data.endTime) {
    return {
      error: { code: 'INVALID_TIME_RANGE', message: 'End time must be after start time' },
    }
  }

  // Verify patient belongs to tenant
  const patientValid = await verifyPatientBelongsToTenant(data.patientId, tenantId)
  if (!patientValid) {
    return {
      error: { code: 'INVALID_PATIENT', message: 'Patient not found or does not belong to this clinic' },
    }
  }

  // Verify doctor belongs to tenant
  const doctorValid = await verifyDoctorBelongsToTenant(data.doctorId, tenantId)
  if (!doctorValid) {
    return {
      error: { code: 'INVALID_DOCTOR', message: 'Doctor not found or does not belong to this clinic' },
    }
  }

  // Check for time conflicts
  const conflict = await checkTimeConflict(tenantId, data.doctorId, data.startTime, data.endTime)
  if (conflict.hasConflict) {
    return {
      error: {
        code: 'TIME_CONFLICT',
        message: `Doctor already has an appointment at this time`,
      },
    }
  }

  // Calculate duration if not provided
  const duration = data.duration ?? Math.round((data.endTime.getTime() - data.startTime.getTime()) / 60000)

  const appointment = await prisma.appointment.create({
    data: {
      tenantId,
      patientId: data.patientId,
      doctorId: data.doctorId,
      startTime: data.startTime,
      endTime: data.endTime,
      duration,
      status: data.status ?? 'SCHEDULED',
      type: data.type,
      notes: data.notes,
      privateNotes: data.privateNotes,
      cost: data.cost,
      isPaid: false, // Always false; FIFO payment system is the source of truth
      createdBy: data.createdBy,
    },
    select: {
      ...APPOINTMENT_SELECT,
      patient: { select: PATIENT_INCLUDE },
      doctor: { select: DOCTOR_INCLUDE },
    },
  })

  // Record the day's payment (kind = APPOINTMENT), separate from Entregas.
  const effectivePaidAmount = resolveEffectivePaidAmount(data.paidAmount, data.isPaid, data.cost)
  if (effectivePaidAmount && effectivePaidAmount > 0) {
    const transition = await applyPaidTransition(
      tenantId,
      data.patientId,
      effectivePaidAmount,
      data.startTime,
      appointment.id,
      data.createdBy ?? null
    )
    if (!transition.ok) {
      logger.warn(
        { appointmentId: appointment.id, code: transition.code },
        'Auto-payment failed for appointment marked as paid'
      )
      return { error: { code: transition.code, message: transition.message } }
    }
    const updated = await getAppointmentById(tenantId, appointment.id)
    if (updated) {
      logger.info(`Appointment created with auto-payment: ${appointment.id} for tenant ${tenantId}`)
      return { appointment: updated }
    }
  }

  logger.info(`Appointment created: ${appointment.id} for tenant ${tenantId}`)
  return { appointment: await withAllocationAndPayments(tenantId, appointment as SafeAppointment) }
}

// Legacy isPaid:true (no paidAmount sent) is interpreted as paidAmount = cost.
function resolveEffectivePaidAmount(
  paidAmount: number | undefined,
  isPaid: boolean | undefined,
  cost: number | null | undefined
): number | undefined {
  if (paidAmount !== undefined) return paidAmount
  if (isPaid === true) return cost ?? undefined
  return undefined
}

// Records the day's payment as a linked PatientPayment; no cap against
// outstanding balance — overpaying becomes credit, same as createPayment.
async function applyPaidTransition(
  tenantId: string,
  patientId: string,
  paidAmount: number,
  date: Date,
  appointmentId: string,
  actorUserId: string | null
): Promise<{ ok: true } | { ok: false; code: AppointmentErrorCode; message: string }> {
  const paymentResult = await createPayment(tenantId, patientId, {
    amount: paidAmount,
    date,
    note: 'Pago en consulta',
    kind: 'APPOINTMENT',
    appointmentId,
    createdBy: actorUserId ?? undefined,
  })

  if (!paymentResult.success) {
    return {
      ok: false,
      code: mapPaymentErrorCode(paymentResult.code),
      message: paymentErrorMessage(paymentResult.code),
    }
  }

  return { ok: true }
}

// Whether an active APPOINTMENT-kind payment is already recorded, to avoid
// double-charging when an already-paid appointment is edited again.
async function hasRecordedAppointmentPayment(tenantId: string, appointmentId: string): Promise<boolean> {
  const existingPayment = await prisma.patientPayment.findFirst({
    where: { tenantId, appointmentId, kind: 'APPOINTMENT', isActive: true },
    select: { id: true },
  })
  return existingPayment !== null
}

/**
 * Map a payment service error code to an appointment error code.
 */
function mapPaymentErrorCode(code: PaymentErrorCode): AppointmentErrorCode {
  if (code === 'EXCEEDS_BALANCE') return 'EXCEEDS_BALANCE'
  return 'PAYMENT_FAILED'
}

function paymentErrorMessage(code: PaymentErrorCode): string {
  switch (code) {
    case 'EXCEEDS_BALANCE':
      return 'Payment amount exceeds outstanding balance for this patient'
    case 'PATIENT_NOT_FOUND':
      return 'Patient not found'
    case 'NOT_FOUND':
      return 'Payment not found'
    case 'ALREADY_INACTIVE':
      return 'Payment is already inactive'
    default:
      return 'Failed to register payment'
  }
}

/**
 * Update an existing appointment
 */
export async function updateAppointment(
  tenantId: string,
  id: string,
  data: UpdateAppointmentInput,
  actorUserId: string | null
): Promise<{ appointment?: SafeAppointment; error?: { code: AppointmentErrorCode; message: string } }> {
  // Get existing appointment
  const existing = await prisma.appointment.findUnique({
    where: { id },
    select: {
      tenantId: true,
      doctorId: true,
      patientId: true,
      startTime: true,
      endTime: true,
      isPaid: true,
      cost: true,
      status: true,
      isActive: true,
    },
  })

  if (!existing || existing.tenantId !== tenantId) {
    return { error: { code: 'NOT_FOUND', message: 'Appointment not found' } }
  }

  // Validate time range if both provided
  const newStartTime = data.startTime ?? existing.startTime
  const newEndTime = data.endTime ?? existing.endTime
  if (newStartTime >= newEndTime) {
    return {
      error: { code: 'INVALID_TIME_RANGE', message: 'End time must be after start time' },
    }
  }

  // Verify patient if changing
  if (data.patientId) {
    const patientValid = await verifyPatientBelongsToTenant(data.patientId, tenantId)
    if (!patientValid) {
      return {
        error: { code: 'INVALID_PATIENT', message: 'Patient not found or does not belong to this clinic' },
      }
    }
  }

  // Verify doctor if changing
  const doctorId = data.doctorId ?? existing.doctorId
  if (data.doctorId) {
    const doctorValid = await verifyDoctorBelongsToTenant(data.doctorId, tenantId)
    if (!doctorValid) {
      return {
        error: { code: 'INVALID_DOCTOR', message: 'Doctor not found or does not belong to this clinic' },
      }
    }
  }

  // Check for time conflicts if time or doctor changed
  if (data.startTime || data.endTime || data.doctorId) {
    const conflict = await checkTimeConflict(tenantId, doctorId, newStartTime, newEndTime, id)
    if (conflict.hasConflict) {
      return {
        error: {
          code: 'TIME_CONFLICT',
          message: 'Doctor already has an appointment at this time',
        },
      }
    }
  }

  // Build update data, handling null values properly
  const updateData: Prisma.AppointmentUpdateInput = {}

  if (data.patientId !== undefined) updateData.patient = { connect: { id: data.patientId } }
  if (data.doctorId !== undefined) updateData.doctor = { connect: { id: data.doctorId } }
  if (data.startTime !== undefined) updateData.startTime = data.startTime
  if (data.endTime !== undefined) updateData.endTime = data.endTime
  if (data.duration !== undefined) updateData.duration = data.duration
  if (data.status !== undefined) updateData.status = data.status
  if (data.type !== undefined) updateData.type = data.type
  if (data.notes !== undefined) updateData.notes = data.notes
  if (data.privateNotes !== undefined) updateData.privateNotes = data.privateNotes
  if (data.cost !== undefined) updateData.cost = data.cost
  // isPaid is not directly writable; it is derived from PatientPayment records via FIFO.
  // Marking the checkbox in the UI triggers an auto-payment below.

  // Reject explicit attempts to revert isPaid via this endpoint.
  // FIFO has no 1:1 mapping between payment and item, so the user must delete
  // the corresponding PatientPayment record to reverse a payment.
  if (data.isPaid === false && existing.isPaid) {
    return {
      error: {
        code: 'CANNOT_UNMARK_PAID',
        message: 'Cannot revert paid status from this endpoint. Delete the corresponding payment record instead.',
      },
    }
  }

  // Recalculate duration if time changed
  if ((data.startTime || data.endTime) && data.duration === undefined) {
    updateData.duration = Math.round((newEndTime.getTime() - newStartTime.getTime()) / 60000)
  }

  const appointment = await prisma.appointment.update({
    where: { id },
    data: updateData,
    select: {
      ...APPOINTMENT_SELECT,
      patient: { select: PATIENT_INCLUDE },
      doctor: { select: DOCTOR_INCLUDE },
    },
  })

  // Cancelling through the ordinary edit has to do what deleteAppointment does
  // with the money: a cancelled appointment no longer bills, so a payment
  // earmarked to it becomes an advance instead of silently re-allocating.
  const cancelledNow = data.status === 'CANCELLED' && existing.status !== 'CANCELLED'
  if (cancelledNow) {
    await prisma.$transaction(async (tx) => {
      await convertAppointmentPaymentsToAdvance(tx, tenantId, id, actorUserId)
      // isPaid is derived by recalculatePaidStatus, which only reaches billable
      // items, and a CANCELLED appointment is now outside that set for good. So
      // nothing else will ever clear the flag: without this write the row keeps
      // a frozen isPaid=true and renders as paid / covered by balance.
      await tx.appointment.update({ where: { id }, data: { isPaid: false } })
    })
  }

  // The inverse of the cancellation above. Leaving CANCELLED puts the row back
  // in the billable set, so the earmark the cancellation dissolved has to come
  // back with it; and neither costChanged nor cancelledNow is true on this
  // edit, so without the flag below nothing would re-derive the isPaid column
  // (which the accrual aggregates read directly, outside FIFO).
  // A soft-deleted row stays outside the billable set, so it restores nothing.
  const restoredNow =
    existing.isActive &&
    existing.status === 'CANCELLED' &&
    data.status !== undefined &&
    data.status !== 'CANCELLED'
  if (restoredNow) {
    await prisma.$transaction((tx) =>
      restoreAppointmentPaymentsFromAdvance(tx, tenantId, id, actorUserId)
    )
  }

  // Resolve effective post-update cost (numeric) and patient.
  const newCostNumber =
    data.cost === null
      ? null
      : data.cost !== undefined
        ? data.cost
        : existing.cost?.toNumber() ?? null
  const patientId = data.patientId ?? existing.patientId
  const costChanged =
    data.cost !== undefined &&
    (existing.cost?.toNumber() ?? null) !== (data.cost ?? null)

  // Skip re-recording if already paid (existing.isPaid) or already linked
  // to a payment on this appointment (hasRecordedAppointmentPayment) — must
  // not double-charge on re-edit.
  const effectivePaidAmount = resolveEffectivePaidAmount(data.paidAmount, data.isPaid, newCostNumber)
  const alreadyRecorded =
    effectivePaidAmount && effectivePaidAmount > 0
      ? existing.isPaid || (await hasRecordedAppointmentPayment(tenantId, id))
      : false

  if (effectivePaidAmount && effectivePaidAmount > 0 && !alreadyRecorded) {
    const transition = await applyPaidTransition(
      tenantId,
      patientId,
      effectivePaidAmount,
      data.startTime ?? existing.startTime,
      id,
      actorUserId
    )

    if (!transition.ok) {
      logger.warn(
        { appointmentId: id, code: transition.code },
        'Auto-payment on update failed'
      )
      return { error: { code: transition.code, message: transition.message } }
    }

    const updated = await getAppointmentById(tenantId, id)
    if (updated) {
      logger.info(`Appointment updated with auto-payment: ${id}`)
      return { appointment: updated }
    }
  } else if (costChanged || cancelledNow || restoredNow) {
    // Cost changed without an isPaid transition: re-run FIFO so derived
    // isPaid stays consistent with the new debt total.
    await recalculatePaidStatus(tenantId, patientId)
    const updated = await getAppointmentById(tenantId, id)
    if (updated) {
      logger.info(`Appointment cost updated; FIFO recalculated: ${id}`)
      return { appointment: updated }
    }
  }

  logger.info(`Appointment updated: ${id}`)
  return { appointment: await withAllocationAndPayments(tenantId, appointment as SafeAppointment) }
}

/**
 * Soft delete an appointment
 */
export async function deleteAppointment(
  tenantId: string,
  id: string,
  /**
   * Task #392: who cancelled it. Cancelling converts the appointment's
   * consultation payment to an advance (#391), which changes what recorded
   * money MEANS — so the cancellation is an audited payment transition, not
   * only an appointment one, and it needs an actor like any other.
   */
  actorUserId: string | null
): Promise<{ appointment?: SafeAppointment; error?: { code: AppointmentErrorCode; message: string } }> {
  const existing = await prisma.appointment.findUnique({
    where: { id },
    select: { tenantId: true, isActive: true, patientId: true },
  })

  if (!existing || existing.tenantId !== tenantId) {
    return { error: { code: 'NOT_FOUND', message: 'Appointment not found' } }
  }

  if (!existing.isActive) {
    return { error: { code: 'ALREADY_INACTIVE', message: 'Appointment is already deleted' } }
  }

  await prisma.$transaction(async (tx) => {
    await tx.appointment.update({
      where: { id },
      data: { isActive: false, status: 'CANCELLED' },
    })
    // Freed from the billable set, the appointment's linked consultation
    // payment (if any) must stop being earmarked to it — otherwise FIFO
    // silently re-allocates that money to other items with no visible trace.
    await convertAppointmentPaymentsToAdvance(tx, tenantId, id, actorUserId)
  })

  // Cancelling changes the billable set for every other item too (FIFO
  // shifts), so the cached isPaid columns need a full recompute — not just
  // for the converted payment's own appointment.
  await recalculatePaidStatus(tenantId, existing.patientId)

  const appointment = await getAppointmentById(tenantId, id)
  logger.info(`Appointment soft-deleted: ${id}`)
  return { appointment: appointment ?? undefined }
}

/**
 * Restore a soft-deleted appointment
 */
export async function restoreAppointment(
  tenantId: string,
  id: string,
  /** Task #392: who restored it — see deleteAppointment. */
  actorUserId: string | null
): Promise<{ appointment?: SafeAppointment; error?: { code: AppointmentErrorCode; message: string } }> {
  const existing = await prisma.appointment.findUnique({
    where: { id },
    select: {
      tenantId: true,
      isActive: true,
      doctorId: true,
      startTime: true,
      endTime: true,
      patientId: true,
    },
  })

  if (!existing || existing.tenantId !== tenantId) {
    return { error: { code: 'NOT_FOUND', message: 'Appointment not found' } }
  }

  if (existing.isActive) {
    return { error: { code: 'ALREADY_ACTIVE', message: 'Appointment is already active' } }
  }

  // Check for time conflicts before restoring
  const conflict = await checkTimeConflict(tenantId, existing.doctorId, existing.startTime, existing.endTime, id)
  if (conflict.hasConflict) {
    return {
      error: {
        code: 'TIME_CONFLICT',
        message: 'Cannot restore: Doctor already has an appointment at this time',
      },
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.appointment.update({
      where: { id },
      data: { isActive: true, status: 'SCHEDULED' },
    })
    // Mirrors deleteAppointment's conversion. If the operator already deleted
    // the converted advance (isActive=false), this matches nothing on
    // purpose — the money was given back, so the restored appointment must
    // read as unpaid, not double-charged on the next edit.
    await restoreAppointmentPaymentsFromAdvance(tx, tenantId, id, actorUserId)
  })

  await recalculatePaidStatus(tenantId, existing.patientId)

  const appointment = await getAppointmentById(tenantId, id)
  logger.info(`Appointment restored: ${id}`)
  return { appointment: appointment ?? undefined }
}

/**
 * Mark an appointment as completed
 *
 * With `client`, the read and the write join the caller's transaction and the
 * allocation/payments enrichment is skipped: it reads through the global client
 * and would see pre-commit state. The caller re-reads after it commits.
 */
export async function markAppointmentDone(
  tenantId: string,
  id: string,
  notes?: string,
  client: Prisma.TransactionClient = prisma
): Promise<{ appointment?: SafeAppointment; error?: { code: AppointmentErrorCode; message: string } }> {
  const existing = await client.appointment.findUnique({
    where: { id },
    select: { tenantId: true, isActive: true, status: true },
  })

  if (!existing || existing.tenantId !== tenantId) {
    return { error: { code: 'NOT_FOUND', message: 'Appointment not found' } }
  }

  if (!existing.isActive) {
    return { error: { code: 'ALREADY_INACTIVE', message: 'Cannot complete a deleted appointment' } }
  }

  const appointment = await client.appointment.update({
    where: { id },
    data: {
      status: 'COMPLETED',
      ...(notes && { notes }),
    },
    select: {
      ...APPOINTMENT_SELECT,
      patient: { select: PATIENT_INCLUDE },
      doctor: { select: DOCTOR_INCLUDE },
    },
  })

  logger.info(`Appointment marked as done: ${id}`)
  if (client !== prisma) return { appointment: appointment as SafeAppointment }
  return { appointment: await withAllocationAndPayments(tenantId, appointment as SafeAppointment) }
}

/**
 * Get appointment statistics for a tenant
 */
export async function getAppointmentStats(
  tenantId: string,
  options?: { from?: Date; to?: Date; doctorId?: string }
): Promise<{
  total: number
  scheduled: number
  completed: number
  cancelled: number
  noShow: number
  todayCount: number
  weekCount: number
  revenue: number
  pendingPayment: number
}> {
  const { from, to, doctorId } = options || {}

  const baseWhere: Prisma.AppointmentWhereInput = {
    tenantId,
    isActive: true,
    ...(doctorId && { doctorId }),
    ...(from && { startTime: { gte: from } }),
    ...(to && { startTime: { lte: to } }),
  }

  // Get counts by status
  const [total, scheduled, completed, cancelled, noShow] = await Promise.all([
    prisma.appointment.count({ where: baseWhere }),
    prisma.appointment.count({ where: { ...baseWhere, status: 'SCHEDULED' } }),
    prisma.appointment.count({ where: { ...baseWhere, status: 'COMPLETED' } }),
    prisma.appointment.count({ where: { ...baseWhere, status: 'CANCELLED' } }),
    prisma.appointment.count({ where: { ...baseWhere, status: 'NO_SHOW' } }),
  ])

  // Today and week counts, rolling over at the tenant's midnight. The helpers also replace
  // fixed 24h/7-day arithmetic, which is wrong across a DST transition.
  const now = new Date()
  const timezone = await getTenantTimezone(tenantId)
  const { start: todayStart, end: todayEnd } = zonedDayRange(now, timezone)
  const { start: weekStart, end: weekEnd } = zonedWeekRange(now, timezone)

  const [todayCount, weekCount] = await Promise.all([
    prisma.appointment.count({
      where: {
        tenantId,
        isActive: true,
        ...(doctorId && { doctorId }),
        startTime: { gte: todayStart, lte: todayEnd },
      },
    }),
    prisma.appointment.count({
      where: {
        tenantId,
        isActive: true,
        ...(doctorId && { doctorId }),
        startTime: { gte: weekStart, lte: weekEnd },
      },
    }),
  ])

  // Revenue calculations
  const revenueResult = await prisma.appointment.aggregate({
    where: { ...baseWhere, isPaid: true, cost: { not: null } },
    _sum: { cost: true },
  })

  const pendingResult = await prisma.appointment.aggregate({
    where: { ...baseWhere, isPaid: false, cost: { not: null }, status: 'COMPLETED' },
    _sum: { cost: true },
  })

  return {
    total,
    scheduled,
    completed,
    cancelled,
    noShow,
    todayCount,
    weekCount,
    revenue: revenueResult._sum.cost?.toNumber() ?? 0,
    pendingPayment: pendingResult._sum.cost?.toNumber() ?? 0,
  }
}

/**
 * Get appointments by doctor
 */
export async function getAppointmentsByDoctor(
  tenantId: string,
  doctorId: string,
  options?: { from?: Date; to?: Date; limit?: number; includeInactive?: boolean }
): Promise<SafeAppointment[]> {
  const { from, to, limit = 50, includeInactive = false } = options || {}

  // Verify doctor belongs to tenant
  const doctorValid = await verifyDoctorBelongsToTenant(doctorId, tenantId)
  if (!doctorValid) {
    return []
  }

  const where: Prisma.AppointmentWhereInput = {
    tenantId,
    doctorId,
    ...(includeInactive ? {} : { isActive: true }),
    ...(from || to
      ? {
          startTime: {
            ...(from && { gte: from }),
            ...(to && { lte: to }),
          },
        }
      : {}),
  }

  const appointments = await prisma.appointment.findMany({
    where,
    select: {
      ...APPOINTMENT_SELECT,
      patient: { select: PATIENT_INCLUDE },
      doctor: { select: DOCTOR_INCLUDE },
    },
    take: limit,
    orderBy: { startTime: 'asc' },
  })

  return attachRecordedPayments(tenantId, appointments as SafeAppointment[])
}

/**
 * Get appointments by patient
 */
export async function getAppointmentsByPatient(
  tenantId: string,
  patientId: string,
  options?: { limit?: number; includeInactive?: boolean }
): Promise<SafeAppointment[]> {
  const { limit = 50, includeInactive = false } = options || {}

  // Verify patient belongs to tenant
  const patientValid = await verifyPatientBelongsToTenant(patientId, tenantId)
  if (!patientValid) {
    return []
  }

  const where: Prisma.AppointmentWhereInput = {
    tenantId,
    patientId,
    ...(includeInactive ? {} : { isActive: true }),
  }

  const appointments = await prisma.appointment.findMany({
    where,
    select: {
      ...APPOINTMENT_SELECT,
      patient: { select: PATIENT_INCLUDE },
      doctor: { select: DOCTOR_INCLUDE },
    },
    take: limit,
    orderBy: { startTime: 'desc' },
  })

  const allocationMap = await buildPatientAllocationMap(tenantId, patientId)
  const merged = (appointments as SafeAppointment[]).map((a) => mergeAllocation(a, allocationMap))
  return attachRecordedPayments(tenantId, merged)
}
