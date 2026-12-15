import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { AxiosError, type AxiosResponse } from 'axios'
import i18n from 'i18next'
import '@/i18n'
import ProfilePage from './ProfilePage'
import { UserRole } from '@dental/shared'
import { useAuthStore, type User } from '@/stores/auth.store'
import { useLockStore } from '@/stores/lock.store'
import * as meApi from '@/lib/me-api'

vi.mock('@/lib/me-api', () => ({
  getMe: vi.fn(),
  updateMyName: vi.fn(),
  changeMyPassword: vi.fn(),
  setMyPin: vi.fn(),
  removeMyPin: vi.fn(),
}))
vi.mock('@/lib/api', () => ({ authApi: { getProfiles: vi.fn() } }))

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

const me = {
  id: 'u1',
  firstName: 'Ana',
  lastName: 'Paz',
  role: 'STAFF',
  email: 'ana@test.com',
  hasPinSet: false,
  canChangePassword: true,
}

const authUser: User = {
  id: 'u1',
  email: 'ana@test.com',
  firstName: 'Ana',
  lastName: 'Paz',
  role: UserRole.STAFF,
  tenantId: 't1',
  hasPinSet: false,
}

const profile = (id: string, firstName: string, hasPinSet = false) => ({
  id,
  firstName,
  lastName: 'Paz',
  role: 'STAFF',
  avatar: null,
  hasPinSet,
})

function apiError(code: string) {
  return new AxiosError('fail', 'ERR', undefined, undefined, {
    status: 400,
    data: { error: { code } },
  } as AxiosResponse)
}

// @testing-library/user-event is not a dependency of this app, so drive the
// form with fireEvent behind the same small surface.
const userEvent = {
  setup: () => ({
    type: async (el: HTMLElement, text: string) => {
      fireEvent.change(el, { target: { value: (el as HTMLInputElement).value + text } })
    },
    clear: async (el: HTMLElement) => {
      fireEvent.change(el, { target: { value: '' } })
    },
    click: async (el: HTMLElement) => {
      fireEvent.click(el)
    },
  }),
}

const STRONG = 'Nueva1!clave'

async function renderPage(overrides: Partial<typeof me> = {}) {
  vi.mocked(meApi.getMe).mockResolvedValue({ ...me, ...overrides })
  const user = userEvent.setup()
  render(<ProfilePage />)
  // The heading renders before GET /me resolves; the form only exists once the profile has loaded.
  await screen.findByLabelText('Nombre', { selector: 'input' })
  expect(screen.getByRole('heading', { name: 'Mi perfil' })).toBeInTheDocument()
  return user
}

