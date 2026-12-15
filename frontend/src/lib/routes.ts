import type { Role, View } from '../types'

/**
 * URL <-> view mapping. The URL is the source of truth for the current page,
 * so F5 keeps the page, Back/Forward work and pages can be deep-linked
 * (e.g. /sessions/15/live for a lecturer's live attendance screen).
 */
const VIEW_PATHS: Record<View, string> = {
  'Tổng quan': '/dashboard',
  'Lớp học': '/classes',
  'Môn học': '/subjects',
  'Điểm danh': '/attendance',
  'Lịch sử điểm danh': '/attendance/history',
  'Chi tiết phiên điểm danh': '/sessions/live',
  'Đăng ký khuôn mặt': '/face-registration',
  'Khiếu nại': '/complaints',
  'Báo cáo': '/reports',
  'Người dùng': '/admin/users',
  'Nhật ký kiểm toán': '/audit-logs',
  'Danh sách sinh viên lớp': '/classes/roster',
  'Học kỳ': '/admin/semesters',
  'Lịch học': '/schedule',
  'Ca học': '/sections',
  'Project management': '/projects',
  'Duyệt điểm danh': '/teaching/review',
  'Cảnh báo chuyên cần': '/teaching/alerts',
  'Tài khoản': '/account',
  'Thiết bị điểm danh': '/admin/scanners',
}

const SESSION_PATH = /^\/sessions\/(\d+)\/live\/?$/
const ROSTER_PATH = /^\/classes\/([^/]+)\/roster\/?$/

export interface RouteState {
  view: View
  sessionId?: number
  rosterClassId?: string
}

export function parsePath(pathname: string): RouteState {
  const session = SESSION_PATH.exec(pathname)
  if (session) return { view: 'Chi tiết phiên điểm danh', sessionId: Number(session[1]) }
  const roster = ROSTER_PATH.exec(pathname)
  if (roster) return { view: 'Danh sách sinh viên lớp', rosterClassId: decodeURIComponent(roster[1]) }
  const normalized = pathname.replace(/\/+$/, '') || '/'
  const match = (Object.entries(VIEW_PATHS) as [View, string][]).find(([, path]) => path === normalized)
  return { view: match ? match[0] : 'Tổng quan' }
}

export function pathFor(view: View, params: { sessionId?: number; rosterClassId?: string } = {}): string {
  if (view === 'Chi tiết phiên điểm danh' && params.sessionId) return `/sessions/${params.sessionId}/live`
  if (view === 'Danh sách sinh viên lớp' && params.rosterClassId) {
    return `/classes/${encodeURIComponent(params.rosterClassId)}/roster`
  }
  return VIEW_PATHS[view]
}

/** Pages each role may open; anything else redirects to the dashboard. */
const ROLE_VIEWS: Record<Role, View[]> = {
  student: ['Tổng quan', 'Lịch học', 'Đăng ký khuôn mặt', 'Lịch sử điểm danh', 'Khiếu nại', 'Tài khoản'],
  // Lecturers do not enrol faces: only students register their own biometrics.
  teacher: [
    'Tổng quan', 'Lịch học', 'Ca học', 'Môn học', 'Lớp học', 'Điểm danh', 'Lịch sử điểm danh', 'Chi tiết phiên điểm danh',
    'Danh sách sinh viên lớp', 'Khiếu nại', 'Báo cáo', 'Duyệt điểm danh', 'Cảnh báo chuyên cần', 'Tài khoản',
  ],
  owner: ['Tổng quan'],
  admin: [
    'Tổng quan', 'Học kỳ', 'Người dùng', 'Môn học', 'Ca học', 'Lớp học', 'Lịch học', 'Điểm danh', 'Lịch sử điểm danh',
    'Chi tiết phiên điểm danh', 'Danh sách sinh viên lớp', 'Khiếu nại', 'Báo cáo', 'Nhật ký kiểm toán',
    'Đăng ký khuôn mặt', 'Project management', 'Tài khoản', 'Thiết bị điểm danh',
  ],
}

export function canOpen(role: Role, view: View): boolean {
  return ROLE_VIEWS[role].includes(view)
}

/** What each role calls a page (menu, breadcrumb and page title). */
const ROLE_LABELS: Record<Role, Partial<Record<View, string>>> = {
  admin: { 'Lớp học': 'Lớp hành chính', 'Ca học': 'Ca học & lịch', 'Lịch học': 'Lịch học toàn trường' },
  teacher: { 'Lịch học': 'Lịch dạy', 'Ca học': 'Ca học của tôi', 'Môn học': 'Ca học của tôi', 'Lớp học': 'Lớp hành chính', 'Điểm danh': 'Phiên & lịch sử' },
  student: {},
  owner: {},
}

export function labelFor(role: Role, view: View): string {
  return ROLE_LABELS[role][view] || view
}
