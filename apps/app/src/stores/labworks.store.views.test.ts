/**
 * Task #813: views, rows leaving a view, request ordering and "load more".
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import { useLabworksStore, getLabworkView, LABWORK_VIEW_FILTERS } from './labworks.store'
import type { Labwork } from '../lib/labwork-api'
import {
  getLabworks,
  createLabwork as apiCreateLabwork,
  updateLabwork as apiUpdateLabwork,
  restoreLabwork as apiRestoreLabwork,
  getLabworkStats,
} from '../lib/labwork-api'

vi.mock('../lib/labwork-api', async (importOriginal) => ({
  isLabworkOverdue: (await importOriginal<typeof import('../lib/labwork-api')>()).isLabworkOverdue,
  getLabworks: vi.fn(),
  createLabwork: vi.fn(),
  updateLabwork: vi.fn(),
  deleteLabwork: vi.fn(),
  restoreLabwork: vi.fn(),
  getLabworkStats: vi.fn(),
}))

const base: Labwork = {
  id: 'base',
  tenantId: 't1',
  patientId: null,
  appointmentId: null,
  priceIncludedInAppointment: false,
  lab: 'Lab',
  phoneNumber: null,
  date: '2024-01-15',
  note: null,
  price: 300,
  isPaid: false,
  isDelivered: false,
  status: 'PENDING',
  doctorIds: [],
  doctors: [],
  isActive: true,
  createdAt: '2024-01-15T00:00:00Z',
  updatedAt: '2024-01-15T00:00:00Z',
}

const outstanding = { ...LABWORK_VIEW_FILTERS.outstanding }
const row = (id: string, over: Partial<Labwork> = {}): Labwork => ({ ...base, id, ...over })
const page = (rows: Labwork[], total = rows.length) => ({ data: rows, pagination: { total } })
const state = () => useLabworksStore.getState()
const ids = () => state().labworks.map((l) => l.id)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('labworks.store — views', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useLabworksStore.setState(useLabworksStore.getInitialState(), true)
    ;(getLabworkStats as Mock).mockResolvedValue({ data: null })
  })

  it('starts on the outstanding view', () => {
    expect(state().filters).toEqual({ isDelivered: false })
    expect(getLabworkView(state().filters)).toBe('outstanding')
  })

  it('resetFilters drops every filter and the rows of the previous visit', () => {
    useLabworksStore.setState({
      filters: { deleted: true, search: 'x', isPaid: true, from: '2026-01-01' },
      labworks: [row('a')],
      total: 1,
    })

    state().resetFilters()

    expect(state().filters).toStrictEqual(outstanding)
    expect(ids()).toEqual([])
    expect(state().total).toBe(0)
  })

  it('setFilters clears rows when the view changes and keeps them otherwise', () => {
    useLabworksStore.setState({ labworks: [row('a')], total: 1 })

    state().setFilters({ search: 'Lab' })
    expect(ids()).toEqual(['a'])

    state().setFilters(LABWORK_VIEW_FILTERS.received)
    expect(ids()).toEqual([])
    expect(state().total).toBe(0)
    expect(state().filters.search).toBe('Lab')
  })

  it('drops a row marked as received from the outstanding view and lowers total', async () => {
    useLabworksStore.setState({ labworks: [row('a'), row('b')], total: 7 })
    ;(apiUpdateLabwork as Mock).mockResolvedValue({ data: row('a', { status: 'RECEIVED', isDelivered: true }) })

    await state().updateLabwork('a', { status: 'RECEIVED' })

    expect(ids()).toEqual(['b'])
    expect(state().total).toBe(6)
  })

  it('keeps an edited row that still belongs to the view, without touching total', async () => {
    useLabworksStore.setState({ labworks: [row('a')], total: 7 })
    ;(apiUpdateLabwork as Mock).mockResolvedValue({ data: row('a', { price: 999 }) })

    await state().updateLabwork('a', { price: 999 })

    expect(state().labworks[0].price).toBe(999)
    expect(state().total).toBe(7)
  })

  it('drops a row that no longer matches the status filter', async () => {
    useLabworksStore.setState({ filters: { ...outstanding, status: 'PENDING' }, labworks: [row('a')], total: 1 })
    ;(apiUpdateLabwork as Mock).mockResolvedValue({ data: row('a', { status: 'SENT' }) })

    await state().updateLabwork('a', { status: 'SENT' })

    expect(ids()).toEqual([])
    expect(state().total).toBe(0)
  })

  it('drops a row that is no longer overdue from the overdue filter', async () => {
    useLabworksStore.setState({ filters: { ...outstanding, overdue: true }, labworks: [row('a'), row('b')], total: 2 })
    ;(apiUpdateLabwork as Mock).mockResolvedValue({ data: row('a', { date: '2999-01-01' }) })

    await state().updateLabwork('a', { date: '2999-01-01' })

    expect(ids()).toEqual(['b'])
    expect(state().total).toBe(1)
  })

  it('drops a restored row from the deleted view and lowers total', async () => {
    useLabworksStore.setState({
      filters: { ...LABWORK_VIEW_FILTERS.deleted },
      labworks: [row('a', { isActive: false }), row('b', { isActive: false })],
      total: 2,
    })
    ;(apiRestoreLabwork as Mock).mockResolvedValue({ data: row('a') })

    await state().restoreLabwork('a')

    expect(ids()).toEqual(['b'])
    expect(state().total).toBe(1)
  })

  it('does not add a created work that does not belong to the view', async () => {
    useLabworksStore.setState({ filters: { ...LABWORK_VIEW_FILTERS.received } })
    ;(apiCreateLabwork as Mock).mockResolvedValue({ data: row('new') })

    await state().createLabwork({ lab: 'L', date: '2026-01-01' })

    expect(ids()).toEqual([])
    expect(state().total).toBe(0)
  })

  it('ignores a slow response that arrives after a newer one', async () => {
    const slow = deferred<ReturnType<typeof page>>()
    ;(getLabworks as Mock).mockReturnValueOnce(slow.promise).mockResolvedValueOnce(page([row('new')]))

    const first = state().fetchLabworks()
    await state().fetchLabworks()
    slow.resolve(page([row('old')], 40))
    await first

    expect(ids()).toEqual(['new'])
    expect(state().total).toBe(1)
    expect(state().loading).toBe(false)
  })

  it('ignores the error of a superseded request', async () => {
    const slow = deferred<ReturnType<typeof page>>()
    ;(getLabworks as Mock).mockReturnValueOnce(slow.promise).mockResolvedValueOnce(page([row('new')]))

    const first = state().fetchLabworks()
    await state().fetchLabworks()
    slow.reject(new Error('stale failure'))
    await first

    expect(state().error).toBeNull()
    expect(ids()).toEqual(['new'])
  })

  it('loadMore asks from the loaded count and appends without duplicates', async () => {
    useLabworksStore.setState({ labworks: [row('a'), row('b')], total: 3 })
    ;(getLabworks as Mock).mockResolvedValue(page([row('b'), row('c')], 3))

    await state().loadMore()

    expect(getLabworks).toHaveBeenCalledWith({ ...outstanding, offset: 2 })
    expect(ids()).toEqual(['a', 'b', 'c'])
    expect(state().total).toBe(3)
  })

  it('loadMore does nothing while a request is in flight', async () => {
    useLabworksStore.setState({ loading: true })

    await state().loadMore()

    expect(getLabworks).not.toHaveBeenCalled()
  })

  it('loadMore keeps the loaded rows when it fails', async () => {
    useLabworksStore.setState({ labworks: [row('a')], total: 2 })
    ;(getLabworks as Mock).mockRejectedValue(new Error('offline'))

    await state().loadMore()

    expect(ids()).toEqual(['a'])
    expect(state().error).toBe('offline')
    expect(state().loading).toBe(false)
  })

  it('discards a loadMore answer that arrives after the view changed', async () => {
    const slow = deferred<ReturnType<typeof page>>()
    useLabworksStore.setState({ labworks: [row('a')], total: 2 })
    ;(getLabworks as Mock).mockReturnValueOnce(slow.promise).mockResolvedValueOnce(page([row('received')]))

    const more = state().loadMore()
    state().setFilters(LABWORK_VIEW_FILTERS.received)
    await state().fetchLabworks()
    slow.resolve(page([row('late')], 2))
    await more

    expect(ids()).toEqual(['received'])
  })
})
