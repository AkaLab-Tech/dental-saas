import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react'
import i18n from 'i18next'
import { AxiosError, AxiosHeaders } from 'axios'
import { UserRole } from '@dental/shared'
import '@/i18n'
import { useAuthStore, type User } from '@/stores/auth.store'
import { useLockStore } from '@/stores/lock.store'
import type { UserProfile } from '@/lib/users-api'
import { UsersPage } from './UsersPage'

// Task #440: this page drives role changes, deletion, profile creation and PIN
// status, and had no test of any kind. It is covered here BEFORE #434 narrows
// what the backend lets a role do, so that work lands against a page that can
// fail.
//
// Deliberately real: the i18n instance (assertions read the Spanish the user
// sees), the auth and lock stores, usePermissions, the RBAC table in
// @dental/shared, and ConfirmDialog. The permission cases below therefore test
// the page against the actual role table, not against a stub that agrees with
// it. Only the HTTP layer is mocked.
//
// Task #778: the action menu follows the API's role hierarchy. A non-OWNER
// actor (the active PIN profile, else the login) gets it only on rows of a
// strictly lower role, so never on ADMIN or OWNER rows, their own included. An
// OWNER keeps it on every other row, OWNER rows included.

const api = vi.hoisted(() => ({
  listUsers: vi.fn(),
  getUserStats: vi.fn(),
  createUser: vi.fn(),
  updateUser: vi.fn(),
  updateUserRole: vi.fn(),
  deleteUser: vi.fn(),
  setUserPin: vi.fn(),
}))
vi.mock('@/lib/users-api', () => api)

const fetchProfiles = vi.fn()

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

function makeUser(overrides: Partial<UserProfile>): UserProfile {
  return {
    id: 'u-x',
    tenantId: 't-1',
    email: 'x@clinic.test',
    firstName: 'X',
    lastName: 'Y',
    role: 'STAFF',
    avatar: null,
    phone: null,
    hasPinSet: false,
    emailVerified: true,
    lastLoginAt: null,
    isActive: true,
    createdAt: '2026-09-01T00:00:00Z',
    updatedAt: '2026-09-01T00:00:00Z',
    ...overrides,
  }
}

const me = makeUser({ id: 'u-me', firstName: 'Ada', lastName: 'Admin', role: 'ADMIN', email: 'ada@clinic.test' })
const staff = makeUser({ id: 'u-staff', firstName: 'Sara', lastName: 'Staff', role: 'STAFF', email: 'sara@clinic.test', hasPinSet: true })
const profile = makeUser({ id: 'u-prof', firstName: 'Pedro', lastName: 'Perfil', role: 'DOCTOR', email: 'u-prof@noreply.internal' })

const stats = { counts: { ADMIN: 1, DOCTOR: 1 }, limits: { maxAdmins: 2, maxDoctors: 5 } }

function signInAs(role: User['role'], id = me.id) {
  useAuthStore.setState({
    user: { id, email: 'session@clinic.test', firstName: 'S', lastName: 'S', role, tenantId: 't-1' },
  })
}

function rowFor(name: RegExp) {
  return screen.getByRole('row', { name })
}

/** Open the action menu of a row. The trigger is an icon-only button. */
function openMenu(name: RegExp) {
  fireEvent.click(within(rowFor(name)).getByRole('button'))
}

beforeEach(() => {
  vi.clearAllMocks()
  useLockStore.setState({ activeUser: null, fetchProfiles })
  signInAs(UserRole.ADMIN)
  api.listUsers.mockResolvedValue([me, staff, profile])
  api.getUserStats.mockResolvedValue(stats)
})

