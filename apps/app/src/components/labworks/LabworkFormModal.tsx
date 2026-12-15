import { useEffect, useCallback, useMemo, useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { X, Loader2, Info } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { Labwork, CreateLabworkData, LabworkStatus } from '@/lib/labwork-api'
import { getLabNames, isPaidManagedByPayments } from '@/lib/labwork-api'
import type { Appointment } from '@/lib/appointment-api'
import { getAppointmentsByPatient } from '@/lib/appointment-api'
import type { Doctor } from '@/lib/doctor-api'
import { getDoctors } from '@/lib/doctor-api'
import { useAuthStore } from '@/stores/auth.store'
import { formatCurrency, formatDateForInput } from '@/lib/format'
import { moneySchema, moneyValueOrZero } from '@/lib/money-input'
import { MoneyInput } from '@/components/ui/MoneyInput'
import { PatientSearchCombobox, type PatientOption } from '@/components/ui/PatientSearchCombobox'

// ============================================================================
// Validation Schema
// ============================================================================

function createLabworkFormSchema(moneyInvalidMessage: string) {
  return z.object({
    patientId: z.string().min(1, 'El paciente es requerido'),
    appointmentId: z.string().optional(),
    priceIncludedInAppointment: z.boolean().optional(),
    lab: z.string().min(1, 'El nombre del laboratorio es requerido'),
    phoneNumber: z.string().optional(),
    date: z.string().min(1, 'La fecha es requerida'),
    price: moneySchema({ invalidMessage: moneyInvalidMessage, min: 0 }),
    isPaid: z.boolean().optional(),
    status: z.enum(['PENDING', 'SENT', 'IN_PROGRESS', 'RECEIVED']).optional(),
    doctorIds: z.array(z.string()).optional(),
    notes: z.string().max(2000, 'Las notas no pueden exceder 2000 caracteres').optional(),
  })
}

type LabworkFormData = z.infer<ReturnType<typeof createLabworkFormSchema>>

// ============================================================================
// Main Component
// ============================================================================

interface LabworkFormModalProps {
  isOpen: boolean
  onClose: () => void
  onSubmit: (data: CreateLabworkData) => Promise<void>
  labwork?: Labwork | null
  isLoading?: boolean
}

export function LabworkFormModal({
  isOpen,
  onClose,
  onSubmit,
  labwork,
  isLoading = false,
}: LabworkFormModalProps) {
  const { t } = useTranslation()
  const currency = useAuthStore((s) => s.user?.tenant?.currency) || 'USD'
  const isEditing = !!labwork
  const [selectedPatient, setSelectedPatient] = useState<PatientOption | null>(null)
  const [appointments, setAppointments] = useState<Appointment[]>([])
  const [loadingAppointments, setLoadingAppointments] = useState(false)
  const [labNames, setLabNames] = useState<string[]>([])
  const [doctors, setDoctors] = useState<Doctor[]>([])

  const labworkFormSchema = useMemo(
    () => createLabworkFormSchema(t('common.moneyInvalid')),
    [t]
  )

  const {
    register,
    handleSubmit,
    reset,
    setValue,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<LabworkFormData>({
    resolver: zodResolver(labworkFormSchema),
    defaultValues: {
      patientId: '',
      appointmentId: '',
      priceIncludedInAppointment: false,
      lab: '',
      phoneNumber: '',
      date: formatDateForInput(new Date()),
      price: '0',
      isPaid: false,
      status: 'PENDING',
      doctorIds: [],
      notes: '',
    },
  })

  const watchedAppointmentId = watch('appointmentId')
  const paidManagedByPayments = isPaidManagedByPayments({
    patientId: watch('patientId'),
    priceIncludedInAppointment: !!watchedAppointmentId && watch('priceIncludedInAppointment'),
    price: moneyValueOrZero(watch('price')),
  })
  const watchedDoctorIds = watch('doctorIds') || []

  const toggleDoctor = (doctorId: string) => {
    if (watchedDoctorIds.includes(doctorId)) {
      setValue('doctorIds', watchedDoctorIds.filter((id) => id !== doctorId))
    } else {
      setValue('doctorIds', [...watchedDoctorIds, doctorId])
    }
  }

  // Active doctors plus any doctor already assigned to this labwork who has
  // since been deactivated — shown checked so saving never silently drops
  // them (their label comes from the labwork itself, not the active list).
  const inactiveAssignedDoctors = (labwork?.doctors || []).filter(
    (d) => !d.isActive && !doctors.some((active) => active.id === d.id)
  )
  const doctorCheckboxOptions = [...doctors, ...inactiveAssignedDoctors]

  // Reset form when labwork changes or modal opens
  useEffect(() => {
    if (isOpen) {
      if (labwork) {
        reset({
          patientId: labwork.patientId || '',
          appointmentId: labwork.appointmentId || '',
          priceIncludedInAppointment: labwork.priceIncludedInAppointment,
          lab: labwork.lab,
          phoneNumber: labwork.phoneNumber || '',
          date: labwork.date.split('T')[0],
          price: String(labwork.price ?? 0),
          isPaid: labwork.isPaid,
          status: labwork.status,
          doctorIds: labwork.doctorIds,
          notes: labwork.note || '',
        })
        if (labwork.patient && labwork.patientId) {
          setSelectedPatient({ // eslint-disable-line react-hooks/set-state-in-effect
            id: labwork.patientId,
            firstName: labwork.patient.firstName,
            lastName: labwork.patient.lastName,
            phone: labwork.patient.phone,
          })
        }
      } else {
        reset({
          patientId: '',
          appointmentId: '',
          priceIncludedInAppointment: false,
          lab: '',
          phoneNumber: '',
          date: formatDateForInput(new Date()),
          price: '0',
          isPaid: false,
          status: 'PENDING',
          doctorIds: [],
          notes: '',
        })
        setSelectedPatient(null)
        setAppointments([])
      }
    }
  }, [isOpen, labwork, reset])

  // Fetch previously used lab names for autocomplete when the modal opens
  useEffect(() => {
    if (!isOpen) return
    let cancelled = false
    getLabNames()
      .then((res) => {
        if (!cancelled) setLabNames(res.data)
      })
      .catch(() => {
        if (!cancelled) setLabNames([])
      })
    return () => { cancelled = true }
  }, [isOpen])

  // Fetch active doctors for the assignment checkboxes when the modal opens
  useEffect(() => {
    if (!isOpen) return
    let cancelled = false
    getDoctors({ limit: 100 })
      .then((data) => {
        if (!cancelled) setDoctors(data)
      })
      .catch(() => {
        if (!cancelled) setDoctors([])
      })
    return () => { cancelled = true }
  }, [isOpen])

  // Fetch appointments when patient changes
  useEffect(() => {
    if (!selectedPatient) {
      setAppointments([])
      return
    }
    let cancelled = false
    setLoadingAppointments(true)
    getAppointmentsByPatient(selectedPatient.id, { limit: 100 })
      .then((data) => {
        if (!cancelled) setAppointments(data)
      })
      .catch(() => {
        if (!cancelled) setAppointments([])
      })
      .finally(() => {
        if (!cancelled) setLoadingAppointments(false)
      })
    return () => { cancelled = true }
  }, [selectedPatient])

  // Once appointments are rendered in the DOM, re-apply the saved appointmentId
  useEffect(() => {
    if (labwork?.appointmentId && appointments.length > 0) {
      setValue('appointmentId', labwork.appointmentId)
    }
  }, [appointments, labwork, setValue])

  const handleFormSubmit = async (data: LabworkFormData) => {
    const submitData = {
      patientId: data.patientId,
      lab: data.lab,
      // Editing must be able to clear a previously-set phone (send `null`);
      // creating has no prior value to clear, so an empty field is simply omitted.
      ...(isEditing
        ? { phoneNumber: data.phoneNumber || null }
        : data.phoneNumber && { phoneNumber: data.phoneNumber }),
      date: data.date,
      // The schema already refused anything but an ok figure.
      price: moneyValueOrZero(data.price),
      ...(!paidManagedByPayments && { isPaid: data.isPaid ?? false }),
      status: (data.status ?? 'PENDING') as LabworkStatus,
      doctorIds: data.doctorIds ?? [],
      ...(data.notes && { notes: data.notes }),
      ...(data.appointmentId && { appointmentId: data.appointmentId }),
      priceIncludedInAppointment: data.appointmentId ? (data.priceIncludedInAppointment ?? false) : false,
    } as CreateLabworkData

    await onSubmit(submitData)
  }

  // Handle Escape key
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting && !isLoading) {
        onClose()
      }
    },
    [onClose, isSubmitting, isLoading]
  )

  useEffect(() => {
    if (isOpen) {
      document.addEventListener('keydown', handleKeyDown)
      return () => document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, handleKeyDown])

  if (!isOpen) return null

  const modalTitleId = 'labwork-form-modal-title'

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/50 transition-opacity"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Modal */}
      <div className="flex min-h-full items-center justify-center p-4">
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={modalTitleId}
          className="relative w-full max-w-lg bg-white rounded-xl shadow-xl"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-center justify-between p-6 border-b border-gray-200">
            <h2 id={modalTitleId} className="text-xl font-semibold text-gray-900">
              {isEditing ? t('labworks.form.editTitle') : t('labworks.form.createTitle')}
            </h2>
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting || isLoading}
              className="text-gray-400 hover:text-gray-600 disabled:opacity-50"
            >
              <X className="h-6 w-6" />
            </button>
          </div>

          {/* Form */}
          <form noValidate onSubmit={handleSubmit(handleFormSubmit)}>
            <div className="p-6 space-y-5 max-h-[calc(100vh-200px)] overflow-y-auto">
              {/* Patient Search */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  {t('labworks.form.patientLabel')} <span className="text-red-500">*</span>
                </label>
                <PatientSearchCombobox
                  selectedPatient={selectedPatient}
                  onSelect={(patient) => {
                    setSelectedPatient(patient)
                    setValue('patientId', patient.id, { shouldValidate: true })
                  }}
                  onClear={() => {
                    setSelectedPatient(null)
                    setValue('patientId', '', { shouldValidate: true })
                    setValue('appointmentId', '')
                    setValue('priceIncludedInAppointment', false)
                  }}
                  error={errors.patientId?.message}
                />
              </div>

              {/* Linked Appointment */}
              {selectedPatient && (
                <div>
                  <label htmlFor="appointmentId" className="block text-sm font-medium text-gray-700 mb-1">
                    {t('labworks.linkedAppointment')}
                  </label>
                  <select
                    {...register('appointmentId')}
                    id="appointmentId"
                    className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                    disabled={loadingAppointments}
                  >
                    <option value="">{t('labworks.selectAppointment')}</option>
                    {appointments.map((apt) => {
                      const date = new Date(apt.startTime).toLocaleDateString('es-ES', {
                        day: 'numeric',
                        month: 'short',
                        year: 'numeric',
                      })
                      const doctorName = apt.doctor
                        ? `${apt.doctor.firstName} ${apt.doctor.lastName}`
                        : ''
                      const costStr = apt.cost != null ? ` - ${formatCurrency(apt.cost, currency)}` : ''
                      return (
                        <option key={apt.id} value={apt.id}>
                          {date} {apt.type ? `(${apt.type})` : ''} {doctorName}{costStr}
                        </option>
                      )
                    })}
                  </select>
                  {!loadingAppointments && appointments.length === 0 && (
                    <p className="mt-1 text-xs text-gray-400">{t('labworks.noAppointments')}</p>
                  )}
                </div>
              )}

              {/* Price Included in Appointment */}
              {watchedAppointmentId && (
                <div className="flex items-start gap-2 p-3 bg-blue-50 rounded-lg border border-blue-100">
                  <input
                    {...register('priceIncludedInAppointment')}
                    type="checkbox"
                    id="priceIncludedInAppointment"
                    className="h-5 w-5 mt-0.5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                  />
                  <div>
                    <label htmlFor="priceIncludedInAppointment" className="text-sm font-medium text-gray-700 cursor-pointer">
                      {t('labworks.priceIncludedInAppointment')}
                    </label>
                    <p className="text-xs text-gray-500 flex items-center gap-1 mt-0.5">
                      <Info className="h-3.5 w-3.5 text-blue-400 shrink-0" />
                      {t('labworks.priceIncludedHint')}
                    </p>
                  </div>
                </div>
              )}

              {/* Lab name */}
              <div>
                <label htmlFor="lab" className="block text-sm font-medium text-gray-700 mb-1">
                  {t('labworks.form.labLabel')} <span className="text-red-500">*</span>
                </label>
                <input
                  {...register('lab')}
                  type="text"
                  id="lab"
                  list="lab-name-suggestions"
                  placeholder={t('labworks.form.labPlaceholder')}
                  autoComplete="off"
                  className={`w-full px-4 py-2 border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 ${errors.lab ? 'border-red-300' : 'border-gray-300'
                    }`}
                />
                <datalist id="lab-name-suggestions">
                  {labNames.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
                {errors.lab && <p className="mt-1 text-sm text-red-500">{errors.lab.message}</p>}
              </div>

              {/* Lab phone */}
              <div>
                <label htmlFor="phoneNumber" className="block text-sm font-medium text-gray-700 mb-1">
                  {t('labworks.phone')}
                </label>
                <input
                  {...register('phoneNumber')}
                  type="tel"
                  id="phoneNumber"
                  placeholder={t('labworks.phonePlaceholder')}
                  className={`w-full px-4 py-2 border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 ${errors.phoneNumber ? 'border-red-300' : 'border-gray-300'
                    }`}
                />
                {errors.phoneNumber && <p className="mt-1 text-sm text-red-500">{errors.phoneNumber.message}</p>}
              </div>

              {/* Date and Price row */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label htmlFor="date" className="block text-sm font-medium text-gray-700 mb-1">
                    {t('labworks.form.dateLabel')} <span className="text-red-500">*</span>
                  </label>
                  <input
                    {...register('date')}
                    type="date"
                    id="date"
                    className={`w-full px-4 py-2 border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 ${errors.date ? 'border-red-300' : 'border-gray-300'
                      }`}
                  />
                  {errors.date && <p className="mt-1 text-sm text-red-500">{errors.date.message}</p>}
                </div>

                <div>
                  <label htmlFor="price" className="block text-sm font-medium text-gray-700 mb-1">
                    {t('labworks.form.priceLabel')} <span className="text-red-500">*</span>
                  </label>
                  <MoneyInput
                    {...register('price')}
                    id="price"
                    placeholder={t('labworks.form.pricePlaceholder')}
                    className={`w-full px-4 py-2 border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 ${errors.price ? 'border-red-300' : 'border-gray-300'
                      }`}
                  />
                  {errors.price && <p className="mt-1 text-sm text-red-500">{errors.price.message}</p>}
                </div>
              </div>

              {/* Paid checkbox */}
              {!paidManagedByPayments && (
                <div className="flex gap-6">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      {...register('isPaid')}
                      type="checkbox"
                      className="h-5 w-5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span className="text-sm text-gray-700">{t('payment.paid')}</span>
                  </label>
                </div>
              )}

              {/* Lifecycle status */}
              <div>
                <label htmlFor="status" className="block text-sm font-medium text-gray-700 mb-1">
                  {t('labworks.status.label')}
                </label>
                <select
                  {...register('status')}
                  id="status"
                  className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                >
                  <option value="PENDING">{t('labworks.status.pending')}</option>
                  <option value="SENT">{t('labworks.status.sent')}</option>
                  <option value="IN_PROGRESS">{t('labworks.status.inProgress')}</option>
                  <option value="RECEIVED">{t('labworks.status.received')}</option>
                </select>
              </div>

              {/* Assigned doctors */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  {t('labworks.doctors')}
                </label>
                <div className="space-y-1.5">
                  {doctorCheckboxOptions.map((doctor) => (
                    <label key={doctor.id} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={watchedDoctorIds.includes(doctor.id)}
                        onChange={() => toggleDoctor(doctor.id)}
                        className="h-5 w-5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                      />
                      <span className="text-sm text-gray-700">
                        {doctor.firstName} {doctor.lastName}
                        {!doctor.isActive && ` (${t('common.inactive')})`}
                      </span>
                    </label>
                  ))}
                  {doctorCheckboxOptions.length === 0 && (
                    <p className="text-xs text-gray-400">{t('labworks.noDoctorsAvailable')}</p>
                  )}
                </div>
              </div>

              {/* Notes */}
              <div>
                <label htmlFor="notes" className="block text-sm font-medium text-gray-700 mb-1">
                  {t('labworks.form.notesLabel')}
                </label>
                <textarea
                  {...register('notes')}
                  id="notes"
                  rows={3}
                  placeholder={t('labworks.form.notesPlaceholder')}
                  className={`w-full px-4 py-2 border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none ${errors.notes ? 'border-red-300' : 'border-gray-300'
                    }`}
                />
                {errors.notes && <p className="mt-1 text-sm text-red-500">{errors.notes.message}</p>}
              </div>
            </div>

            {/* Footer */}
            <div className="flex items-center justify-end gap-3 p-6 border-t border-gray-200">
              <button
                type="button"
                onClick={onClose}
                disabled={isSubmitting || isLoading}
                className="px-4 py-2 text-gray-700 font-medium hover:bg-gray-100 rounded-lg transition-colors disabled:opacity-50"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={isSubmitting || isLoading}
                className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {(isSubmitting || isLoading) && <Loader2 className="h-4 w-4 animate-spin" />}
                {isEditing ? t('labworks.form.saveChanges') : t('labworks.createLabwork')}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}
