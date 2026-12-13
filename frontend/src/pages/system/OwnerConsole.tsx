import { useCallback, useEffect, useMemo, useState } from 'react'
import { Activity, Copy, FileWarning, KeyRound, Lock, LogOut, RefreshCw, Search, ServerCog, ShieldCheck, ShieldOff, Unlock, UserPlus, Users, X } from 'lucide-react'
import type { User } from '../../types'
import { httpClient } from '../../services/httpClient'
import { useToast } from '../../components/common/Toast'
import { SystemLogsTab } from './SystemLogsTab'

/**
 * Console of the single system owner (Chủ sở hữu hệ thống): a deliberately different
 * look from the school app, and only three jobs: see the state of the admin accounts,
 * manage them, and read the audit trail. No academic or biometric data is reachable.
 */

interface AdminAccount { id: number; username: string; email: string; full_name: string; status: 'ACTIVE' | 'INACTIVE' | 'LOCKED'; created_at: string; last_login_at: string | null }
interface AuditEntry { id: number; actor_user_id: number | null; action: string; entity_type: string | null; entity_id: string | null; ip_address: string | null; details: Record<string, unknown> | null; created_at: string }
interface Overview {
  owner: AdminAccount
  admins: { total: number; active: number; locked: number }
  users: { students: number; lecturers: number }
  recent_account_activity: AuditEntry[]
}

type Tab = 'overview' | 'admins' | 'logs' | 'audit'

const ACTION_LABELS: Record<string, string> = {
  SYSTEM_ADMIN_CREATED: 'Tạo quản trị viên',
  SYSTEM_ADMIN_LOCKED: 'Khóa quản trị viên',
  SYSTEM_ADMIN_UNLOCKED: 'Mở khóa quản trị viên',
  SYSTEM_ADMIN_PASSWORD_RESET: 'Đặt lại mật khẩu quản trị viên',
  CLI_OWNER_CREATED: 'Tạo chủ sở hữu (máy chủ)',
  CLI_ADMIN_CREATED: 'Tạo quản trị viên (máy chủ)',
  CLI_ADMIN_REVOKED: 'Thu hồi quản trị viên (máy chủ)',
  CLI_PASSWORD_RESET: 'Đặt lại mật khẩu (máy chủ)',
  ADMIN_USER_CREATED: 'Admin tạo tài khoản',
  ADMIN_USER_UPDATED: 'Admin sửa tài khoản',
  ADMIN_USER_DELETED: 'Admin vô hiệu hóa tài khoản',
  ADMIN_PASSWORD_RESET: 'Admin đặt lại mật khẩu',
}
const actionTone = (action: string) =>
  /LOCKED|DELETED|REVOKED|FAIL/.test(action) ? 'text-rose-300 bg-rose-500/10 ring-rose-500/30'
    : /RESET|UPDATED/.test(action) ? 'text-amber-200 bg-amber-500/10 ring-amber-500/30'
      : /SYSTEM_|CLI_/.test(action) ? 'text-indigo-200 bg-indigo-500/10 ring-indigo-500/30'
        : 'text-slate-300 bg-slate-500/10 ring-slate-500/30'

/** Server timestamps are UTC without a zone suffix. */
const parseUtc = (value: string) => new Date(/[zZ]|[+-]\d\d:\d\d$/.test(value) ? value : `${value}Z`)
const when = (value: string | null) => value ? parseUtc(value).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' }) : 'Chưa đăng nhập'
const describe = (entry: AuditEntry) => {
  const d = entry.details || {}
  const who = (d.username as string) || (entry.entity_id ? `#${entry.entity_id}` : '')
  return who ? `Tài khoản ${who}` : entry.entity_type || ''
}

function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  const bytes = crypto.getRandomValues(new Uint8Array(14))
  const body = Array.from(bytes, b => alphabet[b % alphabet.length]).join('')
  return `${body.slice(0, 7)}-${body.slice(7)}#9`
}

const input = 'mt-1 w-full rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/30'
const ghostBtn = 'inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-white/25 hover:bg-white/5 disabled:opacity-40'

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label={title} onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
    <div className="w-full max-w-md rounded-2xl border border-white/10 bg-slate-900 p-5 shadow-2xl">
      <div className="mb-4 flex items-center justify-between"><h3 className="text-base font-bold text-white">{title}</h3><button onClick={onClose} aria-label="Đóng" className="rounded-lg p-1 text-slate-400 hover:bg-white/5 hover:text-white"><X size={18} /></button></div>
      {children}
    </div>
  </div>
}

