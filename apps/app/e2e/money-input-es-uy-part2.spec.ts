import type { Locator, Page, Request } from '@playwright/test'
import { test, expect } from './fixtures/authed'
import { api, MONEY_INVALID, SHOTS, typeOver } from './fixtures/money-input'

/**
 * Money typed the es-UY way is read as typed on the budget, labwork, expense
 * and doctor forms (task #726, part 2; part 1 is money-input-es-uy.spec.ts).
 *
 * The defect: these five fields were <input type="number">, and Chromium
 * reinterprets money text in a number input before any code sees it
 * ("1.500,00" becomes 1.5). The fix is a text input read by parseMoneyInput.
 * Only a real browser reproduces the reinterpretation, so this layer holds it.
 *
 * Every assertion is on the intercepted request payload, the text is typed
 * with pressSequentially (never by assigning .value), and TYPED / FIELD_SHOWS /
 * REQ_COUNT / PAYLOAD are printed BEFORE anything is asserted so that a run
 * against the unfixed form still reports what the browser did.
 *
 * Guards (red on the unfixed form): "1.500,00" on every form.
 * Discrimination (each can fail alone): "1500" -> 1500, "1500.50" -> 1500.5,
 * "1,500" and "1e3" send no request and show the message; the doctor form also
 * refuses "-5" and "0", and omits an empty rate.
 */

type Opened = {
  field: Locator
  submit: Locator
  requests: Request[]
  /** The money figure carried by the intercepted request. */
  figure: (req: Request) => unknown
  /** The element that must show the refusal message. */
  message: Locator
  /** The surface that must stay open on a refusal. */
  surface: Locator
  /** What an untouched save must re-send (edit forms only). */
  stored?: { sends: number }
}

// On a loaded host a click on the submit button is occasionally lost (the
// dialog stays as typed and nothing is sent, in a different case each run; seen
// with repeat-each=3, never twice in the same case, and never on a rerun of the
// same case alone). A lost click has no payload, so it cannot pass a guard by
// accident, and every case is a fresh page with fresh data, so a retry is
// sound. A retried case is reported as "flaky" by Playwright, never as passed.
test.describe.configure({ retries: 2 })

const cleanups: Array<() => Promise<void>> = []
test.afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch((e) => console.log('CLEANUP_FAILED', String(e)))
})

const tag = () => `${Date.now()}${Math.floor(Math.random() * 1000)}`
const tabs = (page: Page) => page.getByRole('navigation', { name: 'Tabs' })
const submitIn = (scope: Locator) => scope.getByRole('button', { name: /^(guardar|crear)/i }).last()

function watch(page: Page, match: (r: Request) => boolean) {
  const requests: Request[] = []
  page.on('request', (r) => {
    if (r.method() !== 'GET' && match(r)) requests.push(r)
  })
  return requests
}

async function newPatient(prefix: string) {
  const lastName = `${prefix}${tag()}`
  const patient = await api('POST', '/patients', { firstName: 'E2E', lastName })
  return { id: patient.id as string, lastName }
}

// ------------------------------------------------------------------- openers

async function openBudgetCreate(page: Page): Promise<Opened> {
  const { id, lastName } = await newPatient('PresMonto')
  await page.goto(`/patients/${id}`)
  await expect(page.getByRole('heading', { name: new RegExp(lastName), level: 1 })).toBeVisible()
  await tabs(page).getByRole('button', { name: 'Presupuestos' }).click()
  await page.getByRole('button', { name: /nuevo presupuesto/i }).first().click()
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Nuevo Presupuesto', level: 2 }) })
  await expect(form).toBeVisible()
  await form.locator('input[name="items.0.description"]').fill(`Item ${tag()}`)
  const requests = watch(page, (r) => r.url().endsWith(`/patients/${id}/budgets`))
  return {
    field: form.locator('input[name="items.0.unitPrice"]'),
    submit: submitIn(form),
    requests,
    figure: (r) => r.postDataJSON().items[0].unitPrice,
    message: form.getByText(MONEY_INVALID),
    surface: form,
  }
}

