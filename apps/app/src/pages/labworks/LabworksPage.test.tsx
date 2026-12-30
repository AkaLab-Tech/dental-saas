import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { Permission } from '@dental/shared'
import i18n from 'i18next'
import '@/i18n'
import type { Labwork, LabworkStats, LabworkStatus } from '@/lib/labwork-api'

// LabworksPage now renders every user-facing string through t(). Initialize
// the real i18n instance (Spanish, the app default) so assertions exercise
// the actual translated/interpolated output rather than raw keys — mirrors
// the pattern used by DoctorsPage.test.tsx for the same reason (task #325).
beforeAll(async () => {
  await i18n.changeLanguage('es')
})

// Mock functions
const mockFetchLabworks = vi.fn()
const mockFetchStats = vi.fn()
const mockCreateLabwork = vi.fn()
const mockUpdateLabwork = vi.fn()
const mockDeleteLabwork = vi.fn()
const mockRestoreLabwork = vi.fn()
const mockSetFilters = vi.fn()
const mockResetFilters = vi.fn()
const mockLoadMore = vi.fn()
const mockClearError = vi.fn()

// Mutable state
const mockLabworksState = {
  labworks: [] as Labwork[],
  stats: null as LabworkStats | null,
  total: 0,
  loading: false,
  error: null as string | null,
  filters: {
    isPaid: undefined as boolean | undefined,
    status: undefined as LabworkStatus | undefined,
    overdue: undefined as boolean | undefined,
    from: undefined as string | undefined,
    to: undefined as string | undefined,
  },
}

// Mock the store
vi.mock('@/stores/labworks.store', async () => ({
  ...(await vi.importActual<typeof import('@/stores/labworks.store')>('@/stores/labworks.store')),
  useLabworksStore: () => ({
    labworks: mockLabworksState.labworks,
    stats: mockLabworksState.stats,
    total: mockLabworksState.total,
    loading: mockLabworksState.loading,
    error: mockLabworksState.error,
    filters: mockLabworksState.filters,
    fetchLabworks: mockFetchLabworks,
    fetchStats: mockFetchStats,
    createLabwork: mockCreateLabwork,
    updateLabwork: mockUpdateLabwork,
    deleteLabwork: mockDeleteLabwork,
    restoreLabwork: mockRestoreLabwork,
    setFilters: mockSetFilters,
    resetFilters: mockResetFilters,
    loadMore: mockLoadMore,
    clearError: mockClearError,
  }),
}))

// Mock usePermissions hook. Defaults to granting every permission; individual
// tests can override `mockPermissionsState.deniedPermissions` to simulate a
// user who lacks a specific permission (e.g. Permission.DATA_EXPORT).
const mockPermissionsState = {
  deniedPermissions: [] as string[],
}
vi.mock('@/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: (permission: string) => !mockPermissionsState.deniedPermissions.includes(permission),
    canAny: () => true,
    canAll: () => true,
  }),
}))

// Mock LabworkCard component
vi.mock('@/components/labworks/LabworkCard', () => ({
  LabworkCard: ({ labwork, onEdit, onDelete, onRestore, onTogglePaid, onStatusChange }: any) => (
    <div data-testid={`labwork-card-${labwork.id}`}>
      <span>{labwork.lab}</span>
      <button onClick={() => onEdit(labwork)}>Editar</button>
      <button onClick={() => onDelete(labwork)}>Eliminar</button>
      {!labwork.isActive && onRestore && (
        <button onClick={() => onRestore(labwork)}>Restaurar</button>
      )}
      <button onClick={() => onTogglePaid(labwork)}>Toggle Paid</button>
      <button onClick={() => onStatusChange(labwork, 'SENT')}>Change Status</button>
    </div>
  ),
}))

