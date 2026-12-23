import { prisma } from '@dental/database'
import { logger } from '../utils/logger.js'
import { getCashCollectedBetween, getTenantOutstandingTotal } from './payment.service.js'
import { zonedDayKey, zonedMonthKey, zonedMonthRange } from '../utils/zoned-day.js'
import { getTenantTimezone } from './tenant-timezone.service.js'

// ============================================================================
// Types
// ============================================================================

export interface OverviewStats {
  totalPatients: number
  totalDoctors: number
  totalAppointments: number
  appointmentsThisMonth: number
  completedAppointmentsThisMonth: number
  pendingLabworks: number
  unpaidLabworks: number
  /**
   * Task #395: CASH collected this month — payments dated in the month minus
   * reversals that happened in it. Renamed from `monthlyRevenue`, deliberately:
   * the basis changed, and a consumer that kept reading `monthlyRevenue` would
   * have silently got a different question's answer.
   *
   * `null` when the request is doctor-scoped — payments carry no doctor, and
   * the only route (appointmentId -> doctorId) exists solely for
   * kind='APPOINTMENT', so a per-doctor cash figure would silently omit every
   * advance. Same precedent as pendingPayments below.
   */
  monthlyCollected: number | null
  /**
   * Task #395: the ACCRUAL figure the dashboard used to call `monthlyRevenue` —
   * appointment `cost` for work scheduled this month that is currently marked
   * paid. Kept, doctor-scopable, and renamed to say which question it answers.
   * It is what the per-doctor dashboard shows, because cash cannot be
   * attributed to a doctor at all.
   */
  monthlyBilledPaid: number
  /**
   * Net amount still owed by patients: the outstanding on all active
   * patient-billable work (appointments carrying a cost + labworks whose
   * price is not included in an appointment) minus the payments they have
   * made, floored per patient so a patient in credit contributes 0 and never
   * offsets another patient's debt. Tenant-wide and NOT restricted to
   * COMPLETED appointments. `null` when the overview is doctor-scoped:
   * payments carry no doctor attribution, so no doctor-level share of this
   * figure exists.
   */
  pendingPayments: number | null
}

export interface AppointmentStats {
  total: number
  byStatus: Record<string, number>
  byDay: Array<{ date: string; count: number }>
}

export interface RevenueStats {
  total: number
  paid: number
  pending: number
  byMonth: Array<{ month: string; revenue: number }>
}

export interface PatientsGrowthStats {
  total: number
  thisMonth: number
  lastMonth: number
  growthPercentage: number
  byMonth: Array<{ month: string; count: number }>
}

export interface DoctorPerformanceStats {
  doctorId: string
  doctorName: string
  appointmentsCount: number
  completedCount: number
  revenue: number
  completionRate: number
  commissionPercentage: number | null
  commission: number
}

export interface UpcomingAppointment {
  id: string
  patientName: string
  startTime: string
  endTime: string
  type: string | null
  status: string
}

export interface AppointmentTypeCount {
  type: string
  count: number
}

// ============================================================================
// Stats Service Functions
// ============================================================================

/**
 * Get overview statistics for the dashboard
 */
