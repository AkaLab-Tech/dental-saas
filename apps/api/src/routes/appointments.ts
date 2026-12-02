import { Router, type IRouter } from 'express'
import { z } from 'zod'
import React from 'react'
import { AppointmentStatus, prisma } from '@dental/database'
import { requireMinRole } from '../middleware/auth.js'
import { requireOwnership } from '../middleware/ownership.js'
import { hasPermission, Permission } from '../middleware/permissions.js'
import { visitOutcomeValues, type UserRole, type VisitOutcome } from '@dental/shared'
import {
  listAppointments,
  countAppointments,
  getAppointmentById,
  createAppointment,
  updateAppointment,
  deleteAppointment,
  restoreAppointment,
  markAppointmentDone,
  getCalendarAppointments,
  getAppointmentStats,
  getAppointmentsByDoctor,
  getAppointmentsByPatient,
} from '../services/appointment.service.js'
import {
  setAppointmentBudgetItems,
  confirmExecutedBudgetItems,
  validateExecutableBudgetItems,
  getAppointmentBudgetItems,
  carryExecutedLinksFromReplacedAppointment,
  type BudgetAppointmentErrorCode,
} from '../services/budget-appointment.service.js'
import {
  resolveVisitWork,
  checkVisitCloseCovered,
  checkVisitWrite,
} from '../services/visit-outcomes.js'
import { recalculatePaidStatus } from '../services/payment.service.js'
import { PdfService } from '../services/pdf.service.js'
import { AppointmentReceiptPdf } from '../pdfs/AppointmentReceiptPdf.js'

const appointmentsRouter: IRouter = Router()

// ============================================================================
// Validation Schemas
// ============================================================================

const appointmentStatusSchema = z.enum([
  'SCHEDULED',
  'CONFIRMED',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED',
  'NO_SHOW',
  'RESCHEDULED',
])

// Date validation: accept ISO date string
const dateTimeSchema = z
  .string()
  .datetime({ message: 'Invalid datetime format. Use ISO 8601 format.' })
  .transform((val) => new Date(val))

// Cost validation: must be non-negative if provided (0 for free appointments)
const costSchema = z
  .number()
  .min(0, { message: 'Cost cannot be negative' })
  .optional()

// Outcome of each scheduled work. Optional: a close without outcomes behaves as before.
const visitFields = {
  outcomes: z
    .array(z.object({ itemId: z.string().min(1), outcome: z.enum(visitOutcomeValues) }))
    .optional(),
}

const createAppointmentSchema = z.object({
  ...visitFields,
  patientId: z.string().min(1, 'Patient ID is required'),
  doctorId: z.string().min(1, 'Doctor ID is required'),
  startTime: dateTimeSchema,
  endTime: dateTimeSchema,
  duration: z.number().int().positive().optional(),
  status: appointmentStatusSchema.optional(),
  type: z.string().max(100).optional(),
  notes: z.string().max(5000).optional(),
  privateNotes: z.string().max(5000).optional(),
  cost: costSchema,
  // Amount the patient pays that day for this appointment; kept separate from
  // Entregas (advance payments). isPaid is accepted for backward compatibility
  // and interpreted as paidAmount = cost.
  paidAmount: costSchema,
  isPaid: z.boolean().optional(),
  // Replace-set of associated budget items (SCHEDULED). Omit to leave associations untouched.
  budgetItemIds: z.array(z.string()).optional(),
})

// On update, null clears the stored cost (an emptied form field); omitting the
// key leaves it untouched.
const clearableCostSchema = costSchema.nullable()

const updateAppointmentSchema = z.object({
  ...visitFields,
  patientId: z.string().min(1).optional(),
  doctorId: z.string().min(1).optional(),
  startTime: dateTimeSchema.optional(),
  endTime: dateTimeSchema.optional(),
  duration: z.number().int().positive().optional(),
  status: appointmentStatusSchema.optional(),
  type: z.string().max(100).optional().nullable(),
  notes: z.string().max(5000).optional().nullable(),
  privateNotes: z.string().max(5000).optional().nullable(),
  cost: clearableCostSchema,
  paidAmount: costSchema,
  isPaid: z.boolean().optional(),
  // Replace-set of associated budget items (SCHEDULED). Omit to leave associations untouched.
  budgetItemIds: z.array(z.string()).optional(),
})

