import { useEffect, useRef, useState, useCallback } from 'react'
import {
  ShieldCheck,
  RotateCcw,
  Sparkles,
  Users,
  CheckCircle2,
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Smile,
  Target,
  ScanFace,
  Check,
  Loader2,
  Fingerprint,
  Calendar,
  Layers,
  Cpu,
  Trash2,
} from 'lucide-react'
import type { Role, User } from '../../types'
import { faceService } from '../../services/api'
import { ApiError } from '../../services/httpClient'
import { dominantFace } from '../../lib/faceDetector'
import { WebcamCapture, type WebcamCaptureHandle } from '../../components/attendance/WebcamCapture'
import { useToast } from '../../components/common/Toast'
import { ConfirmModal } from '../../components/common/ConfirmModal'
import { cn } from '../../lib/utils'
import { parseServerDate } from '../../lib/time'

interface FaceRegistrationViewProps {
  role: Role
  currentUser: User
  onRegistrationComplete?: () => void
}

interface StepGuidance {
  direction: 'CENTER' | 'LEFT' | 'RIGHT' | 'UP' | 'SMILE'
  title: string
  subtitle: string
  instruction: string
}

const REGISTRATION_STEPS: StepGuidance[] = [
  {
    direction: 'CENTER',
    title: 'NHÌN THẲNG VÀO TÂM CAMERA',
    subtitle: 'Mẫu 1/5: Góc chính diện chuẩn',
    instruction: 'Giữ khuôn mặt ổn định ở chính giữa khung bầu dục',
  },
  {
    direction: 'LEFT',
    title: 'XOAY NHẸ ĐẦU SANG TRÁI',
    subtitle: 'Mẫu 2/5: Góc nghiêng trái 15°',
    instruction: 'Nghiêng nhẹ mặt sang phía bên TRÁI theo hướng mũi tên',
  },
  {
    direction: 'RIGHT',
    title: 'XOAY NHẸ ĐẦU SANG PHẢI',
    subtitle: 'Mẫu 3/5: Góc nghiêng phải 15°',
    instruction: 'Nghiêng nhẹ mặt sang phía bên PHẢI theo hướng mũi tên',
  },
  {
    direction: 'UP',
    title: 'NGƯỚC CẰM LÊN NHẸ',
    subtitle: 'Mẫu 4/5: Góc ngửa cằm 10°',
    instruction: 'Nâng cằm lên một góc nhỏ theo hướng mũi tên',
  },
  {
    direction: 'SMILE',
    title: 'NHÌN THẲNG & GIỮ NỤ CƯỜI TỰ NHIÊN',
    subtitle: 'Mẫu 5/5: Biểu cảm tự nhiên',
    instruction: 'Giữ nụ cười nhẹ để hoàn tất thu thập sinh trắc học',
  },
]

interface ProfileInfo {
  id: number
  student_id: number
  status: string
  sample_count: number
  model_name: string
  model_version: string
  embedding_dimension: number
  consent_at: string
  activated_at?: string
}

const EMPTY_SLOTS: (string | null)[] = [null, null, null, null, null]
// Pose thresholds, relative to the CENTER sample (see the pose check below).
// Measured with BlazeFace: straight ≈ ±0.05 noise, a clear 15-20° turn ≈ 0.3.
const YAW_TURN = 0.12
const YAW_STRAIGHT = 0.1
const YAW_STRAIGHT_ABSOLUTE = 0.18
const PITCH_TURN = 0.04
// A step that is not reached within this time is captured anyway once the face
// is steady: the server only needs 3 good samples, poses just add variety.
const STEP_FALLBACK_MS = 5000
const STEADY_SPREAD = 0.12
const MIN_FACE_CONFIDENCE = 0.5
// Local detector misses longer than this switch the pose check to the server detector.
const LOCAL_GRACE_MS = 2000
const SERVER_CHECK_MS = 1000
const SMOOTH_FRAMES = 3
const HOLD_CHECKS = 3
const POSE_CHECK_MS = 220

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

interface RejectedSample {
  index: number
  reason: string
}

/** Per-sample rejections the backend returns as `error: [{index, reason}]` (FACE_SAMPLES_REJECTED). */
function rejectedSamples(err: unknown): RejectedSample[] {
  if (!(err instanceof ApiError) || err.code !== 'FACE_SAMPLES_REJECTED' || !err.detail) return []
  try {
    const body = JSON.parse(err.detail) as { error?: unknown }
    if (!Array.isArray(body.error)) return []
    return body.error.filter(
      (item): item is RejectedSample =>
        typeof item?.index === 'number' && item.index >= 0 && item.index < EMPTY_SLOTS.length && typeof item?.reason === 'string',
    )
  } catch {
    return []
  }
}

function playCaptureChime() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(800, ctx.currentTime)
    osc.frequency.exponentialRampToValueAtTime(1200, ctx.currentTime + 0.1)
    gain.gain.setValueAtTime(0.12, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.12)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.12)
  } catch {
    // Browser audio policy
  }
}

function playSuccessChime() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    const playNote = (freq: number, start: number, dur: number) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'triangle'
      osc.frequency.setValueAtTime(freq, ctx.currentTime + start)
      gain.gain.setValueAtTime(0.15, ctx.currentTime + start)
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + start + dur)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(ctx.currentTime + start)
      osc.stop(ctx.currentTime + start + dur)
    }
    playNote(523.25, 0, 0.12) // C5
    playNote(659.25, 0.1, 0.12) // E5
    playNote(783.99, 0.2, 0.25) // G5
  } catch {
    // Browser audio policy
  }
}

