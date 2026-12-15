import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, X, Image as ImageIcon, RefreshCw, ShieldCheck, Inbox } from 'lucide-react'
import { attendanceService, teachingService, type ReviewItem } from '../../services/api'
import { useToast } from '../../components/common/Toast'
import { Modal } from '../../components/common/Modal'
import { cn } from '../../lib/utils'
import { parseServerDate } from '../../lib/time'

const pct = (value: number | null) => (value == null ? '—' : `${Math.round(value * 100)}%`)
const when = (iso: string | null) =>
  iso ? parseServerDate(iso).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }) : '—'

/** Every face check-in waiting for the lecturer, across all sessions, with bulk decisions. */
export function ReviewQueueView() {
  const { showToast } = useToast()
  const [items, setItems] = useState<ReviewItem[] | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [busy, setBusy] = useState(false)
  const [section, setSection] = useState<string>('all')
  const [evidence, setEvidence] = useState<{ item: ReviewItem; url: string } | null>(null)

  const load = useCallback(async () => {
    try {
      setItems(await teachingService.getReviewQueue())
      setSelected(new Set())
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Không tải được hàng chờ duyệt', 'error')
      setItems([])
    }
  }, [showToast])

  useEffect(() => { void load() }, [load])
  useEffect(() => () => { if (evidence) URL.revokeObjectURL(evidence.url) }, [evidence])

  const sections = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of items ?? []) map.set(String(item.section_id), `${item.section_code} · ${item.course_name}`)
    return [...map.entries()]
  }, [items])
  const visible = (items ?? []).filter((item) => section === 'all' || String(item.section_id) === section)
  const allChecked = visible.length > 0 && visible.every((item) => selected.has(item.id))

  const decide = async (ids: number[], approve: boolean) => {
    if (ids.length === 0) return
    setBusy(true)
    let failed = 0
    for (const id of ids) {
      try {
        await (approve ? attendanceService.approveLog(id) : attendanceService.rejectLog(id))
      } catch {
        failed += 1
      }
    }
    setBusy(false)
    const done = ids.length - failed
    showToast(
      failed
        ? `${approve ? 'Duyệt' : 'Từ chối'} ${done}/${ids.length} lượt, ${failed} lượt lỗi.`
        : `Đã ${approve ? 'duyệt' : 'từ chối'} ${done} lượt điểm danh.`,
      failed ? 'error' : 'success',
    )
    setEvidence(null)
    await load()
  }

  const showEvidence = async (item: ReviewItem) => {
    try {
      setEvidence({ item, url: await attendanceService.getEvidenceObjectUrl(item.id) })
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Không tải được ảnh bằng chứng', 'error')
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <span className="rounded-md border border-teal-100 bg-teal-50 px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-teal-700">
            Xác nhận kết quả nhận diện
          </span>
          <h2 className="mt-2 text-xl font-bold text-slate-800">Duyệt điểm danh</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Các lượt nhận diện khuôn mặt chưa đủ chắc chắn để tự duyệt (độ giống thấp, nghi ngờ ảnh giả, hai sinh viên giống nhau).
            Xem ảnh bằng chứng rồi duyệt hoặc từ chối; từ chối sẽ tính là vắng.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={section}
            onChange={(e) => { setSection(e.target.value); setSelected(new Set()) }}
            className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700"
          >
            <option value="all">Tất cả ca học</option>
            {sections.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <button type="button" onClick={() => void load()} className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
            <RefreshCw size={13} /> Tải lại
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 p-4">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-800">
            <ShieldCheck size={17} className="text-teal-700" />
            {items === null ? 'Đang tải…' : `${visible.length} lượt chờ duyệt`}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy || selected.size === 0}
              onClick={() => void decide([...selected], true)}
              className="flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-40"
            >
              <Check size={13} /> Duyệt {selected.size || ''} đã chọn
            </button>
            <button
              type="button"
              disabled={busy || selected.size === 0}
              onClick={() => void decide([...selected], false)}
              className="flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-100 disabled:opacity-40"
            >
              <X size={13} /> Từ chối
            </button>
          </div>
        </div>

        {items !== null && visible.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-10 text-center text-xs text-slate-500">
            <Inbox size={28} className="text-slate-300" />
            Không có lượt nào chờ duyệt. Các lượt nhận diện chắc chắn đã được tự duyệt.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="w-10 px-4 py-2.5">
                    <input
                      type="checkbox"
                      aria-label="Chọn tất cả"
                      checked={allChecked}
                      onChange={() => setSelected(allChecked ? new Set() : new Set(visible.map((item) => item.id)))}
                    />
                  </th>
                  <th className="px-3 py-2.5">Sinh viên</th>
                  <th className="px-3 py-2.5">Buổi học</th>
                  <th className="px-3 py-2.5">Lúc</th>
                  <th className="px-3 py-2.5">Độ giống</th>
                  <th className="px-3 py-2.5">Khuôn mặt thật</th>
                  <th className="px-3 py-2.5 text-right">Xử lý</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {visible.map((item) => (
                  <tr key={item.id} className={cn('hover:bg-slate-50/60', selected.has(item.id) && 'bg-teal-50/40')}>
                    <td className="px-4 py-2.5">
                      <input
                        type="checkbox"
                        aria-label={`Chọn ${item.student_name}`}
                        checked={selected.has(item.id)}
                        onChange={() => setSelected((prev) => {
                          const next = new Set(prev)
                          if (next.has(item.id)) next.delete(item.id)
                          else next.add(item.id)
                          return next
                        })}
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-semibold text-slate-800">{item.student_name}</div>
                      <div className="font-mono text-[11px] text-slate-400">{item.student_code}</div>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-slate-700">{item.section_code} · {item.session_title}</div>
                      <div className="text-[11px] text-slate-400">{item.course_name}</div>
                    </td>
                    <td className="px-3 py-2.5 text-slate-600">{when(item.check_in_at)}</td>
                    <td className="px-3 py-2.5 font-semibold text-slate-700">{pct(item.confidence_score)}</td>
                    <td className="px-3 py-2.5">
                      <span className={cn(
                        'rounded px-1.5 py-0.5 text-[10px] font-bold',
                        (item.liveness_score ?? 0) >= 0.8 ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700',
                      )}>
                        {pct(item.liveness_score)}
                      </span>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex justify-end gap-1.5">
                        {item.has_evidence && (
                          <button type="button" onClick={() => void showEvidence(item)} className="flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100">
                            <ImageIcon size={12} /> Ảnh
                          </button>
                        )}
                        <button type="button" disabled={busy} onClick={() => void decide([item.id], true)} className="rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-40">
                          Duyệt
                        </button>
                        <button type="button" disabled={busy} onClick={() => void decide([item.id], false)} className="rounded-md border border-rose-200 px-2 py-1 text-[11px] font-bold text-rose-700 hover:bg-rose-50 disabled:opacity-40">
                          Từ chối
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

      <Modal
        isOpen={evidence !== null}
        onClose={() => setEvidence(null)}
        title={evidence ? `Ảnh bằng chứng · ${evidence.item.student_name} (${evidence.item.student_code})` : ''}
        maxWidth="560px"
        footer={evidence && (
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => void decide([evidence.item.id], false)} className="rounded-lg border border-rose-200 px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-50">Từ chối</button>
            <button type="button" onClick={() => void decide([evidence.item.id], true)} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700">Duyệt</button>
          </div>
        )}
      >
        {evidence && (
          <div className="space-y-2 text-xs text-slate-600">
            <img src={evidence.url} alt="Ảnh lúc điểm danh" className="w-full rounded-lg border border-slate-200" />
            <p>Độ giống {pct(evidence.item.confidence_score)} · khuôn mặt thật {pct(evidence.item.liveness_score)} · {when(evidence.item.check_in_at)}</p>
          </div>
        )}
      </Modal>
    </div>
  )
}
