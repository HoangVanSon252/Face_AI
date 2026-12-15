import { useEffect, useRef, useState } from 'react'
import { Modal } from '../../components/common/Modal'
import { useToast } from '../../components/common/Toast'
import { httpClient } from '../../services/httpClient'
import { attendanceService } from '../../services/api'
import { cn } from '../../lib/utils'

type Status = 'PRESENT' | 'LATE' | 'ABSENT' | 'EXCUSED'
const OPTIONS: { value: Status; label: string; cls: string }[] = [
  { value: 'PRESENT', label: 'Có mặt', cls: 'border-emerald-500 bg-emerald-50 text-emerald-700' },
  { value: 'LATE', label: 'Muộn', cls: 'border-amber-500 bg-amber-50 text-amber-700' },
  { value: 'ABSENT', label: 'Vắng', cls: 'border-rose-500 bg-rose-50 text-rose-700' },
  { value: 'EXCUSED', label: 'Có phép', cls: 'border-sky-500 bg-sky-50 text-sky-700' },
]

export interface EditorStudent {
  id: number
  student_code: string
  full_name: string
}

interface RecordItem {
  id: number
  student_id: number
  status: Status
  verification_method: 'FACE' | 'MANUAL'
  review_status: string
}

interface Props {
  sessionId: number
  title: string
  students: EditorStudent[]
  onClose: () => void
  onSaved: () => void
}

/** After a session: fix or complete each student's attendance (audited server-side). */
export function SessionAttendanceEditor({ sessionId, title, students, onClose, onSaved }: Props) {
  const { showToast } = useToast()
  const [records, setRecords] = useState<Record<number, RecordItem>>({})
  const [choice, setChoice] = useState<Record<number, Status>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  // Parents rebuild these on every render; load once per session.
  const initialRef = useRef({ students, onClose, showToast })

  useEffect(() => {
    const { students: roster, onClose: close, showToast: toast } = initialRef.current
    let cancelled = false
    void (async () => {
      const all: RecordItem[] = []
      for (let page = 1; page < 20; page++) {
        const res = await httpClient.get<{ items: RecordItem[]; total: number }>(`/api/v1/sessions/${sessionId}/attendance?page=${page}&page_size=100`)
        all.push(...res.items)
        if (all.length >= res.total || res.items.length === 0) break
      }
      if (cancelled) return
      const byStudent = Object.fromEntries(all.map((r) => [r.student_id, r]))
      setRecords(byStudent)
      // A rejected face check-in counts as absent.
      setChoice(Object.fromEntries(roster.map((s) => {
        const r = byStudent[s.id]
        return [s.id, !r ? 'ABSENT' : r.review_status === 'REJECTED' ? 'ABSENT' : r.status]
      })))
      setLoading(false)
    })().catch((err: unknown) => {
      toast(err instanceof Error ? err.message : 'Không tải được điểm danh', 'error')
      close()
    })
    return () => { cancelled = true }
  }, [sessionId])

  const original = (studentId: number): Status => {
    const r = records[studentId]
    return !r || r.review_status === 'REJECTED' ? 'ABSENT' : r.status
  }
  const changed = students.filter((s) => choice[s.id] && choice[s.id] !== original(s.id))

  const save = async () => {
    setSaving(true)
    let failed = 0
    for (const s of changed) {
      const status = choice[s.id]
      const record = records[s.id]
      try {
        if (record) {
          await httpClient.patch(`/api/v1/attendance/${record.id}`, { status, note: 'Giảng viên chỉnh sửa sau buổi học' })
        } else {
          await attendanceService.markManual(sessionId, s.id, status, 'Giảng viên ghi nhận sau buổi học')
        }
      } catch {
        failed += 1
      }
    }
    setSaving(false)
    showToast(failed ? `Lưu ${changed.length - failed}/${changed.length}, ${failed} lỗi.` : `Đã cập nhật ${changed.length} sinh viên.`, failed ? 'error' : 'success')
    onSaved()
    onClose()
  }

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={`Điểm danh · ${title}`}
      maxWidth="640px"
      footer={
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-slate-500">{changed.length} thay đổi</span>
          <div className="flex gap-2">
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600">Hủy</button>
            <button type="button" disabled={saving || changed.length === 0} onClick={() => void save()} className="rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40">
              {saving ? 'Đang lưu…' : 'Lưu thay đổi'}
            </button>
          </div>
        </div>
      }
    >
      {loading ? (
        <p className="py-6 text-center text-xs text-slate-500">Đang tải…</p>
      ) : (
        <div className="max-h-[60vh] space-y-1.5 overflow-y-auto pr-1">
          {students.map((s) => {
            const record = records[s.id]
            return (
              <div key={s.id} className={cn('flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2', choice[s.id] !== original(s.id) ? 'border-teal-300 bg-teal-50/40' : 'border-slate-100')}>
                <div className="min-w-0 text-xs">
                  <div className="font-semibold text-slate-800">{s.full_name}</div>
                  <div className="text-[11px] text-slate-400">
                    <span className="font-mono">{s.student_code}</span>
                    {record ? ` · ${record.verification_method === 'FACE' ? 'khuôn mặt' : 'thủ công'}` : ' · chưa có bản ghi'}
                  </div>
                </div>
                <div className="flex gap-1">
                  {OPTIONS.map((o) => (
                    <button
                      key={o.value}
                      type="button"
                      onClick={() => setChoice((prev) => ({ ...prev, [s.id]: o.value }))}
                      className={cn('rounded-md border px-2 py-1 text-[11px] font-bold', choice[s.id] === o.value ? o.cls : 'border-slate-200 text-slate-500 hover:bg-slate-50')}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Modal>
  )
}