export function FaceRegistrationView({
  role,
  currentUser,
  onRegistrationComplete,
}: FaceRegistrationViewProps) {
  const isStudent = role === 'student'
  const { showToast } = useToast()
  const webcamRef = useRef<WebcamCaptureHandle>(null)

  // Profile data from Database
  const [profileData, setProfileData] = useState<ProfileInfo | null>(null)
  const [registered, setRegistered] = useState(Boolean(currentUser.hasFaceRegistered))
  const [loadingProfile, setLoadingProfile] = useState(true)

  // Registration Flow State
  // One slot per guidance step; after a failed submit only rejected slots are emptied.
  const [slots, setSlots] = useState<(string | null)[]>(EMPTY_SLOTS)
  const slotsRef = useRef<(string | null)[]>(EMPTY_SLOTS)
  const [rejections, setRejections] = useState<Record<number, string>>({})
  const capturedCount = slots.filter(Boolean).length
  const nextEmpty = slots.findIndex((slot) => !slot)
  const currentStepIndex = nextEmpty === -1 ? REGISTRATION_STEPS.length - 1 : nextEmpty
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [flashScreen, setFlashScreen] = useState(false)

  // Server-verified guidance state. A sample is only captured once the
  // detected face reaches the requested position.
  const [faceInPosition, setFaceInPosition] = useState(false)
  const [isCapturingNow, setIsCapturingNow] = useState(false)
  const baselineRef = useRef<{ yaw: number; pitch: number } | null>(null)
  const [poseHint, setPoseHint] = useState<string | null>(null)
  const recentPoseRef = useRef<{ yaw: number; pitch: number }[]>([])
  const holdRef = useRef<{ yaw: number; pitch: number }[]>([])
  const lastServerCheckRef = useRef(0)
  const serverCheckInFlightRef = useRef(false)
  const lastLocalFaceAtRef = useRef(0)
  const stepClockRef = useRef({ index: -1, at: 0 })
  const captureLockRef = useRef(false)
  // Explicit biometric consent (Decree 13/2023/ND-CP) before any sample is taken.
  const [consentGiven, setConsentGiven] = useState(false)
  const [consentChecked, setConsentChecked] = useState(false)
  const [showEraseModal, setShowEraseModal] = useState(false)
  const [isErasing, setIsErasing] = useState(false)

  // 1. Fetch real face profile from database on mount
  const loadRealProfile = useCallback(async () => {
    setLoadingProfile(true)
    try {
      const profile = await faceService.getFaceProfile(currentUser.id)
      if (profile && profile.status === 'ACTIVE') {
        setProfileData(profile)
        setRegistered(true)
      } else {
        setProfileData(null)
        setRegistered(false)
      }
    } catch {
      setProfileData(null)
      setRegistered(false)
    } finally {
      setLoadingProfile(false)
    }
  }, [currentUser.id])

  useEffect(() => {
    void loadRealProfile()
  }, [loadRealProfile])

  // Finalize Registration (Send 5 samples to backend)
  const updateSlots = useCallback((next: (string | null)[]) => {
    slotsRef.current = next
    setSlots(next)
  }, [])

  const finalizeRegistration = useCallback(async (capturedSamples: string[]) => {
    setIsSubmitting(true)
    try {
      await faceService.registerFaceSamples(currentUser.id, capturedSamples)
      playSuccessChime()
      setRejections({})
      setRegistered(true)
      showToast('Đăng ký sinh trắc học thành công! Đặc trưng khuôn mặt đã được lưu trữ an toàn.', 'success')
      await loadRealProfile()
      onRegistrationComplete?.()
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : 'Lỗi trích xuất đặc trưng khuôn mặt'
      const rejected = rejectedSamples(err)
      if (rejected.length > 0 && rejected.length < capturedSamples.length) {
        // Keep the good samples; only the rejected steps are captured again.
        const next = [...slotsRef.current]
        const reasons: Record<number, string> = {}
        for (const item of rejected) {
          next[item.index] = null
          reasons[item.index] = item.reason
        }
        setRejections(reasons)
        updateSlots(next)
        showToast(`${errMsg} Chụp lại: ${rejected.map((item) => `mẫu ${item.index + 1}`).join(', ')}.`, 'error')
      } else {
        setRejections(Object.fromEntries(rejected.map((item) => [item.index, item.reason])))
        updateSlots(EMPTY_SLOTS)
        baselineRef.current = null
        showToast(`Đăng ký thất bại: ${errMsg}`, 'error')
      }
    } finally {
      setIsSubmitting(false)
    }
  }, [currentUser.id, loadRealProfile, onRegistrationComplete, showToast, updateSlots])

  // Called only after the AI service has verified the current guidance step.
  const captureVerifiedSnapshot = useCallback(() => {
    if (isCapturingNow || isSubmitting) return
    const frame = webcamRef.current?.captureSnapshot()
    if (!frame) return

    playCaptureChime()
    // Trigger quick screen flash
    setFlashScreen(true)
    setTimeout(() => setFlashScreen(false), 140)

    const current = slotsRef.current
    const index = current.findIndex((slot) => !slot)
    if (index === -1) return
    const updated = [...current]
    updated[index] = frame
    updateSlots(updated)
    setRejections((prev) => {
      if (!(index in prev)) return prev
      const rest = { ...prev }
      delete rest[index]
      return rest
    })
    if (updated.every(Boolean)) void finalizeRegistration(updated as string[])
  }, [isCapturingNow, isSubmitting, updateSlots, finalizeRegistration])

  // Pose guidance: a sample is captured only once the requested pose is held.
  useEffect(() => {
    if (registered || isSubmitting || capturedCount >= 5 || !consentGiven) {
      setFaceInPosition(false)
      return
    }
    let cancelled = false
    // Give the local detector a grace period before falling back to the server.
    if (!lastLocalFaceAtRef.current) lastLocalFaceAtRef.current = Date.now()
    const resetPose = () => {
      recentPoseRef.current = []
      holdRef.current = []
    }
    const checkPosition = async () => {
      if (captureLockRef.current || !webcamRef.current?.isCameraActive()) return
      const webcam = webcamRef.current
      const video = webcam.getVideoElement()
      if (!video || video.videoWidth === 0 || video.videoHeight === 0) return
      // Pose guidance runs in the browser (MediaPipe); the server detector is
      // only a (throttled) fallback for browsers where the WASM detector cannot load.
      const now = Date.now()
      let result = webcam.hasLocalDetector() ? webcam.getLatestDetection() : null
      const localFace = result ? dominantFace(result) : null
      if (localFace && localFace.confidence >= MIN_FACE_CONFIDENCE && localFace.landmarks.length === 5) {
        lastLocalFaceAtRef.current = now
      } else if (webcam.hasLocalDetector() && result && now - lastLocalFaceAtRef.current < LOCAL_GRACE_MS) {
        // Short local miss (blink, motion): wait for the next local frame.
        return
      } else {
        // No local detector, or it has not seen a usable face for a while (dim
        // light, glasses, low-end webcam): ask the server detector (InsightFace).
        // One frame at a time: a slow server (small CPU) would otherwise queue
        // frames until it answers "busy" for all of them.
        if (serverCheckInFlightRef.current || now - lastServerCheckRef.current < SERVER_CHECK_MS) return
        const frame = webcam.captureSnapshot(false)
        if (!frame) return
        serverCheckInFlightRef.current = true
        try {
          result = await faceService.detectFrame(frame)
        } finally {
          serverCheckInFlightRef.current = false
          lastServerCheckRef.current = Date.now()
        }
        if ('busy' in result && result.busy) return
      }
      if (cancelled || !result) return
      const face = dominantFace(result)
      if (!face || face.confidence < MIN_FACE_CONFIDENCE || face.bbox.length !== 4) {
        resetPose()
        setFaceInPosition(false)
        setPoseHint(
          'unavailable' in result && result.unavailable
            ? 'Máy chủ nhận diện khuôn mặt chưa sẵn sàng — thử lại sau ít phút hoặc báo quản trị viên'
            : result.face_count > 1 && !face
            ? 'Chỉ một người trong khung hình'
            : face
              ? `Mặt chưa rõ (${Math.round(face.confidence * 100)}%) — thêm ánh sáng, lại gần camera`
              : 'Không thấy khuôn mặt — nhìn vào camera, đủ ánh sáng',
        )
        return
      }
      const [left, top, right, bottom] = face.bbox
      const center = { x: (left + right) / 2, y: (top + bottom) / 2 }
      const width = video.videoWidth
      const height = video.videoHeight
      const step = REGISTRATION_STEPS[currentStepIndex]
      const centered = Math.abs(center.x - width / 2) <= width * 0.25 && Math.abs(center.y - height / 2) <= height * 0.28
      const landmarks = face.landmarks
      if (landmarks.length !== 5 || landmarks.some((point) => point.length !== 2)) {
        resetPose()
        setFaceInPosition(false)
        setPoseHint('Không xác định được mắt/mũi — nhìn thẳng vào camera')
        return
      }
      const [leftEye, rightEye, nose, leftMouth, rightMouth] = landmarks
      const eyeMidX = (leftEye[0] + rightEye[0]) / 2
      const eyeMidY = (leftEye[1] + rightEye[1]) / 2
      const eyeDistance = Math.abs(rightEye[0] - leftEye[0])
      const mouthMidY = (leftMouth[1] + rightMouth[1]) / 2
      const faceHeight = Math.max(mouthMidY - eyeMidY, 1)
      // Nose-to-eye offset is the yaw proxy (≈0 when looking straight, ±0.3-0.5
      // for a clear turn); nose height between eyes and mouth is the pitch proxy.
      // Both are smoothed with the median of the last frames: one noisy
      // detection must neither trigger a capture nor become the baseline.
      const recent = [...recentPoseRef.current, {
        yaw: (nose[0] - eyeMidX) / Math.max(eyeDistance, 1),
        pitch: (nose[1] - eyeMidY) / faceHeight,
      }].slice(-SMOOTH_FRAMES)
      recentPoseRef.current = recent
      const yaw = median(recent.map((pose) => pose.yaw))
      const pitch = median(recent.map((pose) => pose.pitch))
      const baseline = baselineRef.current
      const yawDelta = yaw - (baseline?.yaw ?? 0)
      const pitchDelta = baseline ? pitch - baseline.pitch : 0
      // Landmarks are in raw (unmirrored) camera pixels. The camera faces the
      // student, so turning to the student's own LEFT (= screen left in the
      // mirrored preview) moves the nose towards +x; RIGHT moves it towards -x.
      // Raising the chin moves the nose up towards the eyes: pitch decreases.
      const turnedLeft = yawDelta >= YAW_TURN
      const turnedRight = yawDelta <= -YAW_TURN
      let matches: boolean
      let hint: string | null = null
      if (step.direction === 'CENTER' || step.direction === 'SMILE') {
        const straight = Math.abs(yawDelta) < (baseline ? YAW_STRAIGHT : YAW_STRAIGHT_ABSOLUTE)
        matches = centered && straight
        if (!centered) hint = 'Đưa khuôn mặt vào giữa khung'
        else if (!straight) hint = 'Nhìn thẳng vào camera'
      } else if (!baseline) {
        matches = false
      } else if (step.direction === 'LEFT') {
        matches = turnedLeft
        if (turnedRight) hint = 'Bạn đang quay sang PHẢI — hãy quay sang TRÁI'
        else if (!matches) hint = 'Quay đầu sang TRÁI thêm một chút'
      } else if (step.direction === 'RIGHT') {
        matches = turnedRight
        if (turnedLeft) hint = 'Bạn đang quay sang TRÁI — hãy quay sang PHẢI'
        else if (!matches) hint = 'Quay đầu sang PHẢI thêm một chút'
      } else {
        matches = pitchDelta <= -PITCH_TURN && Math.abs(yawDelta) < YAW_TURN
        if (pitchDelta >= PITCH_TURN) hint = 'Bạn đang cúi xuống — hãy NGƯỚC cằm lên'
        else if (Math.abs(yawDelta) >= YAW_TURN) hint = 'Giữ mặt nhìn thẳng, chỉ ngước cằm lên'
        else if (!matches) hint = 'Ngước cằm lên thêm một chút'
      }
      if (cancelled) return
      // Never get stuck on a pose this camera or person cannot reach.
      // Kept in a ref: this effect may restart (parent re-renders) within one step.
      if (stepClockRef.current.index !== currentStepIndex) stepClockRef.current = { index: currentStepIndex, at: Date.now() }
      const elapsed = Date.now() - stepClockRef.current.at
      const spread = (values: number[]) => Math.max(...values) - Math.min(...values)
      const steady = recent.length >= SMOOTH_FRAMES
        && spread(recent.map((pose) => pose.yaw)) < STEADY_SPREAD
        && spread(recent.map((pose) => pose.pitch)) < STEADY_SPREAD
      if (!matches && elapsed >= STEP_FALLBACK_MS && steady && centered) {
        matches = true
      } else if (!matches && elapsed >= STEP_FALLBACK_MS - 2500) {
        const seconds = Math.max(1, Math.ceil((STEP_FALLBACK_MS - elapsed) / 1000))
        hint = `${hint ?? 'Nhìn vào camera'} · hoặc giữ yên, tự chụp sau ${seconds}s`
      }
      // Capture only after the pose is held for a moment: avoids blurred frames
      // taken mid-movement, which the server then rejects.
      holdRef.current = matches ? [...holdRef.current, { yaw, pitch }] : []
      const held = holdRef.current.length >= HOLD_CHECKS
      setFaceInPosition(matches)
      setPoseHint(matches && !held ? 'Giữ yên…' : hint)
      if (!held || captureLockRef.current) return
      captureLockRef.current = true
      setIsCapturingNow(true)
      if (step.direction === 'CENTER' && !baselineRef.current) {
        const hold = holdRef.current
        baselineRef.current = {
          yaw: hold.reduce((sum, pose) => sum + pose.yaw, 0) / hold.length,
          pitch: hold.reduce((sum, pose) => sum + pose.pitch, 0) / hold.length,
        }
      }
      resetPose()
      stepClockRef.current = { index: -1, at: 0 }
      captureVerifiedSnapshot()
      window.setTimeout(() => {
        captureLockRef.current = false
        setIsCapturingNow(false)
      }, 700)
    }
    const interval = window.setInterval(() => { void checkPosition() }, POSE_CHECK_MS)
    void checkPosition()
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [registered, isSubmitting, capturedCount, currentStepIndex, captureVerifiedSnapshot, consentGiven])

  const handleErase = async () => {
    setShowEraseModal(false)
    setIsErasing(true)
    try {
      await faceService.eraseFaceProfile(currentUser.id)
      setProfileData(null)
      setRegistered(false)
      setConsentGiven(false)
      setConsentChecked(false)
      handleReset()
      showToast('Đã xóa toàn bộ dữ liệu khuôn mặt và rút lại sự đồng ý.', 'success')
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Không thể xóa dữ liệu khuôn mặt.', 'error')
    } finally {
      setIsErasing(false)
    }
  }

  const handleReset = () => {
    updateSlots(EMPTY_SLOTS)
    setRejections({})
    setRegistered(false)
    setFaceInPosition(false)
    baselineRef.current = null
    setPoseHint(null)
  }

  const currentStep = REGISTRATION_STEPS[currentStepIndex] || REGISTRATION_STEPS[0]

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <span className="text-[11px] font-bold uppercase tracking-wider text-teal-700 bg-teal-50 px-2.5 py-1 rounded-md border border-teal-100 flex items-center gap-1.5 w-fit">
            <Fingerprint size={13} className="text-teal-600" /> SINH TRẮC HỌC KHUÔN MẶT
          </span>
          <h2 className="text-xl font-bold text-slate-800 mt-2">
            {isStudent ? 'Đăng ký khuôn mặt cá nhân' : 'Quản lý dữ liệu sinh trắc học'}
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            {isStudent
              ? 'Quy trình hoàn toàn tự động (Hands-free) - Bạn chỉ cần nhìn theo các mũi tên chỉ dẫn trên camera.'
              : 'Theo dõi và giám sát trạng thái đăng ký sinh trắc học của sinh viên trong cơ sở dữ liệu.'}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {!isStudent && (
            <button className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 transition">
              <Users size={14} /> Danh sách sinh viên
            </button>
          )}
        </div>
      </div>

      {/* Main Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left Col: Camera Viewport with On-Screen Visual Direction Arrows (7 cols) */}
        <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200/80 shadow-xs p-5 flex flex-col items-center">
          <div className="w-full relative">
            <WebcamCapture
              ref={webcamRef}
              isScanning={isSubmitting}
              showOverlays={true}
              hideDefaultOval={true}
              showControls={false}
              showFaceBoxes={!registered && consentGiven}
              label={registered ? 'Hồ sơ khuôn mặt đã đăng ký' : 'Camera sinh trắc học'}
              sublabel={registered ? 'Dữ liệu đã sẵn sàng điểm danh' : 'Đưa mặt vào giữa khung hình'}
            >
              {/* Flash white overlay on capture */}
              {flashScreen && (
                <div className="absolute inset-0 bg-white z-50 transition-opacity duration-150 opacity-90 pointer-events-none" />
              )}

              {/* Submitting state overlay */}
              {isSubmitting && (
                <div className="absolute inset-0 z-40 bg-slate-900/85 backdrop-blur-sm flex flex-col items-center justify-center text-white gap-3 p-6 text-center">
                  <div className="w-14 h-14 rounded-full bg-teal-500/20 border-2 border-teal-400 flex items-center justify-center animate-spin">
                    <Loader2 size={28} className="text-teal-300" />
                  </div>
                  <div>
                    <h4 className="text-base font-bold text-white">Đang mã hóa sinh trắc học AI...</h4>
                    <p className="text-xs text-slate-300 mt-1 max-w-xs">
                      Trích xuất véc-tơ đặc trưng ArcFace 512-D và xác thực liveness từ 5 mẫu ảnh.
                    </p>
                  </div>
                </div>
              )}

              {/* Biometric consent: nothing is captured before the student agrees */}
              {!registered && !consentGiven && !isSubmitting && isStudent && (
                <div className="absolute inset-0 z-40 bg-slate-900/85 backdrop-blur-sm flex items-center justify-center p-4 pointer-events-auto">
                  <div className="max-w-md w-full bg-white rounded-xl p-5 text-left text-slate-700 shadow-xl">
                    <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                      <ShieldCheck size={16} className="text-teal-600" /> Đồng ý xử lý dữ liệu sinh trắc học
                    </h4>
                    <ul className="mt-3 space-y-1.5 text-[11px] leading-relaxed list-disc pl-4">
                      <li>Hệ thống chụp 5 ảnh khuôn mặt để tạo đặc trưng (vector) phục vụ <b>chỉ</b> cho điểm danh.</li>
                      <li>Ảnh mẫu không được lưu; vector đặc trưng được mã hóa AES-256 trong cơ sở dữ liệu.</li>
                      <li>Ảnh minh chứng lúc điểm danh chỉ giảng viên lớp xem được và tự động xóa sau thời hạn lưu trữ.</li>
                      <li>Bạn có thể rút lại sự đồng ý và xóa toàn bộ dữ liệu khuôn mặt bất kỳ lúc nào tại trang này.</li>
                    </ul>
                    <label className="mt-3 flex items-start gap-2 text-xs font-medium cursor-pointer">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={consentChecked}
                        onChange={(event) => setConsentChecked(event.target.checked)}
                      />
                      Tôi đã đọc và đồng ý cho phép xử lý dữ liệu khuôn mặt của mình theo các điều trên.
                    </label>
                    <button
                      type="button"
                      disabled={!consentChecked}
                      onClick={() => setConsentGiven(true)}
                      className="mt-4 w-full py-2 text-xs font-semibold rounded-lg bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white transition"
                    >
                      Đồng ý và bắt đầu đăng ký
                    </button>
                  </div>
                </div>
              )}

              {/* Registered state overlay */}
              {registered && (
                <div className="absolute inset-0 z-40 bg-slate-900/70 backdrop-blur-xs flex flex-col items-center justify-center text-white gap-2 text-center p-6">
                  <div className="w-14 h-14 rounded-full bg-emerald-500/20 border-2 border-emerald-400 flex items-center justify-center text-emerald-400 mb-1">
                    <CheckCircle2 size={32} />
                  </div>
                  <h4 className="text-lg font-bold text-emerald-300">Khuôn mặt đã được xác thực!</h4>
                  <p className="text-xs text-slate-200 max-w-sm">
                    Hồ sơ sinh trắc học của bạn đã sẵn sàng cho tất cả các buổi học phần điểm danh.
                  </p>
                </div>
              )}

              {/* LIVE GUIDANCE OVERLAY WITH ON-SCREEN DIRECTION ARROWS */}
              {!registered && !isSubmitting && (
                <div className="absolute inset-0 z-30 pointer-events-none flex flex-col justify-between p-4">
                  {/* Top: Current Action Banner */}
                  <div className="w-full flex justify-center">
                    <div className="bg-slate-900/85 border border-teal-500/50 backdrop-blur-md rounded-full px-4 py-1.5 text-center shadow-lg animate-pulse">
                      <span className="text-[11px] font-bold tracking-wider text-teal-300 uppercase">
                        {currentStep.title}
                      </span>
                    </div>
                  </div>

                  {/* Center: Smart Oval Scanner + Animated Direction Arrows */}
                  <div className="relative flex-1 flex items-center justify-center">
                    {/* Oval Guide with dynamic state */}
                    <div
                      className={cn(
                        'relative transition-all duration-300 flex items-center justify-center',
                        faceInPosition
                          ? 'border-2 border-emerald-400 shadow-[0_0_30px_rgba(16,185,129,0.7)]'
                          : 'border-2 border-dashed border-teal-300/60 shadow-[0_0_15px_rgba(20,143,131,0.3)]'
                      )}
                      style={{
                        width: '56%',
                        aspectRatio: '3/4',
                        borderRadius: '50%',
                        boxShadow: faceInPosition
                          ? '0 0 0 9999px rgba(0,0,0,0.4), 0 0 35px rgba(16,185,129,0.7)'
                          : '0 0 0 9999px rgba(0,0,0,0.5)',
                      }}
                    >
                      {/* Guidance: where to move, or "hold still" while the pose is confirmed */}
                      {(!faceInPosition || poseHint) && (
                        <div className="flex flex-col items-center justify-center text-center px-4">
                          <ScanFace size={32} className="text-teal-300/80 animate-pulse mb-1" />
                          <span
                            data-testid="pose-hint"
                            className={cn('text-[11px] font-semibold drop-shadow', poseHint?.includes('—') ? 'text-amber-300' : faceInPosition ? 'text-emerald-300' : 'text-slate-200')}
                          >
                            {poseHint ?? 'Đưa khuôn mặt vào khung'}
                          </span>
                        </div>
                      )}

                      {/* CENTER STEP RETICLE */}
                      {currentStep.direction === 'CENTER' && faceInPosition && !poseHint && (
                        <div className="flex flex-col items-center justify-center">
                          <Target size={36} className="text-emerald-400 animate-spin" />
                          <span className="text-[10px] font-bold text-emerald-300 mt-1 uppercase">
                            Đã căn giữa
                          </span>
                        </div>
                      )}
                    </div>

                    {/* DIRECT ON-SCREEN ARROW: LEFT */}
                    {currentStep.direction === 'LEFT' && (
                      <div className="absolute left-2 sm:left-6 top-1/2 -translate-y-1/2 flex items-center gap-1 animate-pulse">
                        <div className="w-14 h-14 rounded-full bg-teal-500/90 border-2 border-white shadow-[0_0_20px_rgba(20,143,131,0.8)] flex items-center justify-center text-white transform -translate-x-1 transition-transform">
                          <ArrowLeft size={36} strokeWidth={3} className="animate-bounce" />
                        </div>
                        <span className="text-xs font-black text-teal-300 bg-slate-900/80 px-2 py-1 rounded backdrop-blur-sm hidden sm:inline">
                          NGHIÊNG TRÁI
                        </span>
                      </div>
                    )}

                    {/* DIRECT ON-SCREEN ARROW: RIGHT */}
                    {currentStep.direction === 'RIGHT' && (
                      <div className="absolute right-2 sm:right-6 top-1/2 -translate-y-1/2 flex items-center gap-1 animate-pulse">
                        <span className="text-xs font-black text-teal-300 bg-slate-900/80 px-2 py-1 rounded backdrop-blur-sm hidden sm:inline">
                          NGHIÊNG PHẢI
                        </span>
                        <div className="w-14 h-14 rounded-full bg-teal-500/90 border-2 border-white shadow-[0_0_20px_rgba(20,143,131,0.8)] flex items-center justify-center text-white transform translate-x-1 transition-transform">
                          <ArrowRight size={36} strokeWidth={3} className="animate-bounce" />
                        </div>
                      </div>
                    )}

                    {/* DIRECT ON-SCREEN ARROW: UP */}
                    {currentStep.direction === 'UP' && (
                      <div className="absolute top-3 left-1/2 -translate-x-1/2 flex flex-col items-center gap-1 animate-pulse">
                        <div className="w-14 h-14 rounded-full bg-teal-500/90 border-2 border-white shadow-[0_0_20px_rgba(20,143,131,0.8)] flex items-center justify-center text-white transform -translate-y-1 transition-transform">
                          <ArrowUp size={36} strokeWidth={3} className="animate-bounce" />
                        </div>
                        <span className="text-[11px] font-black text-teal-300 bg-slate-900/80 px-2 py-0.5 rounded backdrop-blur-sm">
                          NGƯỚC CẰM LÊN
                        </span>
                      </div>
                    )}

                    {/* DIRECT ON-SCREEN SMILE INDICATOR */}
                    {currentStep.direction === 'SMILE' && (
                      <div className="absolute bottom-6 left-1/2 -translate-x-1/2 flex flex-col items-center gap-1 animate-pulse">
                        <div className="w-12 h-12 rounded-full bg-emerald-500/90 border-2 border-white shadow-[0_0_20px_rgba(16,185,129,0.8)] flex items-center justify-center text-white">
                          <Smile size={30} strokeWidth={2.5} />
                        </div>
                        <span className="text-[11px] font-black text-emerald-300 bg-slate-900/80 px-2 py-0.5 rounded backdrop-blur-sm">
                          MỈM CƯỜI NHẸ
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Bottom: Interactive Subtitle & Step Indicator Bar */}
                  <div className="w-full flex flex-col items-center gap-2">
                    <div className="bg-slate-900/90 border border-slate-700/80 backdrop-blur-md rounded-xl px-4 py-2 text-center max-w-sm">
                      <p className="text-xs font-medium text-slate-100 leading-snug">
                        {currentStep.instruction}
                      </p>
                    </div>

                    {/* Direct Step Dots */}
                    <div className="flex items-center gap-1.5 bg-slate-900/80 px-3 py-1.5 rounded-full border border-slate-700/60 backdrop-blur-md">
                      {REGISTRATION_STEPS.map((_, idx) => (
                        <div
                          key={idx}
                          className={cn(
                            'w-2 h-2 rounded-full transition-all duration-300',
                            slots[idx]
                              ? 'bg-emerald-400 w-3'
                              : idx === currentStepIndex
                              ? 'bg-teal-400 ring-2 ring-teal-400/50 scale-125'
                              : 'bg-slate-600'
                          )}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </WebcamCapture>
          </div>

          {/* Bottom Controls / Progress */}
          {isStudent && (
            <div className="mt-5 w-full max-w-md space-y-4">
              <div className="flex justify-between items-center text-xs">
                <span className="text-slate-500 font-medium">Tiến độ thu thập sinh trắc học</span>
                <span className="font-bold text-teal-700">{capturedCount} / 5 mẫu</span>
              </div>

              {/* Progress Bar */}
              <div className="w-full bg-slate-100 h-2.5 rounded-full overflow-hidden">
                <div
                  className="bg-teal-600 h-full rounded-full transition-all duration-500"
                  style={{ width: `${(capturedCount / 5) * 100}%` }}
                />
              </div>

              {/* Sample Slots */}
              <div className="grid grid-cols-5 gap-2 pt-1">
                {[0, 1, 2, 3, 4].map((idx) => {
                  const hasSample = Boolean(slots[idx])
                  const isCurrent = idx === currentStepIndex && !registered
                  const rejectedReason = rejections[idx]
                  const stepObj = REGISTRATION_STEPS[idx]
                  return (
                    <div
                      key={idx}
                      title={rejectedReason ? `Mẫu ${idx + 1} bị từ chối: ${rejectedReason}` : undefined}
                      data-testid={`face-slot-${idx}`}
                      className={cn(
                        'aspect-square rounded-xl border flex flex-col items-center justify-center text-center p-1 transition-all',
                        hasSample
                          ? 'bg-teal-50 border-teal-300 text-teal-700 shadow-xs'
                          : rejectedReason
                          ? 'bg-rose-50 border-rose-400 text-rose-700 ring-2 ring-rose-400/20'
                          : isCurrent
                          ? 'bg-white border-teal-500 ring-2 ring-teal-500/20 text-teal-600 font-bold'
                          : 'bg-slate-50 border-slate-200 text-slate-400 text-[11px]'
                      )}
                    >
                      {hasSample ? (
                        <Check size={20} className="text-teal-600" />
                      ) : (
                        <div className="flex flex-col items-center gap-0.5">
                          <span className="text-[10px] font-bold">Mẫu {idx + 1}</span>
                          <span className={cn('text-[9px] line-clamp-1', rejectedReason ? 'text-rose-600 font-bold' : 'text-slate-400')}>
                            {rejectedReason ? 'Chụp lại' : stepObj.direction}
                          </span>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              {/* Action Buttons */}
              <div className="pt-2">
                {registered ? (
                  <button
                    type="button"
                    onClick={handleReset}
                    className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 text-xs font-semibold rounded-lg border border-slate-300 hover:bg-slate-50 text-slate-700 transition"
                  >
                    <RotateCcw size={14} /> Chụp lại khuôn mặt mới
                  </button>
                ) : null}
                {registered && isStudent ? (
                  <button
                    type="button"
                    disabled={isErasing}
                    onClick={() => setShowEraseModal(true)}
                    className="mt-2 w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 text-xs font-semibold rounded-lg border border-rose-200 hover:bg-rose-50 text-rose-700 transition disabled:opacity-60"
                  >
                    {isErasing ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                    Xóa dữ liệu khuôn mặt &amp; rút lại đồng ý
                  </button>
                ) : null}
                {registered ? null : (
                  <p className="py-2 text-center text-xs font-medium text-slate-500">
                    AI sẽ tự lưu từng mẫu ngay khi bạn làm đúng hướng dẫn trên camera.
                  </p>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right Col: Verified Biometric Details & System Info (5 cols) */}
        <div className="lg:col-span-5 bg-white rounded-xl border border-slate-200/80 shadow-xs p-5 flex flex-col justify-between space-y-4">
          <div>
            <div className="flex items-center gap-3 pb-3 border-b border-slate-100">
              <div className="w-10 h-10 rounded-lg bg-teal-50 border border-teal-100 flex items-center justify-center text-teal-700 shrink-0">
                <ShieldCheck size={22} />
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-800">
                  {registered ? 'Hồ sơ sinh trắc học đã lưu' : 'Hướng dẫn xác thực rảnh tay'}
                </h3>
                <p className="text-xs text-slate-500">
                  {registered ? 'Dữ liệu được mã hóa và xác thực từ CSDL' : 'Chỉ cần quan sát mũi tên trên màn hình camera'}
                </p>
              </div>
            </div>

            {/* If registered: Show Real Profile Details Card from DB */}
            {registered && profileData ? (
              <div className="mt-4 space-y-3">
                <div className="p-3.5 rounded-xl bg-teal-50/70 border border-teal-100 space-y-2.5 text-xs text-slate-700">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 flex items-center gap-1.5">
                      <Fingerprint size={14} className="text-teal-600" /> Mã hồ sơ sinh trắc:
                    </span>
                    <span className="font-bold text-teal-800">PROFILE-#{profileData.id}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 flex items-center gap-1.5">
                      <Layers size={14} className="text-teal-600" /> Trạng thái:
                    </span>
                    <span className="font-bold text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
                      {profileData.status} (Sẵn sàng)
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 flex items-center gap-1.5">
                      <Cpu size={14} className="text-teal-600" /> Mô hình nhận diện:
                    </span>
                    <span className="font-bold text-slate-800">{profileData.model_name}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 flex items-center gap-1.5">
                      <Layers size={14} className="text-teal-600" /> Chiều vector đặc trưng:
                    </span>
                    <span className="font-bold text-slate-800">{profileData.embedding_dimension}-D ArcFace</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 flex items-center gap-1.5">
                      <Calendar size={14} className="text-teal-600" /> Số mẫu lưu trữ:
                    </span>
                    <span className="font-bold text-teal-800">{profileData.sample_count} mẫu đa góc</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 flex items-center gap-1.5">
                      <Calendar size={14} className="text-teal-600" /> Kích hoạt lúc:
                    </span>
                    <span className="font-medium text-slate-600">
                      {profileData.activated_at ? parseServerDate(profileData.activated_at).toLocaleString('vi-VN') : 'Đã kích hoạt'}
                    </span>
                  </div>
                </div>

                <div className="p-3 rounded-lg border border-slate-100 bg-slate-50/70 text-xs text-slate-600 leading-relaxed">
                  <p className="font-semibold text-slate-800 mb-1 flex items-center gap-1.5">
                    <Sparkles size={14} className="text-teal-600" /> Tự động điểm danh thông minh:
                  </p>
                  Phiên điểm danh tự mở 15 phút trước giờ học (đến muộn quá 5 phút tính là đi trễ). Bạn chỉ cần xuất hiện trước camera của phòng học để được nhận diện tức thì trong &lt; 0.5 giây.
                </div>
              </div>
            ) : (
              /* If not registered: Hands-Free Steps Guide */
              <div className="mt-4 space-y-2.5">
                {[
                  {
                    step: '1',
                    title: 'Nhìn thẳng vào tâm camera',
                    desc: 'Khuôn mặt nằm trong khung bầu dục, hệ thống tự động khóa vị trí.',
                  },
                  {
                    step: '2',
                    title: 'Nghiêng nhẹ theo mũi tên chỉ dẫn',
                    desc: 'Mũi tên neon trên camera sẽ báo xoay trái, xoay phải, ngước cằm.',
                  },
                  {
                    step: '3',
                    title: 'Không cần bấm bất kỳ nút nào',
                    desc: 'AI xác nhận vị trí và tự lưu mẫu ngay khi góc mặt chính xác.',
                  },
                  {
                    step: '4',
                    title: 'Mã hóa tự động lên hệ thống AI',
                    desc: 'Sau đủ 5 mẫu ảnh, hệ thống tự động lưu hồ sơ khuôn mặt của bạn.',
                  },
                ].map((item) => (
                  <div key={item.step} className="p-2.5 rounded-lg border border-slate-100 bg-slate-50/60 flex items-start gap-3">
                    <span className="w-5 h-5 rounded-full bg-teal-100 text-teal-800 font-bold text-[10px] flex items-center justify-center shrink-0 mt-0.5">
                      {item.step}
                    </span>
                    <div>
                      <span className="text-xs font-bold text-slate-700 block leading-tight">{item.title}</span>
                      <span className="text-[11px] text-slate-500 leading-snug mt-0.5 block">{item.desc}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Status Box */}
          <div
            className={cn(
              'p-4 rounded-xl border flex items-start gap-3 transition-all',
              registered
                ? 'bg-teal-50/70 border-teal-200 text-teal-900'
                : 'bg-amber-50/70 border-amber-200 text-amber-900'
            )}
          >
            {loadingProfile ? (
              <Loader2 size={20} className="text-teal-600 animate-spin shrink-0 mt-0.5" />
            ) : registered ? (
              <CheckCircle2 size={20} className="text-teal-600 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle size={20} className="text-amber-600 shrink-0 mt-0.5" />
            )}
            <div className="flex-1 min-w-0">
              <div className="text-xs font-bold">
                {loadingProfile
                  ? 'Đang kiểm tra hồ sơ từ cơ sở dữ liệu...'
                  : registered
                  ? 'Hồ sơ đã kích hoạt thành công (Active)'
                  : 'Chưa hoàn tất đăng ký sinh trắc học'}
              </div>
              <p className="text-[11px] mt-0.5 opacity-80 leading-relaxed">
                {loadingProfile
                  ? 'Vui lòng đợi giây lát...'
                  : registered
                  ? 'Khuôn mặt của bạn đã được lưu an toàn. Từ giờ bạn có thể điểm danh bằng khuôn mặt.'
                  : 'Hãy làm theo hướng dẫn các mũi tên trực tiếp trên màn hình camera để hoàn tất 5 góc mặt.'}
              </p>
            </div>
            {registered && <Sparkles size={16} className="text-teal-600 shrink-0" />}
          </div>
        </div>
      </div>

      <ConfirmModal
        isOpen={showEraseModal}
        title="Xóa dữ liệu khuôn mặt?"
        message="Toàn bộ vector khuôn mặt của bạn sẽ bị xóa vĩnh viễn và bạn sẽ không thể điểm danh bằng khuôn mặt cho đến khi đăng ký lại."
        confirmText="Xóa vĩnh viễn"
        cancelText="Hủy"
        variant="danger"
        onConfirm={() => void handleErase()}
        onCancel={() => setShowEraseModal(false)}
      />
    </div>
  )
}
