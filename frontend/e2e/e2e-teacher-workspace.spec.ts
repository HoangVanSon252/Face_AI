import { test, expect, type Page } from '@playwright/test'

async function login(page: Page, username: string, password: string) {
  await page.fill('input[placeholder*="username"]', username)
  await page.fill('input[placeholder*="••••••••"]', password)
  await page.keyboard.press('Enter')
}

const SHOTS = process.env.E2E_SHOTS

test.describe('Lecturer workspace', () => {
  test('menu, review queue, attendance alerts, account and role limits', async ({ page }) => {
    await page.goto('/dashboard')
    await login(page, 'teacher', 'Teacher@123456')
    const nav = page.locator('aside')
    await expect(nav.getByText('Duyệt điểm danh')).toBeVisible()
    await expect(nav.getByText('Cảnh báo chuyên cần')).toBeVisible()

    // Review queue across all sessions.
    await nav.getByText('Duyệt điểm danh').click()
    await expect(page).toHaveURL(/\/teaching\/review$/)
    await expect(page.getByRole('heading', { name: 'Duyệt điểm danh' })).toBeVisible()
    await expect(page.getByText(/lượt chờ duyệt/)).toBeVisible()
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/review.png`, fullPage: true })

    // Attendance alerts per section, with a threshold switch.
    await nav.getByText('Cảnh báo chuyên cần').click()
    await expect(page).toHaveURL(/\/teaching\/alerts$/)
    await expect(page.getByText('INT1340-01 ·').first()).toBeVisible()
    await expect(page.getByText(/Chưa đăng ký khuôn mặt \(\d+\)/).first()).toBeVisible()
    await page.getByRole('button', { name: '30%' }).click()
    await expect(page.getByText('Sinh viên vắng ≥ 30%')).toBeVisible()
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/alerts.png`, fullPage: true })

    // Lecturers do not register faces.
    await page.goto('/face-registration')
    await expect(page).not.toHaveURL(/face-registration/)

    // Account page from the avatar; a wrong current password is refused.
    await page.getByRole('button', { name: 'Tài khoản và đổi mật khẩu' }).click()
    await expect(page).toHaveURL(/\/account$/)
    await page.getByLabel('Mật khẩu hiện tại').fill('not-my-password')
    await page.getByLabel('Mật khẩu mới', { exact: true }).fill('Short1')
    await expect(page.getByText('Tối thiểu 12 ký tự')).toBeVisible()
    await page.getByLabel('Mật khẩu mới', { exact: true }).fill('Another-Valid-Pass-2026')
    await page.getByLabel('Nhập lại mật khẩu mới').fill('Another-Valid-Pass-2026')
    await page.getByRole('button', { name: 'Đổi mật khẩu', exact: true }).click()
    await expect(page.getByText('Mật khẩu hiện tại không đúng')).toBeVisible()
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/account.png`, fullPage: true })
  })
})