describe('UsersPage — list', () => {
  it('renders each user with role, PIN state, status, and a badge instead of a placeholder email', async () => {
    render(<UsersPage />)

    const saraRow = await screen.findByRole('row', { name: /Sara Staff/ })
    expect(within(saraRow).getByText('sara@clinic.test')).toBeInTheDocument()
    expect(within(saraRow).getByText('Staff')).toBeInTheDocument()
    expect(within(saraRow).getByText('Configurado')).toBeInTheDocument()
    expect(within(saraRow).getByText('Activo')).toBeInTheDocument()

    const profileRow = rowFor(/Pedro Perfil/)
    // A profile-only user's generated address is an implementation detail and
    // must not be shown as if it were a real inbox.
    expect(within(profileRow).getByText('Solo perfil')).toBeInTheDocument()
    expect(within(profileRow).queryByText('u-prof@noreply.internal')).not.toBeInTheDocument()
    expect(within(profileRow).getByText('Sin PIN')).toBeInTheDocument()
  })

  it('shows plan limits from the stats endpoint', async () => {
    render(<UsersPage />)
    expect(await screen.findByText(/Admins?:\s*1\/2/i)).toBeInTheDocument()
    expect(screen.getByText(/:\s*1\/5/)).toBeInTheDocument()
  })

  it('shows an error when the list cannot be loaded', async () => {
    api.listUsers.mockRejectedValue(new Error('403'))
    render(<UsersPage />)
    expect(await screen.findByText('Error al cargar usuarios')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })
})

describe('UsersPage — permission gating against the real RBAC table', () => {
  it('ADMIN: may create, and gets an action menu on other users but not on their own row', async () => {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    expect(screen.getByRole('button', { name: 'Nuevo Usuario' })).toBeInTheDocument()
    expect(within(rowFor(/Sara Staff/)).queryByRole('button')).toBeInTheDocument()
    // Acting on yourself from this menu (demoting, deactivating, deleting) is
    // not offered at all.
    expect(within(rowFor(/Ada Admin/)).queryByRole('button')).not.toBeInTheDocument()
  })

  it.each([UserRole.CLINIC_ADMIN, UserRole.DOCTOR, UserRole.STAFF] as const)(
    '%s: no create button and no action menu on any row',
    async (role) => {
      signInAs(role, 'someone-else')
      render(<UsersPage />)
      await screen.findByRole('row', { name: /Sara Staff/ })

      expect(screen.queryByRole('button', { name: 'Nuevo Usuario' })).not.toBeInTheDocument()
      for (const name of [/Ada Admin/, /Sara Staff/, /Pedro Perfil/]) {
        expect(within(rowFor(name)).queryByRole('button')).not.toBeInTheDocument()
      }
    }
  )

  it('uses the PIN-profile role when a profile is active, not the account owner role', async () => {
    // The shared login is ADMIN, but a STAFF profile is unlocked at the kiosk.
    // The page must act on the person at the screen.
    useLockStore.setState({
      activeUser: { id: 'u-staff', firstName: 'Sara', lastName: 'Staff', role: 'STAFF', hasPinSet: true } as never,
    })
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    expect(screen.queryByRole('button', { name: 'Nuevo Usuario' })).not.toBeInTheDocument()
    expect(within(rowFor(/Pedro Perfil/)).queryByRole('button')).not.toBeInTheDocument()
  })
})

describe('UsersPage — action menu follows the role hierarchy (#778)', () => {
  const owner = makeUser({ id: 'u-owner', firstName: 'Olga', lastName: 'Owner', role: 'OWNER', email: 'olga@clinic.test' })
  const otherAdmin = makeUser({ id: 'u-admin2', firstName: 'Adan', lastName: 'Otro', role: 'ADMIN', email: 'adan@clinic.test' })
  const otherOwner = makeUser({ id: 'u-owner2', firstName: 'Omar', lastName: 'Owner', role: 'OWNER', email: 'omar@clinic.test' })
  const clinicAdmin = makeUser({ id: 'u-ca', firstName: 'Clara', lastName: 'Clinica', role: 'CLINIC_ADMIN', email: 'clara@clinic.test' })
  const doctor = makeUser({ id: 'u-doc', firstName: 'Diego', lastName: 'Doctor', role: 'DOCTOR', email: 'diego@clinic.test' })

  beforeEach(() => {
    api.listUsers.mockResolvedValue([me, owner, otherAdmin, otherOwner, clinicAdmin, doctor, staff])
  })

  async function expectAdminMenus() {
    await screen.findByRole('row', { name: /Sara Staff/ })
    for (const name of [/Ada Admin/, /Olga Owner/, /Adan Otro/, /Omar Owner/]) {
      expect(within(rowFor(name)).queryByRole('button')).not.toBeInTheDocument()
    }
    for (const name of [/Clara Clinica/, /Diego Doctor/, /Sara Staff/]) {
      expect(within(rowFor(name)).getByRole('button')).toBeInTheDocument()
    }
  }

  it('ADMIN signed in directly: no menu on ADMIN or OWNER rows, own row included; menu on lower roles', async () => {
    render(<UsersPage />)

    await expectAdminMenus()
  })

  it('ADMIN PIN profile on an OWNER login: no menu on ADMIN or OWNER rows, including its own person; menu on lower roles', async () => {
    signInAs(UserRole.OWNER, 'u-owner')
    useLockStore.setState({
      activeUser: { id: 'u-me', firstName: 'Ada', lastName: 'Admin', role: 'ADMIN', hasPinSet: true } as never,
    })
    render(<UsersPage />)

    await expectAdminMenus()
  })

  it('OWNER: role options on ADMIN rows and on another OWNER row, but no menu on their own row', async () => {
    signInAs(UserRole.OWNER, 'u-owner')
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    expect(within(rowFor(/Olga Owner/)).queryByRole('button')).not.toBeInTheDocument()

    openMenu(/Adan Otro/)
    expect(screen.getAllByRole('button', { name: /^Cambiar rol:/ }).length).toBeGreaterThan(0)

    openMenu(/Omar Owner/)
    expect(screen.getAllByRole('button', { name: /^Cambiar rol:/ }).length).toBeGreaterThan(0)
  })
})

describe('UsersPage — role change', () => {
  it('offers exactly the other assignable roles, never OWNER', async () => {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })
    openMenu(/Sara Staff/)

    const offered = screen
      .getAllByRole('button', { name: /^Cambiar rol:/ })
      .map((b) => b.textContent?.replace('Cambiar rol:', '').trim())
    expect(offered).toEqual(['Admin', 'Clinic Admin', 'Doctor'])
  })

  it('sends the chosen role for that user and shows the refreshed list', async () => {
    api.updateUserRole.mockResolvedValue(undefined)
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    api.listUsers.mockResolvedValue([me, { ...staff, role: 'DOCTOR' }, profile])
    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar rol: Doctor' }))

    await waitFor(() => expect(api.updateUserRole).toHaveBeenCalledWith('u-staff', 'DOCTOR'))
    expect(await screen.findByText('Rol actualizado')).toBeInTheDocument()
    await waitFor(() => expect(within(rowFor(/Sara Staff/)).getByText('Doctor')).toBeInTheDocument())
    // The kiosk profile list is refreshed too, so the lock screen shows the new role.
    expect(fetchProfiles).toHaveBeenCalled()
  })

  it('reports a rejected role change instead of claiming success', async () => {
    api.updateUserRole.mockRejectedValue(new Error('403'))
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar rol: Admin' }))

    expect(await screen.findByText('Error al actualizar usuario')).toBeInTheDocument()
    expect(screen.queryByText('Rol actualizado')).not.toBeInTheDocument()
  })
})