async function budgetWithItem(unitPrice: number) {
  const patient = await newPatient('PresDet')
  const budget = await api('POST', `/patients/${patient.id}/budgets`, {
    status: 'APPROVED',
    items: [{ description: `Item ${tag()}`, quantity: 1, unitPrice }],
  })
  return { patient, budgetId: budget.id as string }
}

async function gotoBudget(page: Page, patientId: string, budgetId: string) {
  await page.goto(`/patients/${patientId}/budgets/${budgetId}`)
  await expect(page.getByRole('heading', { name: 'Detalles del presupuesto', level: 2 })).toBeVisible()
}

async function openBudgetItemEdit(page: Page): Promise<Opened> {
  const { patient, budgetId } = await budgetWithItem(1234.5)
  await gotoBudget(page, patient.id, budgetId)
  await page.getByRole('button', { name: 'Editar', exact: true }).first().click()
  const field = page.getByRole('textbox', { name: 'Precio unitario' })
  await expect(field).toHaveCount(1)
  await expect(field).toHaveValue('1234.5')
  const editor = field.locator('xpath=ancestor::div[.//button[normalize-space()="Guardar"]][1]')
  const requests = watch(page, (r) => r.url().includes(`/budgets/${budgetId}/items/`))
  return {
    field,
    submit: editor.getByRole('button', { name: 'Guardar', exact: true }),
    requests,
    figure: (r) => r.postDataJSON().unitPrice,
    message: page.getByRole('alert').getByText(MONEY_INVALID),
    surface: field,
    stored: { sends: 1234.5 },
  }
}

async function openBudgetItemNew(page: Page): Promise<Opened> {
  const { patient, budgetId } = await budgetWithItem(100)
  await gotoBudget(page, patient.id, budgetId)
  await page.getByRole('button', { name: 'Agregar ítem' }).click()
  await page.getByPlaceholder('Ej: Extracción molar superior').fill(`Nuevo ${tag()}`)
  const field = page.getByRole('textbox', { name: 'Precio unitario' })
  await expect(field).toHaveCount(1)
  const requests = watch(page, (r) => r.url().endsWith(`/budgets/${budgetId}/items`))
  return {
    field,
    submit: page.getByRole('button', { name: 'Agregar ítem' }),
    requests,
    figure: (r) => r.postDataJSON().unitPrice,
    message: page.getByRole('alert').getByText(MONEY_INVALID),
    surface: field,
  }
}

