import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { useAuthStore } from '@/stores/auth.store'
import { formatCurrency } from '@/lib/format'
import { getAppointmentBudgetItems } from '@/lib/appointment-api'
import type { Appointment, AppointmentBudgetItemSummary } from '@/lib/appointment-api'

interface DeleteAppointmentConfirmProps {
  appointment: Appointment | null
  onClose: () => void
  onConfirm: () => Promise<void> | void
  isDeleting: boolean
}

type Check =
  | { appointmentId: string; status: 'loaded'; items: AppointmentBudgetItemSummary[] }
  | { appointmentId: string; status: 'failed' }

export function DeleteAppointmentConfirm({
  appointment,
  onClose,
  onConfirm,
  isDeleting,
}: DeleteAppointmentConfirmProps) {
  const { t } = useTranslation()
  const currency = useAuthStore((s) => s.user?.tenant?.currency) || 'USD'
  const [check, setCheck] = useState<Check | null>(null)
  const appointmentId = appointment?.id ?? null

  useEffect(() => {
    if (!appointmentId) return
    let ignore = false
    getAppointmentBudgetItems(appointmentId)
      .then((items) => {
        if (!ignore) setCheck({ appointmentId, status: 'loaded', items })
      })
      .catch(() => {
        if (!ignore) setCheck({ appointmentId, status: 'failed' })
      })
    return () => {
      ignore = true
    }
  }, [appointmentId])

  if (!appointment) return null

  // A result that belongs to another appointment counts as still pending.
  const current = check && check.appointmentId === appointment.id ? check : null
  const isChecking = current === null
  const executed =
    current?.status === 'loaded' ? current.items.filter((i) => i.roles.includes('EXECUTED')) : []

  return (
    <ConfirmDialog
      isOpen
      onClose={onClose}
      onConfirm={onConfirm}
      title={t('appointments.cancelAppointment')}
      message={t('appointments.deleteConfirm.message')}
      confirmText={t('appointments.cancelAppointment')}
      cancelText={t('appointments.keep')}
      variant="danger"
      isLoading={isDeleting}
      confirmDisabled={isChecking}
    >
      {isChecking && (
        <p className="mt-3 text-sm text-gray-500">{t('appointments.deleteConfirm.checking')}</p>
      )}
      {current?.status === 'failed' && (
        <p className="mt-3 text-sm text-amber-700">{t('appointments.deleteConfirm.checkFailed')}</p>
      )}
      {executed.length > 0 && (
        <div className="mt-3 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          <p className="font-medium">{t('appointments.deleteConfirm.executedTitle')}</p>
          <ul className="mt-1 list-disc ps-5">
            {executed.map((item) => (
              <li key={item.id}>
                {item.description}
                {item.toothNumber ? ` (${item.toothNumber})` : ''}
                {' · '}
                {formatCurrency(Number(item.totalPrice), currency)}
              </li>
            ))}
          </ul>
          <p className="mt-2">{t('appointments.deleteConfirm.keepsBilling')}</p>
          {(appointment.cost ?? 0) > 0 && (
            <p className="mt-2">{t('appointments.deleteConfirm.costStopsBilling')}</p>
          )}
          <p className="mt-2">{t('appointments.deleteConfirm.doNotRecreate')}</p>
        </div>
      )}
      {appointment.hasRecordedPayment && (
        <p className="mt-3 text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          {t('payments.cancelWithRecordedPayment', {
            amount: formatCurrency(appointment.recordedPaidAmount ?? 0, currency),
          })}
        </p>
      )}
    </ConfirmDialog>
  )
}

export default DeleteAppointmentConfirm