describe('UsersPage — delete', () => {
  it('asks for confirmation naming the user, and does not delete until confirmed', async () => {
    api.deleteUser.mockResolvedValue(undefined)
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(/Sara Staff/)).toBeInTheDocument()
    expect(api.deleteUser).not.toHaveBeenCalled()

    api.listUsers.mockResolvedValue([me, profile])
    fireEvent.click(within(dialog).getByRole('button', { name: 'Eliminar' }))

    await waitFor(() => expect(api.deleteUser).toHaveBeenCalledWith('u-staff'))
    expect(await screen.findByText('Usuario eliminado exitosamente')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('row', { name: /Sara Staff/ })).not.toBeInTheDocument())
  })

  it('cancelling the confirmation deletes nothing', async () => {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(api.deleteUser).not.toHaveBeenCalled()
    expect(rowFor(/Sara Staff/)).toBeInTheDocument()
  })

  it('reports a failed delete and keeps the user listed', async () => {
    api.deleteUser.mockRejectedValue(new Error('403'))
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Eliminar' }))

    expect(await screen.findByText('Error al eliminar usuario')).toBeInTheDocument()
    expect(rowFor(/Sara Staff/)).toBeInTheDocument()
  })
})

describe('UsersPage — activate / deactivate', () => {
  it('deactivates a user through the API and says so', async () => {
    api.updateUser.mockResolvedValue(undefined)
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: 'Desactivar' }))

    await waitFor(() => expect(api.updateUser).toHaveBeenCalledWith('u-staff', { isActive: false }))
    expect(await screen.findByText('Usuario desactivado')).toBeInTheDocument()
  })
})