export async function getOverviewStats(tenantId: string, doctorId?: string): Promise<OverviewStats> {
  logger.debug({ tenantId, doctorId }, 'Fetching overview stats')

  const timezone = await getTenantTimezone(tenantId)
  const { start: monthStart, end: monthEnd } = zonedMonthRange(new Date(), timezone)

  // When scoped to a doctor, filter appointments by doctorId
  const appointmentDoctorFilter = doctorId ? { doctorId } : {}

  const [
    totalPatients,
    totalDoctors,
    totalAppointments,
    appointmentsThisMonth,
    completedAppointmentsThisMonth,
    pendingLabworks,
    unpaidLabworks,
    monthlyCollected,
    billedPaidData,
    pendingPayments,
  ] = await Promise.all([
    // Total active patients (for doctor: distinct patients from their appointments)
    doctorId
      ? prisma.appointment.findMany({
          where: { tenantId, isActive: true, doctorId },
          select: { patientId: true },
          distinct: ['patientId'],
        }).then((r) => r.length)
      : prisma.patient.count({
          where: { tenantId, isActive: true },
        }),
    // Total active doctors
    prisma.doctor.count({
      where: { tenantId, isActive: true },
    }),
    // Total appointments (all time)
    prisma.appointment.count({
      where: { tenantId, isActive: true, ...appointmentDoctorFilter },
    }),
    // Appointments this month
    prisma.appointment.count({
      where: {
        tenantId,
        isActive: true,
        ...appointmentDoctorFilter,
        startTime: { gte: monthStart, lte: monthEnd },
      },
    }),
    // Completed appointments this month
    prisma.appointment.count({
      where: {
        tenantId,
        isActive: true,
        status: 'COMPLETED',
        ...appointmentDoctorFilter,
        startTime: { gte: monthStart, lte: monthEnd },
      },
    }),
    // Pending labworks (not delivered)
    prisma.labwork.count({
      where: { tenantId, isActive: true, isDelivered: false },
    }),
    // Unpaid labworks
    prisma.labwork.count({
      where: { tenantId, isActive: true, isPaid: false },
    }),
    // Task #395: cash collected this month, from PatientPayment. The previous
    // version summed appointment `cost` bucketed by `startTime` and gated on
    // the cached `isPaid`, so it answered "what was billed for work scheduled
    // this month that is currently marked paid" — which moved whenever FIFO
    // allocation changed, with no money moving. See getCashCollectedBetween.
    doctorId ? Promise.resolve(null) : getCashCollectedBetween(tenantId, monthStart, monthEnd),
    // The accrual figure, unchanged in meaning and doctor-scopable. It is no
    // longer what the clinic dashboard headlines, but removing it would leave
    // the per-doctor dashboard with nothing, and a cash figure there would be
    // null — rendering as a confident $0.
    prisma.appointment.aggregate({
      where: {
        tenantId,
        isActive: true,
        isPaid: true,
        ...appointmentDoctorFilter,
        startTime: { gte: monthStart, lte: monthEnd },
      },
      _sum: { cost: true },
    }),
    // Pending payments: net outstanding across all patient-billable work,
    // shared with listDebtors so the dashboard and the debtors screen can
    // never disagree. Not available doctor-scoped (payments have no doctor).
    doctorId ? Promise.resolve(null) : getTenantOutstandingTotal(tenantId),
  ])

  return {
    totalPatients,
    totalDoctors,
    totalAppointments,
    appointmentsThisMonth,
    completedAppointmentsThisMonth,
    pendingLabworks,
    unpaidLabworks,
    monthlyCollected,
    monthlyBilledPaid: billedPaidData._sum.cost?.toNumber() ?? 0,
    pendingPayments,
  }
}

/**
 * Get appointment statistics for a given period
 */
export async function getAppointmentStatsForPeriod(
  tenantId: string,
  startDate?: Date,
  endDate?: Date,
  doctorId?: string
): Promise<AppointmentStats> {
  logger.debug({ tenantId, startDate, endDate, doctorId }, 'Fetching appointment stats')

  const timezone = await getTenantTimezone(tenantId)

  const { start, end } =
    startDate && endDate
      ? { start: startDate, end: endDate }
      : zonedMonthRange(new Date(), timezone)

  // Get appointments in range
  const appointments = await prisma.appointment.findMany({
    where: {
      tenantId,
      isActive: true,
      ...(doctorId ? { doctorId } : {}),
      startTime: { gte: start, lte: end },
    },
    select: {
      status: true,
      startTime: true,
    },
  })

  // Count by status
  const byStatus: Record<string, number> = {}
  const byDayMap: Record<string, number> = {}

  for (const apt of appointments) {
    // Status count
    byStatus[apt.status] = (byStatus[apt.status] || 0) + 1

    // Day count
    const dayKey = zonedDayKey(apt.startTime, timezone)
    byDayMap[dayKey] = (byDayMap[dayKey] || 0) + 1
  }

  // Convert day map to sorted array
  const byDay = Object.entries(byDayMap)
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date))

  return {
    total: appointments.length,
    byStatus,
    byDay,
  }
}

/**
 * Get revenue statistics
 */
export async function getRevenueStats(
  tenantId: string,
  monthsBack: number = 6,
  doctorId?: string
): Promise<RevenueStats> {
  logger.debug({ tenantId, monthsBack, doctorId }, 'Fetching revenue stats')

  const timezone = await getTenantTimezone(tenantId)
  const { start: startDate } = zonedMonthRange(new Date(), timezone, -monthsBack + 1)

  // Get all completed appointments in range
  const appointments = await prisma.appointment.findMany({
    where: {
      tenantId,
      isActive: true,
      status: 'COMPLETED',
      ...(doctorId ? { doctorId } : {}),
      startTime: { gte: startDate },
    },
    select: {
      cost: true,
      isPaid: true,
      startTime: true,
    },
  })

  let total = 0
  let paid = 0
  let pending = 0
  const byMonthMap: Record<string, number> = {}

  for (const apt of appointments) {
    const cost = apt.cost?.toNumber() ?? 0
    total += cost

    if (apt.isPaid) {
      paid += cost
    } else {
      pending += cost
    }

    // Group by month
    const monthKey = zonedMonthKey(apt.startTime, timezone)
    byMonthMap[monthKey] = (byMonthMap[monthKey] || 0) + cost
  }

  const byMonth = Object.entries(byMonthMap)
    .map(([month, revenue]) => ({ month, revenue }))
    .sort((a, b) => a.month.localeCompare(b.month))

  return {
    total,
    paid,
    pending,
    byMonth,
  }
}