const markDoneSchema = z.object({
  ...visitFields,
  notes: z.string().max(5000).optional(),
  // Subset of currently SCHEDULED-linked items to confirm as executed. Omit/empty = confirm none.
  executedBudgetItemIds: z.array(z.string()).optional(),
})

// ============================================================================
// Helper Functions
// ============================================================================

function mapErrorCodeToStatus(code: string): number {
  switch (code) {
    case 'NOT_FOUND':
    case 'APPOINTMENT_NOT_FOUND':
    case 'ITEM_NOT_FOUND':
      return 404
    case 'INVALID_PATIENT':
    case 'INVALID_DOCTOR':
    case 'INVALID_TIME_RANGE':
      return 400
    case 'TIME_CONFLICT':
      return 409
    case 'ALREADY_INACTIVE':
    case 'ALREADY_ACTIVE':
    case 'CANNOT_UNMARK_PAID':
    case 'EXCEEDS_BALANCE':
    case 'PAYMENT_FAILED':
    case 'ITEM_NOT_ELIGIBLE':
    case 'BUDGET_NOT_ASSOCIABLE':
    case 'ITEM_NOT_ASSOCIATED':
    case 'VISIT_OUTCOMES_REQUIRED':
    case 'VISIT_ALREADY_COMPLETED':
      return 400
    default:
      return 400
  }
}

/**
 * Budget-item association/confirmation is gated on BUDGETS_UPDATE, layered
 * on top of the route's existing role gate — only enforced when the caller
 * actually attempts to touch budget-item links.
 */
function canManageBudgetItems(role: string): boolean {
  return hasPermission(role as UserRole, Permission.BUDGETS_UPDATE)
}

class BudgetItemsRollback extends Error {}

/**
 * Store the stated outcomes in one transaction, then refresh the isPaid caches
 * (outside it, like every recalculatePaidStatus caller). Returns the failing
 * code, with every write rolled back, or null.
 */
async function applyVisitOutcomes(
  tenantId: string,
  id: string,
  userId: string | null,
  outcomes: { itemId: string; outcome: VisitOutcome }[]
): Promise<BudgetAppointmentErrorCode | null> {
  let failure: BudgetAppointmentErrorCode | undefined
  try {
    await prisma.$transaction(async (tx) => {
      const resolved = await resolveVisitWork(tx, tenantId, id, userId, outcomes)
      if (!resolved.success) {
        failure = resolved.code
        throw new BudgetItemsRollback()
      }
    })
  } catch (e) {
    if (!(e instanceof BudgetItemsRollback) || !failure) throw e
    return failure
  }
  const visit = await prisma.appointment.findFirst({
    where: { id, tenantId },
    select: { patientId: true },
  })
  if (visit) await recalculatePaidStatus(tenantId, visit.patientId)
  return null
}

function sendBudgetItemsError(
  res: import('express').Response,
  code: BudgetAppointmentErrorCode
): void {
  const status = mapErrorCodeToStatus(code)
  res.status(status).json({ success: false, error: { code, message: code } })
}

/** Hard cap on rows per list request; larger client limits are clamped, not rejected. */
export const MAX_APPOINTMENTS_PAGE_SIZE = 500
/** Mirrors listAppointments' own default page size. */
const DEFAULT_APPOINTMENTS_PAGE_SIZE = 50

// ============================================================================
// Routes
// ============================================================================

/**
 * GET /api/appointments
 * List all appointments with optional filters
 * Requires: STAFF role or higher
 */