// Mock LabworkFormModal component
vi.mock('@/components/labworks/LabworkFormModal', () => ({
  LabworkFormModal: ({ isOpen, onClose, onSubmit, labwork }: any) => {
    if (!isOpen) return null
    return (
      <div data-testid="labwork-form-modal" role="dialog">
        <h2>{labwork ? 'Editar' : 'Nuevo'} Trabajo</h2>
        <button onClick={onClose}>Cerrar</button>
        <button onClick={async () => {
          await onSubmit({
            lab: 'Test Lab',
            patientId: 'patient1',
            description: 'Test description',
            value: 200,
            entryDate: '2024-01-15',
            expectedDeliveryDate: '2024-01-20',
          })
        }}>
          Guardar
        </button>
      </div>
    )
  },
}))

// Mock ConfirmDialog component
vi.mock('@/components/ui/ConfirmDialog', () => ({
  ConfirmDialog: ({ isOpen, onClose, onConfirm }: any) => {
    if (!isOpen) return null
    return (
      <div data-testid="confirm-dialog" role="dialog">
        <button onClick={onClose}>Cancelar</button>
        <button onClick={onConfirm}>Confirmar</button>
      </div>
    )
  },
}))

// Mock exportLabworks so the export button test doesn't hit apiClient/the DOM download path
const mockExportLabworks = vi.fn()
vi.mock('@/lib/labwork-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/labwork-api')>('@/lib/labwork-api')
  return {
    ...actual,
    exportLabworks: (...args: unknown[]) => mockExportLabworks(...args),
  }
})

// Import after mocks
import { LabworksPage } from './LabworksPage'

function renderLabworksPage() {
  return render(
    <MemoryRouter>
      <LabworksPage />
    </MemoryRouter>
  )
}

// Sample data
const mockLabwork1: Labwork = {
  id: '1',
  tenantId: 'tenant1',
  lab: 'Premium Lab',
  patientId: 'patient1',
  appointmentId: null,
  priceIncludedInAppointment: false,
  phoneNumber: null,
  note: null,
  price: 300,
  date: '2024-01-15',
  isPaid: false,
  isDelivered: false,
  status: 'PENDING',
  doctorIds: [],
  doctors: [],
  isActive: true,
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
}

const mockLabwork2: Labwork = {
  id: '2',
  tenantId: 'tenant1',
  lab: 'Fast Lab',
  patientId: 'patient2',
  appointmentId: null,
  priceIncludedInAppointment: false,
  phoneNumber: null,
  note: null,
  price: 500,
  date: '2024-01-16',
  isPaid: true,
  isDelivered: true,
  status: 'RECEIVED',
  doctorIds: [],
  doctors: [],
  isActive: true,
  createdAt: '2024-01-02T00:00:00Z',
  updatedAt: '2024-01-02T00:00:00Z',
}

const mockInactiveLabwork: Labwork = {
  id: '3',
  tenantId: 'tenant1',
  lab: 'Old Lab',
  patientId: 'patient3',
  appointmentId: null,
  priceIncludedInAppointment: false,
  phoneNumber: null,
  note: null,
  price: 1000,
  date: '2024-01-17',
  isPaid: false,
  isDelivered: false,
  status: 'PENDING',
  doctorIds: [],
  doctors: [],
  isActive: false,
  createdAt: '2024-01-03T00:00:00Z',
  updatedAt: '2024-01-03T00:00:00Z',
}

const mockStats: LabworkStats = {
  total: 3,
  pending: 2,
  delivered: 1,
  unpaid: 2,
  overdue: 1,
  paid: 1,
  paidValue: 500,
  unpaidValue: 1300,
  totalValue: 1800,
}

