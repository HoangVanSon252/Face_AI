import { test, expect, request, type Page } from '@playwright/test'
import { Api } from './support/api'
import { BASE_URL } from './support/env'

async function login(page: Page, username: string, password: string) {
  await page.fill('input[placeholder*="username"]', username)
  await page.fill('input[placeholder*="••••••••"]', password)
  await page.keyboard.press('Enter')
}

const SHOTS = process.env.E2E_SHOTS

test.describe('Room scanner (kiosk)', () => {
  test('admin creates a scanner, a phone pairs, idles, reports online and exits only with the PIN', async ({ page, browser }) => {
    const stamp = Date.now().toString(36).slice(-5).toUpperCase()
    const name = `E2E máy quét ${stamp}`
    const room = `E2E-${stamp}`

    // The room picker lists only rooms of ca học: give one ca học a room of its own
    // (no weekly slot, so no session ever opens there and the phone stays idle).
    const admin = await Api.login('admin', 'Admin@123456')
    const [courses, semesters, lecturers] = await Promise.all([
      admin.get<Array<{ id: number }>>('/api/v1/academic/courses'),
      admin.get<Array<{ id: number }>>('/api/v1/academic/semesters'),
      admin.get<Array<{ id: number }>>('/api/v1/users/?role=LECTURER&limit=1'),
    ])
    const section = await admin.post<{ id: number }>('/api/v1/academic/sections', {
      section_code: room, course_id: courses.body[0].id, semester_id: semesters.body[0].id,
      lecturer_id: lecturers.body[0].id, room,
    })
    expect(section.status).toBe(201)
    try {

    await page.goto('/dashboard')
    await login(page, 'admin', 'Admin@123456')
    await page.locator('aside').getByText('Máy quét phòng học').click()
    await expect(page).toHaveURL(/\/admin\/scanners$/)
    await page.getByRole('button', { name: 'Thêm máy quét' }).click()
    await page.getByLabel('Tên máy').fill(name)
    await page.getByLabel('Phòng học').selectOption(room)
    await page.getByLabel(/Mã PIN thoát/).fill('2468')
    await page.getByRole('button', { name: 'Tạo và lấy mã ghép nối' }).click()
    const code = (await page.getByTestId('pairing-code').innerText()).trim()
    expect(code).toMatch(/^\d{6}$/)
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/scanner-pairing.png` })
    await page.keyboard.press('Escape')

    // The phone: no user account, only the pairing code.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['camera'] })
    const kiosk = await phone.newPage()
    await kiosk.goto('/kiosk')
    await expect(kiosk.getByText('Máy quét điểm danh')).toBeVisible()
    await kiosk.getByLabel('Mã ghép nối').fill('000000')
    await kiosk.getByRole('button', { name: 'Ghép nối thiết bị' }).click()
    await expect(kiosk.getByText(/không đúng hoặc đã hết hạn/)).toBeVisible()
    await kiosk.getByLabel('Mã ghép nối').fill(code)
    await kiosk.getByRole('button', { name: 'Ghép nối thiết bị' }).click()
    await kiosk.getByText('Chạm để bắt đầu').click()
    // No session open in this room: clock + waiting state, no camera.
    await expect(kiosk.getByText('Chưa mở điểm danh')).toBeVisible()
    await expect(kiosk.getByText(`Phòng ${room}`)).toBeVisible()
    if (SHOTS) await kiosk.screenshot({ path: `${SHOTS}/kiosk-idle.png` })

    // A reload keeps the device paired (token survives, no login screen).
    await kiosk.reload()
    await expect(kiosk.getByText('Chạm để bắt đầu')).toBeVisible()

    // Admin sees it online from the heartbeat.
    const row = page.getByRole('row').filter({ hasText: name })
    await expect(row.getByText('Trực tuyến')).toBeVisible({ timeout: 15_000 })

    // Exit needs a 3 s hold, then the PIN; a wrong PIN is refused.
    const corner = kiosk.getByRole('button', { name: /giữ 3 giây để thoát/ })
    await corner.hover()
    await kiosk.mouse.down()
    await kiosk.waitForTimeout(3300)
    await kiosk.mouse.up()
    await kiosk.getByLabel('Mã PIN').fill('1111')
    await kiosk.getByRole('button', { name: 'Thoát', exact: true }).click()
    await expect(kiosk.getByText('Mã PIN không đúng')).toBeVisible()
    await kiosk.getByLabel('Mã PIN').fill('2468')
    await kiosk.getByRole('button', { name: 'Thoát', exact: true }).click()
    await expect(kiosk.getByRole('button', { name: 'Ghép nối thiết bị' })).toBeVisible()
    await phone.close()

    // Clean up.
    await expect(row.getByText(/Ngoại tuyến|Chưa ghép nối/)).toBeVisible({ timeout: 15_000 })
    await row.getByRole('button', { name: `Xóa ${name}` }).click()
    await page.getByRole('button', { name: 'Xóa', exact: true }).click()
    await expect(page.getByRole('row').filter({ hasText: name })).toHaveCount(0)
    } finally {
      await admin.delete(`/api/v1/academic/sections/${section.body.id}`)
      await admin.dispose()
    }
  })

  test('lecturer live session shows the room scanner instead of a camera', async ({ page }) => {
    const teacher = await Api.login('teacher', 'Teacher@123456')
    const sessions = await teacher.get<Array<{ id: number; status: string; section_id: number }>>('/api/v1/sessions')
    const live = sessions.body.find((s) => s.status === 'OPEN')
    test.skip(!live, 'no open session for the lecturer')
    const scanners = await teacher.get<{ room: string }>(`/api/v1/scanners/for-session/${live!.id}`)
    const room = scanners.body.room

    // A scanner in that room, paired and sending one heartbeat.
    const admin = await Api.login('admin', 'Admin@123456')
    const created = await admin.post<{ id: number; pairing_code: string }>('/api/v1/scanners', { name: 'E2E máy quét GV', room, exit_pin: '2468' })
    expect(created.status).toBe(201)
    const phone = await Api.anonymous()
    const paired = await phone.post<{ device_token: string }>('/api/v1/kiosk/pair', { code: created.body.pairing_code })
    expect(paired.status).toBe(200)
    const ctx = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { 'X-Device-Token': paired.body.device_token } })
    try {
      const state = await ctx.get('/api/v1/kiosk/state?battery=64')
      expect((await state.json()).session?.id).toBe(live!.id)

      await page.goto('/dashboard')
      await login(page, 'teacher', 'Teacher@123456')
      await page.locator('aside').getByText('Duyệt điểm danh').waitFor()
      await page.goto(`/sessions/${live!.id}/live`)
      const panel = page.getByTestId('scanner-status')
      await expect(panel).toBeVisible()
      await expect(panel.getByText('E2E máy quét GV')).toBeVisible()
      await expect(panel.getByText('Trực tuyến')).toBeVisible()
      await expect(panel.getByText('64%')).toBeVisible()
      await expect(page.locator('video')).toHaveCount(0)
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/live-scanner.png`, fullPage: true })
    } finally {
      await ctx.dispose()
      await admin.delete(`/api/v1/scanners/${created.body.id}`)
      await Promise.all([teacher.dispose(), admin.dispose(), phone.dispose()])
    }
  })
})
