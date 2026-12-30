import { useEffect, useLayoutEffect, useState, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Plus,
  Search,
  AlertCircle,
  FlaskConical,
  Loader2,
  X,
  Filter,
  DollarSign,
  Package,
  Download,
} from 'lucide-react'
import { Permission } from '@dental/shared'
import { useLabworksStore, getLabworkView, LABWORK_VIEW_FILTERS } from '@/stores/labworks.store'
import type { LabworkView } from '@/stores/labworks.store'
import { usePermissions } from '@/hooks/usePermissions'
import { useAuthStore } from '@/stores/auth.store'
import { formatCurrency } from '@/lib/format'
import { LabworkCard } from '@/components/labworks/LabworkCard'
import { LabworkFormModal } from '@/components/labworks/LabworkFormModal'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Can } from '@/components/auth'
import { exportLabworks, labworkChargesPatient } from '@/lib/labwork-api'
import type { Labwork, CreateLabworkData, UpdateLabworkData, LabworkStatus } from '@/lib/labwork-api'

const LABWORK_VIEWS: LabworkView[] = ['outstanding', 'received', 'all', 'deleted']

/** Filters for switching view: the status row does not carry over. */
const viewFilters = (view: LabworkView) => ({ ...LABWORK_VIEW_FILTERS[view], status: undefined, overdue: undefined })

