import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ScanFace, WifiOff, Lock, BatteryLow, CheckCircle2, AlertTriangle, XCircle, Clock } from 'lucide-react'
import { WebcamCapture, type FaceOverlayStatus } from '../../components/attendance/WebcamCapture'
import { parseServerDate } from '../../lib/time'

/**
 * Room scanner (kiosk) for a phone fixed in a classroom. It never signs in as a
 * person: it holds a device token that only works for /api/v1/kiosk/*. It
 * follows the room automatically -- scanning while a session of the room is
 * open, a clock otherwise -- and cannot be left without the admin PIN.
 */
const API = `${import.meta.env.VITE_API_URL || ''}/api/v1/kiosk`
const TOKEN_KEY = 'eduface.kiosk.token'
const DEVICE_KEY = 'eduface.kiosk.device'
const POLL_MS = 2500
const SCAN_MS = 900
const RESULT_MS = 3000
const FAIL_MS = 2200

interface DeviceInfo { id: number; name: string; room: string }
interface SessionInfo { id: number; title: string; section_code: string; course_name: string; start: string | null; end: string | null; late_after: string | null; opens_at?: string | null }
interface KioskState { device: DeviceInfo; server_time: string; session: SessionInfo | null; upcoming: SessionInfo | null }
interface ScanResult { result: 'ok' | 'review' | 'already' | 'unmatched' | 'retry' | 'idle'; message?: string; name?: string; student_code?: string; status?: string; time?: string | null }

class KioskError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function kiosk<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = localStorage.getItem(TOKEN_KEY)
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Device-Token': token } : {}), ...(init.headers || {}) },
  })
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new KioskError(body?.message || 'Có lỗi xảy ra. Đang thử lại…', res.status)
  return body as T
}

const hhmm = (iso: string | null | undefined) =>
  iso ? parseServerDate(iso).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) : ''

// Short tones: no audio files, works offline. The context is unlocked by the first tap.
let audio: AudioContext | null = null
function beep(kind: 'ok' | 'warn' | 'fail') {
  try {
    audio ??= new AudioContext()
    const notes = kind === 'ok' ? [880, 1320] : kind === 'warn' ? [660, 660] : [220]
    notes.forEach((freq, i) => {
      const osc = audio!.createOscillator()
      const gain = audio!.createGain()
      osc.frequency.value = freq
      osc.connect(gain)
      gain.connect(audio!.destination)
      const t = audio!.currentTime + i * 0.14
      gain.gain.setValueAtTime(0.25, t)
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.12)
      osc.start(t)
      osc.stop(t + 0.13)
    })
  } catch {
    // audio unavailable: visual feedback is enough
  }
}

export function KioskApp() {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY))
  if (!token) return <PairScreen onPaired={(t) => setToken(t)} />
  return <ScannerScreen onUnpaired={() => {
    localStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(DEVICE_KEY)
    setToken(null)
  }} />
}

function PairScreen({ onPaired }: { onPaired: (token: string) => void }) {
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const res = await kiosk<{ device_token: string; device: DeviceInfo }>('/pair', { method: 'POST', body: JSON.stringify({ code }) })
      localStorage.setItem(TOKEN_KEY, res.device_token)
      localStorage.setItem(DEVICE_KEY, JSON.stringify(res.device))
      onPaired(res.device_token)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không ghép nối được')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-slate-950 p-6 text-white">
      <ScanFace size={56} className="text-teal-400" />
      <h1 className="mt-4 text-2xl font-bold">Máy quét điểm danh</h1>
      <p className="mt-1 max-w-sm text-center text-sm text-slate-400">
        Nhập mã ghép nối 6 số do Quản trị viên tạo ở mục <b className="text-slate-200">Thiết bị điểm danh</b>.
      </p>
      {!window.isSecureContext && (
        <p className="mt-4 max-w-sm rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-center text-xs text-amber-200">
          Trang đang chạy không có HTTPS: trình duyệt điện thoại sẽ chặn camera. Hãy mở bằng địa chỉ https://
        </p>
      )}
      <form onSubmit={(e) => void submit(e)} className="mt-6 flex w-full max-w-xs flex-col items-center gap-3">
        <input
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          inputMode="numeric"
          autoComplete="one-time-code"
          aria-label="Mã ghép nối"
          placeholder="••••••"
          className="w-full rounded-2xl border border-slate-700 bg-slate-900 px-4 py-4 text-center font-mono text-4xl tracking-[0.4em] text-white focus:border-teal-400 focus:outline-hidden"
        />
        {error && <p className="text-sm text-rose-400">{error}</p>}
        <button type="submit" disabled={code.length !== 6 || busy} className="w-full rounded-2xl bg-teal-500 py-3.5 text-base font-bold text-slate-950 disabled:opacity-40">
          {busy ? 'Đang ghép nối…' : 'Ghép nối thiết bị'}
        </button>
      </form>
    </div>
  )
}

