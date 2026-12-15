import { readFileSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import type { Locator, Page, Request } from '@playwright/test'
import { test, expect } from './fixtures/authed'
import { AUTH_STATE_PATH } from './global-setup'

const API_BASE_URL = process.env.VITE_API_URL || 'http://localhost:5001'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = path.resolve(__dirname, '../../../.task-log/screenshots')

/**
 * Money typed the es-UY way is read as typed (task #726).
 *
 * The defect: the payment amount and the appointment cost were
 * <input type="number">, and Chromium reinterprets money text in a number
 * input before any code sees it: "1.500,00" becomes 1.5 and "2.000" becomes 2
 * (the thousands dot is read as a decimal point). The fix is a text input read
 * by parseMoneyInput. Only a real browser reproduces the reinterpretation, so
 * this is the layer that holds it.
 *
 * Every assertion is on the intercepted request payload (never on updatedAt),
 * the text is typed with pressSequentially (never by assigning .value), and
 * the measured payload is printed BEFORE it is asserted so that a run against
 * an unfixed form still reports what the browser did.
 *
 * Guards (red on the unfixed form): payment "1.500,00" and "2.000", cost
 * "1.500,00". Discrimination: plain figures and the dot decimal, an emptied
 * payment amount, the deliberate cost clear, and the refused figures.
 */

async function api(method: string, route: string, body?: unknown) {
  const { accessToken } = JSON.parse(readFileSync(AUTH_STATE_PATH, 'utf-8'))
  const res = await fetch(`${API_BASE_URL}/api${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${method} ${route} failed (${res.status}): ${await res.text()}`)
  const json = await res.json()
  return json.data ?? json
}

const tabs = (page: Page) => page.getByRole('navigation', { name: 'Tabs' })

const MONEY_INVALID = /El monto no es un número válido/
const MONEY_MIN = /El monto debe ser mayor a 0/

/** Select the whole field and type over it, one keystroke at a time. */
async function typeOver(field: Locator, text: string) {
  await field.focus()
  await field.page().keyboard.press('ControlOrMeta+A')
  if (text === '') {
    await field.page().keyboard.press('Backspace')
  } else {
    await field.pressSequentially(text)
  }
}

// ------------------------------------------------------------------ payments

async function openPaymentForm(page: Page, label: string) {
  const lastName = `Monto${label}${Date.now()}`
  const patient = await api('POST', '/patients', { firstName: 'E2E', lastName })
  await page.goto(`/patients/${patient.id}`)
  await expect(page.getByRole('heading', { name: new RegExp(lastName), level: 1 })).toBeVisible()
  await tabs(page).getByRole('button', { name: 'Pagos' }).click()
  await page.getByRole('button', { name: /nueva entrega/i }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const amount = dialog.locator('#payment-amount')
  await expect(amount).toHaveCount(1)
  const posts: Request[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith(`/patients/${patient.id}/payments`)) posts.push(r)
  })
  return { dialog, amount, posts, patientId: patient.id as string }
}

