import { test as base, expect, type Page, type TestInfo } from '@playwright/test'

// "Mi perfil" (#742 part 4). Every test mints its OWN tenant through the public
// register endpoint and creates its extra users inside it, so nothing here
// reads or writes another tenant's rows (the suite shares the dev database and
// isolates by tenant). The users are looked up by id/email from our own
// responses, never by position in a list.

const API = process.env.VITE_API_URL || 'http://localhost:5001'
const PASSWORD = 'E2ePassword123!'

interface Session {
  user: { id: string; email: string; firstName: string; lastName: string; role: string }
  accessToken: string
  refreshToken: string
  slug: string
}

async function api(path: string, init: RequestInit & { token?: string; allowFail?: boolean } = {}) {
  const { token, allowFail, ...rest } = init
  const res = await fetch(`${API}${path}`, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  })
  const body = await res.json().catch(() => null)
  if (!res.ok && !allowFail) {
    throw new Error(`${rest.method ?? 'GET'} ${path} -> ${res.status} ${JSON.stringify(body)}`)
  }
  return { status: res.status, body }
}

async function login(email: string, slug: string, password = PASSWORD): Promise<Session> {
  const { body } = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password, clinicSlug: slug }),
  })
  return { ...body, slug }
}

interface Tenant {
  owner: Session
  slug: string
  addUser: (role: 'ADMIN' | 'STAFF', first: string, last: string) => Promise<Session>
}

async function createTenant(language = 'es'): Promise<Tenant> {
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const slug = `e2e-profile-${runId}`
  const { body } = await api('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      email: `owner-${runId}@example.com`,
      password: PASSWORD,
      firstName: 'Duena',
      lastName: 'Perfil',
      clinicName: `E2E Profile Clinic ${runId}`,
      clinicSlug: slug,
      language,
    }),
  })
  const owner: Session = { ...body, slug }
  return {
    owner,
    slug,
    addUser: async (role, first, last) => {
      const email = `${role.toLowerCase()}-${runId}@example.com`
      await api('/api/users', {
        method: 'POST',
        token: owner.accessToken,
        body: JSON.stringify({ email, password: PASSWORD, firstName: first, lastName: last, role }),
      })
      return login(email, slug)
    },
  }
}

const test = base.extend<{ openAs: (s: Session, language?: string) => Promise<Page> }>({
  openAs: async ({ page }, use) => {
    await use(async (s, language = 'es') => {
      const auth = JSON.stringify({
        state: {
          user: s.user,
          accessToken: s.accessToken,
          refreshToken: s.refreshToken,
          isAuthenticated: true,
        },
        version: 0,
      })
      await page.addInitScript(
        ([a, lang]) => {
          window.sessionStorage.setItem('dental-auth', a)
          window.localStorage.setItem('language', lang)
        },
        [auth, language]
      )
      return page
    })
  },
})

async function shot(page: Page, testInfo: TestInfo, name: string) {
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true })
}

// The sidebar footer user block: the <p> that carries the signed-in name.
const footerName = (page: Page, full: string) =>
  page.locator('aside').getByText(full, { exact: true })