// Task #780: the API refuses to lower or deactivate the tenant's only active
// OWNER with 409 LAST_OWNER. The page must say that, not the generic failure,
// and only for that code: a bare Error and any other API code keep the
// generic message.
describe('UsersPage — LAST_OWNER (#780)', () => {
  const LAST_OWNER_TEXT = 'Debe quedar al menos un usuario activo con el rol Owner.'
  const GENERIC_TEXT = 'Error al actualizar usuario'

  function apiError(status: number, code: string) {
    return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
      data: { success: false, error: { message: 'server text', code } },
      status,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
    } as never)
  }

  async function openStaffMenu() {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })
    openMenu(/Sara Staff/)
  }

  it('shows the specific message when a role change is refused with LAST_OWNER', async () => {
    api.updateUserRole.mockRejectedValue(apiError(409, 'LAST_OWNER'))
    await openStaffMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar rol: Admin' }))

    expect(await screen.findByText(LAST_OWNER_TEXT)).toBeInTheDocument()
    expect(screen.queryByText(GENERIC_TEXT)).not.toBeInTheDocument()
  })

  it('shows the specific message when a deactivation is refused with LAST_OWNER', async () => {
    api.updateUser.mockRejectedValue(apiError(409, 'LAST_OWNER'))
    await openStaffMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Desactivar' }))

    expect(await screen.findByText(LAST_OWNER_TEXT)).toBeInTheDocument()
    expect(screen.queryByText(GENERIC_TEXT)).not.toBeInTheDocument()
  })

  it('shows the generic message for a role change refused with another API code', async () => {
    api.updateUserRole.mockRejectedValue(apiError(403, 'FORBIDDEN'))
    await openStaffMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar rol: Admin' }))

    expect(await screen.findByText(GENERIC_TEXT)).toBeInTheDocument()
    expect(screen.queryByText(LAST_OWNER_TEXT)).not.toBeInTheDocument()
  })

  it('shows the generic message for a deactivation that fails without an API body', async () => {
    api.updateUser.mockRejectedValue(new Error('Network Error'))
    await openStaffMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Desactivar' }))

    expect(await screen.findByText(GENERIC_TEXT)).toBeInTheDocument()
    expect(screen.queryByText(LAST_OWNER_TEXT)).not.toBeInTheDocument()
  })
})

