"""Decision rules for face enrollment and recognition (pure functions, unit tested).

Measured on buffalo_l with webcam-like degradations (dark, blur, JPEG, low-res,
tilt): different people score at most ~0.21 cosine, the same person rarely drops
below ~0.5 even with pose changes. Liveness (MiniFASNet) is noisier: real faces
score 0.4-0.99 depending on light and blur, so a single strict cut-off rejected
about half of genuine webcam frames. Liveness is therefore tiered:

* score >= LIVENESS strict threshold  -> live, may be auto-approved
* review floor <= score < threshold   -> "uncertain": accepted, but the check-in
                                          always goes to the teacher review queue
* score < review floor                -> rejected as a spoof
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

# Vietnamese, user-facing translations of the AI service's 4xx details.
_AI_REASONS = (
    ("no face", "Không thấy khuôn mặt trong ảnh"),
    ("exactly one face", "Có nhiều hơn một khuôn mặt trong khung hình"),
    ("multiple", "Có nhiều hơn một khuôn mặt trong khung hình"),
    ("decode", "Ảnh bị lỗi, không đọc được"),
    ("base64", "Ảnh bị lỗi, không đọc được"),
)


def ai_reason(detail: object) -> str:
    text = str(detail or "").lower()
    for needle, message in _AI_REASONS:
        if needle in text:
            return message
    return "Không phân tích được khuôn mặt trong ảnh"


@dataclass
class SampleVerdict:
    index: int
    accepted: bool
    reason: str | None = None
    quality: float | None = None
    liveness: float | None = None


@dataclass
class EnrollmentDecision:
    accepted: list[int]
    verdicts: list[SampleVerdict]
    ok: bool
    message: str | None = None
    rejected: list[dict] = field(default_factory=list)


def judge_sample(index: int, result: dict | None, ai_error: object | None, *, min_quality: float, liveness_floor: float) -> SampleVerdict:
    """Classify one enrollment sample. `result` is the AI analyze output, or None with `ai_error`."""
    if result is None:
        return SampleVerdict(index, False, ai_reason(ai_error))
    quality = float(result.get("quality_score", 0.0))
    liveness = float((result.get("liveness") or {}).get("score", 0.0))
    if liveness < liveness_floor:
        return SampleVerdict(index, False, "Ảnh có dấu hiệu giả mạo (ảnh chụp/màn hình). Hãy dùng khuôn mặt thật, đủ sáng", quality, liveness)
    if quality < min_quality:
        return SampleVerdict(index, False, "Ảnh mờ hoặc khuôn mặt quá nhỏ. Hãy lại gần camera và giữ yên", quality, liveness)
    return SampleVerdict(index, True, None, quality, liveness)


def _consistent(embeddings: list[np.ndarray], min_similarity: float) -> list[bool]:
    """Keep samples that look like the same person as the others (median similarity)."""
    if len(embeddings) < 2:
        return [True] * len(embeddings)
    matrix = np.asarray(embeddings, dtype=np.float32)
    matrix /= np.maximum(np.linalg.norm(matrix, axis=1, keepdims=True), 1e-9)
    sims = matrix @ matrix.T
    keep = []
    for i in range(len(embeddings)):
        others = np.delete(sims[i], i)
        keep.append(float(np.median(others)) >= min_similarity)
    return keep


def decide_enrollment(
    results: list[tuple[dict | None, object | None]],
    *,
    min_samples: int,
    min_quality: float,
    liveness_floor: float,
    liveness_threshold: float,
    same_person_similarity: float,
) -> EnrollmentDecision:
    verdicts = [
        judge_sample(i, result, error, min_quality=min_quality, liveness_floor=liveness_floor)
        for i, (result, error) in enumerate(results)
    ]
    accepted = [v.index for v in verdicts if v.accepted]
    # Every sample must show the same person, so one profile cannot mix two faces.
    if len(accepted) >= 2:
        keep = _consistent([np.asarray(results[i][0]["embedding"], dtype=np.float32) for i in accepted], same_person_similarity)
        for i, kept in zip(list(accepted), keep):
            if not kept:
                verdicts[i].accepted = False
                verdicts[i].reason = "Khuôn mặt trong ảnh này khác với các ảnh còn lại"
        accepted = [v.index for v in verdicts if v.accepted]

    rejected = [{"index": v.index, "reason": v.reason} for v in verdicts if not v.accepted]
    if len(accepted) < min_samples:
        return EnrollmentDecision(
            accepted, verdicts, False,
            f"Chỉ {len(accepted)}/{len(results)} ảnh đạt yêu cầu, cần tối thiểu {min_samples}. Hãy chụp lại các ảnh bị từ chối.",
            rejected,
        )
    if not any((verdicts[i].liveness or 0.0) >= liveness_threshold for i in accepted):
        # Uncertain liveness on every frame: likely a printed photo or a screen.
        return EnrollmentDecision(
            [], verdicts, False,
            "Không xác minh được khuôn mặt thật. Hãy ngồi nơi đủ sáng, nhìn thẳng camera và chụp lại.",
            [{"index": i, "reason": "Chưa xác minh được khuôn mặt thật"} for i in range(len(results))],
        )
    return EnrollmentDecision(accepted, verdicts, True, None, rejected)


@dataclass
class RecognitionDecision:
    matched: bool
    review_required: bool
    reason: str | None = None


def decide_recognition(
    *,
    liveness: float,
    best: float | None,
    runner_up: float | None,
    liveness_floor: float,
    liveness_threshold: float,
    match_threshold: float,
    auto_approve_threshold: float,
    margin: float,
) -> RecognitionDecision:
    if liveness < liveness_floor:
        return RecognitionDecision(False, True, "Ảnh có dấu hiệu giả mạo (ảnh chụp/màn hình), không điểm danh")
    if best is None or best < match_threshold:
        return RecognitionDecision(False, True, "Không khớp sinh viên nào trong lớp (hoặc chưa đăng ký khuôn mặt)")
    if runner_up is not None and best - runner_up < margin:
        # Two students look almost equally similar: let the teacher decide.
        return RecognitionDecision(True, True, "Hai sinh viên có độ giống gần nhau, cần giảng viên xác nhận")
    if liveness < liveness_threshold:
        return RecognitionDecision(True, True, "Chưa chắc chắn là khuôn mặt thật, cần giảng viên xác nhận")
    if best < auto_approve_threshold:
        return RecognitionDecision(True, True, "Độ giống chưa đủ cao để tự duyệt, cần giảng viên xác nhận")
    return RecognitionDecision(True, False, None)