test.describe('Payment amount is read as typed (#726)', () => {
  const sent: Array<[string, number, string]> = [
    // [typed, amount that must reach the server, id]
    ['1.500,00', 1500, 'guard'],
    ['2.000', 2000, 'guard'],
    ['1500', 1500, 'plain'],
    ['1500.50', 1500.5, 'dot-decimal'],
  ]
  for (const [typed, expected, kind] of sent) {
    test(`payment "${typed}" is sent as ${expected} (${kind})`, async ({ authedPage: page }) => {
      const { dialog, amount, posts } = await openPaymentForm(page, 'Pago')
      await typeOver(amount, typed)
      const shown = await amount.inputValue()
      await page.screenshot({ path: `${SHOTS}/726-payment-${typed.replace(/[^0-9a-z]/gi, '_')}-typed.png`, fullPage: true })

      const save = dialog.getByRole('button', { name: /guardar/i })
      await expect(save).toBeEnabled()
      await save.click()
      await expect.poll(() => posts.length, { timeout: 5000 }).toBeGreaterThan(0)
      const payload = posts[0].postDataJSON()
      console.log(`PAYMENT_TYPED: ${JSON.stringify(typed)} FIELD_SHOWS: ${JSON.stringify(shown)}`)
      console.log(`PAYMENT_POST_COUNT: ${posts.length} PAYLOAD: ${JSON.stringify(payload)}`)

      expect(posts).toHaveLength(1)
      expect(payload.amount).toBe(expected)
    })
  }

  test('an emptied payment amount is refused by the min rule, no request', async ({ authedPage: page }) => {
    const { dialog, amount, posts } = await openPaymentForm(page, 'Vacio')
    await typeOver(amount, '300')
    await typeOver(amount, '')
    await expect(amount).toHaveValue('')
    await dialog.getByRole('button', { name: /guardar/i }).click()
    await page.waitForTimeout(1000)
    console.log(`PAYMENT_EMPTY_POST_COUNT: ${posts.length} PAYLOADS: ${JSON.stringify(posts.map((p) => p.postDataJSON()))}`)
    await page.screenshot({ path: `${SHOTS}/726-payment-empty-refused.png`, fullPage: true })

    expect(posts).toHaveLength(0)
    await expect(dialog.getByText(MONEY_MIN)).toBeVisible()
    await expect(dialog.getByText(MONEY_INVALID)).toHaveCount(0)
    await expect(dialog).toBeVisible()
  })

  for (const typed of ['1,500', '1e3', '-5']) {
    test(`payment "${typed}" is refused with the invalid-figure message, no request`, async ({
      authedPage: page,
    }) => {
      const { dialog, amount, posts } = await openPaymentForm(page, 'Rechazo')
      await typeOver(amount, typed)
      await dialog.getByRole('button', { name: /guardar/i }).click()
      await page.waitForTimeout(1000)
      console.log(`PAYMENT_REFUSED_TYPED: ${JSON.stringify(typed)} POST_COUNT: ${posts.length}`)
      await page.screenshot({ path: `${SHOTS}/726-payment-refused-${typed.replace(/[^0-9a-z]/gi, '_')}.png`, fullPage: true })

      expect(posts).toHaveLength(0)
      await expect(dialog.getByText(MONEY_INVALID)).toBeVisible()
      await expect(dialog).toBeVisible()
    })
  }
})

// ---------------------------------------------------------- appointment cost

/** The cost input: its <label> is a sibling, not a wrapper, so no getByLabel. */
const costField = (dialog: Locator) =>
  dialog
    .locator('label', { hasText: /^Cobro de la consulta \(\$\)$/ })
    .locator('xpath=following-sibling::input[1]')

async function openCitas(page: Page) {
  await tabs(page).getByRole('button', { name: 'Citas' }).click()
  const allPeriod = page.getByRole('button', { name: 'Todas', exact: true })
  if (!(await allPeriod.isVisible().catch(() => false))) {
    await page.getByRole('heading', { name: 'Citas', level: 2 }).click()
  }
  await expect(allPeriod).toBeVisible()
  await allPeriod.click()
  await expect(allPeriod).toHaveClass(/bg-blue-600/)
}

