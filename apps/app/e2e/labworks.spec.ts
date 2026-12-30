import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/authed'

/**
 * Covers task #313 — overdue labwork indicator & filter:
 *  - a `destructive` "Atrasado" badge on cards for active, undelivered,
 *    past-due labworks (see isLabworkOverdue in src/lib/labwork-api.ts)
 *  - the "Atrasado" delivery-status filter button (t('labworks.status.overdue'))
 *  - the 5th overdue-count stat card
 *
 * A freshly-registered e2e tenant (see global-setup.ts) has no seeded
 * patients or labworks, so this spec creates a patient first (the
 * labwork form requires one), then a labwork with a past `date` left
 * undelivered, which is sufficient to trigger the overdue badge per
 * isLabworkOverdue's definition.
 */
test.describe('Labworks — overdue indicator & filter', () => {
  test('shows overdue stat card, badge and filter for a past-due labwork', async ({ authedPage: page }) => {
    // Seed a patient — the labwork form requires one to be selected.
    await page.goto('/patients')
    await page.getByRole('button', { name: /nuevo paciente/i }).click()
    const patientDialog = page.getByRole('dialog')
    await expect(patientDialog).toBeVisible()
    await patientDialog.getByPlaceholder('Juan').fill('Overdue')
    await patientDialog.getByPlaceholder('Pérez').fill('E2E')
    await patientDialog.getByRole('button', { name: /crear paciente/i }).click()
    await expect(patientDialog).not.toBeVisible()

    // Now create a labwork dated well in the past, left undelivered, so
    // it renders as overdue.
    await page.goto('/labworks')
    await expect(page.getByRole('heading', { name: 'Trabajos de Laboratorio', exact: true })).toBeVisible()

    await page.getByRole('button', { name: /nuevo trabajo/i }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()

    await dialog.getByPlaceholder('Buscar paciente por nombre...').fill('Overdue')
    await dialog.getByText('Overdue E2E', { exact: true }).click()

    await dialog.locator('#lab').fill('Lab Atrasado E2E')
    await dialog.locator('#date').fill('2020-01-15')

    await dialog.getByRole('button', { name: /crear trabajo/i }).click()
    await expect(dialog).not.toBeVisible()

    // Overdue badge on the card (scoped to the card container so it
    // doesn't collide with the stat card / filter button, which use the
    // same "Atrasado" label).
    const card = page.getByText('Lab Atrasado E2E').locator('xpath=ancestor::div[contains(@class, "rounded-xl")][1]')
    await expect(card.getByText('Atrasado', { exact: true })).toBeVisible()
    // test-results/ is already gitignored — screenshots must never land in
    // a tracked path.
    await page.screenshot({ path: 'test-results/screenshots/labworks-overdue-badge.png', fullPage: true })

    // 5th stat card — overdue count. The stats grid renders 5 cards in
    // order: Total, Por Pagar, Por Entregar, Valor Total, Atrasado.
    const statsCards = page.locator('.grid.grid-cols-2.md\\:grid-cols-5 > div')
    const overdueStat = statsCards.nth(4)
    await expect(overdueStat).toContainText('Atrasado')
    await expect(overdueStat).toContainText('1')

    // Delivery-status filter group: open filters, use the "Atrasado" toggle.
    await page.getByRole('button', { name: /^filtros$/i }).click()
    const overdueFilterButton = page.getByRole('button', { name: 'Atrasado', exact: true })
    await expect(overdueFilterButton).toBeVisible()
    await page.screenshot({ path: 'test-results/screenshots/labworks-filters-and-stats.png', fullPage: true })

    await overdueFilterButton.click()
    await expect(page.getByText('Lab Atrasado E2E')).toBeVisible()
    await page.screenshot({ path: 'test-results/screenshots/labworks-overdue-filter-active.png', fullPage: true })

    // Mutually exclusive with the status filter (task #243-B): selecting
    // overdue must not leave a lifecycle status active.
    const sentButton = page.getByRole('button', { name: 'Enviado', exact: true })
    await expect(sentButton).not.toHaveClass(/bg-amber-50/)
  })
})

/** Screenshot at desktop and phone width, then restore the original viewport. */
async function shootBothWidths(page: Page, name: string, { fullPage = true } = {}) {
  const original = page.viewportSize()!
  for (const [suffix, size] of [
    ['desktop', original],
    ['phone', { width: 390, height: 844 }],
  ] as const) {
    await page.setViewportSize(size)
    await page.screenshot({
      path: `test-results/screenshots/labworks-813-${name}-${suffix}.png`,
      fullPage,
      animations: 'disabled',
    })
  }
  await page.setViewportSize(original)
}

/**
 * Covers task #813 — the page opens on outstanding work, and deleting or
 * restoring a work that charges a patient names the amount and the patient.
 */
test.describe('Labworks — views, receiving and restoring', () => {
  test('receives a priced work, deletes it and restores it from Eliminados', async ({ authedPage: page }) => {
    const lab = 'Lab Vistas E2E'
    const patient = 'Cargo E2E'
    const removeCharge = new RegExp(`Se quitará el cargo de [A-Z]{3}\\s150\\.00 de la cuenta de ${patient}\\.`)
    const addCharge = new RegExp(`Se volverá a sumar el cargo de [A-Z]{3}\\s150\\.00 a la cuenta de ${patient}\\.`)
    const notReceivedHint = 'Si el trabajo ya está terminado, márcalo como Recibido en lugar de eliminarlo.'

    const card = page.getByRole('heading', { name: lab, exact: true }).locator('xpath=ancestor::div[contains(@class, "rounded-xl")][1]')
    const views = page.getByRole('group', { name: 'Vista' })
    const view = (name: string) => views.getByRole('button', { name, exact: true })
    const confirmDialog = page.getByRole('alertdialog')

    await page.goto('/patients')
    await page.getByRole('button', { name: /nuevo paciente/i }).click()
    const patientDialog = page.getByRole('dialog')
    await patientDialog.getByPlaceholder('Juan').fill('Cargo')
    await patientDialog.getByPlaceholder('Pérez').fill('E2E')
    await patientDialog.getByRole('button', { name: /crear paciente/i }).click()
    await expect(patientDialog).not.toBeVisible()

    await page.goto('/labworks')
    await expect(view('Sin recibir')).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: /nuevo trabajo/i }).click()
    const form = page.getByRole('dialog')
    await form.getByPlaceholder('Buscar paciente por nombre...').fill('Cargo')
    await form.getByText(patient, { exact: true }).click()
    await form.locator('#lab').fill(lab)
    await form.locator('#price').fill('150')
    await form.getByRole('button', { name: /crear trabajo/i }).click()
    await expect(form).not.toBeVisible()
    await expect(card).toBeVisible()
    await shootBothWidths(page, 'view-outstanding')

    // Not received yet: the dialog states the charge and suggests receiving it.
    await card.getByRole('button', { name: 'Eliminar', exact: true }).click()
    await expect(confirmDialog).toContainText(removeCharge)
    await expect(confirmDialog).toContainText(notReceivedHint)
    await shootBothWidths(page, 'dialog-delete-not-received', { fullPage: false })
    await confirmDialog.getByRole('button', { name: 'Cancelar' }).click()
    await expect(confirmDialog).not.toBeVisible()

    await card.getByRole('combobox').selectOption('RECEIVED')
    await expect(page.getByText('Trabajo recibido. Ahora está en Recibidos')).toBeVisible()
    await expect(card).toHaveCount(0)

    await view('Recibidos').click()
    await expect(view('Recibidos')).toHaveAttribute('aria-pressed', 'true')
    await expect(card).toBeVisible()
    await shootBothWidths(page, 'view-received')

    await view('Todos').click()
    await expect(card).toBeVisible()
    await shootBothWidths(page, 'view-all')

    await view('Recibidos').click()
    await card.getByRole('button', { name: 'Eliminar', exact: true }).click()
    await expect(confirmDialog).toContainText(removeCharge)
    await expect(confirmDialog).not.toContainText(notReceivedHint)
    await shootBothWidths(page, 'dialog-delete-received', { fullPage: false })
    await confirmDialog.getByRole('button', { name: 'Eliminar', exact: true }).click()
    await expect(confirmDialog).not.toBeVisible()
    await expect(card).toHaveCount(0)

    await view('Eliminados').click()
    await expect(card).toBeVisible()
    await shootBothWidths(page, 'view-deleted')

    await card.getByRole('button', { name: 'Restaurar', exact: true }).click()
    await expect(confirmDialog).toContainText(addCharge)
    await shootBothWidths(page, 'dialog-restore', { fullPage: false })
    await confirmDialog.getByRole('button', { name: 'Restaurar', exact: true }).click()
    await expect(confirmDialog).not.toBeVisible()
    await expect(page.getByText('Trabajo de laboratorio restaurado')).toBeVisible()
    await expect(card).toHaveCount(0)

    await view('Recibidos').click()
    await expect(card).toBeVisible()
    await expect(card.getByRole('combobox')).toHaveValue('RECEIVED')
  })
})