appointmentsRouter.get('/', requireMinRole('STAFF'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { limit, offset, doctorId, patientId, status, from, to, includeInactive } = req.query

    // Validate status if provided
    const validStatuses = ['SCHEDULED', 'CONFIRMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_SHOW', 'RESCHEDULED']
    if (status && !validStatuses.includes(String(status))) {
      res.status(400).json({ success: false, error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` })
      return
    }

    // Validate date formats if provided
    if (from && isNaN(new Date(String(from)).getTime())) {
      res.status(400).json({ success: false, error: 'Invalid from date format' })
      return
    }
    if (to && isNaN(new Date(String(to)).getTime())) {
      res.status(400).json({ success: false, error: 'Invalid to date format' })
      return
    }

    const filters = {
      doctorId: doctorId ? String(doctorId) : undefined,
      patientId: patientId ? String(patientId) : undefined,
      status: status ? (String(status) as AppointmentStatus) : undefined,
      from: from ? new Date(String(from)) : undefined,
      to: to ? new Date(String(to)) : undefined,
      includeInactive: includeInactive === 'true',
    }
    const effectiveLimit = limit
      ? Math.min(parseInt(String(limit), 10), MAX_APPOINTMENTS_PAGE_SIZE)
      : DEFAULT_APPOINTMENTS_PAGE_SIZE
    const effectiveOffset = offset ? parseInt(String(offset), 10) : 0

    const [appointments, total] = await Promise.all([
      listAppointments(tenantId, { ...filters, limit: effectiveLimit, offset: effectiveOffset }),
      countAppointments(tenantId, filters),
    ])

    res.json({
      success: true,
      data: appointments,
      meta: { total, limit: effectiveLimit, offset: effectiveOffset },
    })
  } catch (e) {
    next(e)
  }
})

/**
 * GET /api/appointments/calendar
 * Get appointments for calendar view (optimized for date ranges)
 * Requires: STAFF role or higher
 */
appointmentsRouter.get('/calendar', requireMinRole('STAFF'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { from, to, doctorId, patientId, status, includeInactive } = req.query

    if (!from || !to) {
      return res.status(400).json({
        success: false,
        error: { message: 'Both from and to dates are required', code: 'INVALID_DATE_RANGE' },
      })
    }

    const statusParse = appointmentStatusSchema.optional().safeParse(status ? String(status) : undefined)
    if (!statusParse.success) {
      return res.status(400).json({
        success: false,
        error: { message: 'Invalid status', code: 'INVALID_STATUS' },
      })
    }

    const fromDate = new Date(String(from))
    const toDate = new Date(String(to))
    if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
      return res.status(400).json({
        success: false,
        error: { message: 'Invalid from/to date format', code: 'INVALID_DATE_RANGE' },
      })
    }

    const appointments = await getCalendarAppointments(tenantId, {
      from: fromDate,
      to: toDate,
      doctorId: doctorId ? String(doctorId) : undefined,
      patientId: patientId ? String(patientId) : undefined,
      status: statusParse.data,
      includeInactive: includeInactive === 'true',
    })

    res.json({ success: true, data: appointments })
  } catch (e) {
    next(e)
  }
})

/**
 * GET /api/appointments/stats
 * Get appointment statistics
 * Requires: STAFF role or higher
 */
appointmentsRouter.get('/stats', requireMinRole('STAFF'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { from, to, doctorId } = req.query

    const stats = await getAppointmentStats(tenantId, {
      from: from ? new Date(String(from)) : undefined,
      to: to ? new Date(String(to)) : undefined,
      doctorId: doctorId ? String(doctorId) : undefined,
    })

    res.json({ success: true, data: stats })
  } catch (e) {
    next(e)
  }
})

/**
 * GET /api/appointments/by-doctor/:doctorId
 * Get appointments for a specific doctor
 * Requires: STAFF role or higher
 */
appointmentsRouter.get('/by-doctor/:doctorId', requireMinRole('STAFF'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { doctorId } = req.params
    const { from, to, limit, includeInactive } = req.query

    const appointments = await getAppointmentsByDoctor(tenantId, doctorId, {
      from: from ? new Date(String(from)) : undefined,
      to: to ? new Date(String(to)) : undefined,
      limit: limit ? parseInt(String(limit), 10) : undefined,
      includeInactive: includeInactive === 'true',
    })

    res.json({ success: true, data: appointments })
  } catch (e) {
    next(e)
  }
})

/**
 * GET /api/appointments/by-patient/:patientId
 * Get appointments for a specific patient
 * Requires: STAFF role or higher
 */
appointmentsRouter.get('/by-patient/:patientId', requireMinRole('STAFF'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { patientId } = req.params
    const { limit, includeInactive } = req.query

    const appointments = await getAppointmentsByPatient(tenantId, patientId, {
      limit: limit ? parseInt(String(limit), 10) : undefined,
      includeInactive: includeInactive === 'true',
    })

    res.json({ success: true, data: appointments })
  } catch (e) {
    next(e)
  }
})

/**
 * GET /api/appointments/:id
 * Get a single appointment by ID
 * Requires: STAFF role or higher
 */
appointmentsRouter.get('/:id', requireMinRole('STAFF'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { id } = req.params

    const appointment = await getAppointmentById(tenantId, id)

    if (!appointment) {
      return res.status(404).json({
        success: false,
        error: { message: 'Appointment not found', code: 'NOT_FOUND' },
      })
    }

    res.json({ success: true, data: appointment })
  } catch (e) {
    next(e)
  }
})

/**
 * GET /api/appointments/:id/budget-items
 * List the budget items currently associated to an appointment (any role),
 * for edit/completion hydration.
 * Requires: STAFF role or higher
 */
appointmentsRouter.get('/:id/budget-items', requireMinRole('STAFF'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { id } = req.params

    const result = await getAppointmentBudgetItems(tenantId, id)
    if (!result.success) return sendBudgetItemsError(res, result.code)

    res.json({ success: true, data: result.data })
  } catch (e) {
    next(e)
  }
})

/**
 * POST /api/appointments
 * Create a new appointment
 * Requires: ADMIN role or higher
 */
appointmentsRouter.post('/', requireMinRole('CLINIC_ADMIN'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const parse = createAppointmentSchema.safeParse(req.body)

    if (!parse.success) {
      return res.status(400).json({
        success: false,
        error: {
          message: 'Invalid payload',
          code: 'INVALID_PAYLOAD',
          details: parse.error.errors,
        },
      })
    }

    const { outcomes = [], budgetItemIds, ...appointmentData } = parse.data

    if ((budgetItemIds !== undefined || outcomes.length) && !canManageBudgetItems(req.user!.role)) {
      return res.status(403).json({
        success: false,
        error: { message: 'Insufficient permissions to manage budget items', code: 'FORBIDDEN' },
      })
    }

    const userId = req.user!.profileUserId || req.user!.userId

    const refused = await checkVisitWrite(
      prisma,
      tenantId,
      appointmentData.patientId,
      null,
      null,
      appointmentData.status,
      budgetItemIds
    )
    if (refused) return sendBudgetItemsError(res, refused)

    const result = await createAppointment(tenantId, {
      ...appointmentData,
      createdBy: userId,
    })

    if (result.error) {
      const status = mapErrorCodeToStatus(result.error.code)
      return res.status(status).json({
        success: false,
        error: result.error,
      })
    }

    if (budgetItemIds !== undefined) {
      const linkResult = await setAppointmentBudgetItems(
        tenantId,
        result.appointment!.id,
        budgetItemIds,
        userId
      )
      if (!linkResult.success) return sendBudgetItemsError(res, linkResult.code)
    }

    if (outcomes.length) {
      const failed = await applyVisitOutcomes(tenantId, result.appointment!.id, userId, outcomes)
      if (failed) return sendBudgetItemsError(res, failed)
    }

    // The store appends this body wholesale, so a carried link must ride it.
    const carry = await carryExecutedLinksFromReplacedAppointment(
      tenantId,
      result.appointment!.id,
      userId
    )
    const data =
      carry.carried > 0 || outcomes.length > 0
        ? await getAppointmentById(tenantId, result.appointment!.id)
        : result.appointment

    res.status(201).json({ success: true, data })
  } catch (e) {
    next(e)
  }
})

/**
 * PUT /api/appointments/:id
 * Update an existing appointment
 * Requires: ADMIN role or higher
 */
appointmentsRouter.put('/:id', requireMinRole('DOCTOR'), requireOwnership('appointment'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { id } = req.params

    // Prevent changing immutable fields
    const forbidden = ['id', 'tenantId', 'createdAt']
    const attempted = forbidden.filter((f) => Object.prototype.hasOwnProperty.call(req.body, f))
    if (attempted.length > 0) {
      return res.status(400).json({
        success: false,
        error: {
          message: 'Attempt to modify immutable fields',
          code: 'IMMUTABLE_FIELDS',
          fields: attempted,
        },
      })
    }

    const parse = updateAppointmentSchema.safeParse(req.body)

    if (!parse.success) {
      return res.status(400).json({
        success: false,
        error: {
          message: 'Invalid payload',
          code: 'INVALID_PAYLOAD',
          details: parse.error.errors,
        },
      })
    }

    const { outcomes = [], budgetItemIds, ...appointmentData } = parse.data

    if ((budgetItemIds !== undefined || outcomes.length) && !canManageBudgetItems(req.user!.role)) {
      return res.status(403).json({
        success: false,
        error: { message: 'Insufficient permissions to manage budget items', code: 'FORBIDDEN' },
      })
    }

    const userId = req.user!.profileUserId || req.user!.userId

    const existing = await prisma.appointment.findFirst({
      where: { id, tenantId },
      select: { status: true, patientId: true },
    })
    if (existing) {
      const refused = await checkVisitWrite(
        prisma,
        tenantId,
        existing.patientId,
        id,
        existing.status,
        appointmentData.status,
        budgetItemIds
      )
      if (refused) return sendBudgetItemsError(res, refused)
    }

    const result = await updateAppointment(tenantId, id, appointmentData, userId)

    if (result.error) {
      const status = mapErrorCodeToStatus(result.error.code)
      return res.status(status).json({
        success: false,
        error: result.error,
      })
    }

    if (budgetItemIds !== undefined) {
      const linkResult = await setAppointmentBudgetItems(tenantId, id, budgetItemIds, userId)
      if (!linkResult.success) return sendBudgetItemsError(res, linkResult.code)
    }

    // Cancelling must not leave budget items stuck SCHEDULED forever — release
    // them back to PENDING (an EXECUTED item is never un-executed by this).
    if (appointmentData.status === 'CANCELLED') {
      const releaseResult = await setAppointmentBudgetItems(tenantId, id, [], userId)
      if (!releaseResult.success) return sendBudgetItemsError(res, releaseResult.code)
    }

    if (outcomes.length) {
      const failed = await applyVisitOutcomes(tenantId, id, userId, outcomes)
      if (failed) return sendBudgetItemsError(res, failed)
      // Re-read so the balance the new charge changes rides the write response.
      const resolved = await getAppointmentById(tenantId, id)
      if (resolved) return res.json({ success: true, data: resolved })
    }

    res.json({ success: true, data: result.appointment })
  } catch (e) {
    next(e)
  }
})

/**
 * PUT /api/appointments/:id/mark-done
 * Mark an appointment as completed
 * Requires: ADMIN role or higher
 */
appointmentsRouter.put('/:id/mark-done', requireMinRole('CLINIC_ADMIN'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { id } = req.params

    const parse = markDoneSchema.safeParse(req.body)

    if (!parse.success) {
      return res.status(400).json({
        success: false,
        error: {
          message: 'Invalid payload',
          code: 'INVALID_PAYLOAD',
          details: parse.error.errors,
        },
      })
    }

    const { executedBudgetItemIds, outcomes = [] } = parse.data

    if (
      ((executedBudgetItemIds !== undefined && executedBudgetItemIds.length > 0) ||
        outcomes.length > 0) &&
      !canManageBudgetItems(req.user!.role)
    ) {
      return res.status(403).json({
        success: false,
        error: { message: 'Insufficient permissions to manage budget items', code: 'FORBIDDEN' },
      })
    }

    // Validate the executed-items confirmation up front (no writes) so a
    // rejected id (e.g. ITEM_NOT_ASSOCIATED) never leaves the appointment
    // marked done while the confirmation itself fails.
    if (executedBudgetItemIds !== undefined && executedBudgetItemIds.length > 0) {
      const validation = await validateExecutableBudgetItems(tenantId, id, executedBudgetItemIds)
      if (!validation.success) return sendBudgetItemsError(res, validation.code)
    }

    const covered = [...outcomes.map((o) => o.itemId), ...(executedBudgetItemIds ?? [])]
    const hasExecutedItems =
      (executedBudgetItemIds !== undefined && executedBudgetItemIds.length > 0) ||
      outcomes.length > 0
    let result: Awaited<ReturnType<typeof markAppointmentDone>>

    if (hasExecutedItems) {
      const userId = req.user!.profileUserId || req.user!.userId
      let failure: { code: BudgetAppointmentErrorCode } | { result: typeof result } | undefined
      try {
        result = await prisma.$transaction(async (tx) => {
          const uncovered = await checkVisitCloseCovered(tx, tenantId, id, covered)
          if (uncovered) {
            failure = { code: uncovered }
            throw new BudgetItemsRollback()
          }
          const done = await markAppointmentDone(tenantId, id, parse.data.notes, tx)
          if (done.error) {
            failure = { result: done }
            throw new BudgetItemsRollback()
          }
          const resolved = await resolveVisitWork(tx, tenantId, id, userId, outcomes)
          if (!resolved.success) {
            failure = { code: resolved.code }
            throw new BudgetItemsRollback()
          }
          const confirmResult = await confirmExecutedBudgetItems(
            tenantId,
            id,
            executedBudgetItemIds ?? [],
            userId,
            tx
          )
          if (!confirmResult.success) {
            failure = { code: confirmResult.code }
            throw new BudgetItemsRollback()
          }
          return done
        })
      } catch (e) {
        if (!(e instanceof BudgetItemsRollback) || !failure) throw e
        if ('code' in failure) return sendBudgetItemsError(res, failure.code)
        result = failure.result
      }
    } else {
      const uncovered = await checkVisitCloseCovered(prisma, tenantId, id, covered)
      if (uncovered) return sendBudgetItemsError(res, uncovered)
      result = await markAppointmentDone(tenantId, id, parse.data.notes)
    }

    if (result.error) {
      const status = mapErrorCodeToStatus(result.error.code)
      return res.status(status).json({
        success: false,
        error: result.error,
      })
    }

    if (hasExecutedItems) {
      // The executed items are a new charge: refresh the persisted isPaid
      // caches once the transaction has committed.
      await recalculatePaidStatus(tenantId, result.appointment!.patientId)

      // Re-read so budgetItems (and the paidAmount/outstanding/isPaid the same
      // FIFO run derives) describe the EXECUTED links this request just created.
      const confirmed = await getAppointmentById(tenantId, id)
      if (confirmed) return res.json({ success: true, data: confirmed })
    }

    res.json({ success: true, data: result.appointment })
  } catch (e) {
    next(e)
  }
})

/**
 * PUT /api/appointments/:id/restore
 * Restore a soft-deleted appointment
 * Requires: ADMIN role or higher
 */
appointmentsRouter.put('/:id/restore', requireMinRole('CLINIC_ADMIN'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { id } = req.params

    const result = await restoreAppointment(tenantId, id, req.user!.profileUserId || req.user!.userId)

    if (result.error) {
      const status = mapErrorCodeToStatus(result.error.code)
      return res.status(status).json({
        success: false,
        error: result.error,
      })
    }

    res.json({ success: true, data: result.appointment })
  } catch (e) {
    next(e)
  }
})

/**
 * GET /api/appointments/:id/pdf
 * Download appointment receipt as PDF
 * Requires: STAFF role or higher
 */
appointmentsRouter.get('/:id/pdf', requireMinRole('STAFF'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { id } = req.params

    const result = await PdfService.getAppointmentReceiptData(tenantId, id)

    if ('error' in result) {
      const status = result.error === 'NOT_FOUND' ? 404 : 400
      return res.status(status).json({
        success: false,
        error: { code: result.error, message: result.message },
      })
    }

    const pdfBuffer = await PdfService.generatePdf(
      React.createElement(AppointmentReceiptPdf, { data: result.data })
    )

    const filename = `appointment-receipt-${id}.pdf`
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    res.setHeader('Content-Length', pdfBuffer.length)
    res.send(pdfBuffer)
  } catch (e) {
    next(e)
  }
})

/**
 * DELETE /api/appointments/:id
 * Soft delete an appointment
 * Requires: ADMIN role or higher
 */
appointmentsRouter.delete('/:id', requireMinRole('DOCTOR'), requireOwnership('appointment'), async (req, res, next) => {
  try {
    const tenantId = req.user!.tenantId
    const { id } = req.params

    const result = await deleteAppointment(tenantId, id, req.user!.profileUserId || req.user!.userId)

    if (result.error) {
      const status = mapErrorCodeToStatus(result.error.code)
      return res.status(status).json({
        success: false,
        error: result.error,
      })
    }

    // Soft-deleting must not leave budget items stuck SCHEDULED forever —
    // release them back to PENDING (an EXECUTED item is never un-executed by this).
    const userId = req.user!.profileUserId || req.user!.userId
    const releaseResult = await setAppointmentBudgetItems(tenantId, id, [], userId)
    if (!releaseResult.success) return sendBudgetItemsError(res, releaseResult.code)

    res.json({ success: true, data: result.appointment })
  } catch (e) {
    next(e)
  }
})

export { appointmentsRouter }