describe('UsersPage — create', () => {
  async function openCreate() {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })
    fireEvent.click(screen.getByRole('button', { name: 'Nuevo Usuario' }))
    return screen.getByLabelText('Rol').closest('form')!
  }

  function fields(form: HTMLFormElement) {
    return {
      firstName: within(form).getByLabelText('Nombre'),
      lastName: within(form).getByLabelText('Apellido'),
      email: within(form).queryByLabelText('Correo electrónico'),
      password: within(form).queryByLabelText('Contraseña'),
      role: within(form).getByLabelText('Rol'),
    }
  }

  it('offers exactly the four assignable roles in the role select, never OWNER', async () => {
    const form = await openCreate()
    const options = within(fields(form).role)
      .getAllByRole('option')
      .map((o) => (o as HTMLOptionElement).value)
    expect(options).toEqual(['ADMIN', 'CLINIC_ADMIN', 'DOCTOR', 'STAFF'])
  })

  it('by default creates a PROFILE: no email or password fields, and none sent', async () => {
    api.createUser.mockResolvedValue(undefined)
    const form = await openCreate()
    const f = fields(form)
    expect(f.email).toBeNull()
    expect(f.password).toBeNull()

    fireEvent.change(f.firstName, { target: { value: 'Nora' } })
    fireEvent.change(f.lastName, { target: { value: 'Nueva' } })
    fireEvent.change(f.role, { target: { value: 'DOCTOR' } })
    fireEvent.submit(form)

    await waitFor(() => expect(api.createUser).toHaveBeenCalledTimes(1))
    // toEqual, not objectContaining: an email or password key sneaking into a
    // profile payload is exactly the regression this must catch.
    expect(api.createUser).toHaveBeenCalledWith({
      profileOnly: true,
      firstName: 'Nora',
      lastName: 'Nueva',
      role: 'DOCTOR',
    })
    expect(await screen.findByText('Usuario creado exitosamente')).toBeInTheDocument()
    expect(fetchProfiles).toHaveBeenCalled()
  })

  it('in user mode requires email and password and does not call the API without them', async () => {
    const form = await openCreate()
    fireEvent.click(screen.getByRole('switch', { name: 'Usuario' }))
    const f = fields(form)
    fireEvent.change(f.firstName, { target: { value: 'Ulises' } })
    fireEvent.change(f.lastName, { target: { value: 'Usuario' } })
    // fireEvent.submit skips the browser's native `required`, so the page's own
    // check is what is under test.
    fireEvent.submit(form)

    expect(await screen.findByText('Todos los campos son obligatorios')).toBeInTheDocument()
    expect(api.createUser).not.toHaveBeenCalled()
  })

  it('in user mode sends email and password with the chosen role', async () => {
    api.createUser.mockResolvedValue(undefined)
    const form = await openCreate()
    fireEvent.click(screen.getByRole('switch', { name: 'Usuario' }))
    const f = fields(form)
    fireEvent.change(f.firstName, { target: { value: 'Ulises' } })
    fireEvent.change(f.lastName, { target: { value: 'Usuario' } })
    fireEvent.change(f.email!, { target: { value: 'ulises@clinic.test' } })
    fireEvent.change(f.password!, { target: { value: 'Password123!' } })
    fireEvent.change(f.role, { target: { value: 'CLINIC_ADMIN' } })
    fireEvent.submit(form)

    await waitFor(() =>
      expect(api.createUser).toHaveBeenCalledWith({
        firstName: 'Ulises',
        lastName: 'Usuario',
        email: 'ulises@clinic.test',
        password: 'Password123!',
        role: 'CLINIC_ADMIN',
      })
    )
  })

  it('shows the API error in the form and keeps it open with the input intact', async () => {
    api.createUser.mockRejectedValue(new Error('Límite de doctores alcanzado'))
    const form = await openCreate()
    const f = fields(form)
    fireEvent.change(f.firstName, { target: { value: 'Nora' } })
    fireEvent.change(f.lastName, { target: { value: 'Nueva' } })
    fireEvent.submit(form)

    expect(await screen.findByText('Límite de doctores alcanzado')).toBeInTheDocument()
    expect(fields(form).firstName).toHaveValue('Nora')
  })
})

