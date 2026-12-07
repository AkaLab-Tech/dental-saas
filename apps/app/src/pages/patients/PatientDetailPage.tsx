import { useEffect, useState, useCallback, useId } from 'react'
import { useParams, useNavigate, Link } from 'react-router'
import {
  ArrowLeft,
  User,
  Mail,
  Phone,
  MapPin,
  Calendar,
  CalendarDays,
  Wallet,
  FlaskConical,
  DollarSign,
  History,
  Image as ImageIcon,
  Edit2,
  AlertCircle,
  Loader2,
  ChevronRight,
  X,
  FileText,
  ShieldCheck,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Odontogram } from 'react-odontogram'
import '@/assets/odontogram.css'
import {
  type Patient,
  getPatientById,
  updateToothData,
  deleteToothData,
  updateShowPrimaryTeeth,
  calculateAge,
  getPatientInitials,
} from '@/lib/patient-api'
import { downloadPatientHistoryPdf } from '@/lib/pdf-api'
import { getAccountStatement, type AccountStatement, type TreatmentInProgress } from '@/lib/payment-api'
import { formatCalendarDay, formatCurrency } from '@/lib/format'
import { useAuthStore } from '@/stores/auth.store'
import { AttachmentModule, Permission, ToothStatus, type ToothData } from '@dental/shared'
import { usePermissions } from '@/hooks/usePermissions'
import { MedicalHistoryBlock } from '@/components/patients/MedicalHistoryBlock'
import { ImageUpload } from '@/components/ui/ImageUpload'
import { ImageGallery } from '@/components/ui/ImageGallery'
import { PaymentSection } from '@/components/payments/PaymentSection'
import { PaymentMovementsSection } from '@/components/payments/PaymentMovementsSection'
import { AppointmentFormModal } from '@/components/appointments/AppointmentFormModal'
import {
  createAppointment,
  updateAppointment,
  getAppointmentApiErrorMessage,
  type CreateAppointmentData,
  type UpdateAppointmentData,
  type Appointment,
} from '@/lib/appointment-api'
import { PatientAppointmentsSection } from './PatientAppointmentsSection'
import { PatientLabworksSection } from './PatientLabworksSection'
import { BudgetsSection } from '@/components/budgets/BudgetsSection'
import { PatientBudgetPdfButton } from '@/components/budgets/PatientBudgetPdfButton'
import { remapPrimaryFdi } from './odontogram-utils'

type PatientDetailTabId =
  | 'patient'
  | 'appointments'
  | 'budgets'
  | 'labworks'
  | 'payments'
  | 'movements'
  | 'images'

// ============================================================================
// Types
// ============================================================================

interface ToothDetail {
  id: string
  notations: {
    fdi: string
    universal: string
    palmer: string
  }
  type: string
}

// ============================================================================
// Helper Functions
// ============================================================================

function getStatusColorClass(status: ToothStatus): string {
  const classes: Record<ToothStatus, string> = {
    [ToothStatus.CARIES]: 'bg-red-50 border-red-200',
    [ToothStatus.FILLED]: 'bg-blue-50 border-blue-200',
    [ToothStatus.CROWN]: 'bg-cyan-50 border-cyan-200',
    [ToothStatus.ROOT_CANAL]: 'bg-indigo-50 border-indigo-200',
    [ToothStatus.MISSING]: 'bg-gray-50 border-gray-300',
    [ToothStatus.EXTRACTED]: 'bg-gray-50 border-gray-300',
    [ToothStatus.IMPLANT]: 'bg-violet-50 border-violet-200',
    [ToothStatus.BRIDGE]: 'bg-pink-50 border-pink-200',
    [ToothStatus.HEALTHY]: 'bg-amber-50 border-amber-200',
  }
  return classes[status]
}

function getStatusTextColorClass(status: ToothStatus): string {
  const classes: Record<ToothStatus, string> = {
    [ToothStatus.CARIES]: 'text-red-800',
    [ToothStatus.FILLED]: 'text-blue-800',
    [ToothStatus.CROWN]: 'text-cyan-800',
    [ToothStatus.ROOT_CANAL]: 'text-indigo-800',
    [ToothStatus.MISSING]: 'text-gray-700',
    [ToothStatus.EXTRACTED]: 'text-gray-700',
    [ToothStatus.IMPLANT]: 'text-violet-800',
    [ToothStatus.BRIDGE]: 'text-pink-800',
    [ToothStatus.HEALTHY]: 'text-amber-800',
  }
  return classes[status]
}

// ============================================================================
// Tooth Details Modal Component
// ============================================================================

interface ToothDetailsModalProps {
  isOpen: boolean
  onClose: () => void
  onSave: (data: ToothData) => void
  onDelete?: () => void
  toothNumber: string
  toothType: string
  currentData?: ToothData
  isLoading?: boolean
}