describe('ProfilePage (#742)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useLockStore.getState().reset()
    sessionStorage.clear()
    useAuthStore.setState({ user: authUser, refreshToken: 'rt-1', accessToken: 'at', isAuthenticated: true })
  })

  describe('which profile it shows', () => {
    it('shows the profile returned by GET /me (the active profile server-side), not the logged-in user', async () => {
      vi.mocked(meApi.getMe).mockResolvedValue({ ...me, id: 'pin-user', firstName: 'Beto', lastName: 'Ruiz' })
      render(<ProfilePage />)
      expect(await screen.findByDisplayValue('Beto')).toBeInTheDocument()
      expect(screen.getByDisplayValue('Ruiz')).toBeInTheDocument()
      expect(screen.queryByDisplayValue('Ana')).not.toBeInTheDocument()
    })

    it('shows the logged-in user when no PIN profile is active', async () => {
      await renderPage()
      expect(screen.getByDisplayValue('Ana')).toBeInTheDocument()
      expect(screen.getByDisplayValue('Paz')).toBeInTheDocument()
    })

    it('shows the load error when GET /me fails', async () => {
      vi.mocked(meApi.getMe).mockRejectedValue(new Error('boom'))
      render(<ProfilePage />)
      expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo cargar tu perfil. Intenta de nuevo.')
    })
  })

  describe('name', () => {
    it('saves the name and mirrors it into auth user, lock profiles and lock activeUser', async () => {
      useLockStore.setState({
        profiles: [profile('u1', 'Ana'), profile('u2', 'Otro')],
        activeUser: profile('u1', 'Ana'),
        profileToken: 'pt',
      })
      vi.mocked(meApi.updateMyName).mockResolvedValue()
      const user = await renderPage()

      const first = screen.getByLabelText('Nombre', { selector: 'input' })
      await user.clear(first)
      await user.type(first, 'Anita')
      await user.click(screen.getByRole('button', { name: 'Guardar nombre' }))

      expect(await screen.findByRole('status')).toHaveTextContent('Nombre actualizado')
      expect(meApi.updateMyName).toHaveBeenCalledWith({ firstName: 'Anita', lastName: 'Paz' })
      expect(useAuthStore.getState().user?.firstName).toBe('Anita')
      expect(useLockStore.getState().activeUser?.firstName).toBe('Anita')
      expect(useLockStore.getState().profiles.map((p) => p.firstName)).toEqual(['Anita', 'Otro'])
    })

    it('does not overwrite the auth user when the edited profile is a different one (PIN profile active)', async () => {
      useLockStore.setState({ profiles: [profile('pin-user', 'Beto')] })
      vi.mocked(meApi.getMe).mockResolvedValue({ ...me, id: 'pin-user', firstName: 'Beto' })
      vi.mocked(meApi.updateMyName).mockResolvedValue()
      const user = userEvent.setup()
      render(<ProfilePage />)
      const first = await screen.findByDisplayValue('Beto')
      await user.clear(first)
      await user.type(first, 'Beta')
      await user.click(screen.getByRole('button', { name: 'Guardar nombre' }))

      await screen.findByText('Nombre actualizado')
      expect(useAuthStore.getState().user?.firstName).toBe('Ana')
      expect(useLockStore.getState().profiles[0].firstName).toBe('Beta')
    })

    it('rejects an empty name without calling the API', async () => {
      const user = await renderPage()
      await user.clear(screen.getByLabelText('Nombre', { selector: 'input' }))
      await user.click(screen.getByRole('button', { name: 'Guardar nombre' }))
      expect(await screen.findByText('Este campo es obligatorio')).toBeInTheDocument()
      expect(meApi.updateMyName).not.toHaveBeenCalled()
    })

    it('shows a generic error when the save fails and leaves the stores alone', async () => {
      vi.mocked(meApi.updateMyName).mockRejectedValue(new Error('x'))
      const user = await renderPage()
      await user.type(screen.getByLabelText('Apellido'), 'z')
      await user.click(screen.getByRole('button', { name: 'Guardar nombre' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo guardar. Intenta de nuevo.')
      expect(useAuthStore.getState().user?.lastName).toBe('Paz')
    })
  })

  describe('password', () => {
    async function fillPassword(user: ReturnType<typeof userEvent.setup>, current: string, next: string, confirm = next) {
      await user.type(screen.getByLabelText('Contraseña actual'), current)
      await user.type(screen.getByLabelText('Nueva contraseña'), next)
      await user.type(screen.getByLabelText('Confirmar nueva contraseña'), confirm)
      await user.click(screen.getByRole('button', { name: 'Cambiar contraseña' }))
    }

    it('is hidden when canChangePassword is false', async () => {
      await renderPage({ canChangePassword: false })
      expect(screen.queryByRole('heading', { name: 'Contraseña' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Cambiar contraseña' })).not.toBeInTheDocument()
    })

    it('is shown when canChangePassword is true', async () => {
      await renderPage()
      expect(screen.getByRole('heading', { name: 'Contraseña' })).toBeInTheDocument()
    })

    it('sends the session refresh token with the change and reports success', async () => {
      vi.mocked(meApi.changeMyPassword).mockResolvedValue()
      const user = await renderPage()
      await fillPassword(user, 'Actual1!clave', STRONG)
      expect(await screen.findByText('Contraseña actualizada')).toBeInTheDocument()
      expect(meApi.changeMyPassword).toHaveBeenCalledWith({
        currentPassword: 'Actual1!clave',
        newPassword: STRONG,
        refreshToken: 'rt-1',
      })
    })

    it('omits the refresh token when the session has none', async () => {
      useAuthStore.setState({ refreshToken: null })
      vi.mocked(meApi.changeMyPassword).mockResolvedValue()
      const user = await renderPage()
      await fillPassword(user, 'Actual1!clave', STRONG)
      await screen.findByText('Contraseña actualizada')
      expect(vi.mocked(meApi.changeMyPassword).mock.calls[0][0].refreshToken).toBeUndefined()
    })

    it('maps INVALID_CREDENTIALS to the wrong-current-password message', async () => {
      vi.mocked(meApi.changeMyPassword).mockRejectedValue(apiError('INVALID_CREDENTIALS'))
      const user = await renderPage()
      await fillPassword(user, 'Mala1!clave', STRONG)
      expect(await screen.findByRole('alert')).toHaveTextContent('La contraseña actual es incorrecta')
    })

    it('maps INVALID_PAYLOAD to the weak-password message', async () => {
      vi.mocked(meApi.changeMyPassword).mockRejectedValue(apiError('INVALID_PAYLOAD'))
      const user = await renderPage()
      await fillPassword(user, 'Actual1!clave', STRONG)
      expect(await screen.findByRole('alert')).toHaveTextContent('La nueva contraseña es demasiado débil')
    })

    it('rejects a weak new password client-side', async () => {
      const user = await renderPage()
      await fillPassword(user, 'Actual1!clave', 'corta')
      expect(await screen.findByText('La contraseña debe tener al menos 8 caracteres')).toBeInTheDocument()
      expect(meApi.changeMyPassword).not.toHaveBeenCalled()
    })

    it('rejects a mismatched confirmation client-side', async () => {
      const user = await renderPage()
      await fillPassword(user, 'Actual1!clave', STRONG, 'Otra1!clave')
      expect(await screen.findByText('Las contraseñas no coinciden')).toBeInTheDocument()
      expect(meApi.changeMyPassword).not.toHaveBeenCalled()
    })
  })

  describe('PIN', () => {
    const getPinInputs = () => ({
      next: screen.getByLabelText('Nuevo PIN (4 dígitos)'),
      confirm: screen.getByLabelText('Confirmar nuevo PIN'),
    })

    it('sets a first PIN with two matching entries and no proof, then marks hasPinSet in both stores', async () => {
      useLockStore.setState({ profiles: [profile('u1', 'Ana')], activeUser: profile('u1', 'Ana'), profileToken: 'pt' })
      vi.mocked(meApi.setMyPin).mockResolvedValue()
      const user = await renderPage()
      expect(screen.getByText('Todavía no tienes un PIN.')).toBeInTheDocument()
      expect(screen.queryByLabelText(/^PIN actual/)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Quitar PIN' })).not.toBeInTheDocument()

      const { next, confirm } = getPinInputs()
      await user.type(next, '1234')
      await user.type(confirm, '1234')
      await user.click(screen.getByRole('button', { name: 'Guardar PIN' }))

      expect(await screen.findByText('PIN actualizado')).toBeInTheDocument()
      expect(meApi.setMyPin).toHaveBeenCalledWith({ pin: '1234' })
      expect(useAuthStore.getState().user?.hasPinSet).toBe(true)
      expect(useLockStore.getState().profiles[0].hasPinSet).toBe(true)
      expect(useLockStore.getState().activeUser?.hasPinSet).toBe(true)
      expect(screen.getByText('Tienes un PIN configurado.')).toBeInTheDocument()
    })

    it('rejects mismatched PIN entries without calling the API', async () => {
      const user = await renderPage()
      const { next, confirm } = getPinInputs()
      await user.type(next, '1234')
      await user.type(confirm, '4321')
      await user.click(screen.getByRole('button', { name: 'Guardar PIN' }))
      expect(await screen.findByText('Los PINs no coinciden')).toBeInTheDocument()
      expect(meApi.setMyPin).not.toHaveBeenCalled()
    })

    it('rejects a PIN that is not 4 digits', async () => {
      const user = await renderPage()
      const { next, confirm } = getPinInputs()
      await user.type(next, '12')
      await user.type(confirm, '12')
      await user.click(screen.getByRole('button', { name: 'Guardar PIN' }))
      expect(await screen.findByText('El PIN debe tener 4 dígitos')).toBeInTheDocument()
      expect(meApi.setMyPin).not.toHaveBeenCalled()
    })

    it('requires the current PIN when hasPinSet and sends it as currentPin', async () => {
      vi.mocked(meApi.setMyPin).mockResolvedValue()
      const user = await renderPage({ hasPinSet: true })
      const { next, confirm } = getPinInputs()
      await user.type(next, '1234')
      await user.type(confirm, '1234')
      await user.click(screen.getByRole('button', { name: 'Guardar PIN' }))
      expect(await screen.findByText('Ingresa tu PIN o contraseña actual')).toBeInTheDocument()
      expect(meApi.setMyPin).not.toHaveBeenCalled()

      await user.type(screen.getByLabelText(/^PIN actual/), '9999')
      await user.click(screen.getByRole('button', { name: 'Guardar PIN' }))
      await waitFor(() => expect(meApi.setMyPin).toHaveBeenCalledWith({ pin: '1234', currentPin: '9999' }))
    })

    it('can prove with the account password instead and sends it as currentPassword', async () => {
      vi.mocked(meApi.setMyPin).mockResolvedValue()
      const user = await renderPage({ hasPinSet: true })
      await user.click(screen.getByRole('button', { name: 'Usar mi contraseña en su lugar' }))
      await user.type(screen.getAllByLabelText('Contraseña actual').at(-1)!, 'Actual1!clave')
      const { next, confirm } = getPinInputs()
      await user.type(next, '1234')
      await user.type(confirm, '1234')
      await user.click(screen.getByRole('button', { name: 'Guardar PIN' }))
      await waitFor(() =>
        expect(meApi.setMyPin).toHaveBeenCalledWith({ pin: '1234', currentPassword: 'Actual1!clave' })
      )
    })

    it('offers no password toggle when canChangePassword is false', async () => {
      await renderPage({ hasPinSet: true, canChangePassword: false })
      expect(screen.queryByRole('button', { name: 'Usar mi contraseña en su lugar' })).not.toBeInTheDocument()
    })

    it('shows the wrong-proof message on INVALID_CREDENTIALS and keeps hasPinSet', async () => {
      vi.mocked(meApi.setMyPin).mockRejectedValue(apiError('INVALID_CREDENTIALS'))
      const user = await renderPage({ hasPinSet: true })
      await user.type(screen.getByLabelText(/^PIN actual/), '0000')
      const { next, confirm } = getPinInputs()
      await user.type(next, '1234')
      await user.type(confirm, '1234')
      await user.click(screen.getByRole('button', { name: 'Guardar PIN' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('El PIN o la contraseña actual es incorrecto')
    })

    it('removes the PIN with the proof and clears hasPinSet in both stores', async () => {
      useAuthStore.setState({ user: { ...authUser, hasPinSet: true } })
      useLockStore.setState({
        profiles: [profile('u1', 'Ana', true)],
        activeUser: profile('u1', 'Ana', true),
        profileToken: 'pt',
      })
      vi.mocked(meApi.removeMyPin).mockResolvedValue()
      const user = await renderPage({ hasPinSet: true })
      await user.type(screen.getByLabelText(/^PIN actual/), '9999')
      await user.click(screen.getByRole('button', { name: 'Quitar PIN' }))

      expect(await screen.findByText('PIN eliminado')).toBeInTheDocument()
      expect(meApi.removeMyPin).toHaveBeenCalledWith({ currentPin: '9999' })
      expect(useAuthStore.getState().user?.hasPinSet).toBe(false)
      expect(useLockStore.getState().profiles[0].hasPinSet).toBe(false)
      expect(useLockStore.getState().activeUser?.hasPinSet).toBe(false)
      expect(screen.queryByRole('button', { name: 'Quitar PIN' })).not.toBeInTheDocument()
    })

    it('refuses to remove the PIN without proof', async () => {
      const user = await renderPage({ hasPinSet: true })
      await user.click(screen.getByRole('button', { name: 'Quitar PIN' }))
      expect(await screen.findByText('Ingresa tu PIN o contraseña actual')).toBeInTheDocument()
      expect(meApi.removeMyPin).not.toHaveBeenCalled()
    })
  })
})
