import { test, expect, type Page } from '@playwright/test'

// The owner account is created on the server (python -m app.cli create-owner), never by the seed.
const OWNER = { username: process.env.E2E_OWNER_USER || 'owner', password: process.env.E2E_OWNER_PASSWORD || '' }

async function login(page: Page, username: string, password: string) {
  await page.goto('/')
  await page.fill('input[placeholder*="username"]', username)
  await page.fill('input[placeholder*="••••••••"]', password)
  await page.keyboard.press('Enter')
}

test.describe('System owner console', () => {
  test.beforeEach(async ({ request }) => {
    // The owner password is never stored in the repository: pass it in E2E_OWNER_PASSWORD.
    test.skip(!OWNER.password, 'Set E2E_OWNER_PASSWORD to run the owner console tests')
    const probe = await request.post('/api/v1/auth/login', { form: OWNER })
    test.skip(!probe.ok(), 'No system owner on this server: run python -m app.cli create-owner')
  })

  test('the owner gets its own console, manages admins and cannot reach school data', async ({ page, browser, request }) => {
    await login(page, OWNER.username, OWNER.password)
    await expect(page.getByText('EduFace AI · System Console')).toBeVisible({ timeout: 15000 })
    await expect(page.getByText('Chủ sở hữu hệ thống').first()).toBeVisible()
    // None of the school app's navigation is there.
    await expect(page.locator('nav[aria-label="Điều hướng chính"]')).toHaveCount(0)

    // F5 restores the session into the console too, never into a school role's screens.
    await page.reload()
    await expect(page.getByText('EduFace AI · System Console')).toBeVisible({ timeout: 15000 })
    await expect(page.getByText('Vai trò: Sinh viên')).toHaveCount(0)
    await expect(page.locator('nav[aria-label="Điều hướng chính"]')).toHaveCount(0)

    // Create an admin, then lock it: its login is refused.
    const stamp = Date.now().toString().slice(-6)
    const username = `e2e_adm${stamp}`
    const password = `E2e@Admin${stamp}!`
    await page.getByRole('tab', { name: 'Quản trị viên' }).click()
    await page.getByRole('button', { name: 'Tạo quản trị viên' }).click()
    const dialog = page.getByRole('dialog', { name: 'Tạo quản trị viên' })
    await dialog.getByLabel('Họ và tên').fill(`E2E Admin ${stamp}`)
    await dialog.getByLabel('Tên đăng nhập').fill(username)
    await dialog.getByLabel('Email').fill(`${username}@e2e.eduface.edu.vn`)
    await dialog.locator('input.font-mono').fill(password)
    await dialog.getByRole('button', { name: 'Tạo tài khoản' }).click()
    const row = page.getByRole('row', { name: new RegExp(username) })
    await expect(row.getByText('Đang hoạt động')).toBeVisible({ timeout: 10000 })

    const asNewAdmin = await request.post('/api/v1/auth/login', { form: { username, password } })
    expect(asNewAdmin.ok()).toBeTruthy()

    await row.getByRole('button', { name: 'Khóa' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Khóa tài khoản' }).click()
    await expect(row.getByText('Đã khóa')).toBeVisible({ timeout: 10000 })
    expect((await request.post('/api/v1/auth/login', { form: { username, password } })).ok()).toBeFalsy()

    // The audit trail records it.
    await page.getByRole('tab', { name: 'Nhật ký kiểm toán' }).click()
    await expect(page.getByText('Khóa quản trị viên').first()).toBeVisible({ timeout: 10000 })

    // Separation of duties: the owner's token is refused on school data.
    const token = (await (await request.post('/api/v1/auth/login', { form: OWNER })).json()).access_token
    const sections = await request.get('/api/v1/academic/sections', { headers: { Authorization: `Bearer ${token}` } })
    expect(sections.status()).toBe(403)

    // The technical log shows every dependency's health and records that refused call.
    await page.getByRole('tab', { name: 'Nhật ký hệ thống' }).click()
    await expect(page.getByText('Mọi thành phần đang hoạt động')).toBeVisible({ timeout: 15000 })
    await expect(page.getByText('Dịch vụ AI')).toBeVisible()
    await page.getByRole('tab', { name: 'Lỗi 4xx' }).click()
    await page.getByPlaceholder('Tìm đường dẫn, mã lỗi, nội dung lỗi, IP…').fill('/academic/sections')
    await page.keyboard.press('Enter')
    const refused = page.getByRole('row', { name: /GET\s*\/api\/v1\/academic\/sections/ }).first()
    await expect(refused).toBeVisible({ timeout: 10000 })
    await refused.click()
    await expect(page.getByText('Chủ sở hữu hệ thống không truy cập dữ liệu học vụ').first()).toBeVisible()

    // An open row stays open through the 10-second auto refresh (it pauses while reading).
    await page.getByRole('tab', { name: 'Tất cả' }).click()
    await page.locator('tbody tr').first().click()
    await expect(page.getByText('Chức năng (route):')).toBeVisible()
    await page.waitForTimeout(11000)
    await expect(page.getByText('Chức năng (route):')).toBeVisible()

    // An ordinary admin cannot open the console, and does not see the owner account.
    const adminContext = await browser.newContext()
    const adminToken = (await (await adminContext.request.post('/api/v1/auth/login', { form: { username: 'admin', password: 'Admin@123456' } })).json()).access_token
    expect((await adminContext.request.get('/api/v1/system/admins', { headers: { Authorization: `Bearer ${adminToken}` } })).status()).toBe(403)
    const listed = await (await adminContext.request.get(`/api/v1/users/?query=${OWNER.username}`, { headers: { Authorization: `Bearer ${adminToken}` } })).json()
    expect(listed.some((u: { role: string }) => u.role === 'OWNER')).toBeFalsy()
    await adminContext.close()
  })
})
