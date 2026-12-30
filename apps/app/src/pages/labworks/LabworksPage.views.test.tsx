/**
 * Task #813: the page with its real store, API client, cards and dialogs over
 * an in-memory fake of the HTTP API.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { Permission } from '@dental/shared'
import i18n from 'i18next'
import '@/i18n'
import type { Labwork } from '@/lib/labwork-api'
import { useLabworksStore } from '@/stores/labworks.store'
import { apiClient } from '@/lib/api'
import { LabworksPage } from './LabworksPage'

vi.mock('@/lib/api', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

const denied: string[] = []
vi.mock('@/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: (permission: string) => !denied.includes(permission),
    canAny: () => true,
    canAll: () => true,
  }),
}))

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { tenant: { currency: 'USD' } } }),
}))

vi.mock('@/components/labworks/LabworkFormModal', () => ({
  LabworkFormModal: ({ isOpen, onSubmit }: { isOpen: boolean; onSubmit: (data: unknown) => void }) =>
    isOpen ? <button onClick={() => onSubmit({ lab: 'Created Lab', date: '2026-01-01' })}>save-form</button> : null,
}))

beforeAll(async () => {
  await i18n.changeLanguage('es')
  URL.createObjectURL = vi.fn(() => 'blob:mock')
  URL.revokeObjectURL = vi.fn()
})

// ---------------------------------------------------------------------------
// Fake server
// ---------------------------------------------------------------------------

let db: Labwork[] = []
let pageSize = 50

function work(id: string, lab: string, over: Partial<Labwork> = {}): Labwork {
  return {
    id,
    tenantId: 't1',
    patientId: 'p1',
    appointmentId: null,
    priceIncludedInAppointment: false,
    lab,
    phoneNumber: null,
    date: '2999-01-01',
    note: null,
    price: 300,
    isPaid: false,
    isDelivered: false,
    status: 'PENDING',
    doctorIds: [],
    doctors: [],
    isActive: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    patient: { id: 'p1', firstName: 'Paula', lastName: 'Prueba', email: null, phone: null },
    ...over,
  }
}

const received = { status: 'RECEIVED', isDelivered: true } as const

function serveList(query: URLSearchParams) {
  const search = query.get('search')?.toLowerCase()
  const rows = db.filter(
    (l) =>
      l.isActive !== (query.get('deleted') === 'true') &&
      (!query.has('isDelivered') || String(l.isDelivered) === query.get('isDelivered')) &&
      (!query.has('status') || l.status === query.get('status')) &&
      (!search || l.lab.toLowerCase().includes(search))
  )
  const offset = Number(query.get('offset') ?? 0)
  return { data: rows.slice(offset, offset + pageSize), pagination: { total: rows.length } }
}

function change(id: string, over: Partial<Labwork>) {
  db = db.map((l) => (l.id === id ? { ...l, ...over } : l))
  return { data: { data: db.find((l) => l.id === id)! } }
}

const requests = (path: string) =>
  vi
    .mocked(apiClient.get)
    .mock.calls.map(([url]) => new URL(url, 'http://api'))
    .filter((url) => url.pathname === path)
    .map((url) => Object.fromEntries(url.searchParams))

beforeEach(() => {
  vi.clearAllMocks()
  denied.length = 0
  pageSize = 50
  useLabworksStore.setState(useLabworksStore.getInitialState(), true)
  db = [
    work('a', 'Alpha Lab', {
      doctorIds: ['d1'],
      doctors: [{ id: 'd1', firstName: 'Dora', lastName: 'Ejemplo', isActive: true }],
    }),
    work('b', 'Bravo Lab', { status: 'SENT' }),
    work('c', 'Charlie Lab', received),
    work('d', 'Delta Lab', { isActive: false }),
  ]
  vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
    const { pathname, searchParams } = new URL(url, 'http://api')
    if (pathname === '/labworks') return { data: serveList(searchParams) }
    if (pathname === '/labworks/export') return { data: 'csv' }
    return { data: { data: { total: 3, pending: 2, delivered: 1, unpaid: 3, overdue: 0, totalValue: 900 } } }
  })
  vi.mocked(apiClient.put).mockImplementation(async (url: string, body?: unknown) => {
    const [, , id, action] = url.split('/')
    if (action === 'restore') return change(id, { isActive: true })
    const data = body as Partial<Labwork>
    return change(id, { ...data, ...(data.status && { isDelivered: data.status === 'RECEIVED' }) })
  })
  vi.mocked(apiClient.delete).mockImplementation(async (url: string) => change(url.split('/')[2], { isActive: false }))
  vi.mocked(apiClient.post).mockImplementation(async (_url: string, body?: unknown) => {
    const created = work('new', 'Created Lab', body as Partial<Labwork>)
    db = [created, ...db]
    return { data: { data: created } }
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ALL_LABS = ['Alpha Lab', 'Bravo Lab', 'Charlie Lab', 'Delta Lab', 'Created Lab']

const shown = () => ALL_LABS.filter((lab) => screen.queryByText(lab))

const expectShown = (...labs: string[]) => waitFor(() => expect(shown()).toEqual(labs))

const views = () => within(screen.getByRole('group', { name: 'Vista' }))

const viewButton = (name: string) => views().getByRole('button', { name })

const pressed = () =>
  views()
    .getAllByRole('button')
    .filter((b) => b.getAttribute('aria-pressed') === 'true')
    .map((b) => b.textContent)

const searchBox = () => screen.getByPlaceholderText(/buscar por laboratorio o paciente/i)

const type = (value: string) => fireEvent.change(searchBox(), { target: { value } })

function renderPage() {
  return render(
    <MemoryRouter>
      <LabworksPage />
    </MemoryRouter>
  )
}

/** The card that holds a lab name. */
function card(lab: string) {
  let node = screen.getByText(lab) as HTMLElement
  while (!within(node).queryByRole('combobox')) node = node.parentElement!
  return within(node)
}

