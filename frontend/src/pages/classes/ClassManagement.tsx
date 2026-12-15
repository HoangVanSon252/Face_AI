import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { AlertTriangle, ArrowLeft, ArrowRight, BookOpen, CalendarDays, Check, ChevronRight, Circle, Clock, Layers, MapPin, Pencil, Play, Plus, Search, Trash2, User as UserIcon, Users } from 'lucide-react'
import type { AttendanceSession, ClassItem, Role, Subject, User } from '../../types'
import { classService, sectionService, sessionService, subjectService, userService, WEEKDAYS, WEEKDAYS_SHORT, teachingService, type SectionOverview, type TimeSlot } from '../../services/api'
import { httpClient } from '../../services/httpClient'
import { Modal } from '../../components/common/Modal'
import { ConfirmModal } from '../../components/common/ConfirmModal'
import { useToast } from '../../components/common/Toast'
import { SessionAttendanceEditor } from '../teaching/SessionAttendanceEditor'
import { parseServerDate } from '../../lib/time'

interface Props { mode?: 'subjects' | 'sections'; role: Role; currentUser: User; onStartAttendance?: (classId: string, session?: AttendanceSession) => void; onOpenClassRoster?: (classItem: ClassItem) => void }
interface Semester { id: number; code: string; name: string; start_date: string; end_date: string; status: 'PLANNED'|'ACTIVE'|'CLOSED' }
interface AdminClass { id: number; code: string; name?: string; department?: string }
type OverviewSession = SectionOverview['sessions'][number]

