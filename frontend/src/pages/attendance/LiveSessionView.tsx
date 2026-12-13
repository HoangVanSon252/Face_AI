import { useState, useEffect, useRef } from 'react'
import {
  X,
  Check,
  Radio,
  Clock,
  ShieldAlert,
  AlertCircle,
  CheckCircle2,
  Image as ImageIcon,
  Smartphone,
  Wifi,
  WifiOff,
  BatteryMedium,
} from 'lucide-react'
import type { AttendanceSession, AttendanceLog } from '../../types'
import { attendanceService, sessionService, classService, userService, scannerService, type ScannerDevice } from '../../services/api'
import { AttendanceWebSocketClient, type WsConnectionState } from '../../websocket/attendanceWs'
import { ConfirmModal } from '../../components/common/ConfirmModal'
import { useToast } from '../../components/common/Toast'
import { cn } from '../../lib/utils'

interface LiveSessionViewProps {
  session?: AttendanceSession
  onCloseSession: () => void
  canOperate: boolean
}

interface RosterStudent {
  id?: number
  name: string
  code: string
  present: boolean
  isLate: boolean
  lateMinutes?: number
  time: string
  confidence: number
  manual?: boolean
}

export function LiveSessionView({ session, onCloseSession, canOperate }: LiveSessionViewProps) {
  const { showToast } = useToast()
  const activeSessionId = session?.sessionId ?? ''
  const numericSessionId = session?.id
  const targetClassId = session?.classId ?? ''
  const activeClassName = session?.className ?? ''
  const activeRoom = session?.room ?? ''
  const sessionTitle = session?.title || activeSessionId

  const [showCloseModal, setShowCloseModal] = useState(false)
  const [wsStatus, setWsStatus] = useState<WsConnectionState>('connecting')
  const [wsAttempt, setWsAttempt] = useState(0)
  const wsClientRef = useRef<AttendanceWebSocketClient | null>(null)
  const [currentTime, setCurrentTime] = useState(new Date().toLocaleTimeString('vi-VN'))

  const [feedLogs, setFeedLogs] = useState<AttendanceLog[]>([])
  const [reviewQueue, setReviewQueue] = useState<AttendanceLog[]>([])
  const [evidence, setEvidence] = useState<{ name: string; url: string } | null>(null)
  const [roster, setRoster] = useState<RosterStudent[]>([])
  const [markingId, setMarkingId] = useState<number | null>(null)

  // Clock
  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date().toLocaleTimeString('vi-VN'))
    }, 1000)
    return () => clearInterval(timer)
  }, [])

  // TEA_03: Dynamically load students belonging to this class & session
  useEffect(() => {
    if (!canOperate || !numericSessionId || !targetClassId) {
      setRoster([])
      setFeedLogs([])
      setReviewQueue([])
      return
    }

    const loadData = async () => {
      const [classes, users, logs] = await Promise.all([
        classService.getClasses(),
        userService.getUsers(),
        attendanceService.getLogs(String(numericSessionId)),
      ])

      const foundClass = classes.find((c) => c.classId === targetClassId)
      const studentIds = foundClass?.studentIds ?? []

      const classRoster: RosterStudent[] = studentIds.map((sid) => {
        const u = users.find((user) => user.userId === sid)
        const log = logs.find((l) => l.studentId === sid)
        const isPresent = Boolean(log && (log.status === 'present' || log.status === 'late'))
        const isLate = Boolean(log && log.status === 'late')
        return {
          id: u?.id,
          name: u ? u.fullName : sid,
          code: sid,
          present: isPresent,
          isLate,
          lateMinutes: log?.lateMinutes,
          time: log ? log.checkInTime : 'Chưa ghi nhận',
          confidence: log ? log.confidenceScore : 0,
        }
      })

      setRoster(classRoster)
      setFeedLogs(logs)
      setReviewQueue(logs.filter((l) => l.reviewStatus === 'pending'))
    }

    void loadData()
  }, [canOperate, numericSessionId, targetClassId])

  // Setup WebSocket Client
  useEffect(() => {
    if (!canOperate || !numericSessionId || numericSessionId <= 0) {
      setWsStatus('offline')
      return
    }
    const client = new AttendanceWebSocketClient(numericSessionId)
    wsClientRef.current = client

    const refreshFromServer = async () => {
      const logs = await attendanceService.getLogs(String(numericSessionId))
      setFeedLogs(logs)
      setReviewQueue(logs.filter((log) => log.reviewStatus === 'pending'))
      setRoster((previous) => previous.map((student) => {
        const log = logs.find((item) => item.studentId === student.code)
        if (!log) return student
        const isPresent = log.status === 'present' || log.status === 'late'
        const isLate = log.status === 'late'
        return {
          ...student,
          present: isPresent,
          isLate,
          lateMinutes: log.lateMinutes,
          time: log.checkInTime,
          confidence: log.confidenceScore,
        }
      }))
    }

    const unsubscribe = client.subscribe(async (msg) => {
      if (msg.type === 'attendance_detected') {
        await refreshFromServer()
        showToast('Đã ghi nhận một lượt nhận diện mới.', 'success')
      } else if (msg.type === 'connection') {
        setWsStatus(msg.payload.state as WsConnectionState)
        setWsAttempt(Number(msg.payload.attempt) || 0)
        // Events published while offline are not replayed: reload the feed.
        if (msg.payload.state === 'connected' && msg.payload.resumed) {
          await refreshFromServer()
        }
      }
    })
    client.connect()

    return () => {
      unsubscribe()
      client.disconnect()
      wsClientRef.current = null
    }
  }, [canOperate, numericSessionId, showToast])

  // Evidence photo for a review-queue item (fetched through the backend, audited)
  const handleViewEvidence = async (item: AttendanceLog) => {
    try {
      const url = await attendanceService.getEvidenceObjectUrl(item.id)
      setEvidence((prev) => {
        if (prev) URL.revokeObjectURL(prev.url)
        return { name: item.studentName, url }
      })
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Không tải được ảnh bằng chứng.', 'error')
    }
  }

  const closeEvidence = () => {
    setEvidence((prev) => {
      if (prev) URL.revokeObjectURL(prev.url)
      return null
    })
  }

  // Manual mark when the camera cannot recognise a student (server clock decides on-time / late).
  const markManually = async (student: RosterStudent, status?: 'EXCUSED') => {
    if (!numericSessionId || !student.id) return
    setMarkingId(student.id)
    try {
      await attendanceService.markManual(numericSessionId, student.id, status, status ? 'Vắng có phép (giảng viên ghi nhận)' : 'Điểm danh thủ công')
      const logs = await attendanceService.getLogs(String(numericSessionId))
      setFeedLogs(logs)
      setRoster((previous) => previous.map((item) => {
        const log = logs.find((l) => l.studentId === item.code)
        if (!log) return item
        return { ...item, present: log.status === 'present' || log.status === 'late', isLate: log.status === 'late', lateMinutes: log.lateMinutes, time: log.checkInTime, confidence: log.confidenceScore, manual: true }
      }))
      showToast(status ? `Đã ghi nhận ${student.name} vắng có phép.` : `Đã điểm danh thủ công cho ${student.name}.`, 'success')
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Không thể điểm danh thủ công', 'error')
    } finally {
      setMarkingId(null)
    }
  }

  // Approve in review queue
  const handleApprove = async (id: number) => {
    await attendanceService.approveLog(id)
    setReviewQueue((prev) => prev.filter((item) => item.id !== id))
    setFeedLogs((prev) =>
      prev.map((item) => (item.id === id ? { ...item, reviewStatus: 'approved' } : item))
    )
    showToast('Đã phê duyệt điểm danh chính thức!', 'success')
  }

  // Reject in review queue
  const handleReject = async (id: number) => {
    await attendanceService.rejectLog(id)
    setReviewQueue((prev) => prev.filter((item) => item.id !== id))
    setFeedLogs((prev) =>
      prev.map((item) => (item.id === id ? { ...item, reviewStatus: 'rejected', status: 'absent' } : item))
    )
    showToast('Đã từ chối kết quả nhận diện.', 'error')
  }

  // Close session
  const handleCloseSession = () => {
    setShowCloseModal(true)
  }

  const executeCloseSession = async () => {
    setShowCloseModal(false)
    if (!numericSessionId) return
    await sessionService.closeSession(String(numericSessionId))
    showToast(`Đã kết thúc phiên điểm danh ${activeSessionId}`, 'info')
    onCloseSession()
  }

  const onTimeCount = roster.filter((r) => r.present && !r.isLate).length
  const lateCount = roster.filter((r) => r.present && r.isLate).length
  const presentCount = onTimeCount + lateCount
  const totalCount = roster.length
  const percent = totalCount > 0 ? Math.round((presentCount / totalCount) * 100) : 0

  const isCurrentlyLate = (() => {
    if (session?.lateAfterAt) {
      return new Date().getTime() > new Date(session.lateAfterAt).getTime()
    }
    if (session?.lateAfter) {
      const [lh, lm] = session.lateAfter.split(':').map(Number)
      const now = new Date()
      const lateDate = new Date()
      lateDate.setHours(lh, lm, 0, 0)
      return now.getTime() > lateDate.getTime()
    }
    return false
  })()

  if (!canOperate) {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-6 text-sm text-amber-800">
        Only staff can operate an attendance session. Students can register their face and view attendance history.
      </div>
    )
  }

  if (!session || !numericSessionId) {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-6 text-sm text-amber-800">
        Không có phiên điểm danh đang mở. Hãy mở một phiên từ ca học trước.
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Session Topbar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 bg-white p-4 rounded-xl border border-slate-200 shadow-xs">
        <div>
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-200 animate-pulse">
              <Radio size={12} /> TRỰC TIẾP
            </span>
            <span className="font-mono text-xs font-semibold text-slate-500">{activeSessionId}</span>
            <span className="text-xs text-slate-400">·</span>
            <span className="text-xs font-bold text-teal-800 bg-teal-50 px-2 py-0.5 rounded border border-teal-100">
              {sessionTitle}
            </span>
          </div>
          <h2 className="text-lg font-bold text-slate-800 mt-1">
            {activeClassName} · <span className="text-teal-700 font-medium">{activeRoom}</span>
          </h2>
          <div className="flex items-center flex-wrap gap-2 text-xs text-slate-500 mt-1">
            <span className="flex items-center gap-1">
              <Clock size={13} className="text-slate-400" />
              Khung giờ: <b>{session.startTime} - {session.endTime}</b>
            </span>
            <span>·</span>
            <span className="text-amber-800 bg-amber-50 px-2 py-0.5 rounded border border-amber-200/60 font-mono text-[11px]">
              Mốc tính muộn: {session.lateAfter}
            </span>
          </div>
        </div>

        <div className="flex items-center flex-wrap gap-3">
          {/* Realtime status banner */}
          {isCurrentlyLate ? (
            <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-50 text-amber-800 border border-amber-200">
              <AlertCircle size={14} className="text-amber-600" />
              <span>Đã quá mốc tính muộn ({session.lateAfter}) - Check-in sẽ tính ĐI TRỄ</span>
            </div>
          ) : (
            <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
              <CheckCircle2 size={14} className="text-emerald-600" />
              <span>Đang đúng hạn (trước {session.lateAfter}) - Check-in tính ĐÚNG GIỜ</span>
            </div>
          )}

          <div className="hidden sm:flex items-center gap-1.5 text-xs text-slate-500 bg-slate-50 px-3 py-1.5 rounded-lg border border-slate-200">
            <Clock size={14} className="text-teal-600" />
            <span className="font-mono font-medium">{currentTime}</span>
          </div>
          <button
            onClick={handleCloseSession}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-rose-600 hover:bg-rose-700 text-white shadow-xs transition"
          >
            <X size={15} /> Đóng phiên điểm danh
          </button>
        </div>
      </div>

      {/* Main Row: Camera Feed & Live Attendance Status */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Room scanner status (7 cols): the lecturer's account never scans faces itself */}
        <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200/80 shadow-xs p-5 flex flex-col gap-4">
          <ScannerStatusPanel sessionId={numericSessionId} room={activeRoom} />

          <div className="rounded-lg border border-slate-100 bg-slate-50 p-4 text-xs text-slate-600">
            <p className="font-bold text-slate-700">Sinh viên điểm danh như thế nào?</p>
            <ol className="mt-1.5 list-decimal space-y-1 pl-4">
              <li>Máy quét gắn ở phòng <b>{activeRoom || '—'}</b> tự chuyển sang chế độ quét khi phiên này mở.</li>
              <li>Sinh viên lần lượt nhìn vào máy; kết quả hiện ngay trên máy và trong bảng bên phải.</li>
              <li>Lượt nhận diện chưa chắc chắn vào <b>hàng chờ duyệt</b> bên dưới; sinh viên quên hoặc máy hỏng: bấm <b>Có mặt</b> / <b>Có phép</b> trong danh sách.</li>
            </ol>
          </div>

          <div className="mt-auto flex items-center justify-end text-xs text-slate-500 px-1">
            {wsStatus === 'offline' ? (
              <button
                type="button"
                onClick={() => wsClientRef.current?.reconnectNow()}
                className="font-medium text-rose-600 underline underline-offset-2"
              >
                🔴 Mất kết nối máy chủ — bấm để kết nối lại
              </button>
            ) : (
              <span
                aria-live="polite"
                className={cn('font-medium', wsStatus === 'connected' ? 'text-teal-600' : 'text-amber-600')}
              >
                {wsStatus === 'connected' && '🟢 Đã kết nối thời gian thực'}
                {wsStatus === 'connecting' && '🟡 Đang kết nối...'}
                {wsStatus === 'reconnecting' && `🟡 Mạng gián đoạn — đang thử kết nối lại (lần ${Math.max(wsAttempt, 1)})...`}
              </span>
            )}
          </div>
        </div>

        {/* Live Attendance Stats & Roster (5 cols) */}
        <div className="lg:col-span-5 bg-white rounded-xl border border-slate-200/80 shadow-xs p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-base font-bold text-slate-800">Sĩ số trực tiếp</h3>
                <p className="text-xs text-slate-500">
                  {presentCount} / {totalCount} sinh viên đã có mặt
                </p>
              </div>
              <span className="text-2xl font-black text-teal-700">{percent}%</span>
            </div>

            {/* Progress Bar */}
            <div className="my-3 w-full bg-slate-100 h-2.5 rounded-full overflow-hidden">
              <div
                className="bg-teal-600 h-full rounded-full transition-all duration-500"
                style={{ width: `${percent}%` }}
              />
            </div>

            {/* Legend */}
            <div className="flex items-center flex-wrap gap-3 text-xs font-medium text-slate-600 mb-3">
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" />
                Đúng giờ: <b className="text-emerald-700 font-bold">{onTimeCount}</b>
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-amber-500" />
                Đi trễ: <b className="text-amber-700 font-bold">{lateCount}</b>
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-slate-300" />
                Vắng mặt: <b className="text-slate-800">{totalCount - presentCount}</b>
              </span>
            </div>

            {/* Mini Roster */}
            <div className="max-h-64 overflow-y-auto space-y-2 pr-1">
              {roster.map((stu) => (
                <div
                  key={stu.code}
                  className="p-2.5 rounded-lg border border-slate-100 hover:bg-slate-50 flex items-center justify-between transition text-xs"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className={cn(
                        'w-2 h-2 rounded-full shrink-0',
                        stu.present
                          ? stu.isLate
                            ? 'bg-amber-500'
                            : 'bg-emerald-500'
                          : 'bg-slate-300'
                      )}
                    />
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-800 truncate">
                        {stu.name} <span className="text-[11px] font-mono text-slate-400">({stu.code})</span>
                      </div>
                      <div className="text-[11px] text-slate-400">
                        {stu.present
                          ? stu.manual || !stu.confidence
                            ? `${stu.isLate ? 'Đi trễ' : 'Có mặt'} · thủ công${stu.time && stu.time !== 'Chưa ghi nhận' ? ` lúc ${stu.time}` : ''}`
                            : stu.isLate
                              ? `Đi trễ ${stu.lateMinutes ? `(+${stu.lateMinutes}p)` : ''} · ${Math.round(stu.confidence)}% lúc ${stu.time}`
                              : `Đúng giờ · ${Math.round(stu.confidence)}% lúc ${stu.time}`
                          : 'Chưa ghi nhận'}
                      </div>
                    </div>
                  </div>
                  {!stu.present && stu.id ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={markingId === stu.id}
                        onClick={() => void markManually(stu)}
                        className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1 text-[10px] font-bold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                        title="Camera không nhận được: điểm danh thủ công (giờ server quyết định đúng giờ/trễ)"
                      >
                        Có mặt
                      </button>
                      <button
                        type="button"
                        disabled={markingId === stu.id}
                        onClick={() => void markManually(stu, 'EXCUSED')}
                        className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[10px] font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-50"
                        title="Sinh viên vắng có phép"
                      >
                        Có phép
                      </button>
                    </div>
                  ) : (
                  <span
                    className={cn(
                      'px-2 py-0.5 rounded text-[10px] font-bold shrink-0',
                      stu.present
                        ? stu.isLate
                          ? 'bg-amber-50 text-amber-700 border border-amber-200'
                          : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : 'bg-slate-100 text-slate-500'
                    )}
                  >
                    {stu.present ? (stu.isLate ? 'ĐI TRỄ' : 'ĐÚNG GIỜ') : 'VẮNG'}
                  </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Bottom Grid: Realtime Event Feed & Low-Confidence Review Queue */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Realtime Event Feed */}
        <div className="bg-white rounded-xl border border-slate-200/80 shadow-xs p-5">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100 mb-3">
            <div>
              <h3 className="text-base font-bold text-slate-800">Feed nhận diện Realtime</h3>
              <p className="text-xs text-slate-500">Kết quả từ máy quét, cập nhật thời gian thực</p>
            </div>
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold bg-teal-50 text-teal-700 border border-teal-200">
              <span className="w-1.5 h-1.5 rounded-full bg-teal-600 animate-ping" />
              LIVE
            </span>
          </div>

          <div className="max-h-64 overflow-y-auto space-y-2">
            {feedLogs.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400">
                Đang chờ sinh viên đầu tiên quét trên máy quét phòng học...
              </div>
            ) : (
              feedLogs.map((log) => {
                const isValid = log.reviewStatus === 'approved'
                return (
                  <div
                    key={log.id}
                    className="p-2.5 rounded-lg border border-slate-100 hover:bg-slate-50 flex items-center justify-between gap-3 text-xs transition"
                  >
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-[11px] font-medium text-slate-400">{log.checkInTime}</span>
                      <div>
                        <div className="font-semibold text-slate-800">{log.studentName}</div>
                        <div className="text-[11px] text-slate-400 font-mono">{log.studentId}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="font-bold text-slate-700">{log.confidenceScore.toFixed(1)}%</span>
                      <span
                        className={cn(
                          'px-2 py-0.5 rounded-full text-[10px] font-bold',
                          log.status === 'late'
                            ? 'bg-amber-50 text-amber-700 border border-amber-200'
                            : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        )}
                      >
                        {log.status === 'late' ? `Đi trễ ${log.lateMinutes ? `(+${log.lateMinutes}p)` : ''}` : 'Đúng giờ'}
                      </span>
                      <span
                        className={cn(
                          'px-2 py-0.5 rounded-full text-[10px] font-bold',
                          isValid ? 'bg-slate-100 text-slate-600' : 'bg-amber-100 text-amber-800'
                        )}
                      >
                        {isValid ? 'Tự duyệt' : 'Cần kiểm duyệt'}
                      </span>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </div>

        {/* Hot Alert / Review Queue */}
        <div className="bg-white rounded-xl border border-amber-200/80 shadow-xs p-5">
          <div className="flex items-center justify-between pb-3 border-b border-amber-100 mb-3">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                <ShieldAlert size={16} />
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-800">Hàng chờ kiểm duyệt AI</h3>
                <p className="text-xs text-slate-500">Độ tin cậy 55% – 79% (Quy tắc FR-08)</p>
              </div>
            </div>
            <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-800">
              {reviewQueue.length} chờ duyệt
            </span>
          </div>

          <div className="max-h-64 overflow-y-auto space-y-2">
            {reviewQueue.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400">
                Không có bản ghi nghi ngờ nào cần kiểm duyệt.
              </div>
            ) : (
              reviewQueue.map((item) => (
                <div
                  key={item.id}
                  className="p-3 rounded-lg border border-amber-200 bg-amber-50/50 flex items-center justify-between gap-3 text-xs"
                >
                  <div>
                    <div className="font-semibold text-slate-800">{item.studentName}</div>
                    <div className="text-[11px] text-amber-800 mt-0.5">
                      {item.confidenceScore.toFixed(1)}% · {item.checkInTime} · {item.studentId}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => handleViewEvidence(item)}
                      className="px-2.5 py-1 text-xs font-semibold rounded border border-amber-300 bg-white hover:bg-amber-50 text-amber-800 transition flex items-center gap-1"
                      title="Xem ảnh bằng chứng"
                    >
                      <ImageIcon size={12} /> Ảnh
                    </button>
                    <button
                      onClick={() => handleApprove(item.id)}
                      className="px-2.5 py-1 text-xs font-semibold rounded bg-emerald-600 hover:bg-emerald-700 text-white transition flex items-center gap-1"
                    >
                      <Check size={12} /> Duyệt
                    </button>
                    <button
                      onClick={() => handleReject(item.id)}
                      className="px-2.5 py-1 text-xs font-semibold rounded bg-rose-600 hover:bg-rose-700 text-white transition flex items-center gap-1"
                    >
                      <X size={12} /> Từ chối
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {evidence && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4"
          onClick={closeEvidence}
          role="dialog"
          aria-modal="true"
          aria-label="Ảnh bằng chứng điểm danh"
        >
          <div className="bg-white rounded-xl shadow-lg p-4 max-w-lg w-full" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-bold text-slate-800">Ảnh bằng chứng · {evidence.name}</h3>
              <button onClick={closeEvidence} className="text-slate-500 hover:text-slate-800" aria-label="Đóng">
                <X size={16} />
              </button>
            </div>
            <img src={evidence.url} alt={`Ảnh điểm danh của ${evidence.name}`} className="w-full rounded-lg" />
          </div>
        </div>
      )}

      <ConfirmModal
        isOpen={showCloseModal}
        title="Xác nhận kết thúc phiên điểm danh"
        message={`Bạn có chắc chắn muốn đóng phiên điểm danh ${activeSessionId} (${activeClassName}) không? Mọi lượt quét khuôn mặt và ghi nhận mới sẽ bị dừng.`}
        confirmText="Đóng phiên"
        cancelText="Tiếp tục phiên"
        variant="danger"
        onConfirm={executeCloseSession}
        onCancel={() => setShowCloseModal(false)}
      />
    </div>
  )
}

/** Online/battery state of the room's scanner(s), refreshed from their heartbeat. */
function ScannerStatusPanel({ sessionId, room }: { sessionId: number; room: string }) {
  const [data, setData] = useState<{ room: string | null; devices: ScannerDevice[] } | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const next = await scannerService.forSession(sessionId)
        if (!cancelled) { setData(next); setFailed(false) }
      } catch {
        if (!cancelled) setFailed(true)
      }
    }
    void load()
    const t = window.setInterval(() => { void load() }, 5000)
    return () => { cancelled = true; window.clearInterval(t) }
  }, [sessionId])

  const devices = data?.devices ?? []
  const anyOnline = devices.some((d) => d.online)
  return (
    <div data-testid="scanner-status" className={cn(
      'rounded-xl border p-4',
      anyOnline ? 'border-emerald-200 bg-emerald-50/60' : 'border-amber-200 bg-amber-50/60',
    )}>
      <div className="flex items-center gap-3">
        <div className={cn('flex h-11 w-11 shrink-0 items-center justify-center rounded-xl', anyOnline ? 'bg-emerald-600 text-white' : 'bg-amber-500 text-white')}>
          <Smartphone size={22} />
        </div>
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-slate-800">Máy quét phòng {data?.room || room || '—'}</h3>
          <p className="text-xs text-slate-600">
            {data === null && !failed && 'Đang kiểm tra máy quét…'}
            {failed && 'Không kiểm tra được trạng thái máy quét.'}
            {data && devices.length === 0 && 'Phòng này chưa có máy quét. Liên hệ quản trị viên, hoặc điểm danh thủ công trong danh sách.'}
            {data && devices.length > 0 && (anyOnline
              ? 'Đang quét: sinh viên nhìn vào máy ở cửa lớp để điểm danh.'
              : 'Máy quét đang ngoại tuyến: kiểm tra điện thoại (mạng, nguồn) hoặc điểm danh thủ công.')}
          </p>
        </div>
      </div>
      {devices.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {devices.map((d) => (
            <li key={d.id} className="flex items-center justify-between rounded-lg bg-white/80 px-3 py-2 text-xs">
              <span className="font-semibold text-slate-700">{d.name}</span>
              <span className="flex items-center gap-3">
                {d.battery_percent != null && (
                  <span className={cn('flex items-center gap-1', d.battery_percent <= 20 ? 'font-bold text-rose-600' : 'text-slate-500')}>
                    <BatteryMedium size={13} /> {d.battery_percent}%
                  </span>
                )}
                {d.online
                  ? <span className="flex items-center gap-1 font-bold text-emerald-700"><Wifi size={13} /> Trực tuyến</span>
                  : <span className="flex items-center gap-1 font-bold text-slate-500"><WifiOff size={13} /> Ngoại tuyến</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