export function OwnerConsole({ currentUser, onLogout }: { currentUser: User; onLogout: () => void }) {
  const { showToast } = useToast()
  const [tab, setTab] = useState<Tab>('overview')
  const [overview, setOverview] = useState<Overview | null>(null)
  const [admins, setAdmins] = useState<AdminAccount[]>([])
  const [audit, setAudit] = useState<AuditEntry[]>([])
  const [auditPage, setAuditPage] = useState(1)
  const [auditQuery, setAuditQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState({ username: '', fullName: '', email: '', password: '' })
  const [resetFor, setResetFor] = useState<AdminAccount | null>(null)
  const [newPassword, setNewPassword] = useState('')
  const [confirmLock, setConfirmLock] = useState<AdminAccount | null>(null)
  const [busy, setBusy] = useState(false)
  const fail = useCallback((e: unknown, fallback: string) => showToast(e instanceof Error ? e.message : fallback, 'error'), [showToast])

  const loadCore = useCallback(async () => {
    const [o, a] = await Promise.all([
      httpClient.get<Overview>('/api/v1/system/overview'),
      httpClient.get<AdminAccount[]>('/api/v1/system/admins'),
    ])
    setOverview(o); setAdmins(a)
  }, [])
  const loadAudit = useCallback(async (page: number) => {
    setAudit(await httpClient.get<AuditEntry[]>(`/api/v1/audit-logs?page=${page}&page_size=50`))
  }, [])
  useEffect(() => { loadCore().catch(e => fail(e, 'Không tải được dữ liệu hệ thống')) }, [loadCore]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (tab === 'audit') loadAudit(auditPage).catch(e => fail(e, 'Không tải được nhật ký')) }, [tab, auditPage, loadAudit]) // eslint-disable-line react-hooks/exhaustive-deps

  const shownAudit = useMemo(() => {
    const q = auditQuery.trim().toLowerCase()
    if (!q) return audit
    return audit.filter(e => `${e.action} ${ACTION_LABELS[e.action] || ''} ${JSON.stringify(e.details || {})} ${e.ip_address || ''}`.toLowerCase().includes(q))
  }, [audit, auditQuery])

  const copy = async (text: string) => { try { await navigator.clipboard.writeText(text); showToast('Đã sao chép mật khẩu.', 'info') } catch { /* clipboard blocked: the password is still visible */ } }

  const createAdmin = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true)
    try {
      await httpClient.post('/api/v1/system/admins', { username: form.username.trim(), full_name: form.fullName.trim(), email: form.email.trim(), password: form.password })
      showToast(`Đã tạo quản trị viên ${form.username}. Gửi mật khẩu cho họ qua kênh an toàn.`, 'success')
      setCreating(false); setForm({ username: '', fullName: '', email: '', password: '' }); await loadCore()
    } catch (err) { fail(err, 'Không tạo được quản trị viên') } finally { setBusy(false) }
  }
  const setStatus = async (admin: AdminAccount, status: 'ACTIVE' | 'LOCKED') => {
    setBusy(true)
    try {
      await httpClient.patch(`/api/v1/system/admins/${admin.id}/status`, { status })
      showToast(status === 'LOCKED' ? `Đã khóa ${admin.username}: mọi phiên đăng nhập bị đăng xuất ngay.` : `Đã mở khóa ${admin.username}.`, status === 'LOCKED' ? 'info' : 'success')
      setConfirmLock(null); await loadCore()
    } catch (err) { fail(err, 'Không đổi được trạng thái') } finally { setBusy(false) }
  }
  const resetPassword = async (e: React.FormEvent) => {
    e.preventDefault(); if (!resetFor) return; setBusy(true)
    try {
      await httpClient.post(`/api/v1/system/admins/${resetFor.id}/reset-password`, { new_password: newPassword })
      showToast(`Đã đặt lại mật khẩu cho ${resetFor.username}.`, 'success'); setResetFor(null)
    } catch (err) { fail(err, 'Không đặt lại được mật khẩu') } finally { setBusy(false) }
  }

  const tabs: { key: Tab; label: string; icon: typeof Activity }[] = [
    { key: 'overview', label: 'Tổng quan hệ thống', icon: Activity },
    { key: 'admins', label: 'Quản trị viên', icon: ShieldCheck },
    { key: 'logs', label: 'Nhật ký hệ thống', icon: FileWarning },
    { key: 'audit', label: 'Nhật ký kiểm toán', icon: ServerCog },
  ]

  return <div className="min-h-screen bg-slate-950 bg-[radial-gradient(ellipse_at_top,rgba(99,102,241,0.16),transparent_60%)] font-sans text-slate-200 antialiased">
    <header className="sticky top-0 z-30 border-b border-white/10 bg-slate-950/80 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
        <div className="flex items-center gap-3">
          <div className="grid h-10 w-10 place-items-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-600 text-white shadow-lg shadow-indigo-900/50"><ServerCog size={20} /></div>
          <div><p className="text-sm font-bold text-white">EduFace AI · System Console</p><p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-indigo-300">Chủ sở hữu hệ thống</p></div>
        </div>
        <div className="flex items-center gap-3">
          <div className="hidden text-right sm:block"><p className="text-sm font-semibold text-white">{currentUser.fullName}</p><p className="font-mono text-[11px] text-slate-400">{currentUser.username || currentUser.email}</p></div>
          <button onClick={onLogout} className={ghostBtn}><LogOut size={14} />Đăng xuất</button>
        </div>
      </div>
      <nav className="mx-auto flex max-w-6xl gap-1 px-4 sm:px-6" role="tablist" aria-label="Khu vực quản trị hệ thống">
        {tabs.map(t => <button key={t.key} role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)} className={`-mb-px inline-flex items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-semibold transition ${tab === t.key ? 'border-indigo-400 text-white' : 'border-transparent text-slate-400 hover:text-slate-200'}`}><t.icon size={15} />{t.label}</button>)}
      </nav>
    </header>

    <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6">
      {tab === 'overview' && <>
        <section className="rounded-2xl border border-indigo-500/20 bg-indigo-500/5 p-5">
          <h1 className="text-xl font-bold text-white">Xin chào, {currentUser.fullName}</h1>
          <p className="mt-1 max-w-3xl text-sm leading-relaxed text-slate-400">Đây là tài khoản duy nhất có quyền cấp, khóa và đặt lại mật khẩu cho Quản trị viên, và theo dõi tình trạng kỹ thuật của toàn hệ thống. Theo nguyên tắc tách bạch trách nhiệm, tài khoản này <b className="text-slate-200">không truy cập</b> dữ liệu học vụ, điểm danh hay dữ liệu khuôn mặt của sinh viên.</p>
        </section>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            { label: 'Quản trị viên hoạt động', value: overview?.admins.active, icon: ShieldCheck, tone: 'text-emerald-300' },
            { label: 'Quản trị viên bị khóa', value: overview?.admins.locked, icon: ShieldOff, tone: overview?.admins.locked ? 'text-rose-300' : 'text-slate-300' },
            { label: 'Giảng viên', value: overview?.users.lecturers, icon: Users, tone: 'text-slate-100' },
            { label: 'Sinh viên', value: overview?.users.students, icon: Users, tone: 'text-slate-100' },
          ].map(card => <div key={card.label} className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
            <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-slate-400">{card.label}<card.icon size={15} /></div>
            <p className={`mt-2 text-3xl font-bold ${card.tone}`}>{card.value ?? '—'}</p>
          </div>)}
        </div>
        <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
          <div className="flex items-center justify-between"><h2 className="font-bold text-white">Hoạt động gần đây về tài khoản quản trị</h2><button onClick={() => loadCore()} className={ghostBtn}><RefreshCw size={13} />Làm mới</button></div>
          <ol className="mt-4 space-y-2">
            {overview?.recent_account_activity.map(e => <li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-white/5 bg-slate-950/40 px-3 py-2 text-sm">
              <span className={`rounded-md px-2 py-0.5 text-xs font-semibold ring-1 ${actionTone(e.action)}`}>{ACTION_LABELS[e.action] || e.action}</span>
              <span className="text-slate-300">{describe(e)}</span>
              <span className="ml-auto text-xs text-slate-500">{e.actor_user_id ? `bởi #${e.actor_user_id}` : 'từ máy chủ'} · {when(e.created_at)}</span>
            </li>)}
            {overview && !overview.recent_account_activity.length && <li className="rounded-xl border border-dashed border-white/10 p-6 text-center text-sm text-slate-500">Chưa có hoạt động nào.</li>}
          </ol>
        </section>
      </>}

      {tab === 'admins' && <section className="rounded-2xl border border-white/10 bg-white/[0.03]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 p-5">
          <div><h2 className="text-lg font-bold text-white">Quản trị viên</h2><p className="text-sm text-slate-400">Quản trị viên vận hành hệ thống điểm danh. Chỉ bạn mới cấp hoặc khóa được quyền này.</p></div>
          <button onClick={() => { setForm(f => ({ ...f, password: generatePassword() })); setCreating(true) }} className="inline-flex items-center gap-2 rounded-xl bg-indigo-500 px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-indigo-900/40 hover:bg-indigo-400"><UserPlus size={16} />Tạo quản trị viên</button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead><tr className="text-left text-xs uppercase tracking-wide text-slate-500"><th className="px-5 py-3 font-semibold">Tài khoản</th><th className="px-3 py-3 font-semibold">Trạng thái</th><th className="px-3 py-3 font-semibold">Đăng nhập gần nhất</th><th className="px-3 py-3 font-semibold">Tạo lúc</th><th className="px-5 py-3 text-right font-semibold">Thao tác</th></tr></thead>
            <tbody className="divide-y divide-white/5">{admins.map(a => { const active = a.status === 'ACTIVE'; return <tr key={a.id} className="hover:bg-white/[0.02]">
              <td className="px-5 py-3"><p className="font-semibold text-white">{a.full_name}</p><p className="text-xs text-slate-400"><span className="font-mono text-indigo-300">{a.username}</span> · {a.email}</p></td>
              <td className="px-3 py-3"><span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${active ? 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/30' : 'bg-rose-500/10 text-rose-300 ring-rose-500/30'}`}><span className={`h-1.5 w-1.5 rounded-full ${active ? 'bg-emerald-400' : 'bg-rose-400'}`} />{active ? 'Đang hoạt động' : 'Đã khóa'}</span></td>
              <td className="px-3 py-3 text-slate-400">{when(a.last_login_at)}</td>
              <td className="px-3 py-3 text-slate-400">{when(a.created_at)}</td>
              <td className="px-5 py-3"><div className="flex justify-end gap-2">
                <button onClick={() => { setResetFor(a); setNewPassword(generatePassword()) }} className={ghostBtn}><KeyRound size={13} />Đặt lại mật khẩu</button>
                {active
                  ? <button onClick={() => setConfirmLock(a)} disabled={busy} className={`${ghostBtn} border-rose-500/30 text-rose-200 hover:border-rose-400/60 hover:bg-rose-500/10`}><Lock size={13} />Khóa</button>
                  : <button onClick={() => setStatus(a, 'ACTIVE')} disabled={busy} className={`${ghostBtn} border-emerald-500/30 text-emerald-200 hover:border-emerald-400/60 hover:bg-emerald-500/10`}><Unlock size={13} />Mở khóa</button>}
              </div></td>
            </tr> })}</tbody>
          </table>
          {!admins.length && <p className="p-8 text-center text-sm text-slate-500">Chưa có quản trị viên nào.</p>}
        </div>
      </section>}

      {tab === 'logs' && <SystemLogsTab onError={fail} />}

      {tab === 'audit' && <section className="rounded-2xl border border-white/10 bg-white/[0.03]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 p-5">
          <div><h2 className="text-lg font-bold text-white">Nhật ký kiểm toán</h2><p className="text-sm text-slate-400">Toàn bộ thao tác nhạy cảm của hệ thống, kể cả của Quản trị viên.</p></div>
          <label className="relative w-full sm:w-72"><Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" /><input value={auditQuery} onChange={e => setAuditQuery(e.target.value)} placeholder="Lọc theo hành động, tài khoản, IP…" className={`${input} mt-0 pl-9`} /></label>
        </div>
        <ul className="divide-y divide-white/5">{shownAudit.map(e => <li key={e.id} className="grid gap-1 px-5 py-2.5 text-sm sm:grid-cols-[150px_220px_1fr_auto] sm:items-center">
          <span className="font-mono text-xs text-slate-500">{when(e.created_at)}</span>
          <span><span className={`rounded-md px-2 py-0.5 text-xs font-semibold ring-1 ${actionTone(e.action)}`}>{ACTION_LABELS[e.action] || e.action}</span></span>
          <span className="truncate text-slate-400" title={JSON.stringify(e.details || {})}>{e.details ? Object.entries(e.details).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' · ') : `${e.entity_type || ''} ${e.entity_id || ''}`}</span>
          <span className="text-xs text-slate-500">{e.actor_user_id ? `#${e.actor_user_id}` : 'hệ thống'}{e.ip_address ? ` · ${e.ip_address}` : ''}</span>
        </li>)}</ul>
        {!shownAudit.length && <p className="p-8 text-center text-sm text-slate-500">Không có bản ghi nào.</p>}
        <div className="flex items-center justify-between border-t border-white/10 px-5 py-3 text-xs text-slate-400">
          <span>Trang {auditPage}</span>
          <div className="flex gap-2"><button disabled={auditPage === 1} onClick={() => setAuditPage(p => p - 1)} className={ghostBtn}>Mới hơn</button><button disabled={audit.length < 50} onClick={() => setAuditPage(p => p + 1)} className={ghostBtn}>Cũ hơn</button></div>
        </div>
      </section>}
    </main>

    {creating && <Dialog title="Tạo quản trị viên" onClose={() => setCreating(false)}>
      <form onSubmit={createAdmin} className="space-y-3 text-sm">
        <label className="block text-slate-300">Họ và tên<input required value={form.fullName} onChange={e => setForm({ ...form, fullName: e.target.value })} placeholder="VD: Phòng Đào tạo" className={input} /></label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-slate-300">Tên đăng nhập<input required minLength={3} pattern="[a-zA-Z0-9_.\-]+" value={form.username} onChange={e => setForm({ ...form, username: e.target.value })} className={input} /></label>
          <label className="block text-slate-300">Email<input required type="email" value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} className={input} /></label>
        </div>
        <label className="block text-slate-300">Mật khẩu ban đầu
          <div className="flex gap-2"><input required minLength={12} value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} className={`${input} font-mono`} /><button type="button" onClick={() => copy(form.password)} className={`${ghostBtn} mt-1`} aria-label="Sao chép mật khẩu"><Copy size={14} /></button><button type="button" onClick={() => setForm({ ...form, password: generatePassword() })} className={`${ghostBtn} mt-1`} aria-label="Tạo mật khẩu khác"><RefreshCw size={14} /></button></div>
          <span className="mt-1 block text-xs text-slate-500">Ít nhất 12 ký tự. Gửi cho người nhận qua kênh an toàn.</span>
        </label>
        <div className="flex justify-end gap-2 pt-2"><button type="button" onClick={() => setCreating(false)} className={ghostBtn}>Hủy</button><button disabled={busy} className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50">Tạo tài khoản</button></div>
      </form>
    </Dialog>}

    {resetFor && <Dialog title={`Đặt lại mật khẩu · ${resetFor.username}`} onClose={() => setResetFor(null)}>
      <form onSubmit={resetPassword} className="space-y-3 text-sm">
        <p className="text-slate-400">Mọi phiên đăng nhập của {resetFor.full_name} sẽ bị đăng xuất ngay.</p>
        <label className="block text-slate-300">Mật khẩu mới<div className="flex gap-2"><input required minLength={12} value={newPassword} onChange={e => setNewPassword(e.target.value)} className={`${input} font-mono`} /><button type="button" onClick={() => copy(newPassword)} className={`${ghostBtn} mt-1`} aria-label="Sao chép mật khẩu"><Copy size={14} /></button></div></label>
        <div className="flex justify-end gap-2 pt-2"><button type="button" onClick={() => setResetFor(null)} className={ghostBtn}>Hủy</button><button disabled={busy} className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50">Đặt lại</button></div>
      </form>
    </Dialog>}

    {confirmLock && <Dialog title={`Khóa quản trị viên ${confirmLock.username}?`} onClose={() => setConfirmLock(null)}>
      <p className="text-sm text-slate-400">{confirmLock.full_name} bị đăng xuất ngay và không thể đăng nhập cho tới khi bạn mở khóa. Dữ liệu họ đã thao tác được giữ nguyên.</p>
      <div className="mt-4 flex justify-end gap-2"><button onClick={() => setConfirmLock(null)} className={ghostBtn}>Hủy</button><button disabled={busy} onClick={() => setStatus(confirmLock, 'LOCKED')} className="rounded-lg bg-rose-500 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-400 disabled:opacity-50">Khóa tài khoản</button></div>
    </Dialog>}
  </div>
}