// Task #783: an OWNER can give the OWNER role from the row menu (with a
// confirmation), reset a lower-ranked person's PIN, and the page names the plan
// limit when the API refuses a role change or a creation because of it.
describe('UsersPage — assign OWNER (#783)', () => {
  const owner = makeUser({ id: 'u-owner', firstName: 'Olga', lastName: 'Owner', role: 'OWNER', email: 'olga@clinic.test' })
  const otherOwner = makeUser({ id: 'u-owner2', firstName: 'Omar', lastName: 'Owner', role: 'OWNER', email: 'omar@clinic.test' })
  const otherAdmin = makeUser({ id: 'u-admin2', firstName: 'Adan', lastName: 'Otro', role: 'ADMIN', email: 'adan@clinic.test' })
  const doctor = makeUser({ id: 'u-doc', firstName: 'Diego', lastName: 'Doctor', role: 'DOCTOR', email: 'diego@clinic.test' })

  const OWNER_OPTION = 'Cambiar rol: Owner'

  beforeEach(() => {
    api.listUsers.mockResolvedValue([me, owner, otherOwner, otherAdmin, doctor, staff])
  })

  async function renderAsOwner() {
    signInAs(UserRole.OWNER, 'u-owner')
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })
  }

  it('OWNER sees the Owner option on non-OWNER rows and not on an OWNER row', async () => {
    await renderAsOwner()

    openMenu(/Sara Staff/)
    expect(screen.getByRole('button', { name: OWNER_OPTION })).toBeInTheDocument()
    fireEvent.click(within(rowFor(/Sara Staff/)).getAllByRole('button')[0])

    openMenu(/Adan Otro/)
    expect(screen.getByRole('button', { name: OWNER_OPTION })).toBeInTheDocument()
    fireEvent.click(within(rowFor(/Adan Otro/)).getAllByRole('button')[0])

    openMenu(/Omar Owner/)
    expect(screen.queryByRole('button', { name: OWNER_OPTION })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cambiar rol: Admin' })).toBeInTheDocument()
  })

  it('OWNER acting through a PIN profile on another login still sees it', async () => {
    signInAs(UserRole.ADMIN, 'u-me')
    useLockStore.setState({
      activeUser: { id: 'u-owner', firstName: 'Olga', lastName: 'Owner', role: 'OWNER', hasPinSet: true } as never,
    })
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    openMenu(/Sara Staff/)
    expect(screen.getByRole('button', { name: OWNER_OPTION })).toBeInTheDocument()
  })

  it('ADMIN never sees it, on any row', async () => {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    openMenu(/Sara Staff/)
    expect(screen.queryByRole('button', { name: OWNER_OPTION })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cambiar rol: Doctor' })).toBeInTheDocument()
  })

  it('ADMIN PIN profile on an OWNER login never sees it', async () => {
    signInAs(UserRole.OWNER, 'u-owner')
    useLockStore.setState({
      activeUser: { id: 'u-me', firstName: 'Ada', lastName: 'Admin', role: 'ADMIN', hasPinSet: true } as never,
    })
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    openMenu(/Sara Staff/)
    expect(screen.queryByRole('button', { name: OWNER_OPTION })).not.toBeInTheDocument()
  })

  it('choosing it opens a confirmation naming the person and sends nothing yet', async () => {
    await renderAsOwner()

    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: OWNER_OPTION }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('Dar el rol Owner')).toBeInTheDocument()
    expect(within(dialog).getByText(/Sara Staff tendrá acceso completo a la clínica/)).toBeInTheDocument()
    expect(api.updateUserRole).not.toHaveBeenCalled()
  })

  it('cancelling the confirmation sends nothing and closes it', async () => {
    await renderAsOwner()

    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: OWNER_OPTION }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancelar' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(api.updateUserRole).not.toHaveBeenCalled()
  })

  it('confirming sends OWNER for that person and refreshes the list and the lock profiles', async () => {
    api.updateUserRole.mockResolvedValue(undefined)
    await renderAsOwner()

    api.listUsers.mockResolvedValue([me, owner, otherOwner, otherAdmin, doctor, { ...staff, role: 'OWNER' }])
    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: OWNER_OPTION }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Dar rol Owner' }))

    await waitFor(() => expect(api.updateUserRole).toHaveBeenCalledTimes(1))
    expect(api.updateUserRole).toHaveBeenCalledWith('u-staff', 'OWNER')
    await waitFor(() => expect(within(rowFor(/Sara Staff/)).getByText('Owner')).toBeInTheDocument())
    expect(fetchProfiles).toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('a failed promotion closes the dialog and shows the error', async () => {
    api.updateUserRole.mockRejectedValue(new Error('500'))
    await renderAsOwner()

    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: OWNER_OPTION }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Dar rol Owner' }))

    expect(await screen.findByText('Error al actualizar usuario')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.queryByText('Rol actualizado')).not.toBeInTheDocument()
  })

  it('other role changes by an OWNER still apply on one click, without a dialog', async () => {
    api.updateUserRole.mockResolvedValue(undefined)
    await renderAsOwner()

    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar rol: Doctor' }))

    await waitFor(() => expect(api.updateUserRole).toHaveBeenCalledWith('u-staff', 'DOCTOR'))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('the create form still offers exactly the four roles for an OWNER', async () => {
    await renderAsOwner()
    fireEvent.click(screen.getByRole('button', { name: 'Nuevo Usuario' }))

    const options = within(screen.getByLabelText('Rol'))
      .getAllByRole('option')
      .map((o) => (o as HTMLOptionElement).value)
    expect(options).toEqual(['ADMIN', 'CLINIC_ADMIN', 'DOCTOR', 'STAFF'])
  })
})