/**
 * Get patients growth statistics
 */
export async function getPatientsGrowthStats(
  tenantId: string,
  monthsBack: number = 6
): Promise<PatientsGrowthStats> {
  logger.debug({ tenantId, monthsBack }, 'Fetching patients growth stats')

  const timezone = await getTenantTimezone(tenantId)
  const now = new Date()
  const thisMonth = zonedMonthRange(now, timezone)
  const lastMonth = zonedMonthRange(now, timezone, -1)
  const { start: startDate } = zonedMonthRange(now, timezone, -monthsBack + 1)

  const [totalPatients, patientsThisMonth, patientsLastMonth, patientsByMonth] = await Promise.all([
    // Total active patients
    prisma.patient.count({
      where: { tenantId, isActive: true },
    }),
    // Patients created this month
    prisma.patient.count({
      where: {
        tenantId,
        isActive: true,
        createdAt: { gte: thisMonth.start, lte: thisMonth.end },
      },
    }),
    // Patients created last month
    prisma.patient.count({
      where: {
        tenantId,
        isActive: true,
        createdAt: { gte: lastMonth.start, lte: lastMonth.end },
      },
    }),
    // Patients grouped by creation month
    prisma.patient.findMany({
      where: {
        tenantId,
        isActive: true,
        createdAt: { gte: startDate },
      },
      select: {
        createdAt: true,
      },
    }),
  ])

  // Group by month
  const byMonthMap: Record<string, number> = {}
  for (const patient of patientsByMonth) {
    const monthKey = zonedMonthKey(patient.createdAt, timezone)
    byMonthMap[monthKey] = (byMonthMap[monthKey] || 0) + 1
  }

  const byMonth = Object.entries(byMonthMap)
    .map(([month, count]) => ({ month, count }))
    .sort((a, b) => a.month.localeCompare(b.month))

  // Calculate growth percentage
  let growthPercentage = 0
  if (patientsLastMonth > 0) {
    growthPercentage = ((patientsThisMonth - patientsLastMonth) / patientsLastMonth) * 100
  } else if (patientsThisMonth > 0) {
    growthPercentage = 100
  }

  return {
    total: totalPatients,
    thisMonth: patientsThisMonth,
    lastMonth: patientsLastMonth,
    growthPercentage: Math.round(growthPercentage * 10) / 10,
    byMonth,
  }
}

/**
 * Get doctor performance statistics, including commission earned on billed
 * consultations (appointment.cost) and labworks (labwork.price) attributed
 * to each doctor over the given range (defaults to the current month).
 * Labworks with multiple doctors credit each doctor in full (no split).
 */
