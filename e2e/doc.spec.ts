// A document opens by its ID, stays identifiable while scrolling, and is findable.
import { test, expect } from '@playwright/test'
import { appConfig, firstDoc, searchTermsFrom, watchFailures, type KbDoc } from './helpers'

let doc: KbDoc

test.beforeAll(async ({ request }) => {
  const { namespace } = await appConfig(request)
  const found = await firstDoc(request, namespace, 'CASE_RECORD')
  test.skip(!found, `the ${namespace} corpus holds no CASE_RECORD to open`)
  doc = found!
})

test('a case opens by its document ID', async ({ page, baseURL }) => {
  const failures = watchFailures(page, new URL(baseURL!).pathname)
  await page.goto(`doc/${doc.document_id}`, { waitUntil: 'networkidle' })
  const h1 = page.locator('h1').first()
  await expect(h1).toBeVisible()
  if (doc.data.title) await expect(h1).toContainText(doc.data.title.slice(0, 40))
  expect(failures.list).toEqual([])
})

test('the identity strip stays on screen when the document is scrolled', async ({ page }) => {
  await page.goto(`doc/${doc.document_id}`, { waitUntil: 'networkidle' })
  await expect(page.locator('h1').first()).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  const strip = page.getByRole('region', { name: 'Current document' })
  await expect(strip).toBeVisible()
  if (doc.data.case_number != null) await expect(strip).toContainText(String(doc.data.case_number))
})

test('the identity strip jumps back to the top', async ({ page }) => {
  await page.goto(`doc/${doc.document_id}`, { waitUntil: 'networkidle' })
  await expect(page.locator('h1').first()).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  const strip = page.getByRole('region', { name: 'Current document' })
  await expect(strip).toBeVisible()
  await strip.getByRole('button', { name: 'Jump to top' }).click()
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
  await expect(page.locator('h1').first()).toBeInViewport()
  await expect(strip).toBeHidden()
})

test('the identity strip starts with Back, then Top, then the handle', async ({ page }) => {
  await page.goto(`doc/${doc.document_id}`, { waitUntil: 'networkidle' })
  await expect(page.locator('h1').first()).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  const strip = page.getByRole('region', { name: 'Current document' })
  await expect(strip).toBeVisible()
  const names = await strip.getByRole('button').evaluateAll(bs => bs.map(b => b.getAttribute('aria-label')))
  expect(names.slice(0, 2)).toEqual(['Back', 'Jump to top'])
  const back = await strip.getByRole('button', { name: 'Back' }).boundingBox()
  const handle = await strip.getByText(doc.data.case_number != null ? `CASE-${doc.data.case_number}` : 'CASE_RECORD', { exact: true }).boundingBox()
  expect(back!.x).toBeLessThan(handle!.x)
})

test('the identity strip goes back to the page the document was opened from', async ({ page }) => {
  const terms = searchTermsFrom(doc.data.title ?? '')
  test.skip(!terms, 'the case title has no searchable words')
  await page.goto(`search?q=${encodeURIComponent(terms)}`, { waitUntil: 'networkidle' })
  await page.locator(`main a[href$="/doc/${doc.document_id}"]`).first().click()
  await expect(page.locator('h1').first()).toBeVisible()
  // An in-app click has no page load to wait for, and the case keeps growing as
  // its thread and relationships arrive: one scroll made too early leaves the
  // header in view. Settle, then scroll until the strip shows.
  await page.waitForLoadState('networkidle')
  const strip = page.getByRole('region', { name: 'Current document' })
  await expect(async () => {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    await expect(strip).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 15_000 })
  await strip.getByRole('button', { name: 'Back' }).click()
  await expect(page).toHaveURL(/\/search\?q=/)
})

test('the identity strip goes to the start page from a document opened by link', async ({ page, baseURL }) => {
  await page.goto(`doc/${doc.document_id}`, { waitUntil: 'networkidle' })
  await expect(page.locator('h1').first()).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  const strip = page.getByRole('region', { name: 'Current document' })
  await strip.getByRole('button', { name: 'Back' }).click()
  await expect(page).toHaveURL(new URL('.', baseURL!).href)
})

test('a search for words of its title lists the case', async ({ page }) => {
  const terms = searchTermsFrom(doc.data.title ?? '')
  test.skip(!terms, 'the case title has no searchable words')
  await page.goto(`search?q=${encodeURIComponent(terms)}`, { waitUntil: 'networkidle' })
  await expect(page.locator(`main a[href$="/doc/${doc.document_id}"]`).first()).toBeVisible()
})

test('a search with no hits says so', async ({ page }) => {
  const nonsense = 'qzxv-e2e-nohit-7193'
  await page.goto(`search?q=${nonsense}`, { waitUntil: 'networkidle' })
  await expect(page.getByText(`No results for "${nonsense}"`)).toBeVisible()
})
