import { useState, useRef, useEffect } from 'react'
import { Link } from 'react-router'
import {
  FileText,
  MoreVertical,
  Eye,
  Trash2,
  Calendar,
  Download,
  Loader2,
  Circle,
  Clock,
  RefreshCw,
  CheckCircle2,
  XCircle,
  ChevronDown,
  ChevronUp,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Permission } from '@dental/shared'
import type { Budget, BudgetItemStatus, BudgetStatus } from '@/lib/budget-api'
import { getExecutedItemsCount, getSettableBudgetStatuses } from '@/lib/budget-api'
import { useBudgetsStore } from '@/stores/budgets.store'
import { downloadBudgetPdf } from '@/lib/pdf-api'
import { usePermissions } from '@/hooks/usePermissions'
import { useAuthStore } from '@/stores/auth.store'
import { formatCalendarDay, formatCurrency, formatShortDate } from '@/lib/format'
import { Can } from '@/components/auth'

interface BudgetCardProps {
  budget: Budget
  patientId: string
  onDelete: (budget: Budget) => void
}

const STATUS_STYLES: Record<BudgetStatus, string> = {
  DRAFT: 'bg-gray-100 text-gray-700 border-gray-200',
  APPROVED: 'bg-blue-100 text-blue-700 border-blue-200',
  PARTIAL: 'bg-amber-100 text-amber-700 border-amber-200',
  COMPLETED: 'bg-green-100 text-green-700 border-green-200',
  CANCELLED: 'bg-red-100 text-red-700 border-red-200',
}

const ITEM_STATUS_ICON = {
  PENDING: Circle,
  SCHEDULED: Clock,
  IN_PROGRESS: RefreshCw,
  EXECUTED: CheckCircle2,
  CANCELLED: XCircle,
} satisfies Record<BudgetItemStatus, typeof Circle>

const ITEM_STATUS_COLOR: Record<BudgetItemStatus, string> = {
  PENDING: 'text-gray-400',
  SCHEDULED: 'text-gray-400',
  IN_PROGRESS: 'text-blue-500',
  EXECUTED: 'text-green-500',
  CANCELLED: 'text-red-500',
}

const VISIBLE_ITEMS_LIMIT = 6