export async function getDoctorPerformanceStats(
  tenantId: string,
  startDate?: Date,
  endDate?: Date
): Promise<DoctorPerformanceStats[]> {
  logger.debug({ tenantId }, 'Fetching doctor performance stats')

  // Explicitly-passed bounds are instants the caller already chose; only a defaulted bound is
  // a calendar-month edge, and the calendar is the tenant's.
  let rangeStart = startDate
  let rangeEnd = endDate
  if (!rangeStart || !rangeEnd) {
    const month = zonedMonthRange(new Date(), await getTenantTimezone(tenantId))
    rangeStart ??= month.start
    rangeEnd ??= month.end
  }

  // Get all active doctors
  const doctors = await prisma.doctor.findMany({
    where: { tenantId, isActive: true },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      commissionPercentage: true,
    },
  })

  if (doctors.length === 0) {
    return []
  }

  const doctorIds = doctors.map((doctor) => doctor.id)

  // Get all appointments for all doctors this range in a single query (avoids N+1)
  const allAppointments = await prisma.appointment.findMany({
    where: {
      tenantId,
      doctorId: { in: doctorIds },
      isActive: true,
      startTime: { gte: rangeStart, lte: rangeEnd },
    },
    select: {
      doctorId: true,
      status: true,
      cost: true,
      isPaid: true,
    },
  })

  // Group appointments by doctorId
  const appointmentsByDoctor = new Map<string, typeof allAppointments>()
  for (const appointment of allAppointments) {
    const existing = appointmentsByDoctor.get(appointment.doctorId) ?? []
    existing.push(appointment)
    appointmentsByDoctor.set(appointment.doctorId, existing)
  }

  // Labwork doctor attribution is a JSON array (not a relation), so it must be
  // filtered in JS rather than via a SQL `IN`.
  const allLabworks = await prisma.labwork.findMany({
    where: { tenantId, isActive: true, date: { gte: rangeStart, lte: rangeEnd } },
    select: { doctorIds: true, price: true },
  })

  const labworkBaseByDoctor = new Map<string, number>()
  for (const labwork of allLabworks) {
    const attributedDoctorIds = Array.isArray(labwork.doctorIds) ? (labwork.doctorIds as string[]) : []
    for (const doctorId of attributedDoctorIds) {
      labworkBaseByDoctor.set(doctorId, (labworkBaseByDoctor.get(doctorId) ?? 0) + labwork.price.toNumber())
    }
  }

  const performanceStats: DoctorPerformanceStats[] = []

  for (const doctor of doctors) {
    const appointments = appointmentsByDoctor.get(doctor.id) ?? []

    const appointmentsCount = appointments.length
    const completedCount = appointments.filter((a) => a.status === 'COMPLETED').length
    const revenue = appointments
      .filter((a) => a.status === 'COMPLETED' && a.isPaid)
      .reduce((sum, a) => sum + (a.cost?.toNumber() ?? 0), 0)

    const completionRate = appointmentsCount > 0 ? (completedCount / appointmentsCount) * 100 : 0

    // Commission base uses the billed amount (not paid-only): sum of appointment
    // cost plus labwork price attributed to this doctor over the range.
    const consultationBase = appointments.reduce((sum, a) => sum + (a.cost?.toNumber() ?? 0), 0)
    const labworkBase = labworkBaseByDoctor.get(doctor.id) ?? 0
    const commissionPercentage = doctor.commissionPercentage?.toNumber() ?? null
    const commission = commissionPercentage != null ? ((consultationBase + labworkBase) * commissionPercentage) / 100 : 0

    performanceStats.push({
      doctorId: doctor.id,
      doctorName: `${doctor.firstName} ${doctor.lastName}`,
      appointmentsCount,
      completedCount,
      revenue,
      completionRate: Math.round(completionRate * 10) / 10,
      commissionPercentage,
      commission,
    })
  }

  // Sort by appointments count descending
  return performanceStats.sort((a, b) => b.appointmentsCount - a.appointmentsCount)
}

/**
 * Get upcoming appointments for a doctor
 */
export async function getUpcomingAppointments(
  tenantId: string,
  doctorId: string,
  limit: number = 10
): Promise<UpcomingAppointment[]> {
  const appointments = await prisma.appointment.findMany({
    where: {
      tenantId,
      doctorId,
      isActive: true,
      status: { in: ['SCHEDULED', 'CONFIRMED'] },
      startTime: { gte: new Date() },
    },
    select: {
      id: true,
      startTime: true,
      endTime: true,
      type: true,
      status: true,
      patient: {
        select: { firstName: true, lastName: true },
      },
    },
    orderBy: { startTime: 'asc' },
    take: limit,
  })

  return appointments.map((a) => ({
    id: a.id,
    patientName: `${a.patient.firstName} ${a.patient.lastName}`,
    startTime: a.startTime.toISOString(),
    endTime: a.endTime.toISOString(),
    type: a.type,
    status: a.status,
  }))
}

/**
 * Get appointment type distribution for a doctor (current month)
 */
export async function getAppointmentTypeStats(
  tenantId: string,
  doctorId: string
): Promise<AppointmentTypeCount[]> {
  const timezone = await getTenantTimezone(tenantId)
  const { start: monthStart, end: monthEnd } = zonedMonthRange(new Date(), timezone)

  const appointments = await prisma.appointment.findMany({
    where: {
      tenantId,
      doctorId,
      isActive: true,
      startTime: { gte: monthStart, lte: monthEnd },
    },
    select: { type: true },
  })

  const countMap: Record<string, number> = {}
  for (const a of appointments) {
    const type = a.type || 'Sin tipo'
    countMap[type] = (countMap[type] || 0) + 1
  }

  return Object.entries(countMap)
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count)
}
