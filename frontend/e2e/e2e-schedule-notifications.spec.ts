import { test, expect, type APIRequestContext, type Page } from '@playwright/test'

async function login(page: Page, username: string, password: string) {
  await page.fill('input[placeholder*="username"]', username)
  await page.fill('input[placeholder*="••••••••"]', password)
  await page.keyboard.press('Enter')
}

async function token(request: APIRequestContext, username: string, password: string): Promise<string> {
  const response = await request.post('/api/v1/auth/login', { form: { username, password } })
  expect(response.ok()).toBeTruthy()
  return (await response.json()).access_token
}

test.describe('Ca học detail, timetable and realtime notifications', () => {
  test('ca hoc shows its classes, head count and campus-time sessions; students are notified live', async ({ page, browser, request }) => {
    const admin = { Authorization: `Bearer ${await token(request, 'admin', 'Admin@123456')}` }
    const stamp = Date.now().toString().slice(-6)
    const post = async (path: string, data: object) => {
      const response = await request.post(path, { headers: admin, data })
      expect(response.ok(), `${path} -> ${response.status()}`).toBeTruthy()
      return response.json()
    }
    const semester = await post('/api/v1/academic/semesters', { code: `ZE2EPW${stamp}`, name: 'Playwright', start_date: '2026-09-01', end_date: '2027-01-31', status: 'PLANNED' })
    const course = await post('/api/v1/academic/courses', { course_code: `ZE2EPW${stamp}`, course_name: `Môn PW ${stamp}`, credits: 3 })
    const section = await post('/api/v1/academic/sections', { section_code: `ZE2EPW-CA${stamp}`, course_id: course.id, semester_id: semester.id, lecturer_id: 2, room: 'B-201' })
    await request.post(`/api/v1/academic/sections/${section.id}/classes/D26QTKD01`, { headers: admin })
    await post(`/api/v1/sections/${section.id}/sessions/batch`, { days_of_week: [0], start_time: '07:30', end_time: '09:30', late_minutes: 15, start_date: '2026-09-01', end_date: '2027-01-31', total_sessions: 3 })

    try {
      // Student is signed in elsewhere and receives the change without reloading.
      const studentContext = await browser.newContext()
      const studentPage = await studentContext.newPage()
      await studentPage.goto('/')
      const signedIn = studentPage.waitForResponse((r) => r.url().includes('/auth/ws-ticket') && r.ok())
      await login(studentPage, 'student', 'Student@123456')
      await signedIn
      await studentPage.waitForTimeout(1000)

      await page.goto('/')
      await login(page, 'teacher', 'Teacher@123456')
      await expect(page).toHaveURL(/\/dashboard$/)
      await expect(page.getByRole('button', { name: 'Nhật ký kiểm toán' })).toHaveCount(0)

      await page.goto(`/subjects?course=${course.id}&section=${section.id}`)
      await expect(page.getByText('Lớp trong ca học')).toBeVisible({ timeout: 15000 })
      await expect(page.getByText('D26QTKD01').first()).toBeVisible()
      // Head count comes from the live roster, not a hard-coded number (the class grows over time).
      const overview = await (await request.get(`/api/v1/academic/sections/${section.id}/overview`, { headers: admin })).json()
      const klass = overview.classes.find((c: { code: string }) => c.code === 'D26QTKD01')
      await expect(page.getByText(`${klass.student_count} SV`).first()).toBeVisible()
      await page.getByRole('tab', { name: /Lịch buổi/ }).click()
      // 07:30 entered as campus time is shown as 07:30, not shifted by the UTC offset.
      await expect(page.getByText('07:30–09:30').first()).toBeVisible()

      await page.getByRole('button', { name: 'Thêm buổi' }).click()
      await page.fill('input[placeholder="Để trống: Buổi N"]', 'Buổi bù PW')
      await page.locator('input[type="date"]').fill('2026-12-21')
      await page.getByRole('button', { name: 'Lưu buổi học' }).click()
      await expect(page.getByText('Buổi bù PW')).toBeVisible({ timeout: 10000 })

      await expect(studentPage.getByText('Thêm buổi học: Buổi bù PW').first()).toBeVisible({ timeout: 10000 })
      await studentPage.getByRole('button', { name: 'Thông báo' }).click()
      await expect(studentPage.getByText(`Bạn được thêm vào ca học ZE2EPW-CA${stamp}`).first()).toBeVisible()
      await expect(studentPage.getByText('/api/')).toHaveCount(0)
      await studentContext.close()
    } finally {
      await request.delete(`/api/v1/academic/sections/${section.id}`, { headers: admin })
      await request.delete(`/api/v1/academic/courses/${course.id}`, { headers: admin })
      await request.delete(`/api/v1/academic/semesters/${semester.id}`, { headers: admin })
    }
  })

  test('subject timetable: opening a ca in a 3-hour slot schedules the semester and blocks clashes', async ({ page, request }) => {
    const admin = { Authorization: `Bearer ${await token(request, 'admin', 'Admin@123456')}` }
    const stamp = Date.now().toString().slice(-6)
    const post = async (path: string, data: object) => {
      const response = await request.post(path, { headers: admin, data })
      expect(response.ok(), `${path} -> ${response.status()}`).toBeTruthy()
      return response.json()
    }
    const semester = await post('/api/v1/academic/semesters', { code: `ZE2ESL${stamp}`, name: 'Playwright slot', start_date: '2027-02-01', end_date: '2027-03-31', status: 'PLANNED' })
    const course = await post('/api/v1/academic/courses', { course_code: `ZE2ESL${stamp}`, course_name: `Môn ca PW ${stamp}`, credits: 3 })
    let sectionId: number | undefined
    try {
      await page.goto('/')
      await login(page, 'admin', 'Admin@123456')
      await expect(page).toHaveURL(/\/dashboard$/)
      await page.goto(`/subjects?course=${course.id}`)
      await expect(page.getByRole('table', { name: `Thời khóa biểu môn Môn ca PW ${stamp}` })).toBeVisible({ timeout: 15000 })
      await page.getByRole('combobox', { name: 'Học kỳ' }).selectOption(String(semester.id))

      // Click the empty Wednesday-afternoon cell: day and slot are preset in the form.
      await page.getByRole('button', { name: 'Mở ca Thứ 4, ca chiều' }).click()
      await expect(page.getByRole('radio', { name: 'T4' })).toHaveAttribute('aria-checked', 'true')
      await expect(page.getByRole('radio', { name: /Ca chiều/ })).toHaveAttribute('aria-checked', 'true')
      await page.getByLabel('Giảng viên phụ trách').selectOption({ index: 1 })
      await page.getByLabel('Mã ca học').fill(`ZE2ESL-CA${stamp}`)
      await page.getByRole('button', { name: 'Tạo ca học' }).click()

      // Creating a ca goes straight to its detail: slot chip, roster first, sessions in a tab.
      await expect(page.getByText('Thứ 4 · Ca chiều · 13:00–16:00')).toBeVisible({ timeout: 10000 })
      await expect(page.getByText('Lớp trong ca học')).toBeVisible()
      await page.getByRole('tab', { name: /Lịch buổi/ }).click()
      await expect(page.getByRole('cell', { name: '13:00–16:00' }).first()).toBeVisible()

      const listed = await (await request.get(`/api/v1/academic/sections?semester_id=${semester.id}`, { headers: admin })).json()
      const created = listed.find((x: { section_code: string }) => x.section_code === `ZE2ESL-CA${stamp}`)
      sectionId = created.id
      expect(created.weekday).toBe(2)
      expect(created.slot).toBe(2)

      // Same lecturer, same slot, same semester: refused with a readable reason.
      const clash = await request.post('/api/v1/academic/sections', { headers: admin, data: { section_code: `ZE2ESL-CB${stamp}`, course_id: course.id, semester_id: semester.id, lecturer_id: created.lecturer_id, weekday: 2, slot: 2 } })
      expect(clash.status()).toBe(409)

      // Back on the subject, the ca sits in its Wednesday-afternoon cell.
      await page.getByRole('button', { name: /Quay lại môn/ }).click()
      await page.getByRole('combobox', { name: 'Học kỳ' }).selectOption(String(semester.id))
      await expect(page.getByRole('button', { name: new RegExp(`ZE2ESL-CA${stamp}`) })).toBeVisible()
      const overview = await (await request.get(`/api/v1/academic/sections/${sectionId}/overview`, { headers: admin })).json()
      // 2027-02-01 .. 2027-03-31 has 9 Wednesdays.
      expect(overview.sessions.length).toBe(9)
    } finally {
      if (sectionId) await request.delete(`/api/v1/academic/sections/${sectionId}`, { headers: admin })
      await request.delete(`/api/v1/academic/courses/${course.id}`, { headers: admin })
      await request.delete(`/api/v1/academic/semesters/${semester.id}`, { headers: admin })
    }
  })

  test('teachers and students cannot open the audit log', async ({ page }) => {
    await page.goto('/')
    const signedIn = page.waitForResponse((r) => r.url().includes('/auth/ws-ticket') && r.ok())
    await login(page, 'teacher', 'Teacher@123456')
    await signedIn
    await page.goto('/audit-logs')
    await expect(page).toHaveURL(/\/dashboard$/, { timeout: 15000 })
  })
})