async function openLabworkCreate(page: Page): Promise<Opened> {
  const { lastName } = await newPatient('LabMonto')
  await page.goto('/labworks')
  await expect(page.getByRole('heading', { name: 'Trabajos de Laboratorio', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /nuevo trabajo/i }).first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByPlaceholder('Buscar paciente por nombre...').fill(lastName)
  await dialog.getByText(`E2E ${lastName}`, { exact: true }).click()
  await dialog.locator('#lab').fill(`Lab ${tag()}`)
  await dialog.locator('#date').fill('2026-12-01')
  const requests = watch(page, (r) => r.url().endsWith('/api/labworks'))
  return {
    field: dialog.locator('#price'),
    submit: submitIn(dialog),
    requests,
    figure: (r) => r.postDataJSON().price,
    message: dialog.getByText(MONEY_INVALID),
    surface: dialog,
  }
}

async function openLabworkEdit(page: Page): Promise<Opened> {
  const { id } = await newPatient('LabEdit')
  const lab = `Lab ${tag()}`
  const created = await api('POST', '/labworks', {
    patientId: id,
    lab,
    date: new Date('2026-12-01T12:00:00Z').toISOString(),
    price: 2500.5,
  })
  await page.goto('/labworks')
  await expect(page.getByRole('heading', { name: 'Trabajos de Laboratorio', exact: true })).toBeVisible()
  const card = page.getByText(lab, { exact: true }).locator('xpath=ancestor::div[contains(@class, "rounded-xl")][1]')
  await card.getByRole('button', { name: 'Editar' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const field = dialog.locator('#price')
  await expect(field).toHaveValue('2500.5')
  const requests = watch(page, (r) => r.url().endsWith(`/api/labworks/${created.id}`))
  return {
    field,
    submit: submitIn(dialog),
    requests,
    figure: (r) => r.postDataJSON().price,
    message: dialog.getByText(MONEY_INVALID),
    surface: dialog,
    stored: { sends: 2500.5 },
  }
}

async function openExpenseCreate(page: Page): Promise<Opened> {
  await page.goto('/expenses')
  await expect(page.getByRole('heading', { name: 'Gastos', exact: true, level: 1 })).toBeVisible()
  await page.getByRole('button', { name: /nuevo gasto/i }).first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await dialog.locator('#issuer').fill(`Prov ${tag()}`)
  await dialog.locator('#date').fill('2026-12-01')
  const requests = watch(page, (r) => r.url().endsWith('/api/expenses'))
  return {
    field: dialog.locator('#amount'),
    submit: submitIn(dialog),
    requests,
    figure: (r) => r.postDataJSON().amount,
    message: dialog.getByText(MONEY_INVALID),
    surface: dialog,
  }
}

async function openExpenseEdit(page: Page): Promise<Opened> {
  const issuer = `Prov ${tag()}`
  const created = await api('POST', '/expenses', {
    issuer,
    date: new Date('2026-12-01T12:00:00Z').toISOString(),
    amount: 2500.5,
  })
  await page.goto('/expenses')
  await expect(page.getByRole('heading', { name: 'Gastos', exact: true, level: 1 })).toBeVisible()
  const card = page.getByText(issuer, { exact: true }).locator('xpath=ancestor::div[contains(@class, "rounded-xl")][1]')
  await card.getByRole('button', { name: 'Editar' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const field = dialog.locator('#amount')
  await expect(field).toHaveValue('2500.5')
  const requests = watch(page, (r) => r.url().endsWith(`/api/expenses/${created.id}`))
  return {
    field,
    submit: submitIn(dialog),
    requests,
    figure: (r) => r.postDataJSON().amount,
    message: dialog.getByText(MONEY_INVALID),
    surface: dialog,
    stored: { sends: 2500.5 },
  }
}

const API_BASE = process.env.VITE_API_URL || 'http://localhost:5001'

/**
 * Doctors count against the tenant's plan limit (10), and the shared e2e tenant
 * is full in the whole-suite run. The create cases therefore run in their own
 * fresh tenant (registered through the public endpoint, the way
 * users-last-owner.spec.ts does), so nothing is ever created in, or has to be
 * released from, the shared one.
 */
async function loginAsFreshTenant(page: Page) {
  const runId = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const res = await fetch(`${API_BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `doc726-${runId}@example.com`,
      password: 'E2ePassword123!',
      firstName: 'E2E',
      lastName: 'Runner',
      clinicName: `E2E Doctor 726 ${runId}`,
      clinicSlug: `e2e-doc726-${runId}`,
    }),
  })
  if (!res.ok) throw new Error(`register failed (${res.status}): ${await res.text()}`)
  const { user, accessToken, refreshToken } = await res.json()
  const auth = JSON.stringify({ state: { user, accessToken, refreshToken, isAuthenticated: true }, version: 0 })
  // Added after the authed fixture's script, so it runs later and wins.
  await page.addInitScript((value) => window.sessionStorage.setItem('dental-auth', value), auth)
}

async function openDoctorCreate(page: Page): Promise<Opened> {
  const lastName = `Doc${tag()}`
  await loginAsFreshTenant(page)
  await page.goto('/doctors')
  await page.getByRole('button', { name: /nuevo doctor|agregar doctor/i }).first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByPlaceholder('Juan').fill('E2E')
  await dialog.getByPlaceholder('Pérez').fill(lastName)
  const requests = watch(page, (r) => r.url().endsWith('/api/doctors'))
  return {
    field: dialog.locator('#doctor-hourlyRate'),
    submit: submitIn(dialog),
    requests,
    figure: (r) => r.postDataJSON().hourlyRate,
    message: dialog.getByText(MONEY_INVALID),
    surface: dialog,
  }
}

async function openDoctorEdit(page: Page): Promise<Opened> {
  // Reuse a doctor of the shared tenant (it is at its plan cap, so none can be
  // added). Only a tenant with no doctor at all gets one created.
  const list = await api('GET', '/doctors')
  const doctors = (Array.isArray(list) ? list : list.doctors) as Array<{
    id: string
    lastName: string
    isActive?: boolean
    hourlyRate?: number | string | null
  }>
  const doctor =
    doctors.find((d) => d.isActive !== false) ??
    (await api('POST', '/doctors', {
      firstName: 'E2E',
      lastName: `Doc${tag()}`,
      workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'],
    }))
  const original = doctor.hourlyRate == null ? null : Number(doctor.hourlyRate)
  // Leave the shared doctor as found, whatever the case saved over its rate.
  cleanups.push(async () => {
    await api('PUT', `/doctors/${doctor.id}`, { hourlyRate: original })
  })
  await api('PUT', `/doctors/${doctor.id}`, { hourlyRate: 1234.5 })
  await page.goto('/doctors')
  const row = page.getByRole('row').filter({ hasText: doctor.lastName })
  await row.getByRole('button', { name: 'Editar' }).first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const field = dialog.locator('#doctor-hourlyRate')
  await expect(field).toHaveValue('1234.5')
  const requests = watch(page, (r) => r.url().endsWith(`/api/doctors/${doctor.id}`))
  return {
    field,
    submit: submitIn(dialog),
    requests,
    figure: (r) => r.postDataJSON().hourlyRate,
    message: dialog.getByText(MONEY_INVALID),
    surface: dialog,
    stored: { sends: 1234.5 },
  }
}

// --------------------------------------------------------------------- cases

const slug = (s: string) => s.replace(/[^0-9a-z]/gi, '_') || 'empty'

type Form = {
  name: string
  open: (page: Page) => Promise<Opened>
  sent: Array<[string, number]>
  refused: string[]
  edit?: boolean
}

const SENT_ALL: Array<[string, number]> = [
  ['1.500,00', 1500],
  ['1500', 1500],
  ['1500.50', 1500.5],
]
const SENT_EDIT: Array<[string, number]> = [
  ['1.500,00', 1500],
  ['1500.50', 1500.5],
]

const forms: Form[] = [
  { name: 'budget create', open: openBudgetCreate, sent: SENT_ALL, refused: ['1,500', '1e3'] },
  { name: 'budget item edit', open: openBudgetItemEdit, sent: SENT_EDIT, refused: ['1,500', '-5', ''], edit: true },
  { name: 'budget item new', open: openBudgetItemNew, sent: SENT_ALL, refused: ['1,500', '-5', ''] },
  { name: 'labwork create', open: openLabworkCreate, sent: SENT_ALL, refused: ['1,500', '1e3'] },
  { name: 'labwork edit', open: openLabworkEdit, sent: SENT_EDIT, refused: ['1,500'], edit: true },
  { name: 'expense create', open: openExpenseCreate, sent: SENT_ALL, refused: ['1,500', '1e3'] },
  { name: 'expense edit', open: openExpenseEdit, sent: SENT_EDIT, refused: ['1,500'], edit: true },
  { name: 'doctor create', open: openDoctorCreate, sent: SENT_ALL, refused: ['1,500', '1e3', '-5'] },
  { name: 'doctor edit', open: openDoctorEdit, sent: SENT_EDIT, refused: ['1,500'], edit: true },
]

for (const form of forms) {
  test.describe(`${form.name}: money is read as typed (#726)`, () => {
    for (const [typed, expected] of form.sent) {
      test(`"${typed}" is sent as ${expected}`, async ({ authedPage: page }) => {
        const o = await form.open(page)
        await typeOver(o.field, typed)
        const shown = await o.field.inputValue()
        await page.screenshot({ path: `${SHOTS}/726p2-${slug(form.name)}-${slug(typed)}-typed.png`, fullPage: true })
        await o.submit.click()
        await expect.poll(() => o.requests.length, { timeout: 5000 }).toBeGreaterThan(0)
        const figure = o.figure(o.requests[0])
        console.log(`[${form.name}] TYPED: ${JSON.stringify(typed)} FIELD_SHOWS: ${JSON.stringify(shown)}`)
        console.log(`[${form.name}] REQ_COUNT: ${o.requests.length} PAYLOAD: ${JSON.stringify(o.requests[0].postDataJSON())}`)

        expect(o.requests).toHaveLength(1)
        expect(figure).toBe(expected)
      })
    }

    for (const typed of form.refused) {
      test(`"${typed}" is refused with the message, no request`, async ({ authedPage: page }) => {
        const o = await form.open(page)
        await typeOver(o.field, typed)
        await o.submit.click()
        await page.waitForTimeout(1000)
        console.log(`[${form.name}] REFUSED_TYPED: ${JSON.stringify(typed)} REQ_COUNT: ${o.requests.length}`)
        await page.screenshot({ path: `${SHOTS}/726p2-${slug(form.name)}-refused-${slug(typed)}.png`, fullPage: true })

        expect(o.requests).toHaveLength(0)
        await expect(o.message).toBeVisible()
        await expect(o.surface).toBeVisible()
      })
    }

    if (form.edit) {
      test('an untouched save re-sends the stored figure', async ({ authedPage: page }) => {
        const o = await form.open(page)
        const shown = await o.field.inputValue()
        await o.submit.click()
        await expect.poll(() => o.requests.length, { timeout: 5000 }).toBeGreaterThan(0)
        console.log(`[${form.name}] UNTOUCHED FIELD_SHOWS: ${JSON.stringify(shown)} REQ_COUNT: ${o.requests.length} PAYLOAD: ${JSON.stringify(o.requests[0].postDataJSON())}`)

        expect(o.requests).toHaveLength(1)
        expect(o.figure(o.requests[0])).toBe(o.stored!.sends)
      })
    }
  })
}

// ------------------------------------------------------- form-specific extras

test.describe('doctor hourly rate is optional and positive (#726)', () => {
  test('an empty rate is omitted from the payload', async ({ authedPage: page }) => {
    const o = await openDoctorCreate(page)
    await expect(o.field).toHaveValue('')
    await o.submit.click()
    await expect.poll(() => o.requests.length, { timeout: 5000 }).toBeGreaterThan(0)
    const payload = o.requests[0].postDataJSON()
    console.log(`[doctor create] EMPTY REQ_COUNT: ${o.requests.length} PAYLOAD: ${JSON.stringify(payload)}`)

    expect(o.requests).toHaveLength(1)
    expect('hourlyRate' in payload).toBe(false)
  })

  test('"0" shows the positive-number message, no request', async ({ authedPage: page }) => {
    const o = await openDoctorCreate(page)
    await typeOver(o.field, '0')
    await o.submit.click()
    await page.waitForTimeout(1000)
    console.log(`[doctor create] ZERO REQ_COUNT: ${o.requests.length}`)

    expect(o.requests).toHaveLength(0)
    await expect(o.surface.getByText('Debe ser un número positivo')).toBeVisible()
    await expect(o.message).toHaveCount(0)
  })
})

test.describe('display follows the parser (#726)', () => {
  test('budget form total is 1500 for "1.500,00" and 0 for "1,500"', async ({ authedPage: page }) => {
    const o = await openBudgetCreate(page)
    const total = o.surface.locator('span.text-lg.font-semibold')
    await typeOver(o.field, '1.500,00')
    const shownGood = await total.textContent()
    await page.screenshot({ path: `${SHOTS}/726p2-budget-total-1500.png`, fullPage: true })
    await typeOver(o.field, '1,500')
    const shownBad = await total.textContent()
    console.log(`[budget create] TOTAL_FOR "1.500,00": ${JSON.stringify(shownGood)} TOTAL_FOR "1,500": ${JSON.stringify(shownBad)}`)

    expect(shownGood).toMatch(/1,500\.00$/)
    expect(shownBad).toMatch(/\s0\.00$/)
  })

  test('labwork paid checkbox hides for "1.500,00" on a linked patient and shows for "0"', async ({ authedPage: page }) => {
    const o = await openLabworkCreate(page)
    const paid = o.surface.getByRole('checkbox', { name: 'Pagado' })
    await typeOver(o.field, '0')
    const shownZero = await paid.count()
    await typeOver(o.field, '1.500,00')
    const shownBig = await paid.count()
    console.log(`[labwork create] PAID_CHECKBOX_COUNT for "0": ${shownZero} for "1.500,00": ${shownBig}`)
    await page.screenshot({ path: `${SHOTS}/726p2-labwork-paid-hidden.png`, fullPage: true })

    expect(shownZero).toBe(1)
    expect(shownBig).toBe(0)
  })
})
