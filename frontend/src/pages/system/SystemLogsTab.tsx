import { Fragment, useCallback, useEffect, useState } from 'react'
import { AlertOctagon, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Clock, Pause, RefreshCw, Search, Server, X } from 'lucide-react'
import { httpClient } from '../../services/httpClient'
import { parseServerDate } from '../../lib/time'

/**
 * Technical log for the system owner: is every part of the system up, which API calls
 * succeeded or failed, and why. Data: /api/v1/system/health, /logs/summary, /logs.
 */

type Outcome = 'success' | 'client_error' | 'server_error'
interface LogEntry { id?: string; ts: string; method: string; path: string; route: string; status: number; outcome: Outcome; ms: number; user_id: number | null; ip: string | null; message?: string | null; error_type?: string; traceback?: string }
interface RouteStat { route: string; total: number; client_error: number; server_error: number; p95_ms: number | null }
interface Summary { hours: number; total: number; success: number; client_error: number; server_error: number; success_rate: number | null; avg_ms: number | null; p95_ms: number | null; top_failing: RouteStat[]; slowest: RouteStat[]; timeline: ({ hour: string } & Record<Outcome, number>)[] }
interface Probe { name: string; ok: boolean; ms: number; detail: string }
interface Job { name: string; ok: boolean | null; at: string | null; summary?: Record<string, unknown>; error?: string }
interface Health { checked_at: string; services: Probe[]; jobs: Job[] }

// Status palette, validated for the dark surface (scripts/validate_palette.js): every
// use also carries an icon and a label, so the outcome is never told by color alone.
const OUTCOME: Record<Outcome, { label: string; short: string; color: string; text: string; icon: typeof CheckCircle2 }> = {
  success: { label: 'Thành công (2xx/3xx)', short: 'Thành công', color: '#10b981', text: 'text-emerald-300', icon: CheckCircle2 },
  client_error: { label: 'Lỗi yêu cầu (4xx)', short: 'Lỗi 4xx', color: '#d97706', text: 'text-amber-300', icon: AlertTriangle },
  server_error: { label: 'Lỗi hệ thống (5xx)', short: 'Lỗi 5xx', color: '#e11d48', text: 'text-rose-300', icon: AlertOctagon },
}
const ORDER: Outcome[] = ['success', 'client_error', 'server_error']
const JOB_LABELS: Record<string, string> = { auto_close_sessions: 'Tự đóng phiên điểm danh quá giờ (mỗi 5 phút)', data_retention: 'Dọn dữ liệu hết hạn (mỗi 24 giờ)' }
const SUMMARY_LABELS: Record<string, string> = { sessions_closed: 'phiên đã đóng', evidence_purged: 'ảnh minh chứng đã xóa', revoked_embeddings_erased: 'dữ liệu khuôn mặt đã xóa', refresh_tokens_purged: 'token hết hạn đã xóa' }

const fmt = (iso: string | null, withDate = true) => iso
  ? parseServerDate(iso).toLocaleString('vi-VN', withDate ? { hour: '2-digit', minute: '2-digit', second: '2-digit', day: '2-digit', month: '2-digit' } : { hour: '2-digit', minute: '2-digit' })
  : '—'