describe('UsersPage — plan limit messages (#783)', () => {
  function limitError(limit: number) {
    return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
      data: { success: false, error: { message: 'server text', code: 'PLAN_LIMIT_EXCEEDED', currentCount: limit, limit } },
      status: 403,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
    } as never)
  }

  async function openStaffMenu() {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })
    openMenu(/Sara Staff/)
  }

  async function submitCreate(role: string) {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })
    fireEvent.click(screen.getByRole('button', { name: 'Nuevo Usuario' }))
    const form = screen.getByLabelText('Rol').closest('form')!
    fireEvent.change(within(form).getByLabelText('Nombre'), { target: { value: 'Nora' } })
    fireEvent.change(within(form).getByLabelText('Apellido'), { target: { value: 'Nueva' } })
    fireEvent.change(within(form).getByLabelText('Rol'), { target: { value: role } })
    fireEvent.submit(form)
    return form
  }

  it('shows the admin message with the limit when an admin-group role change is refused', async () => {
    api.updateUserRole.mockRejectedValue(limitError(2))
    await openStaffMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar rol: Admin' }))

    expect(
      await screen.findByText(
        'No quedan lugares en tu plan: el máximo es 2 entre Owner, Admin y Clinic Admin. Para liberar un lugar, cambia el rol de uno de ellos a Staff.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText('Error al actualizar usuario')).not.toBeInTheDocument()
  })

  it('shows the doctor message with the limit when a change to DOCTOR is refused', async () => {
    api.updateUserRole.mockRejectedValue(limitError(5))
    await openStaffMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar rol: Doctor' }))

    expect(
      await screen.findByText(
        'Tu plan actual permite hasta 5 doctores. Para agregar más doctores, actualiza tu plan a uno superior.'
      )
    ).toBeInTheDocument()
  })

  it('keeps the generic message for a role change that fails without a plan-limit code', async () => {
    api.updateUserRole.mockRejectedValue(new Error('boom'))
    await openStaffMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar rol: Admin' }))

    expect(await screen.findByText('Error al actualizar usuario')).toBeInTheDocument()
  })

  it('shows the admin limit message in the create form and keeps the input', async () => {
    api.createUser.mockRejectedValue(limitError(2))
    const form = await submitCreate('ADMIN')

    expect(await screen.findByText(/No quedan lugares en tu plan: el máximo es 2/)).toBeInTheDocument()
    expect(within(form).getByLabelText('Nombre')).toHaveValue('Nora')
  })

  it('shows the doctor limit message in the create form for a DOCTOR', async () => {
    api.createUser.mockRejectedValue(limitError(5))
    await submitCreate('DOCTOR')

    expect(await screen.findByText(/Tu plan actual permite hasta 5 doctores/)).toBeInTheDocument()
  })

  it('the Admins figure sums OWNER, ADMIN and CLINIC_ADMIN', async () => {
    api.getUserStats.mockResolvedValue({
      counts: { OWNER: 1, ADMIN: 1, CLINIC_ADMIN: 1, DOCTOR: 1 },
      limits: { maxAdmins: 4, maxDoctors: 5 },
    })
    render(<UsersPage />)
    expect(await screen.findByText(/Admins?:\s*3\/4/i)).toBeInTheDocument()
  })
})

