import { test, expect, type Page, type TestInfo } from '@playwright/test'

// #783: an OWNER hands out the OWNER role from the users page and resets the
// PIN of a person with a strictly lower role. Everything after the setup goes
// through the screen. The API cannot create an OWNER, so the second person is
// created as ADMIN and promoted to OWNER from the page. The test mints its own
// tenant through the public register endpoint.

const API = process.env.VITE_API_URL || 'http://localhost:5001'
const PASSWORD = 'E2ePassword123!'
const INITIAL_PIN = '1357'
const NEW_PIN = '2468'

async function api(path: string, init: RequestInit & { token?: string } = {}) {
  const { token, ...rest } = init
  const res = await fetch(`${API}${path}`, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  })
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`${rest.method ?? 'GET'} ${path} -> ${res.status} ${JSON.stringify(body)}`)
  return body
}

async function shot(page: Page, testInfo: TestInfo, name: string) {
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true })
}

test('an OWNER lowers another OWNER, changes their PIN, restores Owner, and the new PIN opens the profile', async ({
  page,
}, testInfo) => {
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const owner = await api('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      email: `owner-${runId}@example.com`,
      password: PASSWORD,
      firstName: 'Primera',
      lastName: 'Duena',
      clinicName: `E2E Owner Pin ${runId}`,
      clinicSlug: `e2e-ownerpin-${runId}`,
    }),
  })
  const second = await api('/api/users', {
    method: 'POST',
    token: owner.accessToken,
    body: JSON.stringify({
      email: `segunda-${runId}@example.com`,
      password: PASSWORD,
      firstName: 'Segunda',
      lastName: 'Duena',
      role: 'ADMIN',
    }),
  })
  const secondId: string = second.data?.id
  expect(secondId).toBeTruthy()
  // Seed an initial PIN (as the OWNER, over the API) so the person has one.
  await api(`/api/users/${secondId}/pin`, {
    method: 'PUT',
    token: owner.accessToken,
    body: JSON.stringify({ pin: INITIAL_PIN }),
  })

  const auth = JSON.stringify({
    state: {
      user: owner.user,
      accessToken: owner.accessToken,
      refreshToken: owner.refreshToken,
      isAuthenticated: true,
    },
    version: 0,
  })
  await page.addInitScript((a) => window.sessionStorage.setItem('dental-auth', a), auth)

  const row = () => page.getByRole('row', { name: /Segunda Duena/ })
  const openMenu = async () => {
    await row().getByRole('button').click()
  }
  const roleCall = () =>
    page.waitForResponse((r) => /\/api\/users\/[^/]+\/role$/.test(r.url()) && r.request().method() === 'PUT')

  await page.goto('/users')
  await expect(row()).toBeVisible()
  await expect(row().getByText('Admin', { exact: true })).toBeVisible()

  // The signed-in login's own row has no menu.
  await expect(page.getByRole('row', { name: /Primera Duena/ }).getByRole('button')).toHaveCount(0)

  // Choosing Owner only opens a confirmation; nothing is sent until confirmed.
  let roleRequests = 0
  page.on('request', (r) => {
    if (/\/api\/users\/[^/]+\/role$/.test(r.url()) && r.method() === 'PUT') roleRequests++
  })
  await openMenu()
  await page.getByRole('button', { name: 'Cambiar rol: Owner' }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.getByRole('heading', { name: 'Dar el rol Owner' })).toBeVisible()
  await shot(page, testInfo, 'owner-confirmation-open')
  expect(roleRequests).toBe(0)
  await expect(row().getByText('Admin', { exact: true })).toBeVisible()

  const promote = roleCall()
  await dialog.getByRole('button', { name: 'Dar rol Owner' }).click()
  expect((await promote).status()).toBe(200)
  await expect(row().getByText('Owner', { exact: true })).toBeVisible()
  expect(roleRequests).toBe(1)

  // While OWNER, the person is not strictly below the actor: no "Cambiar PIN".
  await openMenu()
  await expect(page.getByRole('button', { name: 'Cambiar rol: Staff' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Cambiar PIN' })).toHaveCount(0)
  await shot(page, testInfo, 'owner-row-menu-without-change-pin')

  // Lower to Staff with one click (no confirmation).
  const lower = roleCall()
  await page.getByRole('button', { name: 'Cambiar rol: Staff' }).click()
  expect((await lower).status()).toBe(200)
  await expect(row().getByText('Staff', { exact: true })).toBeVisible()

  // As Staff, "Cambiar PIN" is offered.
  await openMenu()
  await page.getByRole('button', { name: 'Cambiar PIN' }).click()
  const pinDialog = page.getByRole('dialog', { name: 'Cambiar el PIN de Segunda Duena' })
  await expect(pinDialog).toBeVisible()
  const pinInput = pinDialog.getByRole('textbox')
  await expect(pinInput).toHaveCount(1)
  await pinInput.fill(NEW_PIN)
  await shot(page, testInfo, 'change-pin-dialog')
  const pinCall = page.waitForResponse(
    (r) => /\/api\/users\/[^/]+\/pin$/.test(r.url()) && r.request().method() === 'PUT'
  )
  await pinDialog.getByRole('button', { name: 'Guardar PIN' }).click()
  expect((await pinCall).status()).toBe(200)
  await expect(page.getByText('PIN actualizado')).toBeVisible()
  await shot(page, testInfo, 'pin-updated')

  // Restore Owner (through the confirmation).
  await openMenu()
  await page.getByRole('button', { name: 'Cambiar rol: Owner' }).click()
  const restore = roleCall()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Dar rol Owner' }).click()
  expect((await restore).status()).toBe(200)
  await expect(row().getByText('Owner', { exact: true })).toBeVisible()

  // Lock the app and enter that profile with the new PIN.
  const lock = JSON.stringify({
    state: { isLocked: true, autoLockMinutes: 5, profileToken: null, activeUser: null },
    version: 0,
  })
  await page.evaluate((l) => window.sessionStorage.setItem('dental-lock', l), lock)
  await page.reload()
  await expect(page.getByText('Selecciona tu perfil para continuar')).toBeVisible()
  await page.getByRole('button', { name: /Segunda Duena/ }).click()
  await expect(page.getByText('Ingresa tu PIN de 4 dígitos')).toBeVisible()
  await page.locator('input[type="password"]').first().click()
  await page.keyboard.type(NEW_PIN)

  await expect(page.getByText('Selecciona tu perfil para continuar')).toHaveCount(0)
  await expect(page.locator('aside')).toBeVisible()
  await expect(page.locator('aside').getByText('Owner', { exact: true })).toBeVisible()
  await shot(page, testInfo, 'profile-entered-as-owner')
})