const field = 'mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm'
const primaryBtn = 'inline-flex items-center gap-1.5 rounded-xl bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-teal-800'
const backBtn = 'group inline-flex items-center gap-1 text-sm font-semibold text-teal-700'
const pad = (n: number) => String(n).padStart(2, '0')
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const hhmm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
const ddmm = (d: Date) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`
const fromKey = (key: string) => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d) }
const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x }
/** Monday of the week containing d (weeks run Monday → Sunday on campus). */
const mondayOf = (d: Date) => addDays(new Date(d.getFullYear(), d.getMonth(), d.getDate()), -((d.getDay() + 6) % 7))
const atTime = (d: Date, value: string) => { const [h, m] = value.split(':').map(Number); const x = new Date(d); x.setHours(h, m, 0, 0); return x }
interface SessionLite { id: number; section_id: number; session_no: number; title: string | null; status: OverviewSession['status']; scheduled_start_at: string; scheduled_end_at: string }
// Inputs are campus wall-clock time; the API stores UTC.
const toIso = (day: string, time: string) => new Date(`${day}T${time}:00`).toISOString()
const WEEKDAY_LABELS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']
const STATUS: Record<OverviewSession['status'], { label: string; cls: string }> = {
  SCHEDULED: { label: 'Sắp diễn ra', cls: 'bg-sky-50 text-sky-700' },
  OPEN: { label: 'Đang điểm danh', cls: 'bg-emerald-50 text-emerald-700' },
  CLOSED: { label: 'Đã kết thúc', cls: 'bg-slate-100 text-slate-600' },
  CANCELLED: { label: 'Đã hủy', cls: 'bg-rose-50 text-rose-600' },
}
const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback)

/**
 * Two pages share this component:
 * - mode "subjects" (admin): the subject catalog, reused every semester.
 * - mode "sections": every ca học of a semester with its setup progress
 *   (admin opens ca học here; a lecturer sees the ca học assigned to them).
 * Opening one ca học shows SectionDetail: classes, timetable, open attendance.
 */
type StatusFilter = 'all' | 'no-class' | 'no-schedule' | 'ready'

export function ClassManagement({ role, onStartAttendance, mode = 'subjects' }: Props) {
  const { showToast } = useToast(); const isAdmin = role === 'admin'; const isTeacher = role === 'teacher'
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const courseId = Number(params.get('course')) || null
  const sectionId = Number(params.get('section')) || null
  const preselectCourse = Number(params.get('new')) || null
  const [loading, setLoading] = useState(true)
  const [subjects, setSubjects] = useState<Subject[]>([]); const [sections, setSections] = useState<ClassItem[]>([]); const [users, setUsers] = useState<User[]>([])
  const [adminClasses, setAdminClasses] = useState<AdminClass[]>([]); const [semesters, setSemesters] = useState<Semester[]>([])
  const [sessionCounts, setSessionCounts] = useState<Record<number, number>>({})
  const [slots, setSlots] = useState<TimeSlot[]>([])
  const [formWeekday, setFormWeekday] = useState<number | null>(null); const [formSlot, setFormSlot] = useState<number | null>(null)
  const [gridSemester, setGridSemester] = useState<number | null>(null)
  const [allSessions, setAllSessions] = useState<SessionLite[]>([])
  const [weekStart, setWeekStart] = useState<string | null>(null)
  const [now, setNow] = useState(() => new Date())
  // A live clock so "today" and "the ca running now" stay correct while the page is open.
  useEffect(() => { const timer = window.setInterval(() => setNow(new Date()), 30000); return () => window.clearInterval(timer) }, [])
  const [showSubject, setShowSubject] = useState(false); const [editingSubject, setEditingSubject] = useState<Subject | null>(null); const [subjectCode, setSubjectCode] = useState(''); const [subjectName, setSubjectName] = useState(''); const [credits, setCredits] = useState('3')
  const [showSectionForm, setShowSectionForm] = useState(false); const [formCourseId, setFormCourseId] = useState<number | ''>(''); const [sectionCode, setSectionCode] = useState(''); const [codeEdited, setCodeEdited] = useState(false); const [room, setRoom] = useState(''); const [semesterId, setSemesterId] = useState<number | ''>(''); const [lecturerId, setLecturerId] = useState<number | ''>('')
  const [toDelete, setToDelete] = useState<{kind:'subject'|'section'; id:number; label:string} | null>(null)
  const [search, setSearch] = useState('')
  const [semesterFilter, setSemesterFilter] = useState<number | 'all' | null>(null)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')

  const load = useCallback(async () => {
    const [a,b,c,d,e,f,g] = await Promise.all([
      subjectService.getSubjects(), classService.getClasses(), userService.getUsers(),
      httpClient.get<AdminClass[]>('/api/v1/academic/student-classes').catch(()=>[]),
      httpClient.get<Semester[]>('/api/v1/academic/semesters').catch(()=>[]),
      httpClient.get<SessionLite[]>('/api/v1/sessions').catch(()=>[] as SessionLite[]),
      sectionService.timeSlots().catch(()=>[] as TimeSlot[]),
    ])
    const counts: Record<number, number> = {}
    for (const s of f) if (s.status !== 'CANCELLED') counts[s.section_id] = (counts[s.section_id] || 0) + 1
    setSubjects(a); setSections(b); setUsers(c); setAdminClasses(d); setSemesters(e); setSessionCounts(counts); setAllSessions(f); setSlots(g); setLoading(false)
  }, [])
  useEffect(() => {
    void load()
    // Reload in place (no remount) so the open subject / ca học stays selected.
    const onChanged = () => { void load() }
    window.addEventListener('data:changed', onChanged)
    return () => window.removeEventListener('data:changed', onChanged)
  }, [load])

  const active = subjects.find(x => x.id === courseId) || null
  const teachers = useMemo(() => users.filter(x => x.role === 'teacher'), [users])
  const students = useMemo(() => users.filter(x => x.role === 'student'), [users])
  const sectionsOf = useCallback((s: Subject) => sections.filter(x => x.courseId === s.id || x.courseCode === s.code), [sections])
  const courseSections = useMemo(() => active ? sectionsOf(active) : [], [active, sectionsOf])
  const classCodesOf = (s: ClassItem) => Array.from(new Set(students.filter(x => s.studentIds.includes(x.userId)).map(x => x.administrativeClass).filter(Boolean))) as string[]
  const currentSemester = semesters.find(x => x.status === 'ACTIVE')
  const subjectOf = (s: ClassItem) => subjects.find(x => x.id === s.courseId)
  const slotOf = (n?: number | null) => slots.find(x => x.slot === n)
  const slotText = (s: { weekday?: number | null; slot?: number | null }) => {
    const t = slotOf(s.slot)
    return s.weekday != null && t ? `${WEEKDAYS[s.weekday]} · ${t.name} ${t.start}–${t.end}` : null
  }
  const go = (next: { course?: number | null; section?: number | null }) => {
    const p = new URLSearchParams()
    if (next.course) p.set('course', String(next.course))
    if (next.section) p.set('section', String(next.section))
    setParams(p)
  }
  const error = (e: unknown, fallback: string) => showToast(errorText(e, fallback), 'error')

  const suggestCode = (course?: Subject) => `${course?.code || 'MON'}-CA${pad((course ? sectionsOf(course).length : 0) + 1)}`
  const openSubject = (item?: Subject) => { setEditingSubject(item || null); setSubjectCode(item?.code || ''); setSubjectName(item?.name || ''); setCredits(String(item?.credits || 3)); setShowSubject(true) }
  const saveSubject = async (e: React.FormEvent) => { e.preventDefault(); try { const data={code:subjectCode,name:subjectName,credits:Number(credits)}; if(editingSubject) await subjectService.updateSubject(editingSubject.id,data); else await subjectService.createSubject(data); setShowSubject(false); await load(); showToast('Đã lưu môn học.','success') } catch(e){ error(e,'Không thể lưu môn học') } }
  const openCreateSection = (course?: Subject | null, preset?: { weekday: number; slot: number; semesterId?: number }) => {
    setFormCourseId(course?.id || ''); setSectionCode(course ? suggestCode(course) : ''); setCodeEdited(false); setRoom('')
    setFormWeekday(preset?.weekday ?? null); setFormSlot(preset?.slot ?? null)
    setSemesterId(preset?.semesterId || (currentSemester || semesters.find(x => x.status !== 'CLOSED'))?.id || '')
    setLecturerId(''); setShowSectionForm(true)
  }
  const changeFormCourse = (id: number | '') => {
    setFormCourseId(id)
    if (!codeEdited) setSectionCode(id ? suggestCode(subjects.find(x => x.id === id)) : '')
  }
  const createSection = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!formCourseId || !semesterId || !lecturerId) return showToast('Hãy chọn môn học, học kỳ và giảng viên phụ trách.','info')
    if (formWeekday === null || formSlot === null) return showToast('Hãy chọn thứ và ca học.','info')
    try {
      const created = await classService.createSection({sectionCode:sectionCode.trim().toUpperCase(), courseId:Number(formCourseId), semesterId:Number(semesterId), lecturerId:Number(lecturerId), room, weekday: formWeekday, slot: formSlot})
      setShowSectionForm(false); await load()
      showToast('Đã mở ca học, lịch cả học kỳ được xếp tự động. Tiếp theo: thêm lớp sinh viên.','success')
      go(mode === 'sections' ? { section: created.id } : { course: Number(formCourseId), section: created.id })
    } catch(e){ error(e,'Không thể tạo ca học') }
  }
  const remove = async () => { if(!toDelete) return; try { if(toDelete.kind==='subject') await subjectService.deleteSubject(toDelete.id); if(toDelete.kind==='section') await classService.deleteClass(toDelete.id); if(toDelete.kind==='subject' && courseId===toDelete.id) go({}); if(toDelete.kind==='section') go(mode === 'sections' ? {} : {course:courseId}); setToDelete(null); await load(); showToast('Đã xóa.','success') } catch(e){ setToDelete(null); error(e,'Không thể xóa') } }

  // /sections?new=<courseId> (from the subject catalog) opens the form for that subject.
  useEffect(() => {
    if (loading || !preselectCourse || mode !== 'sections' || !isAdmin) return
    openCreateSection(subjects.find(x => x.id === preselectCourse) || null)
    setParams(new URLSearchParams(), { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, preselectCourse])

  const confirm = <ConfirmModal isOpen={!!toDelete} title="Xác nhận xóa" message={`Xóa ${toDelete?.label}? Thao tác này không thể hoàn tác.`} confirmText="Xóa" onCancel={()=>setToDelete(null)} onConfirm={remove}/>

  const sectionForm = <Modal isOpen={showSectionForm} onClose={()=>setShowSectionForm(false)} title="Mở ca học" maxWidth="520px"><form onSubmit={createSection} className="space-y-3">
    <p className="rounded-xl bg-slate-50 p-3 text-xs leading-relaxed text-slate-600">Ca học = một môn, một giảng viên, học cố định một khung 3 tiếng mỗi tuần. Sau khi mở, bạn thêm lớp sinh viên vào ca.</p>
    <label className="block text-sm font-medium text-slate-700">Môn học<select required value={formCourseId} onChange={e=>changeFormCourse(e.target.value ? Number(e.target.value) : '')} className={field}><option value="">Chọn môn học</option>{subjects.map(x=><option key={x.id} value={x.id}>{x.code} · {x.name}</option>)}</select></label>
    {!subjects.length && <p className="rounded-lg bg-amber-50 p-2 text-sm text-amber-700">Chưa có môn học nào. <button type="button" onClick={()=>navigate('/subjects')} className="font-semibold underline">Tạo môn học</button></p>}
    <div>
      <span className="text-sm font-medium text-slate-700">Học vào</span>
      <div className="mt-1 grid grid-cols-7 gap-1.5" role="radiogroup" aria-label="Thứ trong tuần">{WEEKDAYS_SHORT.map((d, i) => <button type="button" key={d} role="radio" aria-checked={formWeekday === i} onClick={()=>setFormWeekday(i)} className={`rounded-lg py-2 text-sm font-semibold transition ${formWeekday === i ? 'bg-teal-700 text-white shadow-sm' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{d}</button>)}</div>
    </div>
    <div>
      <span className="text-sm font-medium text-slate-700">Ca học (3 tiếng)</span>
      <div className="mt-1 grid grid-cols-3 gap-2" role="radiogroup" aria-label="Ca học">{slots.map(t => <button type="button" key={t.slot} role="radio" aria-checked={formSlot === t.slot} onClick={()=>setFormSlot(t.slot)} className={`rounded-xl border p-2.5 text-left transition ${formSlot === t.slot ? 'border-teal-600 bg-teal-50 ring-2 ring-teal-100' : 'border-slate-200 hover:border-teal-300'}`}><span className="block text-sm font-bold text-slate-800">{t.name}</span><span className="text-xs text-slate-500">{t.start}–{t.end}</span></button>)}</div>
      <p className="mt-1 text-xs text-slate-500">Các buổi của cả học kỳ được xếp tự động theo thứ và ca đã chọn.</p>
    </div>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="block text-sm font-medium text-slate-700">Học kỳ<select required value={semesterId} onChange={e=>setSemesterId(Number(e.target.value))} className={field}><option value="">Chọn học kỳ</option>{semesters.filter(x=>x.status!=='CLOSED').map(x=><option key={x.id} value={x.id}>{x.code} · {x.name}{x.status === 'ACTIVE' ? ' (hiện tại)' : ''}</option>)}</select></label>
      <label className="block text-sm font-medium text-slate-700">Giảng viên phụ trách<select required value={lecturerId} onChange={e=>setLecturerId(Number(e.target.value))} className={field}><option value="">Chọn giảng viên</option>{teachers.map(t=><option key={t.id} value={t.id}>{t.fullName} ({t.userId})</option>)}</select></label>
      <label className="block text-sm font-medium text-slate-700">Mã ca học<input required value={sectionCode} onChange={e=>{ setSectionCode(e.target.value.toUpperCase()); setCodeEdited(true) }} placeholder="Tự sinh khi chọn môn" className={field}/></label>
      <label className="block text-sm font-medium text-slate-700">Phòng học<input value={room} onChange={e=>setRoom(e.target.value)} placeholder="VD: A-301" className={field}/></label>
    </div>
    {!semesters.length&&<p className="rounded-lg bg-amber-50 p-2 text-sm text-amber-700">Chưa có học kỳ nào. <button type="button" onClick={()=>navigate('/admin/semesters')} className="font-semibold underline">Tạo học kỳ</button></p>}
    {!teachers.length&&<p className="rounded-lg bg-amber-50 p-2 text-sm text-amber-700">Chưa có giảng viên nào. <button type="button" onClick={()=>navigate('/admin/users')} className="font-semibold underline">Thêm tài khoản giảng viên</button></p>}
    <div className="flex justify-end gap-2 border-t border-slate-100 pt-3"><button type="button" onClick={()=>setShowSectionForm(false)} className="rounded-xl border border-slate-200 px-4 py-2.5 text-sm font-semibold text-slate-600 hover:bg-slate-50">Hủy</button><button className={primaryBtn}>Tạo ca học</button></div>
  </form></Modal>

  if (loading) return <div className="space-y-4"><div className="skeleton h-16 w-72" /><div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{[0,1,2].map(i=><div key={i} className="skeleton h-44"/>)}</div></div>

  const sectionsPage = mode === 'sections' || (isTeacher && !active)
  if (sectionId && (sectionsPage || active)) return <>
    <SectionDetail key={sectionId} sectionId={sectionId} isAdmin={isAdmin} isTeacher={isTeacher} teachers={teachers} adminClasses={adminClasses} slots={slots}
      backLabel={sectionsPage || isTeacher ? (isTeacher ? 'Quay lại ca học của tôi' : 'Quay lại danh sách ca học') : `Quay lại môn ${active?.code}`}
      onBack={() => go(sectionsPage || isTeacher ? {} : { course: active?.id })} onDelete={(label) => setToDelete({kind:'section', id:sectionId, label})} onChanged={load}
      onOpened={(session) => onStartAttendance?.(session.classId, session)}/>
    {confirm}
  </>

  // ── Ca học page (bước 2) ─────────────────────────────────────────────
  if (sectionsPage) {
    const readiness = (s: ClassItem) => {
      const hasClass = s.studentCount > 0; const count = sessionCounts[s.id] || 0
      const scheduled = count > 0
      return { hasClass, count, scheduled, ready: hasClass && scheduled }
    }
    const semesterShown = semesterFilter === null ? (currentSemester?.id ?? 'all') : semesterFilter
    const q = search.trim().toLowerCase()
    const inSemester = sections.filter(s => semesterShown === 'all' || s.semesterId === semesterShown)
    const matching = inSemester.filter(s => !q || [s.classId, s.className, s.teacherName, s.room, subjectOf(s)?.code].some(v => v?.toLowerCase().includes(q)))
    const byStatus: Record<StatusFilter, ClassItem[]> = {
      all: matching,
      'no-class': matching.filter(s => !readiness(s).hasClass),
      'no-schedule': matching.filter(s => !readiness(s).scheduled),
      ready: matching.filter(s => readiness(s).ready),
    }
    const shown = [...byStatus[statusFilter]].sort((x, y) => Number(readiness(x).ready) - Number(readiness(y).ready) || x.classId.localeCompare(y.classId))
    const missing = [
      !currentSemester && { label: 'Học kỳ hiện tại', to: '/admin/semesters' },
      !subjects.length && { label: 'Môn học', to: '/subjects' },
      !teachers.length && { label: 'Tài khoản giảng viên', to: '/admin/users' },
      !adminClasses.length && { label: 'Lớp hành chính', to: '/classes' },
    ].filter(Boolean) as { label: string; to: string }[]
    const chips: { key: StatusFilter; label: string }[] = [
      { key: 'all', label: 'Tất cả' }, { key: 'no-class', label: 'Chưa có lớp' }, { key: 'no-schedule', label: 'Chưa xếp ca' }, { key: 'ready', label: 'Sẵn sàng' },
    ]

    return <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <span className="rounded-md bg-teal-50 px-2 py-1 text-[11px] font-bold text-teal-700">{isAdmin ? 'BƯỚC 2 · THIẾT LẬP HỌC KỲ' : 'GIẢNG DẠY'}</span>
          <h2 className="mt-3 text-2xl font-bold text-slate-900">{isAdmin ? 'Ca học & lịch học' : 'Ca học của tôi'}</h2>
          <p className="mt-1 text-sm text-slate-500">{isAdmin
            ? 'Mỗi ca học là một môn, một giảng viên, học cố định một khung 3 tiếng mỗi tuần. Ca sẵn sàng khi đã có lớp sinh viên.'
            : 'Các ca học quản trị viên phân công cho bạn. Vào ca để xem lớp, sinh viên và lập lịch buổi học.'}</p>
        </div>
        {isAdmin && <button onClick={()=>openCreateSection(null)} className={primaryBtn}><Plus size={16}/>Mở ca học</button>}
      </div>

      {isAdmin && (missing.length
        ? <div className="animate-fade-in rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            <p className="flex items-center gap-2 font-semibold"><AlertTriangle size={16}/>Còn thiếu dữ liệu để mở ca học:</p>
            <div className="mt-2 flex flex-wrap gap-2">{missing.map(m => <button key={m.to} onClick={()=>navigate(m.to)} className="inline-flex items-center gap-1 rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-amber-800 ring-1 ring-amber-200 hover:bg-amber-100">{m.label}<ArrowRight size={13}/></button>)}</div>
          </div>
        : currentSemester && <div className="animate-fade-in flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600"><CalendarDays size={16} className="text-teal-700"/>Học kỳ hiện tại <b className="text-slate-900">{currentSemester.code} · {currentSemester.name}</b></div>)}

      <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-3 shadow-sm lg:flex-row lg:items-center">
        <label className="relative flex-1"><Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Tìm mã ca, môn, giảng viên, phòng…" className="w-full rounded-xl border border-slate-200 py-2 pl-9 pr-3 text-sm focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20"/></label>
        <select aria-label="Lọc theo học kỳ" value={String(semesterShown)} onChange={e=>setSemesterFilter(e.target.value === 'all' ? 'all' : Number(e.target.value))} className="rounded-xl border border-slate-200 px-3 py-2 text-sm">
          <option value="all">Mọi học kỳ</option>
          {semesters.map(x => <option key={x.id} value={x.id}>{x.code}{x.status === 'ACTIVE' ? ' (hiện tại)' : x.status === 'CLOSED' ? ' (đã kết thúc)' : ''}</option>)}
        </select>
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Lọc theo tình trạng">
          {chips.map(c => <button key={c.key} role="tab" aria-selected={statusFilter === c.key} onClick={()=>setStatusFilter(c.key)} className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${statusFilter === c.key ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{c.label} <span className="opacity-70">{byStatus[c.key].length}</span></button>)}
        </div>
      </div>

      {!sections.length
        ? <div className="animate-fade-in rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center"><Layers size={36} className="mx-auto text-teal-600"/>
            {isAdmin
              ? <><p className="mt-3 font-semibold text-slate-800">Chưa có ca học nào</p><p className="mt-1 text-sm text-slate-500">Mở ca học đầu tiên: chọn môn, giảng viên và học kỳ.</p><button onClick={()=>openCreateSection(null)} className={`${primaryBtn} mt-4`}><Plus size={16}/>Mở ca học</button></>
              : <><p className="mt-3 font-semibold text-slate-800">Bạn chưa được phân công ca học nào</p><p className="mt-1 text-sm text-slate-500">Khi quản trị viên phân công, bạn sẽ nhận thông báo và ca học hiện ở đây.</p></>}
          </div>
        : !shown.length
        ? <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">Không có ca học khớp bộ lọc. <button onClick={()=>{ setSearch(''); setStatusFilter('all'); setSemesterFilter('all') }} className="font-semibold text-teal-700 hover:underline">Xóa bộ lọc</button></div>
        : <div className="stagger space-y-2.5">{shown.map(s => {
            const r = readiness(s); const codes = classCodesOf(s); const subject = subjectOf(s)
            return <button key={s.id} onClick={()=>go({section:s.id})} className="lift group grid w-full items-center gap-3 rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm md:grid-cols-[minmax(0,1.6fr)_minmax(0,1.4fr)_auto]">
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold text-slate-500">{subject ? `${subject.code} · ${subject.name}` : s.className}</p>
                <p className="mt-0.5 flex flex-wrap items-center gap-2"><span className="font-mono text-base font-bold text-slate-900">{s.classId}</span>{slotText(s) ? <span className="inline-flex items-center gap-1 rounded-md bg-teal-50 px-2 py-0.5 text-xs font-semibold text-teal-800"><Clock size={12}/>{slotText(s)}</span> : <span className="rounded-md bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-700">Chưa xếp ca</span>}</p>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-600"><span className="flex items-center gap-1.5"><UserIcon size={14}/>{s.teacherName}</span><span className="flex items-center gap-1.5"><MapPin size={14}/>{s.room || 'Chưa có phòng'}</span></div>
              </div>
              <div className="flex flex-wrap gap-2 text-xs">
                <span className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold ${r.hasClass ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>{r.hasClass ? <Check size={12}/> : <Circle size={10}/>}{r.hasClass ? `${codes.length ? codes.join(', ') : 'Đã có lớp'} · ${s.studentCount} SV` : 'Chưa có lớp'}</span>
                <span className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold ${r.count ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>{r.count ? <Check size={12}/> : <Circle size={10}/>}{r.count ? `${r.count} buổi trong kỳ` : 'Chưa có buổi'}</span>
              </div>
              <div className="flex items-center justify-between gap-3 md:justify-end">
                <span className={`rounded-full px-2.5 py-1 text-xs font-bold ${r.ready ? 'bg-teal-700 text-white' : 'bg-amber-100 text-amber-800'}`}>{r.ready ? 'Sẵn sàng điểm danh' : !r.hasClass ? 'Cần thêm lớp' : 'Cần xếp ca'}</span>
                <span className="inline-flex items-center gap-1 text-sm font-semibold text-teal-700">Xem chi tiết ca học<ChevronRight size={16} className="transition-transform group-hover:translate-x-0.5"/></span>
              </div>
            </button>
          })}</div>}
      {sectionForm}{confirm}
    </div>
  }

  // ── Subject catalog (danh mục nền) ──────────────────────────────────
  if(!active) {
    const q = search.trim().toLowerCase()
    const list = subjects.filter(s => !q || s.code.toLowerCase().includes(q) || s.name.toLowerCase().includes(q))
    return <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><span className="rounded-md bg-slate-100 px-2 py-1 text-[11px] font-bold text-slate-600">DANH MỤC NỀN</span><h2 className="mt-3 text-2xl font-bold text-slate-900">Môn học</h2><p className="mt-1 text-sm text-slate-500">Danh mục môn dùng chung cho mọi học kỳ. Ca học của từng kỳ được mở ở <button onClick={()=>navigate('/sections')} className="font-semibold text-teal-700 hover:underline">Bước 2 · Ca học & lịch</button>.</p></div>
        {isAdmin&&<button onClick={()=>openSubject()} className={primaryBtn}><Plus size={16}/>Tạo môn học</button>}
      </div>
      {subjects.length > 0 && <label className="relative block max-w-md"><Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Tìm theo mã hoặc tên môn…" className="w-full rounded-xl border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20"/></label>}
      <div className="stagger grid gap-4 md:grid-cols-2 xl:grid-cols-3">{list.map(s=>{ const secs = sectionsOf(s); const total = secs.reduce((n,x)=>n+x.studentCount,0); return <div key={s.id} className="lift flex flex-col rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex items-start justify-between gap-2"><div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-teal-50 text-teal-700"><BookOpen size={20}/></div><span className="shrink-0 rounded-md bg-slate-100 px-2 py-1 text-xs">{s.credits} tín chỉ</span></div>
        <h3 className="mt-4 text-lg font-bold text-slate-900">{s.name}</h3><p className="font-mono text-sm text-slate-500">{s.code}</p>
        <p className="mt-3 text-sm text-slate-600">{secs.length ? `${secs.length} ca học · ${total} sinh viên` : 'Chưa mở ca học nào'}</p>
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
          <button onClick={()=>go({course:s.id})} className="inline-flex items-center gap-1 text-sm font-semibold text-teal-700 hover:gap-1.5 transition-all">Xem ca học <ArrowRight size={14}/></button>
          {isAdmin && <><button onClick={()=>navigate(`/sections?new=${s.id}`)} className="ml-auto inline-flex items-center gap-1 rounded-lg bg-teal-50 px-2.5 py-1.5 text-xs font-semibold text-teal-700 hover:bg-teal-100"><Plus size={13}/>Mở ca học</button>
          <button onClick={()=>openSubject(s)} className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-teal-700" title="Sửa môn học" aria-label={`Sửa ${s.name}`}><Pencil size={14}/></button>
          <button onClick={()=>setToDelete({kind:'subject',id:s.id,label:s.name})} className="rounded-lg p-1.5 text-rose-500 hover:bg-rose-50" title="Xóa môn học" aria-label={`Xóa ${s.name}`}><Trash2 size={14}/></button></>}
        </div>
      </div>})}</div>
      {subjects.length > 0 && !list.length && <p className="rounded-2xl border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-500">Không có môn nào khớp “{search}”.</p>}
      {!subjects.length&&<div className="animate-fade-in rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center"><BookOpen size={36} className="mx-auto text-teal-600"/><p className="mt-3 font-semibold text-slate-800">Chưa có môn học nào</p><p className="mt-1 text-sm text-slate-500">Tạo môn học một lần, dùng lại cho mọi học kỳ.</p>{isAdmin&&<button onClick={()=>openSubject()} className={`${primaryBtn} mt-4`}><Plus size={16}/>Tạo môn học</button>}</div>}
      <Modal isOpen={showSubject} onClose={()=>setShowSubject(false)} title={editingSubject?'Sửa môn học':'Tạo môn học'}><form onSubmit={saveSubject} className="space-y-3"><label className="block text-sm font-medium text-slate-700">Mã môn<input required value={subjectCode} onChange={e=>setSubjectCode(e.target.value.toUpperCase())} placeholder="VD: INT1340" className={field}/></label><label className="block text-sm font-medium text-slate-700">Tên môn<input required value={subjectName} onChange={e=>setSubjectName(e.target.value)} className={field}/></label><label className="block text-sm font-medium text-slate-700">Số tín chỉ<input min="1" max="20" required type="number" value={credits} onChange={e=>setCredits(e.target.value)} className={field}/></label><div className="flex justify-end border-t border-slate-100 pt-3"><button className={primaryBtn}>Lưu môn học</button></div></form></Modal>{confirm}</div>
  }

  // ── One subject: its ca học laid out as a weekly timetable ───────────
  const gridSem = gridSemester ?? currentSemester?.id ?? semesters[0]?.id ?? null
  const semesterSections = courseSections.filter(s => gridSem === null || s.semesterId === gridSem)
  const unslotted = semesterSections.filter(s => s.weekday == null || !slotOf(s.slot))
  const at = (weekday: number, slot: number) => semesterSections.filter(s => s.weekday === weekday && s.slot === slot)
  // Which real week is shown: the current week, or the nearest week of the chosen semester.
  const gridSemObj = semesters.find(x => x.id === gridSem)
  const semStart = gridSemObj ? fromKey(gridSemObj.start_date) : null
  const semEnd = gridSemObj ? fromKey(gridSemObj.end_date) : null
  const todayKey = dayKey(now)
  const defaultMonday = semStart && semEnd && (now < semStart || now > addDays(semEnd, 1)) ? mondayOf(now < semStart ? semStart : semEnd) : mondayOf(now)
  const monday = weekStart ? fromKey(weekStart) : defaultMonday
  const days = WEEKDAYS.map((_, i) => addDays(monday, i))
  const isThisWeek = dayKey(monday) === dayKey(mondayOf(now))
  const weekNo = semStart ? Math.floor((monday.getTime() - mondayOf(semStart).getTime()) / (7 * 86400000)) + 1 : null
  const inSemester = (d: Date) => !semStart || !semEnd || (d >= semStart && d <= semEnd)
  const shiftWeek = (n: number) => setWeekStart(dayKey(addDays(monday, 7 * n)))
  const liveSlot = slots.find(t => now >= atTime(now, t.start) && now < atTime(now, t.end))?.slot ?? null
  const bandOf = (hour: number) => (hour < 12 ? 1 : hour < 17 ? 2 : 3)
  // Make-up sessions held outside a ca's fixed day/slot still show up on the real date.
  const makeUps = (d: Date, slot: number, regular: ClassItem[]) => semesterSections.filter(s => !regular.includes(s) && allSessions.some(x => x.section_id === s.id && x.status !== 'CANCELLED' && dayKey(parseServerDate(x.scheduled_start_at)) === dayKey(d) && bandOf(parseServerDate(x.scheduled_start_at).getHours()) === slot))
  const sessionOn = (sectionId: number, d: Date) => allSessions.find(x => x.section_id === sectionId && dayKey(parseServerDate(x.scheduled_start_at)) === dayKey(d))
  const sessionState = (x: SessionLite | undefined, d: Date): { label: string; cls: string; pulse?: boolean } => {
    if (!x) return dayKey(d) < todayKey ? { label: 'Không có buổi', cls: 'bg-slate-100 text-slate-500' } : { label: 'Chưa có buổi', cls: 'bg-slate-100 text-slate-500' }
    const start = parseServerDate(x.scheduled_start_at); const end = parseServerDate(x.scheduled_end_at)
    if (x.status === 'CANCELLED') return { label: 'Nghỉ', cls: 'bg-slate-200 text-slate-600' }
    if (x.status === 'OPEN') return { label: 'Đang điểm danh', cls: 'bg-emerald-600 text-white', pulse: true }
    if (x.status === 'CLOSED') return { label: 'Đã học', cls: 'bg-slate-100 text-slate-600' }
    if (now >= start && now < end) return { label: 'Đang diễn ra', cls: 'bg-teal-600 text-white', pulse: true }
    if (now >= end) return { label: 'Chưa điểm danh', cls: 'bg-amber-100 text-amber-800' }
    return { label: dayKey(start) === todayKey ? `Hôm nay ${hhmm(start)}` : 'Sắp học', cls: 'bg-sky-50 text-sky-700' }
  }
  const canCreateHere = isAdmin && semesters.find(x => x.id === gridSem)?.status !== 'CLOSED'
  const miniCard = (s: ClassItem, d?: Date, makeUp = false) => { const x = d ? sessionOn(s.id, d) : undefined; const st = d ? sessionState(x, d) : null; return <button key={`${s.id}${makeUp ? 'm' : ''}`} onClick={()=>go({course:active.id, section:s.id})} className={`lift group block w-full rounded-lg border bg-white p-2 text-left text-xs shadow-sm ${makeUp ? 'border-dashed border-violet-300 hover:border-violet-500' : 'border-teal-200 hover:border-teal-400'}`}>
    {makeUp && <span className="mb-1 inline-block rounded bg-violet-50 px-1.5 py-0.5 text-[10px] font-bold uppercase text-violet-700">Học bù</span>}
    <span className="block font-mono text-[13px] font-bold text-slate-900">{s.classId}</span>
    <span className="mt-0.5 block truncate text-slate-600">{s.teacherName}</span>
    <span className="mt-1 flex items-center justify-between gap-1 text-slate-500"><span className="truncate">{s.room || 'Chưa có phòng'}</span><span className={`shrink-0 rounded px-1.5 py-0.5 font-semibold ${s.studentCount ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>{s.studentCount} SV</span></span>
    {st && <span className={`mt-1.5 flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold ${st.cls}`}>{st.pulse && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white"/>}{st.label}{x && (hhmm(parseServerDate(x.scheduled_start_at)) !== slotOf(s.slot)?.start) && <span className="ml-auto font-normal opacity-80">{hhmm(parseServerDate(x.scheduled_start_at))}</span>}</span>}
  </button> }

  return <div className="space-y-5">
    <button onClick={()=>go({})} className={backBtn}><ArrowLeft size={15} className="transition-transform group-hover:-translate-x-1"/>Quay lại danh mục môn học</button>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><span className="font-mono text-sm text-teal-700">{active.code} · {active.credits} tín chỉ</span><h2 className="text-2xl font-bold text-slate-900">{active.name}</h2><p className="text-sm text-slate-500">Thời khóa biểu các ca học của môn trong tuần. Bấm vào một ca để xem lớp, sinh viên và chuyên cần.</p></div>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Học kỳ" value={gridSem ?? ''} onChange={e=>{ setGridSemester(Number(e.target.value)); setWeekStart(null) }} className="rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm">{semesters.map(x=><option key={x.id} value={x.id}>{x.code}{x.status === 'ACTIVE' ? ' (hiện tại)' : x.status === 'CLOSED' ? ' (đã kết thúc)' : ''}</option>)}</select>
        {isAdmin&&<button onClick={()=>openCreateSection(active, undefined)} className={primaryBtn}><Plus size={16}/>Mở ca học</button>}
      </div>
    </div>

    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
      <div className="flex items-center gap-2">
        <button onClick={()=>shiftWeek(-1)} aria-label="Tuần trước" className="grid h-9 w-9 place-items-center rounded-lg border border-slate-200 hover:bg-slate-50"><ArrowLeft size={15}/></button>
        <div className="min-w-[210px] text-center">
          <p className="text-sm font-bold text-slate-900">{weekNo !== null && weekNo >= 1 ? `Tuần ${weekNo} · ` : ''}{ddmm(days[0])} – {ddmm(days[6])}/{days[6].getFullYear()}</p>
          <p className="text-xs text-slate-500">{isThisWeek ? 'Tuần này' : weekNo !== null && (weekNo < 1 || !inSemester(days[0]) && !inSemester(days[6])) ? 'Ngoài học kỳ' : 'Tuần khác'}</p>
        </div>
        <button onClick={()=>shiftWeek(1)} aria-label="Tuần sau" className="grid h-9 w-9 place-items-center rounded-lg border border-slate-200 hover:bg-slate-50"><ArrowRight size={15}/></button>
        {!isThisWeek && <button onClick={()=>setWeekStart(dayKey(mondayOf(now)))} className="rounded-lg bg-teal-50 px-3 py-2 text-sm font-semibold text-teal-800 hover:bg-teal-100">Về tuần này</button>}
      </div>
      <p className="flex items-center gap-2 text-sm text-slate-600"><span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500"/>Bây giờ: <b className="text-slate-900">{WEEKDAYS[(now.getDay() + 6) % 7]}, {now.toLocaleDateString('vi-VN')} · {hhmm(now)}</b>{liveSlot && <span className="rounded-md bg-teal-50 px-2 py-0.5 text-xs font-semibold text-teal-800">{slotOf(liveSlot)?.name}</span>}</p>
    </div>

    <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
      <table className="w-full min-w-[980px] table-fixed border-collapse text-sm" aria-label={`Thời khóa biểu môn ${active.name}`}>
        <thead><tr className="text-xs text-slate-500"><th className="w-[120px] border-b border-slate-200 bg-slate-50 p-3 text-left font-bold uppercase tracking-wide">Ca</th>{days.map((d, i) => { const today = dayKey(d) === todayKey; return <th key={i} className={`border-b border-l border-slate-200 p-2.5 text-center ${today ? 'bg-teal-700 text-white' : inSemester(d) ? 'bg-slate-50' : 'bg-slate-100/70 text-slate-400'}`}>
          <span className="block font-bold uppercase tracking-wide">{WEEKDAYS[i]}</span>
          <span className={`block text-base font-bold ${today ? 'text-white' : 'text-slate-800'}`}>{ddmm(d)}</span>
          {today && <span className="mt-0.5 inline-block rounded-full bg-white/20 px-2 text-[10px] font-semibold">Hôm nay</span>}
        </th> })}</tr></thead>
        <tbody>{slots.map(t => { const liveRow = isThisWeek && liveSlot === t.slot; return <tr key={t.slot} className="align-top">
          <th className={`border-b border-slate-100 p-3 text-left font-normal ${liveRow ? 'bg-teal-50' : 'bg-slate-50/60'}`}><span className="block text-sm font-bold text-slate-800">{t.name}</span><span className="text-xs text-slate-500">{t.start}–{t.end}</span>{liveRow && <span className="mt-1 flex items-center gap-1 text-[11px] font-semibold text-teal-700"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-teal-600"/>Đang diễn ra</span>}</th>
          {days.map((date, day) => { const items = at(day, t.slot); const today = dayKey(date) === todayKey; const liveCell = today && liveSlot === t.slot; const outside = !inSemester(date); return <td key={day} className={`h-[118px] border-b border-l border-slate-100 p-1.5 ${liveCell ? 'bg-teal-50 ring-2 ring-inset ring-teal-500' : today ? 'bg-teal-50/40' : outside ? 'bg-slate-50' : ''}`}>
            <div className="space-y-1.5">{items.map(s => miniCard(s, outside ? undefined : date))}{makeUps(date, t.slot, items).map(s => miniCard(s, date, true))}</div>
            {!items.length && !makeUps(date, t.slot, items).length && canCreateHere && <button onClick={()=>openCreateSection(active, { weekday: day, slot: t.slot, semesterId: gridSem ?? undefined })} className="group grid h-full min-h-[88px] w-full place-items-center rounded-lg border border-dashed border-transparent text-slate-300 transition hover:border-teal-300 hover:bg-teal-50/50 hover:text-teal-700" title={`Mở ca ${WEEKDAYS[day]}, ${t.name.toLowerCase()}`} aria-label={`Mở ca ${WEEKDAYS[day]}, ${t.name.toLowerCase()}`}><Plus size={16} className="opacity-40 transition group-hover:opacity-100"/></button>}
          </td> })}
        </tr> })}</tbody>
      </table>
    </div>

    {unslotted.length > 0 && <section className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4">
      <p className="text-sm font-semibold text-amber-800">Ca học chưa xếp vào khung giờ ({unslotted.length})</p>
      <p className="mt-0.5 text-xs text-amber-700">Mở ca rồi bấm "Sửa ca" để chọn thứ và ca; lịch các buổi còn lại sẽ được xếp lại.</p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">{unslotted.map(s => miniCard(s))}</div>
    </section>}
    {!semesterSections.length && <p className="rounded-2xl border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-500">Môn học chưa có ca nào trong học kỳ này. {isAdmin ? 'Bấm vào một ô trống trong thời khóa biểu hoặc nút "Mở ca học".' : ''}</p>}
    {sectionForm}{confirm}
  </div>
}

type Student = SectionOverview['classes'][number]['students'][number]
const pct = (rate: number | null) => (rate === null ? '—' : `${Math.round(rate * 100)}%`)
// Below 80% attendance a student is flagged (common "cấm thi" threshold is 20% absence).
const WARN_RATE = 0.8
const rateTone = (rate: number | null) => rate === null ? 'bg-slate-200' : rate >= 0.9 ? 'bg-emerald-500' : rate >= WARN_RATE ? 'bg-amber-500' : 'bg-rose-500'
const avgRate = (students: Student[]) => {
  const rated = students.map(s => s.attendance.rate).filter((r): r is number => r !== null)
  return rated.length ? rated.reduce((a, b) => a + b, 0) / rated.length : null
}

function SectionDetail({ sectionId, isAdmin, isTeacher, teachers, adminClasses, slots, backLabel, onBack, onDelete, onChanged, onOpened }: {
  sectionId: number; isAdmin: boolean; isTeacher: boolean; teachers: User[]; adminClasses: AdminClass[]; slots: TimeSlot[]; backLabel: string
  onBack: () => void; onDelete: (label: string) => void; onChanged: () => Promise<void>; onOpened: (session: AttendanceSession) => void
}) {
  const { showToast } = useToast()
  const navigate = useNavigate()
  const canEdit = isAdmin || isTeacher
  const [tab, setTab] = useState<'students' | 'sessions'>('students')
  const [opening, setOpening] = useState<number | null>(null)
  const [data, setData] = useState<SectionOverview | null>(null)
  const [notFound, setNotFound] = useState(false)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [adminCode, setAdminCode] = useState('')
  const [showEdit, setShowEdit] = useState(false); const [code, setCode] = useState(''); const [room, setRoom] = useState(''); const [lecturerId, setLecturerId] = useState<number | ''>('')
  const [editWeekday, setEditWeekday] = useState<number | null>(null); const [editSlot, setEditSlot] = useState<number | null>(null)
  const [confirmRegenerate, setConfirmRegenerate] = useState(false)
  const [sessionForm, setSessionForm] = useState<{ editing: OverviewSession | null } | null>(null)
  const [title, setTitle] = useState(''); const [day, setDay] = useState(''); const [sStart, setSStart] = useState('07:00'); const [sEnd, setSEnd] = useState('10:00'); const [late, setLate] = useState('5')
  const [toDelete, setToDelete] = useState<OverviewSession | null>(null)
  const error = (e: unknown, fallback: string) => showToast(errorText(e, fallback), 'error')

  const reload = useCallback(async () => {
    try { setData(await sectionService.getOverview(sectionId)); setNotFound(false) } catch { setNotFound(true) }
  }, [sectionId])
  useEffect(() => {
    void reload()
    const onChanged = () => { void reload() }
    window.addEventListener('data:changed', onChanged)
    return () => window.removeEventListener('data:changed', onChanged)
  }, [reload])

  const [editorFor, setEditorFor] = useState<OverviewSession | null>(null)
  const [toCancel, setToCancel] = useState<OverviewSession | null>(null)

  if (notFound) return <div className="space-y-4"><button onClick={onBack} className={backBtn}><ArrowLeft size={15}/>{backLabel}</button><p className="rounded-xl border border-dashed p-8 text-center text-sm text-slate-500">Không tìm thấy ca học hoặc bạn không phụ trách ca này.</p></div>
  if (!data) return <div className="space-y-4"><div className="skeleton h-36"/><div className="grid gap-4 sm:grid-cols-4">{[0,1,2,3].map(i=><div key={i} className="skeleton h-20"/>)}</div><div className="skeleton h-64"/></div>

  const takenCodes = new Set(data.classes.map(c => c.code))
  const allStudents = data.classes.flatMap(c => c.students)
  const classCount = data.classes.filter(c => c.code).length
  const live = data.sessions.filter(s => s.status !== 'CANCELLED')
  const average = avgRate(allStudents)
  const flagged = allStudents.filter(s => s.attendance.rate !== null && s.attendance.rate < WARN_RATE).length
  const todayKey = dayKey(new Date())
  const today = data.sessions.find(s => dayKey(parseServerDate(s.scheduled_start_at)) === todayKey && (s.status === 'SCHEDULED' || s.status === 'OPEN'))
  const slotInfo = slots.find(x => x.slot === data.slot)

  const openEdit = () => { setCode(data.section_code); setRoom(data.room || ''); setLecturerId(data.lecturer.id); setEditWeekday(data.weekday); setEditSlot(data.slot); setShowEdit(true) }
  const slotChanged = editWeekday !== data.weekday || editSlot !== data.slot
  const saveEdit = async (e: React.FormEvent) => {
    e.preventDefault()
    if ((editWeekday === null) !== (editSlot === null)) return showToast('Chọn cả thứ và ca học.', 'info')
    try {
      await sectionService.update(sectionId, { sectionCode: code, room, lecturerId: isAdmin && lecturerId ? Number(lecturerId) : undefined, ...(slotChanged && editWeekday !== null && editSlot !== null ? { weekday: editWeekday, slot: editSlot } : {}) })
      setShowEdit(false); await Promise.all([reload(), onChanged()])
      showToast(slotChanged ? 'Đã đổi ca. Các buổi chưa diễn ra đã được xếp lại theo ca mới.' : 'Đã lưu ca học.', 'success')
    } catch (e) { error(e, 'Không thể lưu ca học') }
  }
  const addClass = async () => {
    if (!adminCode) return
    try { const r = await classService.addClassToSection(sectionId, adminCode); setAdminCode(''); await Promise.all([reload(), onChanged()]); showToast(r.added_count ? `Đã thêm ${r.added_count} sinh viên lớp ${adminCode}.` : 'Toàn bộ sinh viên lớp này đã ở trong ca.', r.added_count ? 'success' : 'info') } catch (e) { error(e, 'Không thể thêm lớp') }
  }
  const removeClass = async (classCode: string) => {
    try { await classService.removeClassFromSection(sectionId, classCode); await Promise.all([reload(), onChanged()]); showToast(`Đã bỏ lớp ${classCode} khỏi ca học.`, 'success') } catch (e) { error(e, 'Không thể bỏ lớp') }
  }
  const regenerate = async () => {
    if (data.weekday === null || !slotInfo) return
    try {
      const created = await sessionService.generateSemesterSessions(sectionId, { daysOfWeek: [data.weekday], startTime: slotInfo.start, endTime: slotInfo.end, lateMinutes: 5, startDate: data.semester.start_date, endDate: data.semester.end_date })
      setConfirmRegenerate(false); await Promise.all([reload(), onChanged()]); showToast(`Đã xếp lại ${created.length} buổi theo ca. Buổi đã học được giữ nguyên.`, 'success')
    } catch (e) { setConfirmRegenerate(false); error(e, 'Không thể xếp lại lịch') }
  }
  const openSessionForm = (item?: OverviewSession) => {
    const s = item ? parseServerDate(item.scheduled_start_at) : null
    setTitle(item?.title || ''); setDay(s ? dayKey(s) : dayKey(new Date()))
    setSStart(s ? hhmm(s) : slotInfo?.start || '07:00'); setSEnd(item ? hhmm(parseServerDate(item.scheduled_end_at)) : slotInfo?.end || '10:00')
    setLate(item ? String(Math.round((parseServerDate(item.late_after_at).getTime() - parseServerDate(item.scheduled_start_at).getTime()) / 60000)) : '5')
    setSessionForm({ editing: item || null })
  }
  const saveSession = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!day || sEnd <= sStart) return showToast('Giờ kết thúc phải sau giờ bắt đầu.', 'info')
    const startIso = toIso(day, sStart); const endIso = toIso(day, sEnd)
    const lateMs = Math.min(new Date(startIso).getTime() + (Number(late) || 0) * 60000, new Date(endIso).getTime())
    const payload = { title: title.trim() || undefined, scheduledStartAt: startIso, scheduledEndAt: endIso, lateAfterAt: new Date(lateMs).toISOString() }
    try {
      if (sessionForm?.editing) await sessionService.updateSession(sessionForm.editing.id, payload)
      else await sessionService.createSectionSession(sectionId, payload)
      setSessionForm(null); await reload(); showToast('Đã lưu buổi học.', 'success')
    } catch (e) { error(e, 'Không thể lưu buổi học') }
  }
  const openNow = async (item: OverviewSession) => {
    setOpening(item.id)
    try {
      const opened = await sessionService.openSession(item.id)
      showToast(`Đã mở điểm danh ${item.title || `buổi ${item.session_no}`}`, 'success')
      onOpened({ ...opened, classId: data.section_code, className: data.course.name, room: data.room || opened.room, totalEnrolled: data.student_count })
    } catch (e) { error(e, 'Không thể mở điểm danh') } finally { setOpening(null) }
  }
  const cancelSession = async () => {
    if (!toCancel) return
    try { await teachingService.cancelSession(toCancel.id); setToCancel(null); await reload(); showToast('Đã báo nghỉ buổi học. Sinh viên đã được thông báo.', 'success') } catch (e) { setToCancel(null); error(e, 'Không thể báo nghỉ') }
  }
  const deleteSession = async () => {
    if (!toDelete) return
    try { await sessionService.deleteSession(toDelete.id); setToDelete(null); await reload(); showToast('Đã xóa buổi học.', 'success') } catch (e) { error(e, 'Không thể xóa buổi học') }
  }
  const toggle = (key: string) => setCollapsed(prev => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next })

  const stat = (label: string, value: string, hint: string, tone = 'text-slate-900') => <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm"><p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p><p className={`mt-1 text-2xl font-bold ${tone}`}>{value}</p><p className="text-xs text-slate-500">{hint}</p></div>

  return <div className="space-y-5">
    <button onClick={onBack} className={backBtn}><ArrowLeft size={15} className="transition-transform group-hover:-translate-x-1"/>{backLabel}</button>

    <div className="animate-fade-in rounded-2xl border border-slate-200 bg-gradient-to-br from-white to-teal-50/40 p-5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <span className="font-mono text-sm text-teal-700">{data.course.code} · {data.semester.code}</span>
          <h2 className="text-2xl font-bold">Ca {data.section_code}</h2>
          <p className="text-sm text-slate-600">{data.course.name}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {isTeacher && today?.status === 'SCHEDULED' && <button disabled={opening === today.id} onClick={() => openNow(today)} className="inline-flex items-center gap-1.5 rounded-xl bg-teal-700 px-3.5 py-2 text-sm font-semibold text-white shadow-sm hover:bg-teal-800 disabled:opacity-60"><Play size={13} className="fill-current"/>{opening === today.id ? 'Đang mở…' : 'Mở điểm danh hôm nay'}</button>}
          {canEdit && <button onClick={openEdit} className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-teal-700 hover:border-teal-300"><Pencil size={14} className="mr-1 inline"/>Sửa ca</button>}
          {isAdmin && <button onClick={() => onDelete(`ca học ${data.section_code}`)} className="rounded-xl border border-rose-200 bg-white px-3 py-2 text-sm font-semibold text-rose-600 hover:bg-rose-50"><Trash2 size={14} className="mr-1 inline"/>Xóa ca</button>}
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-slate-600">
        {slotInfo && data.weekday !== null
          ? <span className="inline-flex items-center gap-2 rounded-xl bg-teal-700 px-3 py-1.5 font-semibold text-white"><Clock size={15}/>{WEEKDAYS[data.weekday]} · {slotInfo.name} · {slotInfo.start}–{slotInfo.end}</span>
          : <span className="inline-flex items-center gap-2 rounded-xl bg-amber-100 px-3 py-1.5 font-semibold text-amber-800"><AlertTriangle size={15}/>Chưa xếp ca{canEdit && <button onClick={openEdit} className="underline">Chọn thứ & ca</button>}</span>}
        <span className="flex items-center gap-1.5"><UserIcon size={15}/>{data.lecturer.full_name || 'Chưa phân công'}</span>
        <span className="flex items-center gap-1.5"><MapPin size={15}/>{data.room || 'Chưa có phòng'}</span>
      </div>
    </div>

    <div className="stagger grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {stat('Sĩ số', `${data.student_count}`, `${classCount} lớp trong ca`)}
      {stat('Buổi đã học', `${data.held_sessions}/${live.length}`, today ? `Hôm nay có buổi (${today.status === 'OPEN' ? 'đang điểm danh' : 'chưa mở'})` : 'buổi đã kết thúc / cả kỳ')}
      {stat('Chuyên cần TB', pct(average), data.held_sessions ? 'có mặt + muộn + có phép' : 'chưa có buổi nào kết thúc', average === null ? 'text-slate-400' : average >= WARN_RATE ? 'text-emerald-700' : 'text-rose-600')}
      {stat('Cần chú ý', `${flagged}`, `sinh viên dưới ${Math.round(WARN_RATE * 100)}% chuyên cần`, flagged ? 'text-rose-600' : 'text-slate-900')}
    </div>

    <div className="flex gap-1 border-b border-slate-200" role="tablist">
      {([['students', `Lớp & sinh viên`], ['sessions', `Lịch buổi · ${live.length}`]] as const).map(([key, label]) =>
        <button key={key} role="tab" aria-selected={tab === key} onClick={() => setTab(key)} className={`-mb-px border-b-2 px-4 py-2.5 text-sm font-semibold transition ${tab === key ? 'border-teal-700 text-teal-800' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>{label}</button>)}
    </div>

    {tab === 'students' && <section className="animate-fade-in rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-lg font-bold">Lớp trong ca học</h3>
        {canEdit && <div className="flex w-full gap-2 sm:w-auto"><select value={adminCode} onChange={e=>setAdminCode(e.target.value)} className="min-w-0 flex-1 rounded-lg border border-slate-200 p-2 text-sm sm:w-72"><option value="">Chọn lớp sinh viên để thêm</option>{adminClasses.filter(x=>!takenCodes.has(x.code)).map(x=><option key={x.id} value={x.code}>{x.code}{x.name ? ` · ${x.name}` : ''}</option>)}</select><button onClick={addClass} disabled={!adminCode} className="rounded-lg bg-teal-700 px-3 text-sm font-semibold text-white disabled:opacity-50"><Plus size={15} className="inline"/> Thêm</button></div>}
      </div>
      {data.held_sessions === 0 && allStudents.length > 0 && <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">Chưa có buổi nào kết thúc, chuyên cần sẽ hiện sau buổi học đầu tiên.</p>}
      <div className="mt-4 space-y-3">
        {data.classes.map(c => { const key = c.code || '_'; const open = !collapsed.has(key); const classAvg = avgRate(c.students); return <div key={key} className="overflow-hidden rounded-xl border border-slate-200">
          <div className="flex items-center justify-between gap-2 bg-slate-50/70 px-3 py-2.5">
            <button onClick={() => toggle(key)} aria-expanded={open} className="flex min-w-0 items-center gap-2 text-left">
              <ChevronRight size={16} className={`shrink-0 transition-transform duration-200 ${open ? 'rotate-90' : ''}`}/>
              <span className="font-bold">{c.code || 'Sinh viên chưa xếp lớp'}</span>
              {c.name && <span className="truncate text-sm text-slate-500">{c.name}</span>}
            </button>
            <div className="flex shrink-0 items-center gap-3 text-xs">
              {classAvg !== null && <span className="text-slate-500">TB <b className="text-slate-800">{pct(classAvg)}</b></span>}
              <span className="rounded bg-emerald-50 px-2 py-1 font-semibold text-emerald-700">{c.student_count} SV</span>
              {canEdit && c.code && <button onClick={() => removeClass(c.code)} className="text-rose-600 hover:underline">Bỏ lớp</button>}
            </div>
          </div>
          {open && <div className="overflow-x-auto"><table className="w-full min-w-[640px] table-fixed text-sm">
            {/* Fixed widths keep the columns aligned across every class group. */}
            <colgroup><col className="w-[110px]"/><col/><col className="w-[84px]"/><col className="w-[84px]"/><col className="w-[84px]"/><col className="w-[220px]"/></colgroup>
            <thead><tr className="border-y border-slate-100 text-left text-xs uppercase text-slate-500"><th className="px-3 py-2 font-semibold">Mã SV</th><th className="px-3 py-2 font-semibold">Họ và tên</th><th className="px-2 py-2 text-center font-semibold">Có mặt</th><th className="px-2 py-2 text-center font-semibold">Muộn</th><th className="px-2 py-2 text-center font-semibold">Vắng</th><th className="px-3 py-2 font-semibold">Chuyên cần</th></tr></thead>
            <tbody className="divide-y divide-slate-100">{c.students.map(st => { const a = st.attendance; const low = a.rate !== null && a.rate < WARN_RATE; return <tr key={st.id} className={low ? 'bg-rose-50/40' : 'hover:bg-slate-50'}>
              <td className="px-3 py-2 font-mono text-slate-500">{st.student_code}</td>
              <td className="px-3 py-2 font-medium text-slate-800">{st.full_name}{low && <span className="ml-2 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-700">Vắng nhiều</span>}</td>
              <td className="px-2 py-2 text-center text-emerald-700">{data.held_sessions ? a.present : '—'}</td>
              <td className="px-2 py-2 text-center text-amber-700">{data.held_sessions ? a.late : '—'}</td>
              <td className="px-2 py-2 text-center text-rose-600">{data.held_sessions ? a.absent : '—'}</td>
              <td className="px-3 py-2"><div className="flex items-center gap-2"><div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100"><div className={`h-full rounded-full ${rateTone(a.rate)}`} style={{ width: `${Math.round((a.rate ?? 0) * 100)}%` }}/></div><span className="w-10 text-right text-xs font-semibold text-slate-700">{pct(a.rate)}</span></div></td>
            </tr> })}</tbody>
          </table></div>}
        </div> })}
        {!data.classes.length && <div className="rounded-xl border border-dashed p-8 text-center text-sm text-slate-500">
          <Users size={28} className="mx-auto text-slate-300"/>
          <p className="mt-2">Chưa có sinh viên nào trong ca.</p>
          {canEdit && (adminClasses.length
            ? <p className="mt-1 text-xs">Chọn một lớp ở ô phía trên rồi bấm <b>Thêm</b>: cả lớp được ghi danh một lần.</p>
            : <p className="mt-1 text-xs">Chưa có lớp hành chính nào. {isAdmin && <button onClick={() => navigate('/classes')} className="font-semibold text-teal-700 hover:underline">Tạo lớp hành chính</button>}</p>)}
        </div>}
      </div>
    </section>}

    {tab === 'sessions' && <section className="animate-fade-in rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div><h3 className="text-lg font-bold">Lịch buổi học</h3><p className="text-xs text-slate-500">{slotInfo && data.weekday !== null ? `Tự xếp theo ca ${WEEKDAYS[data.weekday]}, ${slotInfo.name.toLowerCase()}. Dùng "Thêm buổi" cho buổi học bù.` : 'Ca chưa có khung giờ: chọn thứ & ca ở "Sửa ca" để xếp lịch tự động.'}</p></div>
        {canEdit && <div className="flex gap-2">{slotInfo && data.weekday !== null && <button onClick={() => setConfirmRegenerate(true)} className="rounded-lg border px-3 py-2 text-sm font-semibold"><CalendarDays size={14} className="mr-1 inline"/>Xếp lại theo ca</button>}<button onClick={() => openSessionForm()} className="rounded-lg bg-teal-700 px-3 py-2 text-sm font-semibold text-white"><Plus size={14} className="mr-1 inline"/>Thêm buổi</button></div>}
      </div>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[560px] text-sm">
          <thead><tr className="border-b text-left text-xs uppercase text-slate-500"><th className="py-2">#</th><th>Buổi</th><th>Ngày</th><th>Giờ</th><th>Trạng thái</th><th className="text-right">Thao tác</th></tr></thead>
          <tbody className="divide-y">{data.sessions.map(s => { const st = parseServerDate(s.scheduled_start_at); const en = parseServerDate(s.scheduled_end_at); const isToday = dayKey(st) === todayKey; return <tr key={s.id} className={isToday ? 'bg-teal-50/50' : 'hover:bg-slate-50'}>
            <td className="py-2.5 text-slate-500">{s.session_no}</td>
            <td className="font-semibold">{s.title || `Buổi ${s.session_no}`}</td>
            <td>{WEEKDAY_LABELS[st.getDay()]}, {st.toLocaleDateString('vi-VN')}</td>
            <td className="whitespace-nowrap"><Clock size={13} className="mr-1 inline text-slate-400"/>{hhmm(st)}–{hhmm(en)}</td>
            <td><span className={`rounded px-2 py-0.5 text-xs font-semibold ${STATUS[s.status].cls}`}>{STATUS[s.status].label}</span>{s.record_count > 0 && <span className="ml-1 text-xs text-slate-500">{s.record_count} lượt</span>}</td>
            <td className="text-right whitespace-nowrap">{isTeacher && isToday && s.status === 'SCHEDULED' && <button disabled={opening === s.id} onClick={() => openNow(s)} className="mr-3 inline-flex items-center gap-1 rounded-lg bg-teal-700 px-2 py-1 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60"><Play size={11} className="fill-current"/>{opening === s.id ? 'Đang mở…' : 'Mở điểm danh'}</button>}{canEdit && s.status === 'SCHEDULED' && <button onClick={() => openSessionForm(s)} className="text-teal-700">Sửa</button>}{(isTeacher || canEdit) && s.status === 'SCHEDULED' && <button onClick={() => setToCancel(s)} className="ml-3 text-amber-700">Báo nghỉ</button>}{(isTeacher || isAdmin) && (s.status === 'CLOSED' || s.status === 'OPEN') && <button onClick={() => setEditorFor(s)} className="ml-3 text-teal-700">Sửa điểm danh</button>}{canEdit && (s.status === 'SCHEDULED' || s.status === 'CANCELLED') && s.record_count === 0 && <button onClick={() => setToDelete(s)} className="ml-3 text-rose-600">Xóa</button>}</td>
          </tr>})}</tbody>
        </table>
        {!data.sessions.length && <p className="mt-3 rounded-xl border border-dashed p-6 text-center text-sm text-slate-500">Chưa có buổi học nào.</p>}
      </div>
    </section>}

    <Modal isOpen={showEdit} onClose={() => setShowEdit(false)} title={`Sửa ca ${data.section_code}`} maxWidth="520px"><form onSubmit={saveEdit} className="space-y-3">
      <div>
        <span className="text-sm font-medium text-slate-700">Học vào</span>
        <div className="mt-1 grid grid-cols-7 gap-1.5" role="radiogroup" aria-label="Thứ trong tuần">{WEEKDAYS_SHORT.map((d, i) => <button type="button" key={d} role="radio" aria-checked={editWeekday === i} onClick={() => setEditWeekday(i)} className={`rounded-lg py-2 text-sm font-semibold transition ${editWeekday === i ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{d}</button>)}</div>
      </div>
      <div>
        <span className="text-sm font-medium text-slate-700">Ca học</span>
        <div className="mt-1 grid grid-cols-3 gap-2" role="radiogroup" aria-label="Ca học">{slots.map(t => <button type="button" key={t.slot} role="radio" aria-checked={editSlot === t.slot} onClick={() => setEditSlot(t.slot)} className={`rounded-xl border p-2.5 text-left transition ${editSlot === t.slot ? 'border-teal-600 bg-teal-50 ring-2 ring-teal-100' : 'border-slate-200 hover:border-teal-300'}`}><span className="block text-sm font-bold text-slate-800">{t.name}</span><span className="text-xs text-slate-500">{t.start}–{t.end}</span></button>)}</div>
        {slotChanged && <p className="mt-1.5 rounded-lg bg-amber-50 px-2 py-1.5 text-xs text-amber-800">Đổi thứ/ca sẽ xếp lại các buổi chưa diễn ra (kể cả buổi bù). Buổi đã học được giữ nguyên, sinh viên nhận thông báo.</p>}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm">Mã ca học<input required value={code} onChange={e=>setCode(e.target.value.toUpperCase())} className={field}/></label>
        <label className="block text-sm">Phòng học<input value={room} onChange={e=>setRoom(e.target.value)} className={field}/></label>
      </div>
      {isAdmin && <label className="block text-sm">Giảng viên phụ trách<select value={lecturerId} onChange={e=>setLecturerId(Number(e.target.value))} className={field}>{teachers.map(t=><option key={t.id} value={t.id}>{t.fullName} ({t.userId})</option>)}</select></label>}
      <div className="flex justify-end gap-2 border-t border-slate-100 pt-3"><button type="button" onClick={() => setShowEdit(false)} className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-50">Hủy</button><button className="rounded-xl bg-teal-700 px-4 py-2 text-sm font-semibold text-white">Lưu thay đổi</button></div>
    </form></Modal>

    <ConfirmModal isOpen={confirmRegenerate} title="Xếp lại lịch theo ca" message={`Các buổi chưa diễn ra (kể cả buổi bù) sẽ được thay bằng lịch ${data.weekday !== null ? WEEKDAYS[data.weekday] : ''}, ${slotInfo?.name.toLowerCase() || ''} đến hết học kỳ. Buổi đã học được giữ nguyên.`} confirmText="Xếp lại" onCancel={() => setConfirmRegenerate(false)} onConfirm={regenerate}/>

    <Modal isOpen={!!sessionForm} onClose={() => setSessionForm(null)} title={sessionForm?.editing ? `Sửa ${sessionForm.editing.title || `buổi ${sessionForm.editing.session_no}`}` : 'Thêm buổi học'}><form onSubmit={saveSession} className="space-y-3">
      <label className="block text-sm">Tên buổi<input value={title} onChange={e=>setTitle(e.target.value)} placeholder="Để trống: Buổi N" className={field}/></label>
      <label className="block text-sm">Ngày học<input type="date" required value={day} onChange={e=>setDay(e.target.value)} className={field}/></label>
      <div className="grid grid-cols-3 gap-3"><label className="block text-sm">Bắt đầu<input type="time" required value={sStart} onChange={e=>setSStart(e.target.value)} className={field}/></label><label className="block text-sm">Kết thúc<input type="time" required value={sEnd} onChange={e=>setSEnd(e.target.value)} className={field}/></label><label className="block text-sm">Muộn sau (phút)<input type="number" min="0" max="120" value={late} onChange={e=>setLate(e.target.value)} className={field}/></label></div>
      <button className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white">Lưu buổi học</button>
    </form></Modal>

    <ConfirmModal isOpen={!!toCancel} title="Báo nghỉ buổi học" message={`Báo nghỉ ${toCancel?.title || `buổi ${toCancel?.session_no}`}? Buổi sẽ chuyển sang "Nghỉ" và sinh viên trong ca nhận thông báo ngay.`} confirmText="Báo nghỉ" onCancel={() => setToCancel(null)} onConfirm={cancelSession}/>
    {editorFor && <SessionAttendanceEditor sessionId={editorFor.id} title={editorFor.title || `Buổi ${editorFor.session_no}`} students={allStudents.map(st => ({ id: st.id, student_code: st.student_code, full_name: st.full_name }))} onClose={() => setEditorFor(null)} onSaved={() => { void reload() }}/>}
    <ConfirmModal isOpen={!!toDelete} title="Xóa buổi học" message={`Xóa ${toDelete?.title || `buổi ${toDelete?.session_no}`}? Sinh viên trong ca sẽ nhận thông báo hủy buổi.`} confirmText="Xóa" onCancel={() => setToDelete(null)} onConfirm={deleteSession}/>
  </div>
}