describe('LabworksPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mockLabworksState.labworks = []
    mockLabworksState.stats = null
    mockLabworksState.total = 0
    mockLabworksState.loading = false
    mockLabworksState.error = null
    mockLabworksState.filters = {
      isPaid: undefined,
      status: undefined,
      overdue: undefined,
      from: undefined,
      to: undefined,
    }
    mockPermissionsState.deniedPermissions = []
  })

  afterEach(() => {
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
  })

  describe('rendering', () => {
    it('should render the page title', () => {
      mockLabworksState.labworks = [mockLabwork1]
      renderLabworksPage()

      expect(screen.getByRole('heading', { name: /^trabajos de laboratorio$/i })).toBeInTheDocument()
      expect(screen.getByText(/gestiona los trabajos enviados a laboratorio/i)).toBeInTheDocument()
    })

    it('should render \"Nuevo Trabajo\" button', () => {
      renderLabworksPage()

      expect(screen.getByRole('button', { name: /nuevo trabajo/i })).toBeInTheDocument()
    })

    it('should display stats when available', () => {
      mockLabworksState.stats = mockStats
      mockLabworksState.labworks = [mockLabwork1]
      renderLabworksPage()

      expect(screen.getByText(/3 trabajos/i)).toBeInTheDocument()
      expect(screen.getAllByText(/1,800\.00/).length).toBeGreaterThan(0)
    })

    it('should render stats cards', () => {
      mockLabworksState.stats = mockStats
      mockLabworksState.labworks = [mockLabwork1]
      renderLabworksPage()

      expect(screen.getAllByText(/total/i).length).toBeGreaterThan(0)
      expect(screen.getByText(/por pagar/i)).toBeInTheDocument()
      expect(screen.getByText(/por entregar/i)).toBeInTheDocument()
      expect(screen.getByText(/valor total/i)).toBeInTheDocument()
    })

    it('should render the overdue stat card with the count from stats.overdue', () => {
      mockLabworksState.stats = mockStats
      mockLabworksState.labworks = [mockLabwork1]
      renderLabworksPage()

      expect(screen.getByText('Atrasado')).toBeInTheDocument()
      // mockStats.overdue is 1; scope to the stat card value next to the label
      // to avoid ambiguity with the (unrelated) "1" that could appear elsewhere.
      const overdueLabel = screen.getByText('Atrasado')
      const overdueCard = overdueLabel.closest('div.bg-white')
      expect(overdueCard).not.toBeNull()
      expect(overdueCard).toHaveTextContent('1')
    })
  })

  describe('data fetching', () => {
    it('should fetch labworks and stats on mount', () => {
      renderLabworksPage()

      expect(mockFetchLabworks).toHaveBeenCalled()
      expect(mockFetchStats).toHaveBeenCalled()
    })

    it('should debounce search', async () => {
      renderLabworksPage()

      const searchInput = screen.getByPlaceholderText(/buscar por laboratorio o paciente/i)
      fireEvent.change(searchInput, { target: { value: 'Premium' } })

      expect(mockSetFilters).not.toHaveBeenCalled()

      await act(async () => {
        vi.advanceTimersByTime(300)
      })

      expect(mockSetFilters).toHaveBeenCalledWith({ search: 'Premium' })
    })
  })

  describe('filters', () => {
    it('should toggle filters panel', () => {
      renderLabworksPage()

      const filterButton = screen.getByRole('button', { name: /filtros/i })
      fireEvent.click(filterButton)

      expect(screen.getByText(/estado de pago/i)).toBeInTheDocument()
      // Task #243: the delivery-status row was replaced by a 4-state
      // lifecycle status row, labeled with the bare "Estado" key
      // (labworks.status.label) rather than the old "Estado de Entrega".
      expect(screen.getByText('Estado')).toBeInTheDocument()
    })

    it('should filter by paid status', () => {
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const paidButton = screen.getAllByRole('button', { name: /^pagados$/i })[0]
      fireEvent.click(paidButton)

      expect(mockSetFilters).toHaveBeenCalledWith({ isPaid: true })
    })

    it('filters by lifecycle status (task #243)', () => {
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const inProgressButton = screen.getByRole('button', { name: 'En Progreso' })
      fireEvent.click(inProgressButton)

      // toStrictEqual (not toHaveBeenCalledWith/toEqual): the latter treats
      // an `undefined`-valued key as equivalent to an absent key, which would
      // let a broken mutual-exclusion clause (that omits `overdue` entirely)
      // pass this assertion trivially.
      expect(mockSetFilters).toHaveBeenCalledTimes(1)
      expect(mockSetFilters.mock.calls[0][0]).toStrictEqual({ status: 'IN_PROGRESS', overdue: undefined })
    })

    // Mutual exclusion is bidirectional: picking a status clears `overdue`,
    // and activating `overdue` clears `status`. Asserting only one direction
    // would let a break that merely clears everything pass trivially.
    it('clears the overdue filter when a lifecycle status filter is selected (mutually exclusive)', () => {
      mockLabworksState.filters = {
        isPaid: undefined,
        status: undefined,
        overdue: true,
        from: undefined,
        to: undefined,
      }
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const pendingButton = screen.getByRole('button', { name: 'Pendiente de envío' })
      fireEvent.click(pendingButton)

      expect(mockSetFilters).toHaveBeenCalledTimes(1)
      expect(mockSetFilters.mock.calls[0][0]).toStrictEqual({ status: 'PENDING', overdue: undefined })
    })

    it('should activate the overdue filter and clear the status filter when "Atrasados" is clicked', () => {
      mockLabworksState.filters = {
        isPaid: undefined,
        status: 'SENT',
        overdue: undefined,
        from: undefined,
        to: undefined,
      }
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const overdueButton = screen.getByRole('button', { name: 'Atrasado' })
      fireEvent.click(overdueButton)

      expect(mockSetFilters).toHaveBeenCalledTimes(1)
      expect(mockSetFilters.mock.calls[0][0]).toStrictEqual({ overdue: true, status: undefined })
    })

    it('should toggle the overdue filter off when "Atrasados" is clicked while already active', () => {
      mockLabworksState.filters = {
        isPaid: undefined,
        status: undefined,
        overdue: true,
        from: undefined,
        to: undefined,
      }
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const overdueButton = screen.getByRole('button', { name: 'Atrasado' })
      fireEvent.click(overdueButton)

      expect(mockSetFilters).toHaveBeenCalledTimes(1)
      expect(mockSetFilters.mock.calls[0][0]).toStrictEqual({ overdue: undefined, status: undefined })
    })

    it('should highlight the "Filtros" button and count as an active filter when only overdue is set', () => {
      mockLabworksState.filters = {
        isPaid: undefined,
        status: undefined,
        overdue: true,
        from: undefined,
        to: undefined,
      }
      mockLabworksState.labworks = []
      renderLabworksPage()

      const filterButton = screen.getByRole('button', { name: /filtros/i })
      expect(filterButton.className).toMatch(/bg-blue-50/)
      expect(screen.getByText(/no se encontraron trabajos con los filtros aplicados/i)).toBeInTheDocument()
    })

    it('should highlight the "Filtros" button and count as an active filter when only a lifecycle status is set (task #243)', () => {
      mockLabworksState.filters = {
        isPaid: undefined,
        status: 'SENT',
        overdue: undefined,
        from: undefined,
        to: undefined,
      }
      mockLabworksState.labworks = []
      renderLabworksPage()

      const filterButton = screen.getByRole('button', { name: /filtros/i })
      expect(filterButton.className).toMatch(/bg-blue-50/)
      expect(screen.getByText(/no se encontraron trabajos con los filtros aplicados/i)).toBeInTheDocument()
    })

    it('should clear all filters', () => {
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const allButton = screen.getAllByRole('button', { name: /^todos$/i }).find((b) => !b.hasAttribute('aria-pressed'))!
      fireEvent.click(allButton)

      expect(mockSetFilters).toHaveBeenCalledWith({ isPaid: undefined })
    })

    it('should render date range inputs with labeled fields', () => {
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      expect(screen.getByText('Rango de Fechas')).toBeInTheDocument()
      expect(screen.getByLabelText('Desde')).toBeInTheDocument()
      expect(screen.getByLabelText('Hasta')).toBeInTheDocument()
    })

    it('should filter by "from" date', () => {
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const fromInput = screen.getByLabelText('Desde')
      fireEvent.change(fromInput, { target: { value: '2024-01-01' } })

      expect(mockSetFilters).toHaveBeenCalledWith({ from: '2024-01-01' })
    })

    it('should filter by "to" date', () => {
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const toInput = screen.getByLabelText('Hasta')
      fireEvent.change(toInput, { target: { value: '2024-01-31' } })

      expect(mockSetFilters).toHaveBeenCalledWith({ to: '2024-01-31' })
    })

    it('should clear the "from" date filter when the input is emptied', () => {
      mockLabworksState.filters = { isPaid: undefined, status: undefined, overdue: undefined, from: '2024-01-01', to: undefined }
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const fromInput = screen.getByLabelText('Desde')
      expect(fromInput).toHaveValue('2024-01-01')
      fireEvent.change(fromInput, { target: { value: '' } })

      expect(mockSetFilters).toHaveBeenCalledWith({ from: undefined })
    })

    it('should clear the "to" date filter when the input is emptied', () => {
      mockLabworksState.filters = { isPaid: undefined, status: undefined, overdue: undefined, from: undefined, to: '2024-01-31' }
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const toInput = screen.getByLabelText('Hasta')
      expect(toInput).toHaveValue('2024-01-31')
      fireEvent.change(toInput, { target: { value: '' } })

      expect(mockSetFilters).toHaveBeenCalledWith({ to: undefined })
    })

    it('should combine date range filter with existing isPaid/status filters without clobbering them', () => {
      mockLabworksState.filters = { isPaid: true, status: 'PENDING', overdue: undefined, from: undefined, to: undefined }
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))

      const fromInput = screen.getByLabelText('Desde')
      fireEvent.change(fromInput, { target: { value: '2024-01-01' } })

      // setFilters is called with only the changed key; the store itself
      // is responsible for merging it with the pre-existing isPaid/status
      // state (mirrored by mockSetFilters below since we mock the store).
      expect(mockSetFilters).toHaveBeenCalledWith({ from: '2024-01-01' })
      expect(mockSetFilters).not.toHaveBeenCalledWith(
        expect.objectContaining({ isPaid: expect.anything() })
      )
      expect(mockSetFilters).not.toHaveBeenCalledWith(
        expect.objectContaining({ status: expect.anything() })
      )
    })

    it('should highlight the "Filtros" button and show filtered empty-state copy when only a date range is active', () => {
      mockLabworksState.filters = { isPaid: undefined, status: undefined, overdue: undefined, from: '2024-01-01', to: undefined }
      mockLabworksState.labworks = []
      renderLabworksPage()

      const filterButton = screen.getByRole('button', { name: /filtros/i })
      expect(filterButton.className).toMatch(/bg-blue-50/)
      expect(screen.getByText(/no se encontraron trabajos con los filtros aplicados/i)).toBeInTheDocument()
    })
  })

  describe('loading state', () => {
    it('should show loading spinner', () => {
      mockLabworksState.loading = true
      mockLabworksState.labworks = []
      renderLabworksPage()

      const spinner = document.querySelector('.animate-spin')
      expect(spinner).toBeInTheDocument()
    })
  })

  describe('empty state', () => {
    it('should show empty state', () => {
      mockLabworksState.labworks = []
      renderLabworksPage()

      expect(screen.getByText(/no hay trabajos de laboratorio/i)).toBeInTheDocument()
      expect(screen.getByText(/comienza creando tu primer trabajo de laboratorio/i)).toBeInTheDocument()
    })
  })

  describe('labwork list', () => {
    it('should render list of labworks', () => {
      mockLabworksState.labworks = [mockLabwork1, mockLabwork2]
      renderLabworksPage()

      expect(screen.getByTestId('labwork-card-1')).toBeInTheDocument()
      expect(screen.getByTestId('labwork-card-2')).toBeInTheDocument()
    })
  })

  describe('export', () => {
    it('renders the export button when the user has Permission.DATA_EXPORT', () => {
      renderLabworksPage()

      expect(screen.getByRole('button', { name: 'Exportar CSV' })).toBeInTheDocument()
    })

    it('does not render the export button when the user lacks Permission.DATA_EXPORT', () => {
      mockPermissionsState.deniedPermissions = [Permission.DATA_EXPORT]
      renderLabworksPage()

      expect(screen.queryByRole('button', { name: 'Exportar CSV' })).not.toBeInTheDocument()
      // Sanity check: other permission-gated content (e.g. "Nuevo Trabajo",
      // gated on Permission.LABWORKS_CREATE) is unaffected by this denial.
      expect(screen.getByRole('button', { name: /nuevo trabajo/i })).toBeInTheDocument()
    })

    it('calls exportLabworks with the current filters and search query when clicked', async () => {
      vi.useRealTimers()
      const filters = { isPaid: true, status: undefined, overdue: undefined, from: '2024-01-01', to: undefined, search: 'Premium' }
      mockLabworksState.filters = filters
      mockExportLabworks.mockResolvedValue(undefined)
      renderLabworksPage()

      const exportButton = screen.getByRole('button', { name: 'Exportar CSV' })
      await act(async () => {
        fireEvent.click(exportButton)
        await new Promise((resolve) => setTimeout(resolve, 10))
      })

      expect(mockExportLabworks).toHaveBeenCalledWith(filters)

      vi.useFakeTimers()
    })

    it('omits search from the exportLabworks call when the search box is empty', async () => {
      vi.useRealTimers()
      mockExportLabworks.mockResolvedValue(undefined)
      renderLabworksPage()

      const exportButton = screen.getByRole('button', { name: 'Exportar CSV' })
      await act(async () => {
        fireEvent.click(exportButton)
        await new Promise((resolve) => setTimeout(resolve, 10))
      })

      expect(mockExportLabworks).toHaveBeenCalledWith(
        expect.not.objectContaining({ search: expect.anything() })
      )

      vi.useFakeTimers()
    })

    it('does not throw or crash the page when exportLabworks rejects', async () => {
      vi.useRealTimers()
      mockExportLabworks.mockRejectedValue(new Error('Network error'))
      renderLabworksPage()

      const exportButton = screen.getByRole('button', { name: 'Exportar CSV' })
      await act(async () => {
        fireEvent.click(exportButton)
        await new Promise((resolve) => setTimeout(resolve, 10))
      })

      expect(mockExportLabworks).toHaveBeenCalled()
      expect(exportButton).toBeInTheDocument()

      vi.useFakeTimers()
    })
  })

  describe('create labwork', () => {
    it('should open create modal', () => {
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /nuevo trabajo/i }))

      expect(screen.getByTestId('labwork-form-modal')).toBeInTheDocument()
    })

    it('should call createLabwork', async () => {
      vi.useRealTimers()
      mockCreateLabwork.mockResolvedValue(undefined)
      renderLabworksPage()

      fireEvent.click(screen.getByRole('button', { name: /nuevo trabajo/i }))

      const saveButton = screen.getByRole('button', { name: /guardar/i })
      await act(async () => {
        fireEvent.click(saveButton)
        await new Promise(resolve => setTimeout(resolve, 50))
      })

      expect(mockCreateLabwork).toHaveBeenCalled()

      vi.useFakeTimers()
    })
  })

  describe('edit labwork', () => {
    it('should open edit modal', () => {
      mockLabworksState.labworks = [mockLabwork1]
      renderLabworksPage()

      const editButton = screen.getAllByRole('button', { name: /editar/i })[0]
      fireEvent.click(editButton)

      expect(screen.getByTestId('labwork-form-modal')).toBeInTheDocument()
    })

    it('should call updateLabwork', async () => {
      vi.useRealTimers()
      mockLabworksState.labworks = [mockLabwork1]
      mockUpdateLabwork.mockResolvedValue(undefined)
      renderLabworksPage()

      fireEvent.click(screen.getAllByRole('button', { name: /editar/i })[0])

      const saveButton = screen.getByRole('button', { name: /guardar/i })
      await act(async () => {
        fireEvent.click(saveButton)
        await new Promise(resolve => setTimeout(resolve, 50))
      })

      expect(mockUpdateLabwork).toHaveBeenCalled()

      vi.useFakeTimers()
    })
  })

  describe('delete labwork', () => {
    it('should open confirm dialog', () => {
      mockLabworksState.labworks = [mockLabwork1]
      renderLabworksPage()

      const deleteButton = screen.getAllByRole('button', { name: /eliminar/i })[0]
      fireEvent.click(deleteButton)

      expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument()
    })

    it('should call deleteLabwork', async () => {
      vi.useRealTimers()
      mockLabworksState.labworks = [mockLabwork1]
      mockDeleteLabwork.mockResolvedValue(undefined)
      renderLabworksPage()

      fireEvent.click(screen.getAllByRole('button', { name: /eliminar/i })[0])

      const confirmButton = screen.getByRole('button', { name: /confirmar/i })
      await act(async () => {
        fireEvent.click(confirmButton)
        await new Promise(resolve => setTimeout(resolve, 50))
      })

      expect(mockDeleteLabwork).toHaveBeenCalledWith('1')

      vi.useFakeTimers()
    })
  })

  describe('restore labwork', () => {
    it('should call restoreLabwork', async () => {
      vi.useRealTimers()
      mockLabworksState.labworks = [mockInactiveLabwork]
      mockRestoreLabwork.mockResolvedValue(undefined)
      renderLabworksPage()

      const restoreButton = screen.getByRole('button', { name: /restaurar/i })
      await act(async () => {
        fireEvent.click(restoreButton)
        await new Promise(resolve => setTimeout(resolve, 50))
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /confirmar/i }))
      })

      expect(mockRestoreLabwork).toHaveBeenCalledWith('3')

      vi.useFakeTimers()
    })
  })

  describe('toggle paid', () => {
    it('should call updateLabwork with isPaid toggle', async () => {
      vi.useRealTimers()
      mockLabworksState.labworks = [mockLabwork1]
      mockUpdateLabwork.mockResolvedValue(undefined)
      renderLabworksPage()

      const toggleButton = screen.getByRole('button', { name: /toggle paid/i })
      await act(async () => {
        fireEvent.click(toggleButton)
        await new Promise(resolve => setTimeout(resolve, 50))
      })

      expect(mockUpdateLabwork).toHaveBeenCalledWith('1', { isPaid: true })

      vi.useFakeTimers()
    })
  })

  describe('status change (task #243)', () => {
    it('should call updateLabwork with the new lifecycle status', async () => {
      vi.useRealTimers()
      mockLabworksState.labworks = [mockLabwork1]
      mockUpdateLabwork.mockResolvedValue(undefined)
      renderLabworksPage()

      const changeStatusButton = screen.getByRole('button', { name: /change status/i })
      await act(async () => {
        fireEvent.click(changeStatusButton)
        await new Promise(resolve => setTimeout(resolve, 50))
      })

      expect(mockUpdateLabwork).toHaveBeenCalledWith('1', { status: 'SENT' })

      vi.useFakeTimers()
    })
  })

  describe('error handling', () => {
    it('should display error message', () => {
      mockLabworksState.error = 'Error loading labworks'
      renderLabworksPage()

      expect(screen.getByText(/error loading labworks/i)).toBeInTheDocument()
    })

    it('should clear error', () => {
      mockLabworksState.error = 'Error loading labworks'
      renderLabworksPage()

      const closeButton = screen.getByRole('button', { name: /cerrar/i })
      fireEvent.click(closeButton)

      expect(mockClearError).toHaveBeenCalled()
    })
  })
})