function ScannerScreen({ onUnpaired }: { onUnpaired: () => void }) {
  const [state, setState] = useState<KioskState | null>(null)
  const [offline, setOffline] = useState(false)
  const [started, setStarted] = useState(false)
  const [now, setNow] = useState(() => new Date())
  const [result, setResult] = useState<ScanResult | null>(null)
  const [overlay, setOverlay] = useState<FaceOverlayStatus | null>(null)
  const [battery, setBattery] = useState<number | null>(null)
  const batteryRef = useRef<number | null>(null)
  const [askPin, setAskPin] = useState(false)
  const resultUntilRef = useRef(0)
  const inFlightRef = useRef(false)
  const pressTimerRef = useRef<number | undefined>(undefined)

  // A guidance label fades after a moment so it never sticks to the next student.
  useEffect(() => {
    if (!overlay) return
    const t = window.setTimeout(() => setOverlay(null), 2500)
    return () => window.clearTimeout(t)
  }, [overlay])

  // Clock
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000)
    return () => window.clearInterval(t)
  }, [])

  // Battery level (Chrome/Android) is reported with the heartbeat.
  useEffect(() => {
    const nav = navigator as Navigator & { getBattery?: () => Promise<{ level: number; addEventListener: (e: string, f: () => void) => void }> }
    void nav.getBattery?.().then((b) => {
      const update = () => {
        batteryRef.current = Math.round(b.level * 100)
        setBattery(batteryRef.current)
      }
      update()
      b.addEventListener('levelchange', update)
    }).catch(() => undefined)
  }, [])

  // Heartbeat + follow the room's open session.
  useEffect(() => {
    let cancelled = false
    const poll = async () => {
      try {
        const q = batteryRef.current != null ? `?battery=${batteryRef.current}` : ''
        const next = await kiosk<KioskState>(`/state${q}`)
        if (!cancelled) { setState(next); setOffline(false) }
      } catch (err) {
        if (cancelled) return
        if (err instanceof KioskError && err.status === 401) onUnpaired()
        else setOffline(true)
      }
    }
    void poll()
    const t = window.setInterval(() => { void poll() }, POLL_MS)
    return () => { cancelled = true; window.clearInterval(t) }
  }, [onUnpaired])

  // Keep the screen on and stay in the page: no back navigation, warn on reload.
  useEffect(() => {
    let lock: { release: () => Promise<void> } | null = null
    const acquire = async () => {
      try {
        const wl = (navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } }).wakeLock
        lock = (await wl?.request('screen')) ?? null
      } catch { /* not supported */ }
    }
    const onVisible = () => { if (document.visibilityState === 'visible') void acquire() }
    const onPop = () => window.history.pushState(null, '', window.location.href)
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault() }
    if (started) {
      void acquire()
      window.history.pushState(null, '', window.location.href)
      window.addEventListener('popstate', onPop)
      window.addEventListener('beforeunload', onUnload)
      document.addEventListener('visibilitychange', onVisible)
    }
    return () => {
      void lock?.release().catch(() => undefined)
      window.removeEventListener('popstate', onPop)
      window.removeEventListener('beforeunload', onUnload)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [started])

  const start = () => {
    setStarted(true)
    beep('ok') // unlocks audio on iOS/Android
    void document.documentElement.requestFullscreen?.().catch(() => undefined)
  }

  const session = state?.session ?? null
  const scanning = started && Boolean(session) && !offline

  const onFrame = useCallback(async (image: string) => {
    if (inFlightRef.current || Date.now() < resultUntilRef.current) return
    inFlightRef.current = true
    try {
      const res = await kiosk<ScanResult>('/recognitions', { method: 'POST', body: JSON.stringify({ image_base64: image }) })
      if (res.result === 'idle') return
      if (res.result === 'retry') {
        setOverlay({ tone: 'warning', label: res.message || 'Nhìn thẳng vào camera' })
        return
      }
      // Every verdict is shown as a card: who it was, or why it was refused.
      const failed = res.result === 'unmatched'
      const holdMs = failed ? FAIL_MS : RESULT_MS
      resultUntilRef.current = Date.now() + holdMs
      setResult(res)
      setOverlay(null)
      beep(res.result === 'ok' || res.result === 'already' ? 'ok' : failed ? 'fail' : 'warn')
      navigator.vibrate?.(res.result === 'ok' ? 120 : failed ? [200, 80, 200] : [80, 60, 80])
      window.setTimeout(() => setResult(null), holdMs)
    } catch (err) {
      if (err instanceof KioskError && err.status === 401) onUnpaired()
      else if (err instanceof KioskError && err.status === 429) resultUntilRef.current = Date.now() + 1500
      // No / several / blurry faces: guide the student, keep scanning.
      else if (err instanceof KioskError && err.status === 422) setOverlay({ tone: 'warning', label: err.message })
    } finally {
      inFlightRef.current = false
    }
  }, [onUnpaired])

  // Hidden exit: hold the device name for 3 seconds, then the admin PIN.
  const pressStart = () => { pressTimerRef.current = window.setTimeout(() => setAskPin(true), 3000) }
  const pressEnd = () => window.clearTimeout(pressTimerRef.current)

  const device = state?.device ?? (JSON.parse(localStorage.getItem(DEVICE_KEY) || 'null') as DeviceInfo | null)
  // While scanning, the camera fills the whole screen and the rest floats over it.
  const live = started && Boolean(session)

  return (
    <div
      className={live ? 'relative h-dvh select-none overflow-hidden bg-black text-white' : 'flex min-h-dvh select-none flex-col bg-slate-950 text-white'}
      onContextMenu={(e) => e.preventDefault()}
    >
      <header className={`flex items-center justify-between gap-3 px-4 py-3 ${live ? 'absolute inset-x-0 top-0 z-20 bg-linear-to-b from-black/80 to-transparent pb-10' : ''}`}>
        <button
          type="button"
          onPointerDown={pressStart}
          onPointerUp={pressEnd}
          onPointerLeave={pressEnd}
          className="min-w-0 text-left"
          aria-label="Thông tin máy quét (giữ 3 giây để thoát)"
        >
          <div className="truncate text-sm font-bold">{device?.name ?? 'Máy quét'}</div>
          <div className="text-xs text-slate-400">Phòng {device?.room}</div>
        </button>
        <div className="flex items-center gap-3 text-xs text-slate-300">
          {battery != null && battery <= 20 && <span className="flex items-center gap-1 text-amber-300"><BatteryLow size={14} />{battery}%</span>}
          {offline
            ? <span className="flex items-center gap-1 rounded-full bg-rose-500/20 px-2 py-1 font-bold text-rose-300"><WifiOff size={13} /> Mất kết nối</span>
            : <span className="flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-1 font-bold text-emerald-300"><span className="h-1.5 w-1.5 rounded-full bg-emerald-400" /> Trực tuyến</span>}
          <span className="font-mono text-base font-bold text-white">{now.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</span>
        </div>
      </header>

      {!started ? (
        <button type="button" onClick={start} className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
          <ScanFace size={72} className="text-teal-400" />
          <span className="text-2xl font-bold">Chạm để bắt đầu</span>
          <span className="max-w-xs text-center text-sm text-slate-400">Máy sẽ chạy toàn màn hình và tự quét khi giảng viên mở điểm danh ở phòng này.</span>
        </button>
      ) : !session ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <div className="font-mono text-7xl font-bold tracking-tight">{now.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</div>
          <div className="text-sm text-slate-400">{now.toLocaleDateString('vi-VN', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' })}</div>
          <div className="mt-8 flex items-center gap-2 rounded-full bg-slate-800 px-4 py-2 text-sm text-slate-300">
            <Clock size={15} /> Chưa mở điểm danh
          </div>
          {state?.upcoming && (
            <p className="mt-3 max-w-sm text-sm text-slate-400">
              Buổi tiếp theo: <b className="text-slate-200">{state.upcoming.course_name}</b> · {state.upcoming.section_code}
              <br />{hhmm(state.upcoming.start)} – {hhmm(state.upcoming.end)}
              {state.upcoming.opens_at && <><br />Tự mở điểm danh lúc <b className="text-slate-200">{hhmm(state.upcoming.opens_at)}</b></>}
            </p>
          )}
        </div>
      ) : session && (
        <>
          <div className="absolute inset-0">
            <WebcamCapture
              fill
              autoCapture={scanning}
              captureIntervalMs={SCAN_MS}
              onCaptureFrame={onFrame}
              gateWithFaceDetector
              showFaceBoxes
              faceOverlay={overlay}
              showControls={false}
              isScanning={scanning}
              label="Nhìn thẳng vào camera"
              overlayText="Cách máy 40–60 cm · nhìn thẳng vào camera"
            />
            {result && <ResultCard result={result} />}
          </div>
          <div className="pointer-events-none absolute inset-x-3 top-16 z-20 rounded-2xl bg-black/50 px-4 py-2 text-center backdrop-blur-sm">
            <div className="text-base font-bold text-teal-200">{session.course_name}</div>
            <div className="text-xs text-teal-100/80">
              {session.section_code} · {session.title.split(' - ')[0]} · {hhmm(session.start)}–{hhmm(session.end)} · muộn sau {hhmm(session.late_after)}
            </div>
          </div>
        </>
      )}

      {askPin && <PinDialog onCancel={() => setAskPin(false)} onUnpaired={onUnpaired} />}
    </div>
  )
}

function ResultCard({ result }: { result: ScanResult }) {
  const spoof = Boolean(result.message?.includes('giả mạo'))
  const tone = result.result === 'ok'
    ? { cls: 'bg-emerald-600/95', Icon: CheckCircle2, verdict: 'ĐIỂM DANH THÀNH CÔNG', sub: `${result.status} · lúc ${hhmm(result.time)}` }
    : result.result === 'review'
      ? { cls: 'bg-amber-500/95', Icon: AlertTriangle, verdict: 'ĐÃ GHI NHẬN · CHỜ XÁC NHẬN', sub: result.message }
      : result.result === 'already'
        ? { cls: 'bg-sky-600/95', Icon: CheckCircle2, verdict: 'ĐÃ ĐIỂM DANH TRƯỚC ĐÓ', sub: result.message }
        : { cls: 'bg-rose-600/95', Icon: XCircle, verdict: spoof ? 'NGHI NGỜ GIẢ MẠO' : 'KHÔNG ĐÚNG KHUÔN MẶT', sub: result.message }
  const { Icon } = tone
  return (
    <div
      className={`absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 p-6 text-center text-white animate-pop-in ${tone.cls}`}
      role="status"
      aria-live="assertive"
      data-result={result.result}
    >
      <Icon size={76} strokeWidth={2.5} />
      <div className="text-lg font-extrabold tracking-wide">{tone.verdict}</div>
      {result.name ? (
        <>
          <div className="mt-1 text-3xl font-extrabold leading-tight">{result.name}</div>
          {result.student_code && <div className="rounded-lg bg-white/20 px-3 py-1 font-mono text-xl font-bold">MSSV: {result.student_code}</div>}
        </>
      ) : result.result === 'unmatched' && (
        <div className="mt-1 text-2xl font-extrabold">Chưa điểm danh</div>
      )}
      <div className="mt-1 text-base font-semibold opacity-95">{tone.sub}</div>
      {result.result === 'unmatched' && !spoof && <div className="text-sm opacity-85">Nhìn thẳng vào camera và thử lại, hoặc báo giảng viên.</div>}
    </div>
  )
}

function PinDialog({ onCancel, onUnpaired }: { onCancel: () => void; onUnpaired: () => void }) {
  const [pin, setPin] = useState('')
  const [error, setError] = useState<string | null>(null)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await kiosk('/unpair', { method: 'POST', body: JSON.stringify({ pin }) })
      void document.exitFullscreen?.().catch(() => undefined)
      onUnpaired()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thoát được')
      setPin('')
    }
  }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6">
      <form onSubmit={(e) => void submit(e)} className="w-full max-w-xs rounded-2xl bg-slate-900 p-5 text-center">
        <Lock className="mx-auto text-amber-300" />
        <h2 className="mt-2 font-bold">Thoát chế độ máy quét</h2>
        <p className="mt-1 text-xs text-slate-400">Nhập mã PIN quản trị. Sau khi thoát, máy phải ghép nối lại.</p>
        <input
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
          inputMode="numeric"
          type="password"
          aria-label="Mã PIN"
          autoFocus
          className="mt-3 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-3 text-center font-mono text-2xl tracking-[0.3em]"
        />
        {error && <p className="mt-2 text-xs text-rose-400">{error}</p>}
        <div className="mt-4 flex gap-2">
          <button type="button" onClick={onCancel} className="flex-1 rounded-xl border border-slate-700 py-2.5 text-sm">Hủy</button>
          <button type="submit" disabled={pin.length < 4} className="flex-1 rounded-xl bg-amber-400 py-2.5 text-sm font-bold text-slate-950 disabled:opacity-40">Thoát</button>
        </div>
      </form>
    </div>
  )
}