export function BudgetCard({ budget, patientId, onDelete }: BudgetCardProps) {
  const { t, i18n } = useTranslation()
  const { can } = usePermissions()
  const currency = useAuthStore((s) => s.user?.tenant?.currency) || 'USD'
  const [menuOpen, setMenuOpen] = useState(false)
  const [isDownloadingPdf, setIsDownloadingPdf] = useState(false)
  const [showAllItems, setShowAllItems] = useState(false)
  const [isSavingStatus, setIsSavingStatus] = useState(false)
  const updateBudget = useBudgetsStore((s) => s.updateBudget)
  const menuRef = useRef<HTMLDivElement>(null)

  const { executed, total: totalItems } = getExecutedItemsCount(budget)
  const settableStatuses = getSettableBudgetStatuses(budget)
  const hiddenItemsCount = totalItems - VISIBLE_ITEMS_LIMIT
  const visibleItems = showAllItems
    ? budget.items
    : budget.items.slice(0, VISIBLE_ITEMS_LIMIT)

  // Close menu when clicking outside
  useEffect(() => {
    if (!menuOpen) return
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [menuOpen])

  const canDelete = can(Permission.BUDGETS_DELETE)
  const canUpdate = can(Permission.BUDGETS_UPDATE)

  // The store replaces the budget with the server's response. The options
  // come from getSettableBudgetStatuses, so the chosen status persists as picked.
  const handleStatusChange = async (status: BudgetStatus) => {
    setIsSavingStatus(true)
    try {
      await updateBudget(budget.id, { status })
    } catch (error) {
      console.error('Failed to update budget status', error)
    } finally {
      setIsSavingStatus(false)
    }
  }

  const handleDownloadPdf = async () => {
    setIsDownloadingPdf(true)
    try {
      await downloadBudgetPdf(budget.id)
    } catch (error) {
      console.error('Failed to download budget PDF', error)
    } finally {
      setIsDownloadingPdf(false)
      setMenuOpen(false)
    }
  }

  return (
    <div className="bg-white rounded-xl border border-gray-200 shadow-sm hover:shadow-md transition-shadow">
      <div className="p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="h-10 w-10 flex-shrink-0 rounded-full bg-gradient-to-br from-indigo-500 to-indigo-600 flex items-center justify-center">
              <FileText className="h-5 w-5 text-white" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-semibold text-gray-900 truncate">
                  {formatCurrency(Number(budget.totalAmount), currency)}
                </h3>
                {!canUpdate && (
                  <span
                    className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[budget.status]}`}
                  >
                    {t(`budgets.status.${budget.status}`)}
                  </span>
                )}
                {canUpdate && (
                  <select
                    aria-label={t('common.status')}
                    value={budget.status}
                    disabled={isSavingStatus}
                    onChange={(e) => handleStatusChange(e.target.value as BudgetStatus)}
                    className={`rounded-full border px-2 py-0.5 text-xs font-medium disabled:opacity-50 ${STATUS_STYLES[budget.status]}`}
                  >
                    {!settableStatuses.includes(budget.status) && (
                      <option value={budget.status} disabled>
                        {t(`budgets.status.${budget.status}`)}
                      </option>
                    )}
                    {settableStatuses.map((s) => (
                      <option key={s} value={s}>
                        {t(`budgets.status.${s}`)}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <p className="text-xs text-gray-500 mt-0.5">
                {t('budgets.createdOn', { date: formatShortDate(budget.createdAt, i18n.language) })}
              </p>
            </div>
          </div>

          <div className="relative" ref={menuRef}>
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              className="rounded-md p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-600"
              aria-label="Actions"
            >
              <MoreVertical className="h-5 w-5" />
            </button>
            {menuOpen && (
              <div className="absolute right-0 top-8 z-10 w-48 rounded-md border border-gray-200 bg-white shadow-lg">
                <Can permission={Permission.BUDGETS_VIEW}>
                  <button
                    type="button"
                    onClick={handleDownloadPdf}
                    disabled={isDownloadingPdf}
                    className="flex w-full items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                  >
                    {isDownloadingPdf ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Download className="h-4 w-4" />
                    )}
                    {t('budgets.downloadPdf')}
                  </button>
                </Can>
                <Link
                  to={`/patients/${patientId}/budgets/${budget.id}`}
                  onClick={() => setMenuOpen(false)}
                  className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
                >
                  <Eye className="h-4 w-4" />
                  {t('budgets.viewDetail')}
                </Link>
                {canDelete && (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false)
                      onDelete(budget)
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-sm text-red-600 hover:bg-red-50"
                  >
                    <Trash2 className="h-4 w-4" />
                    {t('budgets.deleteBudget')}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="mt-4 flex items-center justify-between text-sm text-gray-600 flex-wrap gap-2">
          <span>
            {t('budgets.itemsProgress', { executed, total: totalItems })}
          </span>
          {budget.validUntil && (
            <span className="inline-flex items-center gap-1">
              <Calendar className="h-3.5 w-3.5" />
              {t('budgets.validUntil')}:{' '}
              {formatCalendarDay(budget.validUntil, i18n.language)}
            </span>
          )}
        </div>

        <dl className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {(
            [
              ['budgets.moneyCovered', budget.money.covered],
              ['budgets.moneyRemaining', budget.money.remaining],
              ['budgets.moneyNotBilled', budget.money.notBilled],
              ['budgets.moneyPaidOnAccount', budget.money.paidOnAccount],
              ['budgets.moneyLeftToPay', Math.max(0, budget.money.leftToPay)],
            ] as const
          ).map(([key, amount]) => (
            <div key={key} data-testid={`budget-${key}`} className="flex items-baseline gap-1.5">
              <dt className="text-gray-500">{t(key)}</dt>
              <dd className="font-medium text-gray-900">{formatCurrency(amount, currency)}</dd>
            </div>
          ))}
        </dl>

        {totalItems > 0 && (
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-gray-100">
            <div
              className="h-full bg-green-500 transition-all"
              style={{ width: `${(executed / totalItems) * 100}%` }}
            />
          </div>
        )}

        {totalItems > 0 && (
          <ul className="mt-3 flex flex-col gap-1.5">
            {visibleItems.map((item) => {
              const StatusIcon = ITEM_STATUS_ICON[item.status]
              return (
                <li key={item.id} className="flex items-center gap-2 text-sm text-gray-700">
                  <StatusIcon
                    className={`h-3.5 w-3.5 flex-shrink-0 ${ITEM_STATUS_COLOR[item.status]}`}
                  />
                  <span className="truncate">{item.description}</span>
                  {item.toothNumber && (
                    <span className="flex-shrink-0 text-xs text-gray-400">
                      {t('budgets.items.toothNumber')}: {item.toothNumber}
                    </span>
                  )}
                  <span
                    className={`ms-auto flex-shrink-0 text-xs font-medium ${ITEM_STATUS_COLOR[item.status]}`}
                  >
                    {t(`budgets.itemStatus.${item.status}`)}
                  </span>
                </li>
              )
            })}
            {hiddenItemsCount > 0 && (
              <li>
                <button
                  type="button"
                  onClick={() => setShowAllItems((v) => !v)}
                  className="flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-700"
                >
                  {showAllItems ? (
                    <>
                      <ChevronUp className="h-3.5 w-3.5" />
                      {t('budgets.itemsInline.showLess')}
                    </>
                  ) : (
                    <>
                      <ChevronDown className="h-3.5 w-3.5" />
                      {t('budgets.itemsInline.showMore', { count: hiddenItemsCount })}
                    </>
                  )}
                </button>
              </li>
            )}
          </ul>
        )}
      </div>
    </div>
  )
}
