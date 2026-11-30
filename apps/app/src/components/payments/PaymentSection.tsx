import { useEffect, useState, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus, Trash2, Loader2, DollarSign, AlertCircle, PanelLeftClose } from 'lucide-react'
import { Permission } from '@dental/shared'
import { usePermissions } from '@/hooks/usePermissions'
import { useAuthStore } from '@/stores/auth.store'
import { formatCurrency } from '@/lib/format'
import {
  getPatientPayments,
  createPayment,
  getPaymentApiErrorMessage,
  deletePayment,
  formatPaymentDate,
  paymentOrigin,
  type Payment,
  type AccountStatement as AccountStatementData,
  type CreatePaymentData,
} from '@/lib/payment-api'
import { listBudgetsByPatient } from '@/lib/budget-api'
import { PaymentFormModal } from './PaymentFormModal'
import { AccountStatement } from './AccountStatement'
import { formatActor } from '@/lib/format-actor'

// ============================================================================
// Main Component
// ============================================================================

interface PaymentSectionProps {
  patientId: string
  onCollapse?: () => void
  // Owned and fetched by the parent so the record header and this tab render
  // the same object. Null while it loads or if it failed to load.
  statement: AccountStatementData | null
  // Bumped by the parent when an external action (e.g. saving an appointment
  // with isPaid=true) may have created or recalculated payments via FIFO.
  refreshKey?: number
  // Called after this section creates or deletes a payment, so the parent can
  // refresh sibling sections (appointments, labworks) whose isPaid may change.
  onPaymentsChange?: () => void
}