const pct = (v: number | null) => v === null ? '—' : `${(v * 100).toFixed(1)}%`
const ms = (v: number | null) => v === null ? '—' : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`
const ghostBtn = 'inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-white/25 hover:bg-white/5 disabled:opacity-40'
const panel = 'rounded-2xl border border-white/10 bg-white/[0.03]'
const PAGE = 50

function OutcomeBadge({ outcome, status }: { outcome: Outcome; status?: number }) {
  const o = OUTCOME[outcome]
  return <span className={`inline-flex items-center gap-1 rounded-md bg-white/5 px-1.5 py-0.5 text-xs font-semibold ${o.text}`}><o.icon size={12} />{status ?? o.short}</span>
}

/** Requests per hour, stacked by outcome; hover a bar for the exact numbers. */
function Timeline({ data }: { data: Summary['timeline'] }) {
  const [hover, setHover] = useState<number | null>(null)
  const max = Math.max(1, ...data.map(b => b.success + b.client_error + b.server_error))
  const h = 120
  return <div className="relative">
    <div className="mb-3 flex flex-wrap gap-4 text-xs text-slate-300">{ORDER.map(k => <span key={k} className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: OUTCOME[k].color }} />{OUTCOME[k].label}</span>)}</div>
    <div className="relative flex items-end gap-[3px] border-b border-white/10" style={{ height: h }} onMouseLeave={() => setHover(null)}>
      {data.map((b, i) => {
        const total = b.success + b.client_error + b.server_error
        return <div key={b.hour} className="group relative flex h-full flex-1 cursor-default flex-col justify-end" onMouseEnter={() => setHover(i)}>
          <div className={`flex flex-col-reverse gap-[2px] ${hover === i ? 'opacity-100' : hover === null ? 'opacity-95' : 'opacity-60'}`}>
            {ORDER.map(k => b[k] > 0 && <div key={k} style={{ height: Math.max(2, (b[k] / max) * (h - 8)), background: OUTCOME[k].color }} className="w-full first:rounded-b-none last:rounded-t-[4px]" />)}
          </div>
          {total === 0 && <div className="h-[2px] w-full rounded bg-white/5" />}
        </div>
      })}
      {hover !== null && (() => { const b = data[hover]; const left = Math.min(Math.max((hover + 0.5) / data.length * 100, 12), 88); return <div className="pointer-events-none absolute -top-2 z-10 -translate-x-1/2 -translate-y-full rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-xs shadow-xl" style={{ left: `${left}%` }}>
        <p className="mb-1 font-semibold text-white">{fmt(b.hour, false)} · {parseServerDate(b.hour).toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' })}</p>
        {ORDER.map(k => <p key={k} className="flex items-center justify-between gap-4 text-slate-300"><span className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-sm" style={{ background: OUTCOME[k].color }} />{OUTCOME[k].short}</span><b className="text-white">{b[k]}</b></p>)}
      </div> })()}
    </div>
    <div className="mt-1 flex justify-between text-[11px] text-slate-500"><span>{fmt(data[0]?.hour ?? null, false)}</span><span>{fmt(data[Math.floor(data.length / 2)]?.hour ?? null, false)}</span><span>Bây giờ</span></div>
  </div>
}

export function SystemLogsTab({ onError }: { onError: (e: unknown, fallback: string) => void }) {
  const [health, setHealth] = useState<Health | null>(null)
  const [summary, setSummary] = useState<Summary | null>(null)
  const [hours, setHours] = useState(24)
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [total, setTotal] = useState(0)
  const [filter, setFilter] = useState<'all' | Outcome>('all')
  const [query, setQuery] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const [open, setOpen] = useState<string | null>(null)
  const [auto, setAuto] = useState(true)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const params = new URLSearchParams({ offset: String(offset), limit: String(PAGE) })
      // 5xx come from the long-lived error list, which keeps their tracebacks longer.
      if (filter === 'server_error') params.set('errors_only', 'true')
      else if (filter !== 'all') params.set('outcome', filter)
      if (appliedQuery) params.set('q', appliedQuery)
      const [hl, sm, lg] = await Promise.all([
        httpClient.get<Health>('/api/v1/system/health'),
        httpClient.get<Summary>(`/api/v1/system/logs/summary?hours=${hours}`),
        httpClient.get<{ items: LogEntry[]; total: number }>(`/api/v1/system/logs?${params}`),
      ])
      setHealth(hl); setSummary(sm); setLogs(lg.items); setTotal(lg.total)
    } catch (e) { onError(e, 'Không tải được nhật ký hệ thống') } finally { setLoading(false) }
  }, [offset, filter, appliedQuery, hours, onError])

  useEffect(() => { void load() }, [load])
  // Reading a row's details pauses the refresh, so the row does not move away.
  const paused = open !== null
  useEffect(() => {
    if (!auto || paused) return
    const timer = window.setInterval(() => { void load() }, 10000)
    return () => window.clearInterval(timer)
  }, [auto, paused, load])

  const healthy = health ? health.services.every(s => s.ok) && health.jobs.every(j => j.ok !== false) : null
  const choose = (f: 'all' | Outcome) => { setFilter(f); setOffset(0); setOpen(null) }
  /** From "lỗi nhiều nhất / chậm nhất": show that function's calls in the log below. */
  const drill = (stat: RouteStat, f: 'all' | Outcome) => {
    const route = stat.route.split(' ').slice(1).join(' ')
    setQuery(route); setAppliedQuery(route); choose(f)
    document.getElementById('system-call-log')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return <div className="space-y-6">
    <section className={`${panel} p-5`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className={`grid h-10 w-10 place-items-center rounded-xl ${healthy === null ? 'bg-white/5 text-slate-400' : healthy ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300'}`}>{healthy === false ? <AlertOctagon size={20} /> : <Server size={20} />}</span>
          <div><h2 className="font-bold text-white">{healthy === null ? 'Đang kiểm tra…' : healthy ? 'Mọi thành phần đang hoạt động' : 'Có thành phần đang gặp sự cố'}</h2><p className="text-xs text-slate-400">Kiểm tra lúc {fmt(health?.checked_at ?? null)}{auto ? (paused ? ' · tạm dừng tự làm mới khi đang xem chi tiết' : ' · tự làm mới mỗi 10 giây') : ''}</p></div>
        </div>
        <div className="flex items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300"><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} className="accent-indigo-500" />Tự làm mới</label>
          <button onClick={() => void load()} disabled={loading} className={ghostBtn}><RefreshCw size={13} className={loading ? 'animate-spin' : ''} />Làm mới</button>
        </div>
      </div>
      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {health?.services.map(s => <div key={s.name} className={`rounded-xl border p-3 ${s.ok ? 'border-emerald-500/20 bg-emerald-500/5' : 'border-rose-500/40 bg-rose-500/10'}`}>
          <p className="flex items-center justify-between text-sm font-semibold text-white">{s.name}{s.ok ? <CheckCircle2 size={16} className="text-emerald-300" /> : <AlertOctagon size={16} className="text-rose-300" />}</p>
          <p className={`mt-1 text-xs ${s.ok ? 'text-emerald-200/80' : 'text-rose-200'}`}>{s.ok ? `Hoạt động · ${ms(s.ms)}` : 'Không phản hồi'}</p>
          <p className="mt-0.5 truncate text-[11px] text-slate-400" title={s.detail}>{s.detail}</p>
        </div>)}
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        {health?.jobs.map(j => <div key={j.name} className="rounded-xl border border-white/10 bg-slate-950/40 p-3 text-sm">
          <p className="flex items-center justify-between gap-2 font-semibold text-white"><span>{JOB_LABELS[j.name] || j.name}</span>
            {j.ok === null ? <span className="text-xs text-slate-400">Chưa chạy</span> : j.ok ? <span className="inline-flex items-center gap-1 text-xs text-emerald-300"><CheckCircle2 size={13} />Thành công</span> : <span className="inline-flex items-center gap-1 text-xs text-rose-300"><AlertOctagon size={13} />Thất bại</span>}</p>
          <p className="mt-1 text-xs text-slate-400"><Clock size={11} className="mr-1 inline" />Lần chạy gần nhất: {fmt(j.at)}{j.summary && Object.keys(j.summary).length > 0 && ` · ${Object.entries(j.summary).map(([k, v]) => `${v} ${SUMMARY_LABELS[k] || k}`).join(', ')}`}</p>
          {j.ok === false && j.error && <pre className="mt-2 max-h-32 overflow-auto rounded-lg bg-black/40 p-2 text-[11px] text-rose-200">{j.error}</pre>}
        </div>)}
      </div>
    </section>

    <section className={`${panel} p-5`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-bold text-white">Tình trạng các lệnh gọi API</h2>
        <div className="flex gap-1 rounded-lg border border-white/10 p-0.5" role="group" aria-label="Khoảng thời gian">
          {[[1, '1 giờ'], [24, '24 giờ'], [168, '7 ngày']].map(([v, label]) => <button key={v} onClick={() => setHours(Number(v))} aria-pressed={hours === v} className={`rounded-md px-2.5 py-1 text-xs font-semibold ${hours === v ? 'bg-indigo-500 text-white' : 'text-slate-400 hover:text-white'}`}>{label}</button>)}
        </div>
      </div>
      <div className="mt-4 grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {[
          { label: 'Tổng lệnh gọi', value: summary ? summary.total.toLocaleString('vi-VN') : '—', tone: 'text-white' },
          { label: 'Tỷ lệ thành công', value: pct(summary?.success_rate ?? null), tone: summary?.success_rate == null ? 'text-slate-300' : summary.success_rate >= 0.95 ? 'text-emerald-300' : 'text-amber-300' },
          { label: 'Lỗi yêu cầu (4xx)', value: summary?.client_error ?? '—', tone: 'text-amber-300' },
          { label: 'Lỗi hệ thống (5xx)', value: summary?.server_error ?? '—', tone: summary?.server_error ? 'text-rose-300' : 'text-white' },
          { label: 'Thời gian phản hồi p95', value: ms(summary?.p95_ms ?? null), tone: 'text-white', hint: `TB ${ms(summary?.avg_ms ?? null)}` },
        ].map(c => <div key={c.label} className="rounded-xl border border-white/10 bg-slate-950/40 p-3"><p className="text-xs font-semibold uppercase tracking-wide text-slate-400">{c.label}</p><p className={`mt-1 text-2xl font-bold ${c.tone}`}>{c.value}</p>{c.hint && <p className="text-xs text-slate-500">{c.hint}</p>}</div>)}
      </div>
      {summary && summary.hours <= 48 && <div className="mt-5"><Timeline data={summary.timeline} /></div>}
      <div className="mt-5 grid gap-4 lg:grid-cols-2">
        <div><h3 className="mb-2 text-sm font-semibold text-slate-200">Chức năng lỗi nhiều nhất</h3>
          <ul className="space-y-1.5">{summary?.top_failing.map(r => <li key={r.route}><button onClick={() => drill(r, r.server_error ? 'server_error' : 'client_error')} title="Xem các lần lỗi của chức năng này" className="flex w-full items-center gap-2 rounded-lg bg-slate-950/40 px-3 py-2 text-left text-xs transition hover:bg-indigo-500/10 hover:ring-1 hover:ring-indigo-500/40"><span className="min-w-0 flex-1 truncate font-mono text-slate-300">{r.route}</span>{r.server_error > 0 && <OutcomeBadge outcome="server_error" status={r.server_error} />}{r.client_error > 0 && <OutcomeBadge outcome="client_error" status={r.client_error} />}<span className="text-slate-500">/ {r.total}</span><ChevronRight size={14} className="text-slate-500" /></button></li>)}
            {summary && !summary.top_failing.length && <li className="rounded-lg bg-slate-950/40 px-3 py-2 text-xs text-emerald-300">Không có lỗi nào trong khoảng này.</li>}</ul></div>
        <div><h3 className="mb-2 text-sm font-semibold text-slate-200">Chức năng chậm nhất (p95)</h3>
          <ul className="space-y-1.5">{summary?.slowest.map(r => <li key={r.route}><button onClick={() => drill(r, 'all')} title="Xem các lần gọi chức năng này" className="flex w-full items-center gap-2 rounded-lg bg-slate-950/40 px-3 py-2 text-left text-xs transition hover:bg-indigo-500/10 hover:ring-1 hover:ring-indigo-500/40"><span className="min-w-0 flex-1 truncate font-mono text-slate-300">{r.route}</span><b className="text-white">{ms(r.p95_ms)}</b><span className="text-slate-500">{r.total} lần</span><ChevronRight size={14} className="text-slate-500" /></button></li>)}
            {summary && !summary.slowest.length && <li className="rounded-lg bg-slate-950/40 px-3 py-2 text-xs text-slate-500">Chưa đủ dữ liệu.</li>}</ul></div>
      </div>
    </section>

    <section id="system-call-log" className={`${panel} scroll-mt-28`}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 p-5">
        <div><h2 className="font-bold text-white">Nhật ký lệnh gọi</h2><p className="text-xs text-slate-400">Bấm một dòng để xem chi tiết lỗi. Không lưu nội dung gửi lên, mật khẩu hay token.</p></div>
        <form onSubmit={e => { e.preventDefault(); setAppliedQuery(query.trim()); setOffset(0); setOpen(null) }} className="relative w-full sm:w-96"><Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" /><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Tìm đường dẫn, mã lỗi, nội dung lỗi, IP… (Enter)" className="w-full rounded-lg border border-white/10 bg-slate-950/60 py-2 pl-9 pr-9 text-sm text-slate-100 placeholder:text-slate-500 outline-none focus:border-indigo-400" />{appliedQuery && <button type="button" aria-label="Xóa tìm kiếm" onClick={() => { setQuery(''); setAppliedQuery(''); setOffset(0) }} className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"><X size={14} /></button>}</form>
      </div>
      <div className="flex flex-wrap gap-1.5 px-5 pt-4" role="tablist" aria-label="Lọc theo kết quả">
        {([['all', 'Tất cả'], ['success', 'Thành công'], ['client_error', 'Lỗi 4xx'], ['server_error', 'Lỗi hệ thống 5xx']] as const).map(([k, label]) => <button key={k} role="tab" aria-selected={filter === k} onClick={() => choose(k)} className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${filter === k ? 'bg-indigo-500 text-white' : 'border border-white/10 text-slate-300 hover:bg-white/5'}`}>{label}</button>)}
      </div>
      <div className="overflow-x-auto p-5 pt-3">
        <table className="w-full min-w-[860px] text-sm">
          <thead><tr className="text-left text-xs uppercase tracking-wide text-slate-500"><th className="w-6" /><th className="py-2 pr-3 font-semibold">Thời gian</th><th className="pr-3 font-semibold">Kết quả</th><th className="pr-3 font-semibold">Lệnh gọi</th><th className="pr-3 text-right font-semibold">Thời gian xử lý</th><th className="pr-3 font-semibold">Người dùng</th><th className="font-semibold">Thông báo</th><th className="w-20" /></tr></thead>
          <tbody className="divide-y divide-white/5">{logs.map(e => { const key = e.id || `${e.ts}-${e.method}-${e.path}`; const expanded = open === key; return <Fragment key={key}>
            <tr onClick={() => setOpen(expanded ? null : key)} aria-expanded={expanded} className={`cursor-pointer ${expanded ? 'bg-indigo-500/10' : 'hover:bg-white/[0.03]'}`}>
              <td className="text-slate-500">{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</td>
              <td className="whitespace-nowrap py-2 pr-3 font-mono text-xs text-slate-400">{fmt(e.ts)}</td>
              <td className="pr-3"><OutcomeBadge outcome={e.outcome} status={e.status} /></td>
              <td className="max-w-[320px] truncate pr-3 font-mono text-xs text-slate-200" title={e.path}><b className="mr-1.5 text-indigo-300">{e.method}</b>{e.path}</td>
              <td className={`whitespace-nowrap pr-3 text-right font-mono text-xs ${e.ms > 1000 ? 'text-amber-300' : 'text-slate-400'}`}>{ms(e.ms)}</td>
              <td className="whitespace-nowrap pr-3 text-xs text-slate-400">{e.user_id ? `#${e.user_id}` : 'Khách'}</td>
              <td className="max-w-[280px] truncate text-xs text-slate-300" title={e.message || ''}>{e.error_type ? <b className="mr-1 text-rose-300">{e.error_type}</b> : null}{e.message || (e.outcome === 'success' ? '' : '—')}</td>
              <td className="py-1.5 text-right"><span className={`inline-flex items-center rounded-md px-2 py-1 text-[11px] font-semibold ${expanded ? 'bg-indigo-500 text-white' : 'border border-white/10 text-slate-300'}`}>{expanded ? 'Đóng' : 'Chi tiết'}</span></td>
            </tr>
            {expanded && <tr className="bg-indigo-500/10"><td /><td colSpan={7} className="pb-4 pr-3">
              <p className="mb-2 flex items-center gap-1.5 text-[11px] text-indigo-200"><Pause size={11} />Đang tạm dừng tự làm mới để bạn đọc. Bấm "Đóng" để tiếp tục.</p>
              <dl className="grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
                <div><dt className="inline text-slate-500">Thời điểm: </dt><dd className="inline font-mono text-slate-200">{e.ts}</dd></div>
                <div><dt className="inline text-slate-500">Mã trạng thái: </dt><dd className="inline font-mono text-slate-200">{e.status} · {OUTCOME[e.outcome].label}</dd></div>
                <div><dt className="inline text-slate-500">Đường dẫn: </dt><dd className="inline break-all font-mono text-slate-200">{e.method} {e.path}</dd></div>
                <div><dt className="inline text-slate-500">Thời gian xử lý: </dt><dd className="inline font-mono text-slate-200">{ms(e.ms)}</dd></div>
                <div><dt className="inline text-slate-500">Người dùng: </dt><dd className="inline font-mono text-slate-200">{e.user_id ? `#${e.user_id}` : 'Chưa đăng nhập'}</dd></div>
                <div><dt className="inline text-slate-500">Chức năng (route): </dt><dd className="inline font-mono text-slate-200">{e.method} {e.route}</dd></div>
                <div><dt className="inline text-slate-500">Địa chỉ IP: </dt><dd className="inline font-mono text-slate-200">{e.ip || '—'}</dd></div>
                <div className="sm:col-span-2"><dt className="inline text-slate-500">Thông báo: </dt><dd className="inline text-slate-200">{e.message || 'Không có'}</dd></div>
              </dl>
              {e.traceback && <pre className="mt-2 max-h-72 overflow-auto rounded-lg border border-rose-500/20 bg-black/50 p-3 text-[11px] leading-relaxed text-rose-100">{e.traceback}</pre>}
            </td></tr>}
          </Fragment> })}</tbody>
        </table>
        {!logs.length && <p className="py-10 text-center text-sm text-slate-500">{loading ? 'Đang tải…' : 'Không có bản ghi nào khớp bộ lọc.'}</p>}
      </div>
      <div className="flex items-center justify-between border-t border-white/10 px-5 py-3 text-xs text-slate-400">
        <span>{total ? `${offset + 1}–${Math.min(offset + PAGE, total)} / ${total.toLocaleString('vi-VN')} bản ghi` : '0 bản ghi'}</span>
        <div className="flex gap-2"><button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} className={ghostBtn}>Mới hơn</button><button disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)} className={ghostBtn}>Cũ hơn</button></div>
      </div>
    </section>
  </div>
}
