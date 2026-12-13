import { useState, type FormEvent } from 'react'
import { KeyRound, UserCircle2, Eye, EyeOff } from 'lucide-react'
import type { Role, User } from '../../types'
import { authService } from '../../services/api'
import { useToast } from '../../components/common/Toast'

const ROLE_NAME: Record<Role, string> = { student: 'Sinh viên', teacher: 'Giảng viên', admin: 'Quản trị viên', owner: 'Chủ sở hữu hệ thống' }
const MIN_LENGTH = 12

interface AccountViewProps {
  currentUser: User
  role: Role
  /** Called after the password changed: every session was signed out. */
  onSignedOut: () => void
}

export function AccountView({ currentUser, role, onSignedOut }: AccountViewProps) {
  const { showToast } = useToast()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [show, setShow] = useState(false)
  const [saving, setSaving] = useState(false)

  const problems = [
    next.length > 0 && next.length < MIN_LENGTH && `Tối thiểu ${MIN_LENGTH} ký tự`,
    next.length > 0 && !(/[a-z]/i.test(next) && /\d/.test(next)) && 'Nên có cả chữ và số',
    next.length > 0 && next === current && 'Phải khác mật khẩu hiện tại',
    confirm.length > 0 && confirm !== next && 'Nhập lại chưa khớp',
  ].filter(Boolean) as string[]
  const canSave = current.length > 0 && next.length >= MIN_LENGTH && next === confirm && next !== current && !saving

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSave) return
    setSaving(true)
    try {
      await authService.changePassword(current, next)
      showToast('Đã đổi mật khẩu. Vui lòng đăng nhập lại bằng mật khẩu mới.', 'success')
      onSignedOut()
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Không đổi được mật khẩu', 'error')
    } finally {
      setSaving(false)
    }
  }

  const field = 'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 focus:border-teal-500 focus:outline-hidden focus:ring-2 focus:ring-teal-500/20'

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_1.3fr]">
      <div className="rounded-xl border border-slate-200/80 bg-white p-5 shadow-xs">
        <div className="flex items-center gap-2 text-sm font-bold text-slate-800">
          <UserCircle2 size={17} className="text-teal-700" /> Thông tin tài khoản
        </div>
        <dl className="mt-4 space-y-3 text-xs">
          {[
            ['Họ và tên', currentUser.fullName],
            ['Tên đăng nhập', currentUser.username],
            ['Mã', currentUser.userId],
            ['Email', currentUser.email || '—'],
            ['Vai trò', ROLE_NAME[role]],
          ].map(([label, value]) => (
            <div key={label} className="flex justify-between gap-4 border-b border-slate-100 pb-2">
              <dt className="text-slate-500">{label}</dt>
              <dd className="font-semibold text-slate-800">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-4 text-[11px] text-slate-400">Thông tin cá nhân do phòng đào tạo quản lý. Liên hệ quản trị viên nếu cần sửa.</p>
      </div>

      <form onSubmit={(e) => void submit(e)} className="rounded-xl border border-slate-200/80 bg-white p-5 shadow-xs">
        <div className="flex items-center gap-2 text-sm font-bold text-slate-800">
          <KeyRound size={17} className="text-teal-700" /> Đổi mật khẩu
        </div>
        <p className="mt-1 text-xs text-slate-500">Sau khi đổi, mọi phiên đăng nhập (kể cả thiết bị khác) sẽ bị đăng xuất.</p>
        <div className="mt-4 space-y-3">
          <label className="block text-xs font-semibold text-slate-600">
            Mật khẩu hiện tại
            <input type={show ? 'text' : 'password'} autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} className={`${field} mt-1`} />
          </label>
          <label className="block text-xs font-semibold text-slate-600">
            Mật khẩu mới
            <input type={show ? 'text' : 'password'} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} className={`${field} mt-1`} />
          </label>
          <label className="block text-xs font-semibold text-slate-600">
            Nhập lại mật khẩu mới
            <input type={show ? 'text' : 'password'} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} className={`${field} mt-1`} />
          </label>
          <button type="button" onClick={() => setShow((v) => !v)} className="flex items-center gap-1 text-[11px] font-semibold text-slate-500 hover:text-slate-700">
            {show ? <EyeOff size={12} /> : <Eye size={12} />} {show ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
          </button>
          {problems.length > 0 && (
            <ul className="space-y-0.5 text-[11px] text-rose-600">
              {problems.map((p) => <li key={p}>• {p}</li>)}
            </ul>
          )}
        </div>
        <button type="submit" disabled={!canSave} className="mt-4 rounded-lg bg-teal-600 px-4 py-2 text-xs font-bold text-white hover:bg-teal-700 disabled:opacity-40">
          {saving ? 'Đang lưu…' : 'Đổi mật khẩu'}
        </button>
      </form>
    </div>
  )
}