async function openFromSidebar(page: Page) {
  await page.goto('/')
  await page.locator('aside').getByRole('link', { name: 'Mi perfil' }).click()
  await expect(page).toHaveURL(/\/profile$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Mi perfil' })).toBeVisible()
}

async function renameFromProfile(page: Page, first: string, last: string) {
  await page.getByLabel('Nombre', { exact: true }).fill(first)
  await page.getByLabel('Apellido', { exact: true }).fill(last)
  await page.getByRole('button', { name: 'Guardar nombre' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Nombre actualizado' })).toBeVisible()
}

test.describe('Mi perfil (#742)', () => {
  for (const role of ['STAFF', 'ADMIN'] as const) {
    test(`${role} reaches Mi perfil from the sidebar and renames themself without a reload`, async ({
      openAs,
    }, testInfo) => {
      const tenant = await createTenant()
      const me = await tenant.addUser(role, 'Antes', `Nombre${role}`)
      const page = await openAs(me)

      await openFromSidebar(page)
      await expect(page.getByLabel('Nombre', { exact: true })).toHaveValue('Antes')
      await shot(page, testInfo, `profile-${role.toLowerCase()}-before`)

      // Footer shows the old name until the save lands.
      await expect(footerName(page, `Antes Nombre${role}`)).toBeVisible()

      await renameFromProfile(page, 'Despues', `Cambiado${role}`)

      // Same document: no navigation happened since the click on the link.
      await expect(footerName(page, `Despues Cambiado${role}`)).toBeVisible()
      await expect(footerName(page, `Antes Nombre${role}`)).toHaveCount(0)
      await shot(page, testInfo, `profile-${role.toLowerCase()}-renamed`)

      // The server has it too.
      const body = (await api('/api/me', { token: me.accessToken })).body.data
      expect(body.firstName).toBe('Despues')
      expect(body.lastName).toBe(`Cambiado${role}`)
    })
  }

  test('password change keeps this session working and swaps the credential', async ({
    openAs,
  }, testInfo) => {
    const tenant = await createTenant()
    const me = await tenant.addUser('ADMIN', 'Clave', 'Cambio')
    const page = await openAs(me)
    await openFromSidebar(page)

    const NEW_PASSWORD = 'NewE2ePassword456!'
    await page.getByLabel('Contraseña actual', { exact: true }).fill(PASSWORD)
    await page.getByLabel('Nueva contraseña', { exact: true }).fill(NEW_PASSWORD)
    await page.getByLabel('Confirmar nueva contraseña', { exact: true }).fill(NEW_PASSWORD)
    await page.getByRole('button', { name: 'Cambiar contraseña' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: 'Contraseña actualizada' })
    ).toBeVisible()
    await shot(page, testInfo, 'profile-password-changed')

    // Client-side navigation (a goto would re-inject the old sessionStorage
    // blob and prove nothing): the session must still be authenticated.
    await page.locator('aside').getByRole('link', { name: 'Pacientes' }).click()
    await expect(page).toHaveURL(/\/patients/)
    await expect(page.locator('aside').getByRole('link', { name: 'Mi perfil' })).toBeVisible()
    await expect(page).not.toHaveURL(/login/)

    // Old password is dead, new one works.
    const old = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: me.user.email, password: PASSWORD, clinicSlug: tenant.slug }),
      allowFail: true,
    })
    expect(old.status).toBe(401)
    const fresh = await login(me.user.email, tenant.slug, NEW_PASSWORD)
    expect(fresh.accessToken).toBeTruthy()
  })

  test('sets a PIN entered twice and rejects a mismatched confirmation', async ({
    openAs,
  }, testInfo) => {
    const tenant = await createTenant()
    const me = await tenant.addUser('STAFF', 'Pin', 'Persona')
    const page = await openAs(me)
    await openFromSidebar(page)

    await expect(page.getByText('Todavía no tienes un PIN.')).toBeVisible()

    await page.getByLabel('Nuevo PIN (4 dígitos)', { exact: true }).fill('4821')
    await page.getByLabel('Confirmar nuevo PIN', { exact: true }).fill('4822')
    await page.getByRole('button', { name: 'Guardar PIN' }).click()
    await expect(page.getByText('Los PINs no coinciden')).toBeVisible()
    expect((await api('/api/me', { token: me.accessToken })).body.data.hasPinSet).toBe(false)

    // The mismatch message renders inside the <label>, so the field's accessible name now carries it.
    await page.getByLabel(/^Confirmar nuevo PIN/).fill('4821')
    await page.getByRole('button', { name: 'Guardar PIN' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'PIN actualizado' })).toBeVisible()
    await expect(page.getByText('Tienes un PIN configurado.')).toBeVisible()
    await shot(page, testInfo, 'profile-pin-set')

    expect((await api('/api/me', { token: me.accessToken })).body.data.hasPinSet).toBe(true)
  })

  test('renders in Arabic with dir="rtl"', async ({ openAs }, testInfo) => {
    const tenant = await createTenant('ar')
    const me = await tenant.addUser('ADMIN', 'Arabi', 'Perfil')
    const page = await openAs(me, 'ar')

    await page.goto('/profile')
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')
    await expect(page.getByRole('heading', { level: 1, name: 'ملفي الشخصي' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'حفظ الاسم' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'حفظ الرقم السري' })).toBeVisible()
    await shot(page, testInfo, 'profile-ar-rtl')
  })
})
