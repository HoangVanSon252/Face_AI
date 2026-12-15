import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Smartphone, Plus, RefreshCw, KeyRound, Ban, Trash2, BatteryMedium, Wifi, WifiOff, Info } from 'lucide-react'
import { scannerService, type ScannerDevice, type ScannerDeviceWithCode } from '../../services/api'
import { useToast } from '../../components/common/Toast'
import { Modal } from '../../components/common/Modal'
import { ConfirmModal } from '../../components/common/ConfirmModal'
import { parseServerDate } from '../../lib/time'

const ago = (iso: string | null) => {
  if (!iso) return 'chưa kết nối'
  const s = Math.max(0, Math.round((Date.now() - parseServerDate(iso).getTime()) / 1000))
  if (s < 60) return `${s} giây trước`
  if (s < 3600) return `${Math.round(s / 60)} phút trước`
  if (s < 86400) return `${Math.round(s / 3600)} giờ trước`
  return parseServerDate(iso).toLocaleDateString('vi-VN')
}

const kioskUrl = () => `${window.location.origin}/kiosk`

/**
 * Admin page for the room scanners: phones fixed in each classroom that only
 * scan faces. Each is bound to a room and follows that room's open session.
 */
export function ScannerDevicesView() {
  const { showToast } = useToast()
  const [devices, setDevices] = useState<ScannerDevice[] | null>(null)
  const [rooms, setRooms] = useState<string[]>([])
  const [creating, setCreating] = useState(false)
  const [pairing, setPairing] = useState<ScannerDeviceWithCode | null>(null)
  const [confirm, setConfirm] = useState<{ device: ScannerDevice; kind: 'revoke' | 'delete' } | null>(null)

  const load = useCallback(async () => {
    try {
      setDevices(await scannerService.list())
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Không tải được danh sách máy quét', 'error')
      setDevices([])
    }
  }, [showToast])

  useEffect(() => {
    void load()
    void scannerService.rooms().then(setRooms).catch(() => setRooms([]))
    // Online status and battery come from each phone's heartbeat.
    const t = window.setInterval(() => { void load() }, 5000)
    return () => window.clearInterval(t)
  }, [load])

  const newCode = async (device: ScannerDevice) => {
    try {
      setPairing(await scannerService.newPairingCode(device.id))
      await load()
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Không tạo được mã ghép nối', 'error')
    }
  }

  const runConfirm = async () => {
    if (!confirm) return
    const { device, kind } = confirm
    setConfirm(null)
    try {
      if (kind === 'revoke') await scannerService.revoke(device.id)
      else await scannerService.remove(device.id)
      showToast(kind === 'revoke' ? `Đã thu hồi ${device.name}` : `Đã xóa ${device.name}`, 'success')
      await load()
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Thao tác thất bại', 'error')
    }
  }

  const online = (devices ?? []).filter((d) => d.online).length

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <span className="rounded-md border border-teal-100 bg-teal-50 px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-teal-700">
            Thiết bị điểm danh
          </span>
          <h2 className="mt-2 text-xl font-bold text-slate-800">Máy quét phòng học</h2>
          <p className="mt-0.5 max-w-2xl text-xs text-slate-500">
            Mỗi phòng học gắn một điện thoại làm máy quét khuôn mặt. Máy không đăng nhập bằng tài khoản người dùng, không có chức năng quản lý,
            tự quét khi giảng viên mở điểm danh ở phòng đó và chỉ thoát được bằng mã PIN quản trị.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => void load()} className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
            <RefreshCw size={13} /> Tải lại
          </button>
          <button type="button" onClick={() => setCreating(true)} className="flex items-center gap-1.5 rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-teal-800">
            <Plus size={14} /> Thêm máy quét
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex items-center gap-2 border-b border-slate-100 p-4 text-sm font-bold text-slate-800">
          <Smartphone size={17} className="text-teal-700" />
          {devices === null ? 'Đang tải…' : `${devices.length} máy quét · ${online} đang trực tuyến`}
        </div>
        {devices && devices.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">Chưa có máy quét nào. Bấm “Thêm máy quét” để gắn điện thoại cho một phòng học.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-[11px] font-bold uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Máy quét</th>
                  <th className="px-4 py-2.5">Phòng</th>
                  <th className="px-4 py-2.5">Trạng thái</th>
                  <th className="px-4 py-2.5">Pin</th>
                  <th className="px-4 py-2.5">Lần cuối</th>
                  <th className="px-4 py-2.5 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(devices ?? []).map((d) => (
                  <tr key={d.id} data-testid={`scanner-row-${d.id}`}>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-slate-800">{d.name}</div>
                      <div className="max-w-[220px] truncate text-[11px] text-slate-400" title={d.user_agent ?? ''}>{d.user_agent || '—'}</div>
                    </td>
                    <td className="px-4 py-3 font-mono font-semibold text-slate-700">{d.room}</td>
                    <td className="px-4 py-3">
                      {d.online ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-bold text-emerald-700"><Wifi size={12} /> Trực tuyến</span>
                      ) : d.paired ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-bold text-slate-600"><WifiOff size={12} /> Ngoại tuyến</span>
                      ) : d.pairing_pending ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-700"><KeyRound size={12} /> Chờ ghép nối</span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 py-0.5 text-xs font-bold text-rose-700"><Ban size={12} /> Chưa ghép nối</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-slate-600">
                      {d.battery_percent == null ? '—' : (
                        <span className={`inline-flex items-center gap-1 ${d.battery_percent <= 20 ? 'font-bold text-rose-600' : ''}`}>
                          <BatteryMedium size={14} /> {d.battery_percent}%
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-500">{ago(d.last_seen_at)}</td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1.5">
                        <button type="button" onClick={() => void newCode(d)} className="flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                          <KeyRound size={12} /> {d.paired ? 'Ghép lại' : 'Mã ghép nối'}
                        </button>
                        {d.paired && (
                          <button type="button" onClick={() => setConfirm({ device: d, kind: 'revoke' })} className="flex items-center gap-1 rounded-lg border border-amber-200 px-2.5 py-1 text-xs font-semibold text-amber-700 hover:bg-amber-50">
                            <Ban size={12} /> Thu hồi
                          </button>
                        )}
                        <button type="button" aria-label={`Xóa ${d.name}`} onClick={() => setConfirm({ device: d, kind: 'delete' })} className="rounded-lg border border-rose-200 px-2 py-1 text-rose-600 hover:bg-rose-50">
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <SetupGuide />

      {creating && (
        <CreateDeviceModal
          rooms={rooms}
          onClose={() => setCreating(false)}
          onCreated={(device) => { setCreating(false); setPairing(device); void load() }}
        />
      )}

      {pairing && (
        <Modal open onClose={() => setPairing(null)} title={`Ghép nối ${pairing.name}`} maxWidth="440px">
          <div className="space-y-4 text-center">
            <p className="text-sm text-slate-600">Trên điện thoại đặt ở phòng <b>{pairing.room}</b>, mở địa chỉ:</p>
            <div className="break-all rounded-lg bg-slate-100 px-3 py-2 font-mono text-sm font-semibold text-slate-800">{kioskUrl()}</div>
            <p className="text-sm text-slate-600">rồi nhập mã ghép nối:</p>
            <div data-testid="pairing-code" className="font-mono text-5xl font-extrabold tracking-[0.25em] text-teal-700">{pairing.pairing_code}</div>
            <p className="text-xs text-slate-500">
              Mã dùng một lần, hết hạn lúc {parseServerDate(pairing.pairing_expires_at).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}.
              Mã chỉ hiển thị lúc này; nếu lỡ đóng, bấm “Ghép lại” để tạo mã mới.
            </p>
          </div>
        </Modal>
      )}

      <ConfirmModal
        isOpen={confirm !== null}
        title={confirm?.kind === 'revoke' ? 'Thu hồi máy quét' : 'Xóa máy quét'}
        message={confirm?.kind === 'revoke'
          ? `${confirm.device.name} sẽ bị đăng xuất ngay và không quét được nữa cho tới khi ghép nối lại. Dùng khi mất hoặc thay điện thoại.`
          : `Xóa ${confirm?.device.name ?? ''}? Lịch sử điểm danh vẫn được giữ lại.`}
        confirmText={confirm?.kind === 'revoke' ? 'Thu hồi' : 'Xóa'}
        variant={confirm?.kind === 'revoke' ? 'warning' : 'danger'}
        onConfirm={() => void runConfirm()}
        onCancel={() => setConfirm(null)}
      />
    </div>
  )
}