const dialog = () => within(screen.getByRole('alertdialog'))

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

describe('LabworksPage — views', () => {
  it('opens on the works that are active and not received', async () => {
    renderPage()

    await expectShown('Alpha Lab', 'Bravo Lab')
    expect(pressed()).toEqual(['Sin recibir'])
    for (const query of requests('/labworks')) expect(query).toEqual({ isDelivered: 'false' })
  })

  it('returns to the default view, with no search, after leaving the page', async () => {
    const first = renderPage()
    await expectShown('Alpha Lab', 'Bravo Lab')
    fireEvent.click(viewButton('Eliminados'))
    type('Delta')
    await waitFor(() => expect(requests('/labworks').at(-1)).toEqual({ deleted: 'true', search: 'Delta' }))
    first.unmount()
    vi.mocked(apiClient.get).mockClear()

    renderPage()

    await expectShown('Alpha Lab', 'Bravo Lab')
    expect(pressed()).toEqual(['Sin recibir'])
    expect(searchBox()).toHaveValue('')
    for (const query of requests('/labworks')) expect(query).toEqual({ isDelivered: 'false' })
  })

  it('shows received, all and deleted works in their own views', async () => {
    renderPage()
    await expectShown('Alpha Lab', 'Bravo Lab')

    fireEvent.click(viewButton('Recibidos'))
    await expectShown('Charlie Lab')

    fireEvent.click(viewButton('Todos'))
    await expectShown('Alpha Lab', 'Bravo Lab', 'Charlie Lab')

    fireEvent.click(viewButton('Eliminados'))
    await expectShown('Delta Lab')
  })

  it('moves a work marked as received to Recibidos, with its lab and doctor', async () => {
    renderPage()
    await expectShown('Alpha Lab', 'Bravo Lab')

    fireEvent.change(card('Alpha Lab').getByRole('combobox'), { target: { value: 'RECEIVED' } })

    await expectShown('Bravo Lab')
    expect(screen.getByText('Trabajo recibido. Ahora está en Recibidos')).toBeInTheDocument()

    fireEvent.click(viewButton('Recibidos'))
    await expectShown('Alpha Lab', 'Charlie Lab')
    expect(card('Alpha Lab').getByText(/Dora Ejemplo/)).toBeInTheDocument()
  })

  it('hides the Deleted view from a user without LABWORKS_UPDATE', async () => {
    denied.push(Permission.LABWORKS_UPDATE)
    renderPage()
    await expectShown('Alpha Lab', 'Bravo Lab')

    expect(
      views()
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['Sin recibir', 'Recibidos', 'Todos'])
  })

  it('moves to All while searching, finds received works, and moves back', async () => {
    renderPage()
    await expectShown('Alpha Lab', 'Bravo Lab')

    type('Charlie')
    await expectShown('Charlie Lab')
    expect(pressed()).toEqual(['Todos'])

    // Typing more stays in All and still remembers to go back.
    type('Charlie L')
    await waitFor(() => expect(requests('/labworks').at(-1)).toEqual({ search: 'Charlie L' }))

    type('')
    await expectShown('Alpha Lab', 'Bravo Lab')
    expect(pressed()).toEqual(['Sin recibir'])
  })

  it.each(['Todos', 'Recibidos'])('does not move back once the user picked %s during a search', async (view) => {
    renderPage()
    await expectShown('Alpha Lab', 'Bravo Lab')
    type('Charlie')
    await expectShown('Charlie Lab')

    fireEvent.click(viewButton(view))
    type('')

    await waitFor(() => expect(requests('/labworks').at(-1)).not.toHaveProperty('search'))
    expect(pressed()).toEqual([view])
  })

  it('stays in Deleted while searching there', async () => {
    renderPage()
    fireEvent.click(viewButton('Eliminados'))
    await expectShown('Delta Lab')

    type('Delta')

    await waitFor(() => expect(requests('/labworks').at(-1)).toEqual({ deleted: 'true', search: 'Delta' }))
    expect(pressed()).toEqual(['Eliminados'])
  })

  it('keeps the search text applied across view and filter changes', async () => {
    renderPage()
    type('Lab')
    await expectShown('Alpha Lab', 'Bravo Lab', 'Charlie Lab')

    fireEvent.click(viewButton('Recibidos'))
    await expectShown('Charlie Lab')
    expect(requests('/labworks').at(-1)).toEqual({ isDelivered: 'true', search: 'Lab' })

    fireEvent.click(screen.getByRole('button', { name: /filtros/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Pagados' }))
    await waitFor(() =>
      expect(requests('/labworks').at(-1)).toEqual({ isDelivered: 'true', search: 'Lab', isPaid: 'true' })
    )
  })

  it('drops the status filter on a view change and offers it only where it applies', async () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /filtros/i }))
    fireEvent.click(screen.getByRole('button', { name: 'En Progreso' }))
    await waitFor(() => expect(requests('/labworks').at(-1)).toEqual({ isDelivered: 'false', status: 'IN_PROGRESS' }))

    fireEvent.click(viewButton('Recibidos'))

    await expectShown('Charlie Lab')
    expect(requests('/labworks').at(-1)).toEqual({ isDelivered: 'true' })
    expect(screen.queryByRole('button', { name: 'En Progreso' })).not.toBeInTheDocument()
  })

  it.each([
    ['Sin recibir', 'No hay trabajos sin recibir'],
    ['Recibidos', 'No hay trabajos recibidos'],
    ['Eliminados', 'No hay trabajos eliminados'],
  ])('names the empty %s view', async (view, message) => {
    db = []
    renderPage()

    fireEvent.click(viewButton(view))

    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Crear Trabajo' })).not.toBeInTheDocument()
  })

  it.each(['Recibidos', 'Eliminados'])('goes to Sin recibir after creating a work from %s', async (view) => {
    renderPage()
    fireEvent.click(viewButton(view))

    fireEvent.click(screen.getByRole('button', { name: /nuevo trabajo/i }))
    fireEvent.click(screen.getByRole('button', { name: 'save-form' }))

    await expectShown('Alpha Lab', 'Bravo Lab', 'Created Lab')
    expect(pressed()).toEqual(['Sin recibir'])
  })

  it('loads the rest of a view with "Ver más"', async () => {
    pageSize = 1
    renderPage()
    await expectShown('Alpha Lab')
    expect(screen.getByText('Mostrando 1 de 2 trabajos')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Ver más' }))

    await expectShown('Alpha Lab', 'Bravo Lab')
    expect(requests('/labworks').at(-1)).toEqual({ isDelivered: 'false', offset: '1' })
    expect(screen.queryByRole('button', { name: 'Ver más' })).not.toBeInTheDocument()
  })

  it('does not call a view empty while it still has rows to load', async () => {
    pageSize = 1
    renderPage()
    await expectShown('Alpha Lab')

    fireEvent.change(card('Alpha Lab').getByRole('combobox'), { target: { value: 'RECEIVED' } })

    await expectShown()
    expect(screen.getByText('Mostrando 0 de 1 trabajos')).toBeInTheDocument()
    expect(screen.queryByText('No hay trabajos sin recibir')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Ver más' }))

    await expectShown('Bravo Lab')
  })

  it.each(['Sin recibir', 'Recibidos', 'Todos', 'Eliminados'])(
    'exports with the same parameters as the %s list, search included',
    async (view) => {
      renderPage()
      type('Lab')
      await waitFor(() => expect(requests('/labworks').at(-1)).toHaveProperty('search', 'Lab'))
      fireEvent.click(viewButton(view))
      fireEvent.click(screen.getByRole('button', { name: /filtros/i }))
      fireEvent.click(screen.getByRole('button', { name: 'Pendientes' }))
      await waitFor(() => expect(requests('/labworks').at(-1)).toHaveProperty('isPaid', 'false'))
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

      fireEvent.click(screen.getByRole('button', { name: 'Exportar CSV' }))

      await waitFor(() => expect(requests('/labworks/export')).toHaveLength(1))
      expect(requests('/labworks/export')[0]).toEqual(requests('/labworks').at(-1))
    }
  )
})

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

const HINT = 'Si el trabajo ya está terminado, márcalo como Recibido en lugar de eliminarlo.'
const REMOVE_CHARGE = 'Se quitará el cargo de USD 300.00 de la cuenta de Paula Prueba.'
const ADD_CHARGE = 'Se volverá a sumar el cargo de USD 300.00 a la cuenta de Paula Prueba.'

const NO_CHARGE: [string, Partial<Labwork>][] = [
  ['has no price', { price: 0 }],
  ['is included in an appointment', { priceIncludedInAppointment: true }],
  ['has no patient', { patientId: null, patient: undefined }],
]

async function openDelete(over: Partial<Labwork>) {
  db = [work('a', 'Alpha Lab', over)]
  renderPage()
  fireEvent.click(viewButton('Todos'))
  await expectShown('Alpha Lab')
  fireEvent.click(card('Alpha Lab').getByRole('button', { name: 'Eliminar' }))
}

async function openDeleted(over: Partial<Labwork>) {
  db = [work('d', 'Delta Lab', { isActive: false, ...over })]
  renderPage()
  fireEvent.click(viewButton('Eliminados'))
  await expectShown('Delta Lab')
  fireEvent.click(card('Delta Lab').getByRole('button', { name: 'Restaurar' }))
}

describe('LabworksPage — deleting', () => {
  it('shows the charge and the Recibido hint for an outstanding work that charges', async () => {
    await openDelete({ price: '300' as unknown as number })

    expect(dialog().getByText(REMOVE_CHARGE)).toBeInTheDocument()
    expect(dialog().getByText(HINT)).toBeInTheDocument()
  })

  it('omits the Recibido hint for a received work', async () => {
    await openDelete(received)

    expect(dialog().getByText(REMOVE_CHARGE)).toBeInTheDocument()
    expect(dialog().queryByText(HINT)).not.toBeInTheDocument()
  })

  it.each(NO_CHARGE)('shows no charge text when the work %s', async (_case, over) => {
    await openDelete(over)

    expect(dialog().queryByText(/el cargo de/)).not.toBeInTheDocument()
    expect(dialog().getByText(HINT)).toBeInTheDocument()
  })
})

describe('LabworksPage — restoring', () => {
  it('asks first, showing amount and patient, and restores on confirm', async () => {
    await openDeleted({})

    expect(dialog().getByText(ADD_CHARGE)).toBeInTheDocument()
    expect(apiClient.put).not.toHaveBeenCalled()

    fireEvent.click(dialog().getByRole('button', { name: 'Restaurar' }))

    await expectShown()
    expect(apiClient.put).toHaveBeenCalledWith('/labworks/d/restore')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()

    fireEvent.click(viewButton('Sin recibir'))
    await expectShown('Delta Lab')
  })

  it('sends nothing when the restore is cancelled', async () => {
    await openDeleted({})

    fireEvent.click(dialog().getByRole('button', { name: 'Cancelar' }))

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(apiClient.put).not.toHaveBeenCalled()
    expect(shown()).toEqual(['Delta Lab'])
  })

  it.each(NO_CHARGE)('restores at once, with no charge text, when the work %s', async (_case, over) => {
    await openDeleted(over)

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.queryByText(/el cargo de/)).not.toBeInTheDocument()
    await expectShown()
    expect(apiClient.put).toHaveBeenCalledWith('/labworks/d/restore')
  })
})