async function openCostEdit(page: Page, label: string) {
  const tag = `${Date.now()}`
  const lastName = `Monto${label}${tag}`
  // Reuse an existing doctor: the e2e tenant's plan caps doctors at 10 and
  // nothing in the suite releases one (PLAN_LIMIT_EXCEEDED, 403).
  const doctors = (await api('GET', '/doctors')) as Array<{ id: string }> | { doctors: Array<{ id: string }> }
  const doctorList = Array.isArray(doctors) ? doctors : doctors.doctors
  const doctor =
    doctorList[0] ??
    (await api('POST', '/doctors', {
      firstName: 'E2E',
      lastName: `Doc${tag}`,
      workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'],
    }))
  const patient = await api('POST', '/patients', { firstName: 'E2E', lastName })
  // The doctor is shared with the whole suite and with earlier runs: pick a
  // random past day and minute, and retry on TIME_CONFLICT with a new slot.
  let appointment: { id: string } | undefined
  for (let attempt = 0; attempt < 12 && !appointment; attempt++) {
    const start = new Date()
    start.setDate(start.getDate() - 30 - Math.floor(Math.random() * 3000))
    start.setHours(8 + Math.floor(Math.random() * 10), Math.floor(Math.random() * 12) * 5, 0, 0)
    try {
      appointment = await api('POST', '/appointments', {
        patientId: patient.id,
        doctorId: doctor.id,
        startTime: start.toISOString(),
        endTime: new Date(start.getTime() + 30 * 60_000).toISOString(),
        cost: 1000,
      })
    } catch (err) {
      if (!String(err).includes('TIME_CONFLICT')) throw err
    }
  }
  if (!appointment) throw new Error('no free appointment slot found after 12 attempts')
  await api('PUT', `/appointments/${appointment.id}/mark-done`, {})

  const storedCost = async () => {
    const rows = (await api('GET', `/appointments/by-patient/${patient.id}`)) as Array<{
      id: string
      cost: string | number | null
    }>
    const mine = rows.filter((r) => r.id === appointment.id)
    expect(mine).toHaveLength(1)
    return mine[0].cost === null ? null : Number(mine[0].cost)
  }
  expect(await storedCost()).toBe(1000)

  await page.goto(`/patients/${patient.id}`)
  await expect(page.getByRole('heading', { name: new RegExp(lastName), level: 1 })).toBeVisible()
  await openCitas(page)
  await page.getByRole('button', { name: 'Opciones' }).click()
  await page.getByRole('button', { name: /^Editar$/ }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const cost = costField(dialog)
  await expect(cost).toHaveCount(1)
  await expect(cost).toHaveValue('1000')

  const puts: Request[] = []
  page.on('request', (r) => {
    if (r.method() === 'PUT' && r.url().endsWith(`/api/appointments/${appointment.id}`)) puts.push(r)
  })
  const save = dialog.getByRole('button', { name: /guardar cambios/i })
  await expect(save).toHaveCount(1)
  await expect(save).toBeEnabled()
  return { dialog, cost, puts, save, storedCost }
}

test.describe('Appointment cost is read as typed (#726)', () => {
  const sent: Array<[string, number, string]> = [
    ['1.500,00', 1500, 'guard'],
    ['1500', 1500, 'plain'],
    ['1500.50', 1500.5, 'dot-decimal'],
  ]
  for (const [typed, expected, kind] of sent) {
    test(`cost "${typed}" is sent as ${expected} (${kind})`, async ({ authedPage: page }) => {
      const { dialog, cost, puts, save, storedCost } = await openCostEdit(page, 'Costo')
      await typeOver(cost, typed)
      const shown = await cost.inputValue()
      await page.screenshot({ path: `${SHOTS}/726-cost-${typed.replace(/[^0-9a-z]/gi, '_')}-typed.png`, fullPage: true })

      await save.click()
      await expect.poll(() => puts.length, { timeout: 5000 }).toBeGreaterThan(0)
      const payload = puts[0].postDataJSON()
      console.log(`COST_TYPED: ${JSON.stringify(typed)} FIELD_SHOWS: ${JSON.stringify(shown)}`)
      console.log(`COST_PUT_COUNT: ${puts.length} PAYLOAD: ${JSON.stringify(payload)}`)

      expect(puts).toHaveLength(1)
      expect(payload.cost).toBe(expected)
      await expect(dialog).not.toBeVisible()
      expect(await storedCost()).toBe(expected)
    })
  }

  test('a deliberate clear on edit sends cost: null', async ({ authedPage: page }) => {
    const { dialog, cost, puts, save, storedCost } = await openCostEdit(page, 'Limpia')
    await typeOver(cost, '')
    await expect(cost).toHaveValue('')
    await save.click()
    await expect.poll(() => puts.length, { timeout: 5000 }).toBeGreaterThan(0)
    const payload = puts[0].postDataJSON()
    console.log(`COST_CLEAR_PUT_COUNT: ${puts.length} PAYLOAD: ${JSON.stringify(payload)}`)

    expect(puts).toHaveLength(1)
    expect('cost' in payload).toBe(true)
    expect(payload.cost).toBeNull()
    await expect(dialog).not.toBeVisible()
    expect(await storedCost()).toBeNull()
  })

  // #713: a figure that cannot be read is refused, never saved as a clear.
  for (const typed of ['-', ',', '1,500']) {
    test(`cost "${typed}" is refused with the invalid-figure message, no request`, async ({
      authedPage: page,
    }) => {
      const { dialog, cost, puts, save, storedCost } = await openCostEdit(page, 'Rechazo')
      await typeOver(cost, typed)
      await save.click()
      await page.waitForTimeout(1500)
      const payloads = puts.map((p) => p.postDataJSON())
      console.log(`COST_REFUSED_TYPED: ${JSON.stringify(typed)} PUT_COUNT: ${puts.length} PAYLOADS: ${JSON.stringify(payloads)}`)
      await page.screenshot({ path: `${SHOTS}/726-cost-refused-${typed.replace(/[^0-9a-z]/gi, '_')}.png`, fullPage: true })

      expect(puts).toHaveLength(0)
      expect(payloads.filter((p) => p && p.cost === null)).toHaveLength(0)
      await expect(dialog.getByText(MONEY_INVALID)).toBeVisible()
      await expect(dialog).toBeVisible()
      expect(await storedCost()).toBe(1000)
    })
  }
})