function CreateDeviceModal({ rooms, onClose, onCreated }: { rooms: string[]; onClose: () => void; onCreated: (d: ScannerDeviceWithCode) => void }) {
  const { showToast } = useToast()
  const [name, setName] = useState('')
  const [room, setRoom] = useState('')
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    try {
      onCreated(await scannerService.create({ name: name.trim(), room: room.trim(), exit_pin: pin }))
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Không tạo được máy quét', 'error')
    } finally {
      setBusy(false)
    }
  }

  const input = 'mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-teal-500 focus:outline-hidden'
  return (
    <Modal open onClose={onClose} title="Thêm máy quét" maxWidth="460px">
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <label className="block text-xs font-semibold text-slate-600">
          Tên máy
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="VD: Máy cửa A101" className={input} required minLength={2} maxLength={100} />
        </label>
        <label className="block text-xs font-semibold text-slate-600">
          Phòng học
          <select value={room} onChange={(e) => setRoom(e.target.value)} className={`${input} bg-white`} required disabled={!rooms.length}>
            <option value="" disabled>{rooms.length ? '— Chọn phòng —' : 'Chưa có phòng nào'}</option>
            {rooms.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          <span className="mt-1 block font-normal text-slate-400">
            {rooms.length
              ? 'Danh sách phòng lấy từ các ca học. Máy tự quét cho phiên điểm danh đang mở ở phòng này.'
              : 'Chưa ca học nào có phòng. Hãy gán phòng cho ca học (mục Ca học & lịch) trước.'}
          </span>
        </label>
        <label className="block text-xs font-semibold text-slate-600">
          Mã PIN thoát (4–8 chữ số)
          <input value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))} inputMode="numeric" type="password" className={input} required minLength={4} />
          <span className="mt-1 block font-normal text-slate-400">Chỉ quản trị viên biết; cần để thoát chế độ máy quét trên điện thoại.</span>
        </label>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-semibold text-slate-700">Hủy</button>
          <button type="submit" disabled={busy || pin.length < 4 || !room} className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">
            {busy ? 'Đang tạo…' : 'Tạo và lấy mã ghép nối'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function SetupGuide() {
  return (
    <div className="rounded-xl border border-slate-200/80 bg-white p-5 shadow-xs">
      <div className="flex items-center gap-2 text-sm font-bold text-slate-800"><Info size={16} className="text-teal-700" /> Cài đặt điện thoại thành máy quét</div>
      <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-xs text-slate-600">
        <li>Dùng địa chỉ <b>https://</b> (camera trên điện thoại bị chặn khi không có HTTPS). Mở <span className="font-mono">{kioskUrl()}</span> bằng Chrome (Android) hoặc Safari (iPhone).</li>
        <li>Nhập mã ghép nối 6 số, cho phép camera, chạm “Bắt đầu”: máy chạy toàn màn hình và giữ màn hình luôn sáng.</li>
        <li>Khóa máy vào ứng dụng: Android bật <b>Ghim màn hình</b> (Cài đặt → Bảo mật → Ghim ứng dụng); iPhone bật <b>Truy cập được hướng dẫn</b> (Cài đặt → Trợ năng). Học sinh không thể thoát hay mở ứng dụng khác.</li>
        <li>Gắn máy cố định ở cửa lớp, cắm sạc, camera trước ngang tầm mặt. Máy tự hiển thị đồng hồ khi chưa có phiên và tự quét khi giảng viên mở điểm danh.</li>
        <li>Thoát chế độ máy quét: giữ tên máy ở góc trên 3 giây rồi nhập mã PIN. Mất máy: bấm “Thu hồi” để vô hiệu hóa ngay.</li>
      </ol>
    </div>
  )
}
