import { create } from 'zustand'
import type {
  Labwork,
  LabworkStats,
  CreateLabworkData,
  UpdateLabworkData,
  LabworkListParams,
} from '../lib/labwork-api'
import {
  getLabworks,
  createLabwork as apiCreateLabwork,
  updateLabwork as apiUpdateLabwork,
  deleteLabwork as apiDeleteLabwork,
  restoreLabwork as apiRestoreLabwork,
  getLabworkStats,
  isLabworkOverdue,
} from '../lib/labwork-api'

export type LabworkView = 'outstanding' | 'received' | 'all' | 'deleted'

export const LABWORK_VIEW_FILTERS: Record<LabworkView, Pick<LabworkListParams, 'isDelivered' | 'deleted'>> = {
  outstanding: { isDelivered: false, deleted: undefined },
  received: { isDelivered: true, deleted: undefined },
  all: { isDelivered: undefined, deleted: undefined },
  deleted: { isDelivered: undefined, deleted: true },
}

export function getLabworkView(filters: LabworkListParams): LabworkView {
  if (filters.deleted) return 'deleted'
  if (filters.isDelivered === undefined) return 'all'
  return filters.isDelivered ? 'received' : 'outstanding'
}

function matchesFilters(labwork: Labwork, filters: LabworkListParams): boolean {
  if (labwork.isActive === Boolean(filters.deleted)) return false
  if (filters.isDelivered !== undefined && labwork.isDelivered !== filters.isDelivered) return false
  if (filters.status !== undefined && ![filters.status].flat().includes(labwork.status)) return false
  return !filters.overdue || isLabworkOverdue(labwork)
}

/** Replace a saved row, or drop it when it no longer belongs to the current view. */
function placeRow(state: { labworks: Labwork[]; total: number; filters: LabworkListParams }, saved: Labwork) {
  if (matchesFilters(saved, state.filters)) {
    return { labworks: state.labworks.map((l) => (l.id === saved.id ? saved : l)) }
  }
  const labworks = state.labworks.filter((l) => l.id !== saved.id)
  return { labworks, total: state.total - (state.labworks.length - labworks.length) }
}

// Only the response to the latest list request is applied.
let latestRequest = 0

interface LabworksState {
  // Data
  labworks: Labwork[]
  stats: LabworkStats | null
  total: number

  // UI State
  loading: boolean
  error: string | null

  // Filters
  filters: LabworkListParams

  // Actions
  fetchLabworks: (params?: LabworkListParams) => Promise<void>
  loadMore: () => Promise<void>
  fetchStats: (params?: { from?: string; to?: string }) => Promise<void>
  createLabwork: (data: CreateLabworkData) => Promise<Labwork>
  updateLabwork: (id: string, data: UpdateLabworkData) => Promise<Labwork>
  deleteLabwork: (id: string) => Promise<void>
  restoreLabwork: (id: string) => Promise<void>
  setFilters: (filters: Partial<LabworkListParams>) => void
  resetFilters: () => void
  clearError: () => void
}

export const useLabworksStore = create<LabworksState>((set, get) => ({
  // Initial state
  labworks: [],
  stats: null,
  total: 0,
  loading: false,
  error: null,
  filters: { ...LABWORK_VIEW_FILTERS.outstanding },

  fetchLabworks: async (params?: LabworkListParams) => {
    const request = ++latestRequest
    set({ loading: true, error: null })
    try {
      const mergedParams = { ...get().filters, ...params }
      const response = await getLabworks(mergedParams)
      if (request !== latestRequest) return
      set({
        labworks: response.data,
        total: response.pagination.total,
        loading: false,
      })
    } catch (error) {
      if (request !== latestRequest) return
      set({
        error: error instanceof Error ? error.message : 'Error al cargar trabajos de laboratorio',
        loading: false,
      })
    }
  },

  loadMore: async () => {
    const { loading, labworks, filters } = get()
    if (loading) return
    const request = ++latestRequest
    set({ loading: true, error: null })
    try {
      const response = await getLabworks({ ...filters, offset: labworks.length })
      if (request !== latestRequest) return
      set((state) => {
        const known = new Set(state.labworks.map((l) => l.id))
        return {
          labworks: [...state.labworks, ...response.data.filter((l) => !known.has(l.id))],
          total: response.pagination.total,
          loading: false,
        }
      })
    } catch (error) {
      if (request !== latestRequest) return
      set({
        error: error instanceof Error ? error.message : 'Error al cargar trabajos de laboratorio',
        loading: false,
      })
    }
  },

  fetchStats: async (params?: { from?: string; to?: string }) => {
    try {
      const response = await getLabworkStats(params)
      set({ stats: response.data })
    } catch (error) {
      console.error('Error fetching labwork stats:', error)
    }
  },

  createLabwork: async (data: CreateLabworkData) => {
    set({ loading: true, error: null })
    try {
      const response = await apiCreateLabwork(data)
      const newLabwork = response.data
      set((state) => ({
        ...(matchesFilters(newLabwork, state.filters) && {
          labworks: [newLabwork, ...state.labworks],
          total: state.total + 1,
        }),
        loading: false,
      }))
      // Refresh stats
      get().fetchStats()
      return newLabwork
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : 'Error al crear trabajo de laboratorio',
        loading: false,
      })
      throw error
    }
  },

  updateLabwork: async (id: string, data: UpdateLabworkData) => {
    set({ loading: true, error: null })
    try {
      const response = await apiUpdateLabwork(id, data)
      const updatedLabwork = response.data
      set((state) => ({ ...placeRow(state, updatedLabwork), loading: false }))
      // Refresh stats if payment or lifecycle status changed
      if (data.isPaid !== undefined || data.isDelivered !== undefined || data.status !== undefined) {
        get().fetchStats()
      }
      return updatedLabwork
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : 'Error al actualizar trabajo de laboratorio',
        loading: false,
      })
      throw error
    }
  },

  deleteLabwork: async (id: string) => {
    set({ loading: true, error: null })
    try {
      await apiDeleteLabwork(id)
      set((state) => ({
        labworks: state.labworks.filter((l) => l.id !== id),
        total: state.total - 1,
        loading: false,
      }))
      get().fetchStats()
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : 'Error al eliminar trabajo de laboratorio',
        loading: false,
      })
      throw error
    }
  },

  restoreLabwork: async (id: string) => {
    set({ loading: true, error: null })
    try {
      const response = await apiRestoreLabwork(id)
      set((state) => ({ ...placeRow(state, response.data), loading: false }))
      get().fetchStats()
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : 'Error al restaurar trabajo de laboratorio',
        loading: false,
      })
      throw error
    }
  },

  setFilters: (filters: Partial<LabworkListParams>) => {
    set((state) => {
      const next = { ...state.filters, ...filters }
      // Rows of one view must not linger under another while it loads.
      const viewChanged = getLabworkView(next) !== getLabworkView(state.filters)
      return { filters: next, ...(viewChanged && { labworks: [], total: 0 }) }
    })
  },

  resetFilters: () => set({ filters: { ...LABWORK_VIEW_FILTERS.outstanding }, labworks: [], total: 0 }),

  clearError: () => set({ error: null }),
}))
