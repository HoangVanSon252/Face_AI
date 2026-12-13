import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, BellRing, ScanFace, RefreshCw, CheckCircle2 } from 'lucide-react'
import { teachingService, type SectionAlerts, type AlertStudent } from '../../services/api'
import { useToast } from '../../components/common/Toast'
import { cn } from '../../lib/utils'

const LIMITS = [0.1, 0.2, 0.3]

/** Per section: students over the absence limit (risk of exam ban) and students without a face profile. */
export function AttendanceAlertsView() {
  const { showToast } = useToast()
  const [limit, setLimit] = useState(0.2)
  const [sections, setSections] = useState<SectionAlerts[] | null>(null)
  const [sending, setSending] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setSections((await teachingService.getAlerts(limit)).sections)
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Không tải được cảnh báo chuyên cần', 'error')
      setSections([])
    }
  }, [limit, showToast])

  useEffect(() => { void load() }, [load])

  const remind = async (section: SectionAlerts, kind: 'ATTENDANCE' | 'FACE_REGISTRATION', students: AlertStudent[]) => {
    const key = `${section.section_id}-${kind}`
    setSending(key)
    try {
      const { sent } = await teachingService.sendReminders(section.section_id, kind, students.map((s) => s.id))
      showToast(`Đã gửi nhắc nhở tới ${sent} sinh viên của ${section.section_code}.`, 'success')
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Không gửi được nhắc nhở', 'error')
    } finally {
      setSending(null)
    }
  }

  const totalRisk = (sections ?? []).reduce((sum, s) => sum + s.at_risk.length, 0)
  const totalNoFace = (sections ?? []).reduce((sum, s) => sum + s.no_face_profile.length, 0)

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <span className="rounded-md border border-amber-100 bg-amber-50 px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-amber-700">
            Theo dõi chuyên cần
          </span>
          <h2 className="mt-2 text-xl font-bold text-slate-800">Cảnh báo chuyên cần</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Tính trên các buổi đã kết thúc của ca học bạn dạy. Vắng có phép không bị tính. Vượt ngưỡng là có nguy cơ không đủ điều kiện dự thi.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">Ngưỡng vắng</span>
          {LIMITS.map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setLimit(value)}
              className={cn(
                'rounded-lg border px-2.5 py-1 text-xs font-bold',
                limit === value ? 'border-teal-600 bg-teal-600 text-white' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50',
              )}
            >
              {Math.round(value * 100)}%
            </button>
          ))}
          <button type="button" onClick={() => void load()} aria-label="Tải lại" className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50">
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Ca học đang dạy" value={sections?.length ?? '…'} />
        <Stat label={`Sinh viên vắng ≥ ${Math.round(limit * 100)}%`} value={sections ? totalRisk : '…'} tone={totalRisk ? 'warn' : 'ok'} />
        <Stat label="Chưa đăng ký khuôn mặt" value={sections ? totalNoFace : '…'} tone={totalNoFace ? 'warn' : 'ok'} />
      </div>

      {sections?.length === 0 && (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500">Bạn chưa có ca học nào đang mở.</div>
      )}

      {sections?.map((section) => (
        <div key={section.section_id} className="overflow-hidden rounded-xl border border-slate-200/80 bg-white shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-5 py-3">
            <div>
              <h3 className="text-sm font-bold text-slate-800">{section.section_code} · {section.course_name}</h3>
              <p className="text-[11px] text-slate-500">
                {section.semester_code} · {section.student_count} sinh viên · {section.held_sessions} buổi đã học
              </p>
            </div>
          </div>
          <div className="grid gap-0 md:grid-cols-2 md:divide-x divide-slate-100">
            <div className="p-4">
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
                  <AlertTriangle size={14} className="text-amber-600" /> Vắng nhiều ({section.at_risk.length})
                </p>
                {section.at_risk.length > 0 && (
                  <button
                    type="button"
                    disabled={sending !== null}
                    onClick={() => void remind(section, 'ATTENDANCE', section.at_risk)}
                    className="flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-bold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                  >
                    <BellRing size={12} /> Gửi nhắc nhở
                  </button>
                )}
              </div>
              {section.held_sessions === 0 ? (
                <p className="text-[11px] text-slate-400">Chưa có buổi nào kết thúc.</p>
              ) : section.at_risk.length === 0 ? (
                <p className="flex items-center gap-1 text-[11px] text-emerald-700"><CheckCircle2 size={12} /> Không có sinh viên vượt ngưỡng.</p>
              ) : (
                <ul className="space-y-1.5">
                  {section.at_risk.map((s) => (
                    <li key={s.id} className="flex items-center justify-between gap-2 rounded-lg border border-slate-100 px-2.5 py-1.5 text-xs">
                      <span className="min-w-0 truncate">
                        <b className="font-semibold text-slate-800">{s.full_name}</b>{' '}
                        <span className="font-mono text-[11px] text-slate-400">{s.student_code}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        <span className="text-[11px] text-slate-500">vắng {s.absent}/{s.held}</span>
                        <span className={cn(
                          'rounded px-1.5 py-0.5 text-[10px] font-bold',
                          s.barred ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-amber-50 text-amber-700 border border-amber-200',
                        )}>
                          {Math.round((s.absence_rate ?? 0) * 100)}%{s.barred ? ' · cấm thi' : ''}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="p-4">
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
                  <ScanFace size={14} className="text-teal-700" /> Chưa đăng ký khuôn mặt ({section.no_face_profile.length})
                </p>
                {section.no_face_profile.length > 0 && (
                  <button
                    type="button"
                    disabled={sending !== null}
                    onClick={() => void remind(section, 'FACE_REGISTRATION', section.no_face_profile)}
                    className="flex items-center gap-1 rounded-md border border-teal-200 bg-teal-50 px-2 py-1 text-[11px] font-bold text-teal-800 hover:bg-teal-100 disabled:opacity-50"
                  >
                    <BellRing size={12} /> Nhắc đăng ký
                  </button>
                )}
              </div>
              {section.no_face_profile.length === 0 ? (
                <p className="flex items-center gap-1 text-[11px] text-emerald-700"><CheckCircle2 size={12} /> Cả lớp đã đăng ký khuôn mặt.</p>
              ) : (
                <ul className="flex flex-wrap gap-1.5">
                  {section.no_face_profile.map((s) => (
                    <li key={s.id} className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-700">
                      {s.full_name} <span className="font-mono text-slate-400">{s.student_code}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

function Stat({ label, value, tone }: { label: string; value: number | string; tone?: 'ok' | 'warn' }) {
  return (
    <div className="rounded-xl border border-slate-200/80 bg-white p-4 shadow-xs">
      <p className="text-[11px] font-semibold text-slate-500">{label}</p>
      <p className={cn('mt-1 text-2xl font-bold', tone === 'warn' ? 'text-amber-700' : tone === 'ok' ? 'text-emerald-700' : 'text-slate-800')}>{value}</p>
    </div>
  )
}