function ToothDetailsModal({
  isOpen,
  onClose,
  onSave,
  onDelete,
  toothNumber,
  toothType,
  currentData = { note: '', status: ToothStatus.HEALTHY },
  isLoading = false,
}: ToothDetailsModalProps) {
  const { t } = useTranslation()
  const [note, setNote] = useState(currentData.note)
  const [status, setStatus] = useState(currentData.status)
  const titleId = useId()
  const textareaId = useId()
  const statusId = useId()

  if (!isOpen) return null

  const handleSave = () => {
    onSave({ note: note.trim(), status })
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      onClose()
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
      onClick={onClose}
      onKeyDown={handleKeyDown}
    >
      <div
        className="bg-white rounded-xl shadow-xl w-full max-w-md mx-4 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
          <div>
            <h2 id={titleId} className="text-lg font-semibold text-gray-900">
              {t('patients.tooth')} #{toothNumber}
            </h2>
            <p className="text-sm text-gray-500">{toothType}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
          >
            <X className="h-5 w-5 text-gray-500" />
          </button>
        </div>

        {/* Content */}
        <div className="px-6 py-4 space-y-4">
          {/* Status Selector */}
          <div>
            <label htmlFor={statusId} className="block text-sm font-medium text-gray-700 mb-2">
              {t('patients.toothStatus')}
            </label>
            <select
              id={statusId}
              value={status}
              onChange={(e) => setStatus(e.target.value as ToothStatus)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              disabled={isLoading}
            >
              <option value={ToothStatus.HEALTHY}>{t('patients.status.healthy')}</option>
              <option value={ToothStatus.CARIES}>{t('patients.status.caries')}</option>
              <option value={ToothStatus.FILLED}>{t('patients.status.filled')}</option>
              <option value={ToothStatus.CROWN}>{t('patients.status.crown')}</option>
              <option value={ToothStatus.ROOT_CANAL}>{t('patients.status.root_canal')}</option>
              <option value={ToothStatus.MISSING}>{t('patients.status.missing')}</option>
              <option value={ToothStatus.EXTRACTED}>{t('patients.status.extracted')}</option>
              <option value={ToothStatus.IMPLANT}>{t('patients.status.implant')}</option>
              <option value={ToothStatus.BRIDGE}>{t('patients.status.bridge')}</option>
            </select>
          </div>

          {/* Notes Textarea */}
          <div>
            <label htmlFor={textareaId} className="block text-sm font-medium text-gray-700 mb-2">
              {t('patients.clinicalNotes')}
            </label>
            <textarea
              id={textareaId}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('patients.enterNotes')}
              rows={4}
              maxLength={1000}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 resize-none"
              disabled={isLoading}
            />
            <p className="text-xs text-gray-400 mt-1 text-right">
              {note.length}/1000 {t('patients.characters')}
            </p>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-4 bg-gray-50 border-t border-gray-100">
          <div>
            {(currentData.note || currentData.status !== ToothStatus.HEALTHY) && onDelete && (
              <button
                type="button"
                onClick={onDelete}
                disabled={isLoading}
                className="text-red-600 hover:text-red-700 text-sm font-medium disabled:opacity-50"
              >
                {t('common.delete')}
              </button>
            )}
          </div>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={isLoading}
              className="px-4 py-2 text-gray-700 hover:bg-gray-100 rounded-lg transition-colors disabled:opacity-50"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={isLoading}
              className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
            >
              {isLoading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {t('patients.saving')}
                </>
              ) : (
                t('common.save')
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ============================================================================
// Patient Detail Page
// ============================================================================

/** Sums the API's per-budget figures; nothing is re-derived from other data. */
function TreatmentInProgressGroup({ rows, currency }: { rows: TreatmentInProgress[]; currency: string }) {
  const { t } = useTranslation()
  const sum = (pick: (row: TreatmentInProgress) => number) =>
    rows.reduce((acc, row) => acc + pick(row), 0)
  const figures = [
    ['treatment-total', 'payments.treatmentInProgress', sum((r) => r.total)],
    ['treatment-paid-on-account', 'payments.paidOnAccount', sum((r) => r.paidOnAccount)],
    ['treatment-left-to-pay', 'payments.leftToPay', sum((r) => r.leftToPay)],
  ] as const
  return (
    <span className="contents" data-testid="patient-treatment-on-account">
      {figures.map(([testId, key, amount]) => (
        <span key={key} className="text-gray-500" data-testid={testId}>
          {t(key)}
          {key === 'payments.treatmentInProgress' && rows.length > 1
            ? ` (${t('payments.treatmentBudgetsCount', { count: rows.length })})`
            : ''}
          :{' '}
          <span className="font-semibold text-gray-700">{formatCurrency(amount, currency)}</span>
        </span>
      ))}
    </span>
  )
}

export default function PatientDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { t } = useTranslation()
  const { can } = usePermissions()
  const currency = useAuthStore((s) => s.user?.tenant?.currency) || 'USD'
  const [activeTab, setActiveTab] = useState<PatientDetailTabId>('patient')
  const [patient, setPatient] = useState<Patient | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // Dental chart state
  const [selectedTooth, setSelectedTooth] = useState<string | null>(null)
  const [selectedToothType, setSelectedToothType] = useState<string>('')
  const [isToothModalOpen, setIsToothModalOpen] = useState(false)
  const [isSavingTooth, setIsSavingTooth] = useState(false)
  const [showPrimaryTeeth, setShowPrimaryTeeth] = useState(false)
  const [isSavingShowPrimaryTeeth, setIsSavingShowPrimaryTeeth] = useState(false)
  const [showPrimaryTeethError, setShowPrimaryTeethError] = useState<string | null>(null)
  const [odontogramKey, setOdontogramKey] = useState(0)
  const [isDownloadingPdf, setIsDownloadingPdf] = useState(false)
  const [imageRefreshKey, setImageRefreshKey] = useState(0)
  const [isAppointmentFormOpen, setIsAppointmentFormOpen] = useState(false)
  const [isCreatingAppointment, setIsCreatingAppointment] = useState(false)
  const [editingAppointment, setEditingAppointment] = useState<Appointment | null>(null)
  const [appointmentFormError, setAppointmentFormError] = useState<string | null>(null)
  const [appointmentsRefreshKey, setAppointmentsRefreshKey] = useState(0)
  const [paymentsRefreshKey, setPaymentsRefreshKey] = useState(0)
  // Single source of the account statement: rendered in the record header and
  // passed down to PaymentSection. Bumped by PaymentSection after it creates or
  // reverses a payment (paymentsRefreshKey already covers external changes).
  const [statement, setStatement] = useState<AccountStatement | null>(null)
  const [statementRefreshKey, setStatementRefreshKey] = useState(0)
  const canViewStatement = can(Permission.PAYMENTS_VIEW)
  // Separate from paymentsRefreshKey so a Movements refresh never re-triggers
  // PaymentSection's own fetch — it already refetches itself right after the
  // mutation that led here. Bumped from every path that can add a movement
  // row: Entregas (create/reverse), the appointments tab (cancel/reverse a
  // consultation payment), and the appointment form (FIFO-created payments).
  const [movementsRefreshKey, setMovementsRefreshKey] = useState(0)

  useEffect(() => {
    if (!id || !canViewStatement) return
    let cancelled = false
    getAccountStatement(id)
      .then((data) => {
        if (!cancelled) setStatement(data)
      })
      .catch(() => {
        // Keep the last known figures; the header falls back to placeholders.
      })
    return () => {
      cancelled = true
    }
  }, [id, canViewStatement, paymentsRefreshKey, statementRefreshKey])

  // Fetch patient data
  useEffect(() => {
    if (!id) return

    const fetchPatient = async () => {
      setIsLoading(true)
      setError(null)
      try {
        const data = await getPatientById(id)
        setPatient(data)
        setShowPrimaryTeeth(data.showPrimaryTeeth)
      } catch (e) {
        setError(e instanceof Error ? e.message : t('patients.errors.loadPatient'))
      } finally {
        setIsLoading(false)
      }
    }

    fetchPatient()
  }, [id, t])

  // Toggle the per-patient primary-teeth chart with optimistic UI and rollback on error.
  const handleShowPrimaryTeethToggle = useCallback(
    async (nextValue: boolean) => {
      if (!id || isSavingShowPrimaryTeeth) return
      const previousValue = showPrimaryTeeth
      setShowPrimaryTeeth(nextValue)
      setIsSavingShowPrimaryTeeth(true)
      setShowPrimaryTeethError(null)
      try {
        const persisted = await updateShowPrimaryTeeth(id, nextValue)
        setShowPrimaryTeeth(persisted)
        setPatient(prev => (prev ? { ...prev, showPrimaryTeeth: persisted } : prev))
      } catch {
        setShowPrimaryTeeth(previousValue)
        setShowPrimaryTeethError(t('patients.showPrimaryTeethError'))
      } finally {
        setIsSavingShowPrimaryTeeth(false)
      }
    },
    [id, showPrimaryTeeth, isSavingShowPrimaryTeeth, t]
  )

  // Handle odontogram change - when a tooth is clicked
  const handleOdontogramChange = useCallback((selected: ToothDetail[]) => {
    // When user clicks a tooth, the last selected tooth is the one we want
    if (selected.length > 0) {
      const lastTooth = selected[selected.length - 1]
      const fdiNumber = lastTooth.notations.fdi
      setSelectedTooth(fdiNumber)
      setSelectedToothType(lastTooth.type)
      setIsToothModalOpen(true)
      // Reset odontogram to clear the library's internal selection state
      setOdontogramKey(k => k + 1)
    }
  }, [])

  // Primary (deciduous) teeth variant: remap quadrants 1-4 → 5-8 before saving.
  const handlePrimaryOdontogramChange = useCallback((selected: ToothDetail[]) => {
    if (selected.length > 0) {
      const lastTooth = selected[selected.length - 1]
      const fdiNumber = remapPrimaryFdi(lastTooth.notations.fdi)
      setSelectedTooth(fdiNumber)
      setSelectedToothType(lastTooth.type)
      setIsToothModalOpen(true)
      setOdontogramKey(k => k + 1)
    }
  }, [])

  // Handle save tooth data
  const handleSaveToothData = useCallback(async (data: ToothData) => {
    if (!patient || !selectedTooth) return

    setIsSavingTooth(true)
    try {
      const updated = await updateToothData(patient.id, selectedTooth, data)
      setPatient(updated)
      setIsToothModalOpen(false)
      setSelectedTooth(null)
      setSelectedToothType('')
    } catch (e) {
      setError(e instanceof Error ? e.message : t('patients.errors.saveToothData'))
    } finally {
      setIsSavingTooth(false)
    }
  }, [patient, selectedTooth, t])

  // Handle delete tooth data
  const handleDeleteToothData = useCallback(async () => {
    if (!patient || !selectedTooth) return

    setIsSavingTooth(true)
    try {
      const updated = await deleteToothData(patient.id, selectedTooth)
      setPatient(updated)
      setIsToothModalOpen(false)
      setSelectedTooth(null)
      setSelectedToothType('')
    } catch (e) {
      setError(e instanceof Error ? e.message : t('patients.errors.deleteToothData'))
    } finally {
      setIsSavingTooth(false)
    }
  }, [patient, selectedTooth, t])

  // Loading state
  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="h-8 w-8 animate-spin text-blue-600" />
      </div>
    )
  }

  // Error state
  if (error && !patient) {
    return (
      <div className="p-6">
        <button
          onClick={() => navigate('/patients')}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-6"
        >
          <ArrowLeft className="h-5 w-5" />
          Volver a pacientes
        </button>
        <div className="bg-red-50 border border-red-200 rounded-lg p-6 flex items-start gap-3">
          <AlertCircle className="h-6 w-6 text-red-500 shrink-0" />
          <div>
            <h3 className="font-medium text-red-800">Error</h3>
            <p className="text-red-700 mt-1">{error}</p>
          </div>
        </div>
      </div>
    )
  }

  if (!patient) return null

  const age = patient.dob ? calculateAge(patient.dob) : null
  const initials = getPatientInitials(patient)
  // Normalize teeth data (handle both old string format and new ToothData format)
  const teeth: Record<string, ToothData> = {}
  if (patient.teeth) {
    for (const [toothNumber, value] of Object.entries(patient.teeth)) {
      if (typeof value === 'string') {
        teeth[toothNumber] = { note: value, status: ToothStatus.HEALTHY }
      } else if (typeof value === 'object' && value !== null) {
        teeth[toothNumber] = value as ToothData
      }
    }
  }

  // Generate per-tooth color based on status
  function getToothColor(status: ToothStatus, hasNote: boolean): string | null {
    switch (status) {
      case ToothStatus.CARIES: return '#ef4444'       // red
      case ToothStatus.FILLED: return '#3b82f6'       // blue
      case ToothStatus.CROWN: return '#06b6d4'        // cyan
      case ToothStatus.ROOT_CANAL: return '#6366f1'   // indigo
      case ToothStatus.MISSING:
      case ToothStatus.EXTRACTED: return '#9ca3af'    // gray
      case ToothStatus.IMPLANT: return '#8b5cf6'      // violet
      case ToothStatus.BRIDGE: return '#ec4899'       // pink
      case ToothStatus.HEALTHY: return hasNote ? '#f59e0b' : null // amber
    }
  }

  // Generate dynamic CSS to color individual teeth in the SVG.
  // The library renders each tooth as <g class="teeth-{quadrant}{toothIndex}">
  // using only quadrants 1-4. Primary teeth are stored with FDI quadrants 5-8
  // but the library still renders them under quadrants 1-4 inside the
  // .odontogram-primary wrapper, so we scope the CSS rule per chart and map
  // the stored FDI back to the rendered class name for primary teeth.
  const teethStyleRules: string[] = []
  for (const [toothNumber, toothData] of Object.entries(teeth)) {
    const color = getToothColor(toothData.status, !!toothData.note)
    if (!color) continue
    if (toothNumber.length !== 2) continue
    const quadrant = Number(toothNumber[0])
    const isPrimary = quadrant >= 5 && quadrant <= 8
    const scope = isPrimary ? '.odontogram-primary' : '.odontogram-permanent'
    const libClass = isPrimary
      ? `teeth-${quadrant - 4}${toothNumber[1]}`
      : `teeth-${toothNumber}`
    const isMissing = toothData.status === ToothStatus.MISSING || toothData.status === ToothStatus.EXTRACTED
    if (isMissing) {
      teethStyleRules.push(
        `${scope} g.${libClass}{color:${color};opacity:0.25}`,
      )
    } else {
      teethStyleRules.push(
        `${scope} g.${libClass}{color:${color}}`,
        `${scope} g.${libClass} path:nth-of-type(2){fill:${color};opacity:0.3}`,
      )
    }
  }

  // Renders the tooth tooltip. `remapFdi` is used by the primary chart to
  // convert the raw FDI reported by the library (quadrants 1-4) into the
  // actual primary tooth FDI (quadrants 5-8) before looking up tooth data.
  const buildToothTooltipRenderer = (remapFdi: (raw: string) => string) =>
    (payload?: ToothDetail) => {
      if (!payload) return null
      const fdi = remapFdi(payload.notations.fdi)
      const toothData = teeth[fdi]
      const statusKey = toothData?.status || ToothStatus.HEALTHY
      const note = toothData?.note || ''
      const truncatedNote = note.length > 80 ? note.slice(0, 80) + '...' : note

      return (
        <div style={{ maxWidth: 250 }}>
          <div style={{ fontWeight: 600 }}>
            {t('patients.tooth')} {fdi} — {t(`patients.toothType.${payload.type}`, payload.type)}
          </div>
          <div style={{ marginTop: 2 }}>
            {t('patients.toothStatus')}: {t(`patients.status.${statusKey}`)}
          </div>
          {note && (
            <div style={{ marginTop: 4, opacity: 0.85, fontStyle: 'italic' }}>
              {truncatedNote}
            </div>
          )}
        </div>
      )
    }

  const renderToothTooltip = buildToothTooltipRenderer((fdi) => fdi)
  const renderPrimaryToothTooltip = buildToothTooltipRenderer(remapPrimaryFdi)

  const canViewPayments = can(Permission.PAYMENTS_VIEW)

  const tabs: { id: PatientDetailTabId; label: string; icon: typeof User }[] = [
    { id: 'patient', label: t('patients.tabs.patient'), icon: User },
    { id: 'appointments', label: t('patients.tabs.appointments'), icon: CalendarDays },
    { id: 'budgets', label: t('patients.tabs.budgets'), icon: Wallet },
    { id: 'labworks', label: t('patients.tabs.labworks'), icon: FlaskConical },
    ...(canViewPayments
      ? [
          { id: 'payments' as const, label: t('patients.tabs.payments'), icon: DollarSign },
          { id: 'movements' as const, label: t('patients.tabs.movements'), icon: History },
        ]
      : []),
    { id: 'images', label: t('patients.tabs.images'), icon: ImageIcon },
  ]

  return (
    <div className="p-6 space-y-6">
      {/* Breadcrumb */}
      <nav className="flex items-center gap-2 text-sm text-gray-500">
        <Link to="/patients" className="hover:text-gray-700">
          Pacientes
        </Link>
        <ChevronRight className="h-4 w-4" />
        <span className="text-gray-900 font-medium">
          {patient.firstName} {patient.lastName}
        </span>
      </nav>

      {/* Error banner */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-4 flex items-start gap-3">
          <AlertCircle className="h-5 w-5 text-red-500 shrink-0" />
          <p className="text-red-700">{error}</p>
        </div>
      )}

      {/* Patient Header */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <div className="flex items-start justify-between flex-wrap gap-3">
          <div className="flex items-center gap-4">
            {/* Avatar */}
            <div className="w-16 h-16 rounded-full bg-blue-100 flex items-center justify-center">
              <span className="text-xl font-semibold text-blue-600">{initials}</span>
            </div>

            {/* Name and status */}
            <div>
              <h1 className="text-2xl font-bold text-gray-900">
                {patient.firstName} {patient.lastName}
              </h1>
              <div className="flex items-center gap-3 mt-1">
                <span
                  className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                    patient.isActive
                      ? 'bg-green-100 text-green-800'
                      : 'bg-gray-100 text-gray-800'
                  }`}
                >
                  {patient.isActive ? t('common.active') : t('common.inactive')}
                </span>
                {age !== null && (
                  <span className="text-gray-500 text-sm">{age} años</span>
                )}
              </div>
              {canViewStatement && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-sm" data-testid="patient-balance">
                  <span className="text-gray-500">
                    {t('payments.statement.appointmentsDebt')}:{' '}
                    <span
                      className={`font-semibold ${
                        statement && statement.appointmentsDebt > 0 ? 'text-amber-600' : 'text-gray-700'
                      }`}
                    >
                      {statement ? formatCurrency(statement.appointmentsDebt, currency) : '—'}
                    </span>
                  </span>
                  <span className="text-gray-500">
                    {t('payments.credit')}:{' '}
                    <span
                      className={`font-semibold ${
                        statement && statement.advancesCredit > 0 ? 'text-green-600' : 'text-gray-700'
                      }`}
                    >
                      {statement ? formatCurrency(statement.advancesCredit, currency) : '—'}
                    </span>
                  </span>
                  {statement?.treatmentsInProgress && (
                    <TreatmentInProgressGroup
                      rows={statement.treatmentsInProgress}
                      currency={currency}
                    />
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Action buttons */}
          <div className="flex items-center gap-2">
            <button
              onClick={async () => {
                setIsDownloadingPdf(true)
                try {
                  await downloadPatientHistoryPdf(patient.id)
                } catch (e) {
                  setError(e instanceof Error ? e.message : 'Error al descargar el PDF')
                } finally {
                  setIsDownloadingPdf(false)
                }
              }}
              disabled={isDownloadingPdf}
              className="inline-flex items-center gap-2 px-4 py-2 text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200 transition-colors disabled:opacity-50"
            >
              {isDownloadingPdf ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <FileText className="h-4 w-4" />
              )}
              Exportar PDF
            </button>
            <PatientBudgetPdfButton patientId={patient.id} onError={setError} />
            <Link
              to={`/patients?edit=${patient.id}`}
              className="inline-flex items-center gap-2 px-4 py-2 text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200 transition-colors"
            >
              <Edit2 className="h-4 w-4" />
              Editar
            </Link>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-100">
        <div className="border-b border-gray-200">
          <nav className="flex -mb-px overflow-x-auto" aria-label="Tabs">
            {tabs.map((tab) => {
              const Icon = tab.icon
              const isActive = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  aria-selected={isActive}
                  className={`flex-1 py-4 px-4 text-center border-b-2 font-medium text-sm transition-colors whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${
                    isActive
                      ? 'border-blue-500 text-blue-600 bg-blue-50/50'
                      : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  <Icon className={`h-5 w-5 mx-auto mb-1 ${isActive ? 'text-blue-600' : 'text-gray-400'}`} />
                  <span>{tab.label}</span>
                </button>
              )
            })}
          </nav>
        </div>

        <div className="p-6">
          {/* Patient tab */}
          <div className={activeTab === 'patient' ? '' : 'hidden'}>
            <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
              <h2 className="text-lg font-semibold text-gray-900 mb-4 flex items-center gap-2">
                <User className="h-5 w-5 text-blue-600" />
                {t('patients.patientDetails')}
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {patient.email && (
                  <div className="flex items-center gap-3 text-gray-600 bg-gray-50 rounded-lg px-3 py-2.5">
                    <Mail className="h-5 w-5 text-gray-400 shrink-0" />
                    <span className="text-sm truncate">{patient.email}</span>
                  </div>
                )}
                {patient.phone && (
                  <div className="flex items-center gap-3 text-gray-600 bg-gray-50 rounded-lg px-3 py-2.5">
                    <Phone className="h-5 w-5 text-gray-400 shrink-0" />
                    <span className="text-sm truncate">{patient.phone}</span>
                  </div>
                )}
                {patient.dob && (
                  <div className="flex items-center gap-3 text-gray-600 bg-gray-50 rounded-lg px-3 py-2.5">
                    <Calendar className="h-5 w-5 text-gray-400 shrink-0" />
                    <span className="text-sm truncate">
                      {formatCalendarDay(patient.dob, 'es-MX', { year: 'numeric', month: 'long', day: 'numeric' })}
                    </span>
                  </div>
                )}
                {patient.address && (
                  <div className="flex items-center gap-3 text-gray-600 bg-gray-50 rounded-lg px-3 py-2.5">
                    <MapPin className="h-5 w-5 text-gray-400 shrink-0" />
                    <span className="text-sm truncate">{patient.address}</span>
                  </div>
                )}
                {patient.gender && (
                  <div className="flex items-center gap-3 text-gray-600 bg-gray-50 rounded-lg px-3 py-2.5">
                    <User className="h-5 w-5 text-gray-400 shrink-0" />
                    <span className="text-sm capitalize truncate">
                      {patient.gender === 'male' && t('patients.form.male')}
                      {patient.gender === 'female' && t('patients.form.female')}
                      {patient.gender === 'other' && t('patients.form.other')}
                      {patient.gender === 'prefer_not_to_say' && t('patients.form.preferNotToSay')}
                    </span>
                  </div>
                )}
                <div className="flex items-center gap-3 text-gray-600 bg-gray-50 rounded-lg px-3 py-2.5">
                  <ShieldCheck className="h-5 w-5 text-gray-400 shrink-0" />
                  <span className="text-sm truncate">
                    {patient.coverageType === 'CONVENIO'
                      ? patient.convenioName
                        ? `${t('patients.form.convenio')}: ${patient.convenioName}`
                        : t('patients.form.convenio')
                      : t('patients.form.particular')}
                  </span>
                </div>
              </div>
              <MedicalHistoryBlock patientId={patient.id} />
            </div>

            {/* Dental Chart Section */}
            <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-6 mt-4">
              <div className="flex items-center justify-between mb-4 gap-2 flex-wrap">
                <h2 className="text-lg font-semibold text-gray-900">Odontograma</h2>
                <div className="flex flex-col items-end gap-1">
                  <label className="flex items-center gap-2 text-sm text-gray-600">
                    <input
                      type="checkbox"
                      checked={showPrimaryTeeth}
                      disabled={isSavingShowPrimaryTeeth}
                      onChange={(e) => handleShowPrimaryTeethToggle(e.target.checked)}
                      className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 disabled:opacity-60"
                    />
                    {t('patients.showPrimaryTeeth')}
                    {isSavingShowPrimaryTeeth && (
                      <Loader2
                        aria-label={t('common.saving')}
                        className="w-4 h-4 animate-spin text-blue-500"
                      />
                    )}
                  </label>
                  {showPrimaryTeethError && (
                    <span role="alert" className="text-xs text-red-600">
                      {showPrimaryTeethError}
                    </span>
                  )}
                </div>
              </div>

              {/* Dynamic per-tooth status colors */}
              {teethStyleRules.length > 0 && (
                <style dangerouslySetInnerHTML={{ __html: teethStyleRules.join('') }} />
              )}

              {/* Three-column layout (1/3/1): Legend | Odontogram | Registered teeth */}
              <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
                {/* Left column - Status Color Legend */}
                <div className="xl:col-span-1">
                  <h3 className="text-xs font-medium text-gray-500 mb-2">{t('patients.statusLegend')}</h3>
                  <div className="flex flex-col gap-1.5 text-xs">
                    <div className="flex items-center gap-1.5">
                      <div className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: '#ef4444' }} />
                      <span className="text-gray-600">{t('patients.status.caries')}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: '#3b82f6' }} />
                      <span className="text-gray-600">{t('patients.status.filled')}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: '#06b6d4' }} />
                      <span className="text-gray-600">{t('patients.status.crown')}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: '#6366f1' }} />
                      <span className="text-gray-600">{t('patients.status.root_canal')}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: '#9ca3af' }} />
                      <span className="text-gray-600">{t('patients.missingExtracted')}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: '#8b5cf6' }} />
                      <span className="text-gray-600">{t('patients.status.implant')}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: '#ec4899' }} />
                      <span className="text-gray-600">{t('patients.status.bridge')}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: '#f59e0b' }} />
                      <span className="text-gray-600">{t('patients.withNotes')}</span>
                    </div>
                  </div>
                </div>

                {/* Center column - Odontogram */}
                <div className="xl:col-span-3 min-w-0">
                  {/* Combined Dental Chart - Permanent with Primary overlaid */}
                  <div className="relative flex flex-col items-center">
                    {/* Permanent Teeth (base layer) */}
                    <div className="odontogram-permanent">
                      <Odontogram
                        key={`permanent-${odontogramKey}`}
                        onChange={handleOdontogramChange}
                        theme="light"
                        colors={{}}
                        notation="FDI"
                        maxTeeth={8}
                        showTooltip={true}
                        tooltip={{ placement: 'bottom', margin: 8, content: renderToothTooltip }}
                      />
                    </div>

                    {/* Primary Teeth (overlaid, smaller, centered) */}
                    {showPrimaryTeeth && (
                      <div
                        className="odontogram-primary absolute inset-0 flex items-center justify-center pointer-events-none [&_.Odontogram_g]:pointer-events-auto"
                      >
                        <Odontogram
                          key={`primary-${odontogramKey}`}
                          onChange={handlePrimaryOdontogramChange}
                          theme="light"
                          colors={{}}
                          notation="FDI"
                          maxTeeth={5}
                          showTooltip={true}
                          tooltip={{ placement: 'bottom', margin: 8, content: renderPrimaryToothTooltip }}
                        />
                      </div>
                    )}
                  </div>

                </div>

                {/* Right column - Teeth data summary (chips) */}
                {Object.keys(teeth).length > 0 && (
                  <div className="xl:col-span-1">
                    <h3 className="text-xs font-medium text-gray-500 mb-2">
                      {t('patients.registeredTeeth')} ({Object.keys(teeth).length})
                    </h3>
                    <div className="flex flex-wrap gap-1.5 xl:max-h-[400px] xl:overflow-y-auto xl:pr-1">
                      {Object.entries(teeth).map(([toothNumber, toothData]) => (
                        <div
                          key={toothNumber}
                          className={`group inline-flex items-center gap-1 px-2 py-1 border rounded-full text-xs font-medium ${getStatusColorClass(toothData.status)}`}
                        >
                          <button
                            onClick={() => {
                              setSelectedTooth(toothNumber)
                              setSelectedToothType('')
                              setIsToothModalOpen(true)
                            }}
                            className="inline-flex items-center gap-1 hover:opacity-80 transition-opacity"
                          >
                            <span className={`font-semibold ${getStatusTextColorClass(toothData.status)}`}>
                              #{toothNumber}
                            </span>
                            <span className={`${getStatusTextColorClass(toothData.status)} opacity-75`}>
                              {t(`patients.status.${toothData.status}`)}
                            </span>
                          </button>
                          <div className="w-3 h-3 flex items-center justify-center">
                            {toothData.note && (
                              <FileText className={`h-3 w-3 ${getStatusTextColorClass(toothData.status)} opacity-50 group-hover:hidden`} />
                            )}
                            <button
                              onClick={async () => {
                                setIsSavingTooth(true)
                                try {
                                  const updated = await deleteToothData(patient.id, toothNumber)
                                  setPatient(updated)
                                } catch (e) {
                                  setError(e instanceof Error ? e.message : 'Error')
                                } finally {
                                  setIsSavingTooth(false)
                                }
                              }}
                              disabled={isSavingTooth}
                              className="hidden group-hover:inline-flex p-0 rounded-full hover:bg-black/10 transition-opacity disabled:opacity-50"
                              title={t('common.delete')}
                            >
                              <X className="h-3 w-3 text-gray-500" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Appointments tab */}
          <div className={activeTab === 'appointments' ? '' : 'hidden'}>
            <PatientAppointmentsSection
              patientId={patient.id}
              onNewAppointment={() => {
                setEditingAppointment(null)
                setAppointmentFormError(null)
                setIsAppointmentFormOpen(true)
              }}
              onEditAppointment={(appointment) => {
                setEditingAppointment(appointment)
                setAppointmentFormError(null)
                setIsAppointmentFormOpen(true)
              }}
              refreshKey={appointmentsRefreshKey}
              onPaymentsChange={() => {
                setPaymentsRefreshKey((k) => k + 1)
                setMovementsRefreshKey((k) => k + 1)
              }}
            />
          </div>

          {/* Budgets tab */}
          <div className={activeTab === 'budgets' ? '' : 'hidden'}>
            <BudgetsSection patientId={patient.id} />
          </div>

          {/* Labworks tab */}
          <div className={activeTab === 'labworks' ? '' : 'hidden'}>
            <PatientLabworksSection patientId={patient.id} />
          </div>

          {/* Payments tab */}
          {canViewPayments && (
            <div className={activeTab === 'payments' ? '' : 'hidden'}>
              <PaymentSection
                patientId={patient.id}
                refreshKey={paymentsRefreshKey}
                statement={statement}
                onPaymentsChange={() => {
                  setStatementRefreshKey((k) => k + 1)
                  setAppointmentsRefreshKey((k) => k + 1)
                  setMovementsRefreshKey((k) => k + 1)
                }}
              />
            </div>
          )}

          {/* Movements tab: gated exactly like Payments — same permission,
              same underlying data — but keyed on its own refresh counter (see
              movementsRefreshKey) rather than paymentsRefreshKey. */}
          {canViewPayments && (
            <div className={activeTab === 'movements' ? '' : 'hidden'}>
              <PaymentMovementsSection patientId={patient.id} refreshKey={movementsRefreshKey} />
            </div>
          )}

          {/* Images tab */}
          <div className={activeTab === 'images' ? '' : 'hidden'}>
            <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
              <h2 className="text-lg font-semibold text-gray-900 mb-4 flex items-center gap-2">
                <ImageIcon className="h-5 w-5 text-blue-600" />
                {t('patients.tabs.images')}
              </h2>
              <ImageUpload
                module={AttachmentModule.PATIENTS}
                entityId={patient.id}
                onUploadComplete={() => setImageRefreshKey((k) => k + 1)}
              />
              <div className="mt-4">
                <ImageGallery
                  module={AttachmentModule.PATIENTS}
                  entityId={patient.id}
                  refreshKey={imageRefreshKey}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Appointment Form Modal */}
      <AppointmentFormModal
        isOpen={isAppointmentFormOpen}
        onClose={() => {
          setIsAppointmentFormOpen(false)
          setEditingAppointment(null)
          setAppointmentFormError(null)
        }}
        onSubmit={async (data) => {
          setIsCreatingAppointment(true)
          setAppointmentFormError(null)
          try {
            if (editingAppointment) {
              await updateAppointment(editingAppointment.id, data as UpdateAppointmentData)
            } else {
              await createAppointment(data as CreateAppointmentData)
            }
            setIsAppointmentFormOpen(false)
            setEditingAppointment(null)
            // FIFO may have created a payment and recalculated isPaid on
            // multiple billable items, so refresh every section it can affect.
            setAppointmentsRefreshKey(k => k + 1)
            setPaymentsRefreshKey(k => k + 1)
            setMovementsRefreshKey(k => k + 1)
          } catch (e) {
            setAppointmentFormError(getAppointmentApiErrorMessage(e))
          } finally {
            setIsCreatingAppointment(false)
          }
        }}
        appointment={editingAppointment}
        isLoading={isCreatingAppointment}
        defaultPatientId={patient.id}
        error={appointmentFormError}
      />

      {/* Tooth Details Modal */}
      <ToothDetailsModal
        key={selectedTooth || ''}
        isOpen={isToothModalOpen}
        onClose={() => {
          setIsToothModalOpen(false)
          setSelectedTooth(null)
          setSelectedToothType('')
        }}
        onSave={handleSaveToothData}
        onDelete={teeth[selectedTooth || ''] ? handleDeleteToothData : undefined}
        toothNumber={selectedTooth || ''}
        toothType={selectedToothType}
        currentData={selectedTooth ? teeth[selectedTooth] : { note: '', status: ToothStatus.HEALTHY }}
        isLoading={isSavingTooth}
      />
    </div>
  )
}