describe('UsersPage — PIN reset (#783)', () => {
  const owner = makeUser({ id: 'u-owner', firstName: 'Olga', lastName: 'Owner', role: 'OWNER', email: 'olga@clinic.test', hasPinSet: true })
  const doctorPin = makeUser({ id: 'u-doc', firstName: 'Diego', lastName: 'Doctor', role: 'DOCTOR', email: 'diego@clinic.test', hasPinSet: true })
  const clinicAdminPin = makeUser({ id: 'u-ca', firstName: 'Clara', lastName: 'Clinica', role: 'CLINIC_ADMIN', email: 'clara@clinic.test', hasPinSet: true })
  const adminPin = makeUser({ id: 'u-admin2', firstName: 'Adan', lastName: 'Otro', role: 'ADMIN', email: 'adan@clinic.test', hasPinSet: true })

  const PIN_BUTTON = 'Cambiar PIN'
  const PIN_LABEL = 'Nuevo PIN (4 dígitos)'

  beforeEach(() => {
    api.listUsers.mockResolvedValue([me, owner, adminPin, clinicAdminPin, doctorPin, staff, profile])
  })

  async function openPinDialog() {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })
    openMenu(/Sara Staff/)
    fireEvent.click(screen.getByRole('button', { name: PIN_BUTTON }))
    return screen.findByRole('dialog')
  }

  it('ADMIN gets it on lower-role rows that have a PIN, and has no menu on same or higher roles', async () => {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    for (const name of [/Clara Clinica/, /Diego Doctor/, /Sara Staff/]) {
      openMenu(name)
      expect(screen.getByRole('button', { name: PIN_BUTTON })).toBeInTheDocument()
      fireEvent.click(within(rowFor(name)).getAllByRole('button')[0])
    }
    expect(within(rowFor(/Adan Otro/)).queryByRole('button')).not.toBeInTheDocument()
    expect(within(rowFor(/Olga Owner/)).queryByRole('button')).not.toBeInTheDocument()
  })

  it('is not offered for a person without a PIN', async () => {
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Pedro Perfil/ })

    openMenu(/Pedro Perfil/)
    expect(screen.getByRole('button', { name: 'Cambiar rol: Admin' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: PIN_BUTTON })).not.toBeInTheDocument()
  })

  it('OWNER gets it on an ADMIN row with a PIN', async () => {
    signInAs(UserRole.OWNER, 'u-owner')
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Sara Staff/ })

    openMenu(/Adan Otro/)
    expect(screen.getByRole('button', { name: PIN_BUTTON })).toBeInTheDocument()
  })

  it('does not offer it on an OWNER row, even to an OWNER', async () => {
    signInAs(UserRole.OWNER, 'u-me')
    render(<UsersPage />)
    await screen.findByRole('row', { name: /Olga Owner/ })

    openMenu(/Olga Owner/)
    expect(screen.getByRole('button', { name: 'Cambiar rol: Admin' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: PIN_BUTTON })).not.toBeInTheDocument()
  })

  it('rejects anything but four digits without calling the API', async () => {
    const dialog = await openPinDialog()
    const input = within(dialog).getByLabelText(PIN_LABEL)

    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.submit(input.closest('form')!)

    expect(await within(dialog).findByText('El PIN debe tener 4 dígitos')).toBeInTheDocument()
    expect(api.setUserPin).not.toHaveBeenCalled()
  })

  it('strips non-digits as typed', async () => {
    const dialog = await openPinDialog()
    const input = within(dialog).getByLabelText(PIN_LABEL)

    fireEvent.change(input, { target: { value: '1a2b' } })
    expect(input).toHaveValue('12')
  })

  it('a failed save shows an error and keeps the dialog open', async () => {
    api.setUserPin.mockRejectedValue(new Error('403'))
    const dialog = await openPinDialog()
    const input = within(dialog).getByLabelText(PIN_LABEL)

    fireEvent.change(input, { target: { value: '4821' } })
    fireEvent.submit(input.closest('form')!)

    expect(await within(dialog).findByText('No se pudo guardar. Intenta de nuevo.')).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(api.setUserPin).toHaveBeenCalledWith('u-staff', '4821')
    expect(screen.queryByText('PIN actualizado')).not.toBeInTheDocument()
  })

  it('a successful save closes the dialog, says so, and refreshes the list and the lock profiles', async () => {
    api.setUserPin.mockResolvedValue(undefined)
    const dialog = await openPinDialog()
    const listCalls = api.listUsers.mock.calls.length
    const input = within(dialog).getByLabelText(PIN_LABEL)

    fireEvent.change(input, { target: { value: '4821' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => expect(api.setUserPin).toHaveBeenCalledWith('u-staff', '4821'))
    expect(await screen.findByText('PIN actualizado')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(api.listUsers.mock.calls.length).toBeGreaterThan(listCalls))
    expect(fetchProfiles).toHaveBeenCalled()
  })
})