export function LabworksPage() {
  const { t } = useTranslation()
  const {
    labworks,
    stats,
    total,
    loading,
    error,
    filters,
    fetchLabworks,
    fetchStats,
    createLabwork,
    updateLabwork,
    deleteLabwork,
    restoreLabwork,
    loadMore,
    setFilters,
    resetFilters,
    clearError,
  } = useLabworksStore()

  const currency = useAuthStore((s) => s.user?.tenant?.currency) || 'USD'

  const [isFormOpen, setIsFormOpen] = useState(false)
  const [selectedLabwork, setSelectedLabwork] = useState<Labwork | null>(null)
  const [labworkToDelete, setLabworkToDelete] = useState<Labwork | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [labworkToRestore, setLabworkToRestore] = useState<Labwork | null>(null)
  const [isRestoring, setIsRestoring] = useState(false)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [showFilters, setShowFilters] = useState(false)
  const [isExporting, setIsExporting] = useState(false)

  const view = getLabworkView(filters)
  const { can } = usePermissions()
  // Read by the debounced search, which must see the view as it is when it fires.
  const filtersRef = useRef(filters)
  // True while the view is All only because a search moved it there.
  const searchMovedViewRef = useRef(false)

  useEffect(() => {
    filtersRef.current = filters
  }, [filters])

  // The page always opens on outstanding work; the store outlives it.
  useLayoutEffect(() => {
    resetFilters()
    fetchStats()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Debounced search
  useEffect(() => {
    const timer = setTimeout(() => {
      const search = searchQuery || undefined
      const current = filtersRef.current
      if (search === current.search) return
      if (search && getLabworkView(current) === 'outstanding') {
        searchMovedViewRef.current = true
        setFilters({ search, ...viewFilters('all') })
      } else if (!search && searchMovedViewRef.current) {
        searchMovedViewRef.current = false
        setFilters({ search, ...viewFilters('outstanding') })
      } else {
        setFilters({ search })
      }
    }, 300)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery])

  // Re-fetch when filters change
  useEffect(() => {
    fetchLabworks()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters])

  // Clear success message after 3 seconds
  useEffect(() => {
    if (successMessage) {
      const timer = setTimeout(() => setSuccessMessage(null), 3000)
      return () => clearTimeout(timer)
    }
  }, [successMessage])

  const changeView = useCallback(
    (next: LabworkView) => {
      searchMovedViewRef.current = false
      setFilters(viewFilters(next))
    },
    [setFilters]
  )

  const handleOpenCreate = () => {
    setSelectedLabwork(null)
    setIsFormOpen(true)
  }

  const handleEdit = (labwork: Labwork) => {
    setSelectedLabwork(labwork)
    setIsFormOpen(true)
  }

  const handleDelete = (labwork: Labwork) => {
    setLabworkToDelete(labwork)
  }

  const restore = async (labwork: Labwork) => {
    try {
      await restoreLabwork(labwork.id)
      setSuccessMessage(t('labworks.toast.restored'))
    } catch {
      // Error is handled by store
    }
  }

  const handleRestore = (labwork: Labwork) => {
    if (labworkChargesPatient(labwork)) {
      setLabworkToRestore(labwork)
    } else {
      restore(labwork)
    }
  }

  const handleConfirmRestore = async () => {
    if (!labworkToRestore) return
    setIsRestoring(true)
    await restore(labworkToRestore)
    setIsRestoring(false)
    setLabworkToRestore(null)
  }

  const chargeText = (labwork: Labwork) => ({
    amount: formatCurrency(Number(labwork.price), currency),
    patient: labwork.patient ? `${labwork.patient.firstName} ${labwork.patient.lastName}` : '',
  })

  const handleTogglePaid = async (labwork: Labwork) => {
    try {
      await updateLabwork(labwork.id, { isPaid: !labwork.isPaid })
    } catch {
      // Error is handled by store
    }
  }

  const handleStatusChange = async (labwork: Labwork, status: LabworkStatus) => {
    try {
      await updateLabwork(labwork.id, { status })
      if (status === 'RECEIVED') setSuccessMessage(t('labworks.toast.received'))
    } catch {
      // Error is handled by store
    }
  }

  const handleFormSubmit = useCallback(
    async (data: CreateLabworkData) => {
      try {
        if (selectedLabwork) {
          await updateLabwork(selectedLabwork.id, data as UpdateLabworkData)
          const nowReceived = data.status === 'RECEIVED' && selectedLabwork.status !== 'RECEIVED'
          setSuccessMessage(t(nowReceived ? 'labworks.toast.received' : 'labworks.toast.updated'))
        } else {
          await createLabwork(data)
          setSuccessMessage(t('labworks.toast.created'))
          if (view === 'received' || view === 'deleted') changeView('outstanding')
        }
        setIsFormOpen(false)
        setSelectedLabwork(null)
      } catch {
        // Error is handled by store
      }
    },
    [selectedLabwork, createLabwork, updateLabwork, t, view, changeView]
  )

  const handleConfirmDelete = async () => {
    if (!labworkToDelete) return
    setIsDeleting(true)
    try {
      await deleteLabwork(labworkToDelete.id)
      setSuccessMessage(t('labworks.toast.deleted'))
      setLabworkToDelete(null)
    } catch {
      // Error is handled by store
    } finally {
      setIsDeleting(false)
    }
  }

  const handleFilterChange = (key: 'isPaid', value: boolean | undefined) => {
    setFilters({ [key]: value })
  }

  const handleStatusFilterChange = (value: LabworkStatus | undefined) => {
    setFilters({ status: value, overdue: undefined })
  }

  const handleOverdueFilterChange = (value: boolean | undefined) => {
    setFilters({ overdue: value, status: undefined })
  }

  const handleDateFilterChange = (key: 'from' | 'to', value: string) => {
    setFilters({ [key]: value || undefined })
  }

  const handleExport = async () => {
    setIsExporting(true)
    try {
      await exportLabworks(filters)
    } catch {
      // Error is non-critical for the export button; list errors are surfaced elsewhere
    } finally {
      setIsExporting(false)
    }
  }

  const hasActiveFilters =
    filters.isPaid !== undefined ||
    filters.status !== undefined ||
    filters.overdue !== undefined ||
    filters.from !== undefined ||
    filters.to !== undefined
  const isFiltered = !!searchQuery || !!filters.search || hasActiveFilters

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">{t('labworks.title')}</h1>
          <p className="text-gray-600 mt-1">
            {t('labworks.subtitle')}
            {stats && (
              <span className="text-gray-500 ml-1">
                ({t('labworks.statsCount', { total: stats.total })},{' '}
                {formatCurrency(stats.totalValue || 0, currency)})
              </span>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Can permission={Permission.DATA_EXPORT}>
            <button
              onClick={handleExport}
              disabled={isExporting}
              className="inline-flex items-center gap-2 px-4 py-2 bg-white text-gray-700 font-medium rounded-lg border border-gray-300 hover:bg-gray-50 transition-colors disabled:opacity-50"
            >
              {isExporting ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <Download className="h-5 w-5" />
              )}
              {t('labworks.exportCsv')}
            </button>
          </Can>

          <Can permission={Permission.LABWORKS_CREATE}>
            <button
              onClick={handleOpenCreate}
              className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 transition-colors"
            >
              <Plus className="h-5 w-5" />
              {t('labworks.newLabwork')}
            </button>
          </Can>
        </div>
      </div>

      {/* Stats cards */}
      {stats && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
          <div className="bg-white p-4 rounded-lg border border-gray-200 shadow-sm">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-purple-100 rounded-lg">
                <FlaskConical className="h-5 w-5 text-purple-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">{t('labworks.stats.total')}</p>
                <p className="text-xl font-semibold text-gray-900">{stats.total}</p>
              </div>
            </div>
          </div>

          <div className="bg-white p-4 rounded-lg border border-gray-200 shadow-sm">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-amber-100 rounded-lg">
                <DollarSign className="h-5 w-5 text-amber-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">{t('labworks.stats.unpaid')}</p>
                <p className="text-xl font-semibold text-gray-900">{stats.unpaid}</p>
              </div>
            </div>
          </div>

          <div className="bg-white p-4 rounded-lg border border-gray-200 shadow-sm">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-blue-100 rounded-lg">
                <Package className="h-5 w-5 text-blue-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">{t('labworks.pendingDelivery')}</p>
                <p className="text-xl font-semibold text-gray-900">{stats.pending}</p>
              </div>
            </div>
          </div>

          <div className="bg-white p-4 rounded-lg border border-gray-200 shadow-sm">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-green-100 rounded-lg">
                <DollarSign className="h-5 w-5 text-green-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">{t('labworks.stats.totalValue')}</p>
                <p className="text-xl font-semibold text-gray-900">
                  {formatCurrency(stats.totalValue || 0, currency)}
                </p>
              </div>
            </div>
          </div>

          <div className="bg-white p-4 rounded-lg border border-gray-200 shadow-sm">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-red-100 rounded-lg">
                <AlertCircle className="h-5 w-5 text-red-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">{t('labworks.status.overdue')}</p>
                <p className="text-xl font-semibold text-gray-900">{stats.overdue}</p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Views */}
      <div role="group" aria-label={t('labworks.views.label')} className="flex flex-wrap gap-2">
        {LABWORK_VIEWS.filter((v) => v !== 'deleted' || can(Permission.LABWORKS_UPDATE)).map((v) => (
          <button
            key={v}
            onClick={() => changeView(v)}
            aria-pressed={view === v}
            className={`px-4 py-2 text-sm font-medium rounded-lg border transition-colors ${view === v
                ? 'bg-blue-600 border-blue-600 text-white'
                : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
              }`}
          >
            {t(`labworks.views.${v}`)}
          </button>
        ))}
      </div>

      {/* Search and Filters */}
      <div className="flex flex-col sm:flex-row gap-4">
        {/* Search */}
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-gray-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('labworks.searchPlaceholder')}
            className="w-full pl-10 pr-10 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
            >
              <X className="h-5 w-5" />
            </button>
          )}
        </div>

        {/* Filter toggle */}
        <button
          onClick={() => setShowFilters(!showFilters)}
          className={`inline-flex items-center gap-2 px-4 py-2.5 border rounded-lg transition-colors ${showFilters || hasActiveFilters
              ? 'bg-blue-50 border-blue-200 text-blue-700'
              : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
            }`}
        >
          <Filter className="h-5 w-5" />
          {t('common.filter')}
        </button>
      </div>

      {/* Filter options */}
      {showFilters && (
        <div className="bg-white p-4 rounded-lg border border-gray-200 shadow-sm flex flex-wrap gap-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">{t('labworks.paymentStatus')}</label>
            <div className="flex gap-2">
              <button
                onClick={() => handleFilterChange('isPaid', undefined)}
                className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${filters.isPaid === undefined
                    ? 'bg-blue-50 border-blue-200 text-blue-700'
                    : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                  }`}
              >
                {t('common.all')}
              </button>
              <button
                onClick={() => handleFilterChange('isPaid', true)}
                className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${filters.isPaid === true
                    ? 'bg-green-50 border-green-200 text-green-700'
                    : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                  }`}
              >
                {t('labworks.paidFilter')}
              </button>
              <button
                onClick={() => handleFilterChange('isPaid', false)}
                className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${filters.isPaid === false
                    ? 'bg-amber-50 border-amber-200 text-amber-700'
                    : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                  }`}
              >
                {t('labworks.unpaidFilter')}
              </button>
            </div>
          </div>

          {(view === 'outstanding' || view === 'all') && (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">{t('labworks.status.label')}</label>
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => handleStatusFilterChange(undefined)}
                  className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${filters.status === undefined && filters.overdue === undefined
                      ? 'bg-blue-50 border-blue-200 text-blue-700'
                      : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                    }`}
                >
                  {t('common.all')}
                </button>
                <button
                  onClick={() => handleStatusFilterChange('PENDING')}
                  className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${filters.status === 'PENDING'
                      ? 'bg-amber-50 border-amber-200 text-amber-700'
                      : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                    }`}
                >
                  {t('labworks.status.pending')}
                </button>
                <button
                  onClick={() => handleStatusFilterChange('SENT')}
                  className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${filters.status === 'SENT'
                      ? 'bg-amber-50 border-amber-200 text-amber-700'
                      : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                    }`}
                >
                  {t('labworks.status.sent')}
                </button>
                <button
                  onClick={() => handleStatusFilterChange('IN_PROGRESS')}
                  className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${filters.status === 'IN_PROGRESS'
                      ? 'bg-amber-50 border-amber-200 text-amber-700'
                      : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                    }`}
                >
                  {t('labworks.status.inProgress')}
                </button>
                <button
                  onClick={() => handleOverdueFilterChange(filters.overdue ? undefined : true)}
                  className={`px-3 py-1.5 text-sm rounded-lg border transition-colors ${filters.overdue === true
                      ? 'bg-red-50 border-red-200 text-red-700'
                      : 'border-gray-200 text-gray-600 hover:bg-gray-50'
                    }`}
                >
                  {t('labworks.status.overdue')}
                </button>
              </div>
            </div>
          )}

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              {t('labworks.dateRange')}
            </label>
            <div className="flex items-center gap-2">
              <input
                type="date"
                value={filters.from ?? ''}
                onChange={(e) => handleDateFilterChange('from', e.target.value)}
                placeholder={t('labworks.dateFrom')}
                aria-label={t('labworks.dateFrom')}
                className="text-sm border border-gray-200 rounded-lg px-3 py-1.5 text-gray-600 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <span className="text-sm text-gray-400">—</span>
              <input
                type="date"
                value={filters.to ?? ''}
                onChange={(e) => handleDateFilterChange('to', e.target.value)}
                placeholder={t('labworks.dateTo')}
                aria-label={t('labworks.dateTo')}
                className="text-sm border border-gray-200 rounded-lg px-3 py-1.5 text-gray-600 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>
        </div>
      )}

      {/* Success message */}
      {successMessage && (
        <div className="bg-green-50 border border-green-200 rounded-lg p-4 flex items-center gap-3">
          <FlaskConical className="h-5 w-5 text-green-600" />
          <p className="text-green-800">{successMessage}</p>
        </div>
      )}

      {/* Error message */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-4 flex items-start gap-3">
          <AlertCircle className="h-5 w-5 text-red-500 shrink-0 mt-0.5" />
          <div className="flex-1">
            <p className="text-red-800">{error}</p>
            <button onClick={clearError} className="text-sm text-red-600 hover:underline mt-1">
              {t('common.close')}
            </button>
          </div>
        </div>
      )}

      {/* Loading state */}
      {loading && labworks.length === 0 && (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-8 w-8 text-blue-600 animate-spin" />
        </div>
      )}

      {/* Empty state */}
      {!loading && labworks.length === 0 && total === 0 && (
        <div className="text-center py-12 bg-white rounded-lg border border-gray-200">
          <FlaskConical className="h-12 w-12 text-gray-400 mx-auto mb-4" />
          <h3 className="text-lg font-medium text-gray-900 mb-2">
            {isFiltered || view === 'all' ? t('labworks.noLabworks') : t(`labworks.emptyState.${view}`)}
          </h3>
          {(isFiltered || view === 'all') && (
            <p className="text-gray-600 mb-4">
              {isFiltered ? t('labworks.emptyState.filtered') : t('labworks.emptyState.hint')}
            </p>
          )}
          {!isFiltered && view === 'all' && (
            <Can permission={Permission.LABWORKS_CREATE}>
              <button
                onClick={handleOpenCreate}
                className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 transition-colors"
              >
                <Plus className="h-5 w-5" />
                {t('labworks.createLabwork')}
              </button>
            </Can>
          )}
        </div>
      )}

      {/* Labworks grid */}
      {labworks.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {labworks.map((labwork) => (
            <LabworkCard
              key={labwork.id}
              labwork={labwork}
              onEdit={handleEdit}
              onDelete={handleDelete}
              onRestore={handleRestore}
              onTogglePaid={handleTogglePaid}
              onStatusChange={handleStatusChange}
            />
          ))}
        </div>
      )}

      {/* Pagination info */}
      {total > labworks.length && (
        <div className="text-center text-sm text-gray-500">
          <p>{t('labworks.pagination', { shown: labworks.length, total })}</p>
          <button
            onClick={() => loadMore()}
            disabled={loading}
            className="mt-2 px-4 py-2 font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50"
          >
            {t('labworks.loadMore')}
          </button>
        </div>
      )}

      {/* Form Modal */}
      <LabworkFormModal
        isOpen={isFormOpen}
        onClose={() => {
          setIsFormOpen(false)
          setSelectedLabwork(null)
        }}
        onSubmit={handleFormSubmit}
        labwork={selectedLabwork}
        isLoading={loading}
      />

      {/* Delete Confirmation */}
      <ConfirmDialog
        isOpen={!!labworkToDelete}
        onClose={() => setLabworkToDelete(null)}
        onConfirm={handleConfirmDelete}
        title={t('labworks.deleteLabwork')}
        message={t('labworks.deleteConfirmMessage', { lab: labworkToDelete?.lab })}
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        variant="danger"
        isLoading={isDeleting}
      >
        {labworkToDelete && labworkChargesPatient(labworkToDelete) && (
          <p className="mt-2 text-sm text-gray-600">
            {t('labworks.deleteChargeWarning', chargeText(labworkToDelete))}
          </p>
        )}
        {labworkToDelete && labworkToDelete.status !== 'RECEIVED' && (
          <p className="mt-2 text-sm text-gray-600">{t('labworks.deleteNotReceivedHint')}</p>
        )}
      </ConfirmDialog>

      {/* Restore Confirmation, only for works that charge a patient */}
      <ConfirmDialog
        isOpen={!!labworkToRestore}
        onClose={() => setLabworkToRestore(null)}
        onConfirm={handleConfirmRestore}
        title={t('labworks.restoreLabwork')}
        message={labworkToRestore ? t('labworks.restoreConfirmMessage', chargeText(labworkToRestore)) : ''}
        confirmText={t('common.restore')}
        cancelText={t('common.cancel')}
        variant="warning"
        isLoading={isRestoring}
      />
    </div>
  )
}