export function PaymentSection({
  patientId,
  statement,
  onCollapse,
  refreshKey = 0,
  onPaymentsChange,
}: PaymentSectionProps) {
  const { t, i18n } = useTranslation()
  const { can } = usePermissions()
  const currency = useAuthStore((s) => s.user?.tenant?.currency) || 'USD'

  // Task #610: carries its own patientId for the same reason budgetNames does
  // below: this tab is only CSS-hidden on a record switch, so a list fetched for
  // the previous patient must never render under this one.
  const [ledger, setLedger] = useState<{
    patientId: string
    rows: Payment[]
    total: number
  } | null>(null)
  const currentPatientId = useRef(patientId)
  currentPatientId.current = patientId
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [isFormOpen, setIsFormOpen] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  // Task #571: createdAt per budget id, only to NAME the held reservations the
  // statement reports. Carries its own patientId because this tab is merely
  // CSS-hidden when another patient's record is open (#539/#547): a map
  // fetched for the previous patient must not label this one's money.
  const [budgetNames, setBudgetNames] = useState<{
    patientId: string
    createdAt: Record<string, string>
  } | null>(null)

  const fmtCurrency = useCallback(
    (amount: number) => formatCurrency(amount, currency),
    [currency]
  )

  const fetchData = useCallback(async () => {
    setError(null)
    try {
      const paymentsData = await getPatientPayments(patientId, {
        limit: 50,
        includeReversed: true,
      })
      // A response for a patient we have since left must not overwrite the
      // current one's list.
      if (currentPatientId.current === patientId) {
        setLedger({
          patientId,
          rows: paymentsData.data,
          total: paymentsData.pagination.total,
        })
      }
    } catch (e) {
      // Same window as the rows: a rejection for a patient we have left must
      // not paint its error over the current patient's ledger.
      if (currentPatientId.current === patientId) {
        setError(e instanceof Error ? e.message : 'Error loading payments')
      }
    } finally {
      if (currentPatientId.current === patientId) setIsLoading(false)
    }
  }, [patientId])

  useEffect(() => {
    fetchData()
  }, [fetchData, refreshKey])

  const hasHeldAdvances = !!statement?.reservedAdvances?.some((r) => r.open && r.remaining > 0)

  useEffect(() => {
    if (!hasHeldAdvances) {
      setBudgetNames(null)
      return
    }
    let cancelled = false
    listBudgetsByPatient(patientId, { limit: 100 })
      .then(({ data }) => {
        if (cancelled) return
        const createdAt: Record<string, string> = {}
        for (const budget of data) {
          if (budget.patientId === patientId) createdAt[budget.id] = budget.createdAt
        }
        setBudgetNames({ patientId, createdAt })
      })
      .catch(() => {
        // Only the label is lost: the held figures come from the statement, so
        // the block still renders, naming the reservation generically.
        if (!cancelled) setBudgetNames(null)
      })
    return () => {
      cancelled = true
    }
  }, [patientId, hasHeldAdvances, refreshKey])

  const handleCreatePayment = async (data: CreatePaymentData): Promise<boolean> => {
    setIsSaving(true)
    try {
      await createPayment(patientId, data)
      setIsFormOpen(false)
      await fetchData()
      onPaymentsChange?.()
      return true
    } catch (e) {
      setError(
        getPaymentApiErrorMessage(
          e,
          'Error creating payment',
          // Only a reserved advance names a budget; for it a 404 means the
          // chosen budget is gone (see getPaymentApiErrorMessage). The route
          // maps two codes to 404, BUDGET_NOT_FOUND and PATIENT_NOT_FOUND, and
          // the patient one cannot arrive here: both patient lookups in the
          // payment path match on { id, tenantId } with no isActive term, and
          // deletePatient is a soft delete, so a patient removed in another tab
          // still resolves. Revisit if either lookup becomes isActive-aware.
          data.budgetId ? t('payments.form.budgetGone') : undefined
        )
      )
      return false
    } finally {
      setIsSaving(false)
    }
  }

  const handleDeletePayment = async (paymentId: string, kind: 'APPOINTMENT' | 'ADVANCE') => {
    // A chair payment is not an "entrega": naming it so here is the confusion
    // this ledger exists to remove.
    const confirmKey =
      kind === 'APPOINTMENT' ? 'payments.reverseConsultationConfirm' : 'payments.deleteConfirm'
    if (!confirm(t(confirmKey))) return

    // Task #392: the reason is required, so a blank answer aborts rather than
    // reversing with an empty string — an audit row that says nothing is worse
    // than the confirm-only flow it replaced, because it looks like evidence.
    const reason = prompt(t('payments.reversalReasonPrompt'))?.trim()
    if (!reason) return

    setDeletingId(paymentId)
    try {
      await deletePayment(patientId, paymentId, reason)
      await fetchData()
      onPaymentsChange?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error deleting payment')
    } finally {
      setDeletingId(null)
    }
  }

  const payments = ledger?.patientId === patientId ? ledger.rows : []
  const totalPayments = ledger?.patientId === patientId ? ledger.total : 0

  if (isLoading || (ledger?.patientId !== patientId && !error)) {
    return (
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-6">
        <div className="flex items-center justify-center py-8">
          <Loader2 className="h-6 w-6 animate-spin text-blue-600" />
        </div>
      </div>
    )
  }

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-4 sm:p-6">
      {/* Header */}
      <div className="flex items-center justify-between mb-1">
        <h2 className="text-lg font-semibold text-gray-900">{t('payments.title')}</h2>
        <div className="flex items-center gap-1.5">
          {can(Permission.PAYMENTS_CREATE) && statement && (
            <button
              onClick={() => setIsFormOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 transition-colors"
            >
              <Plus className="h-4 w-4" />
              {t('payments.newPayment')}
            </button>
          )}
          {onCollapse && (
            <button
              onClick={onCollapse}
              className="hidden lg:inline-flex p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
              title={t('patients.collapseSidebar')}
            >
              <PanelLeftClose className="h-4 w-4 rtl:scale-x-[-1]" />
            </button>
          )}
        </div>
      </div>
      <p className="text-sm text-gray-500 mb-4">{t('payments.subtitle')}</p>

      {/* Error */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 mb-4 flex items-start gap-2">
          <AlertCircle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
          <p className="text-sm text-red-700">{error}</p>
        </div>
      )}

      {/* Account Statement */}
      {statement && (
        <AccountStatement
          statement={statement}
          formatCurrency={fmtCurrency}
          budgetCreatedAt={
            budgetNames?.patientId === patientId ? budgetNames.createdAt : undefined
          }
        />
      )}

      {/* Task #610: the list is capped; say so beside the server-computed totals. */}
      {totalPayments > payments.length && (
        <p
          data-testid="payments-truncated"
          className="text-xs text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2 mb-3"
        >
          {t('payments.truncated', { shown: payments.length, total: totalPayments })}
        </p>
      )}

      {/* Payments List */}
      {payments.length === 0 ? (
        <div className="text-center py-6 text-gray-500">
          <DollarSign className="h-8 w-8 mx-auto mb-2 text-gray-300" />
          <p className="text-sm">{t('payments.noPayments')}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {payments.map((payment) => (
            <div
              key={payment.id}
              data-testid="payment-row"
              // Task #392: a reversed payment stays in the list, greyed and
              // labelled, instead of disappearing. It contributes nothing to
              // any balance — the API's balance queries still exclude it — so
              // this is a disclosure, not a change to the money.
              className={`flex items-center justify-between p-3 border rounded-lg transition-colors ${
                payment.isActive
                  ? 'border-gray-100 hover:bg-gray-50 hover:border-gray-200'
                  : 'border-gray-200 bg-gray-50 opacity-75'
              }`}
            >
              <div className="flex items-center gap-3 min-w-0">
                <div
                  className={`flex items-center justify-center w-8 h-8 rounded-full shrink-0 ${
                    payment.isActive ? 'bg-green-100' : 'bg-gray-200'
                  }`}
                >
                  <DollarSign className={`h-4 w-4 ${payment.isActive ? 'text-green-600' : 'text-gray-500'}`} />
                </div>
                <div className="min-w-0">
                  <p
                    className={`text-sm font-semibold truncate ${
                      payment.isActive ? 'text-gray-900' : 'text-gray-500 line-through'
                    }`}
                  >
                    {fmtCurrency(payment.amount)}
                  </p>
                  {!payment.isActive && (
                    <p className="text-xs font-medium text-red-600">
                      {payment.reversal?.reason
                        ? t('payments.reversedWithReason', { reason: payment.reversal.reason })
                        : t('payments.reversed')}
                      {formatActor(payment.reversal?.actor, t) && (
                        <span> {formatActor(payment.reversal?.actor, t)}</span>
                      )}
                    </p>
                  )}
                  <p className="text-xs text-gray-500">
                    {t(`payments.origin.${paymentOrigin(payment)}`, {
                      date: formatPaymentDate(payment.date, payment.appointmentId, i18n.language),
                    })}
                  </p>
                  {payment.note && (
                    <p className="text-xs text-gray-400 truncate">{payment.note}</p>
                  )}
                </div>
              </div>
              {/* Task #392: a reversed payment cannot be reversed again — the
                  API answers ALREADY_INACTIVE — so offering the control would
                  be an affordance that only produces an error. */}
              {payment.isActive && can(Permission.PAYMENTS_DELETE) && (
                <button
                  onClick={() => handleDeletePayment(payment.id, payment.kind)}
                  disabled={deletingId === payment.id}
                  className="p-1.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-50 shrink-0"
                  title={t('common.delete')}
                >
                  {deletingId === payment.id ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Trash2 className="h-4 w-4" />
                  )}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Payment Form Modal */}
      {statement && (
        <PaymentFormModal
          isOpen={isFormOpen}
          onClose={() => setIsFormOpen(false)}
          onSubmit={handleCreatePayment}
          patientId={patientId}
          formatCurrency={fmtCurrency}
          isLoading={isSaving}
        />
      )}
    </div>
  )
}
