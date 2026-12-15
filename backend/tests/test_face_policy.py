import numpy as np
import pytest

from app.services import face_matcher, face_policy

ENROLL = dict(min_samples=3, min_quality=0.65, liveness_floor=0.5, liveness_threshold=0.8, same_person_similarity=0.4)
RECOG = dict(liveness_floor=0.5, liveness_threshold=0.8, match_threshold=0.45, auto_approve_threshold=0.65, margin=0.06)


def _vec(seed: int, base: np.ndarray | None = None, noise: float = 0.0) -> list[float]:
    rng = np.random.default_rng(seed)
    v = rng.normal(size=64) if base is None else base + rng.normal(scale=noise, size=64)
    return list((v / np.linalg.norm(v)).astype(float))


PERSON = np.random.default_rng(1).normal(size=64)


def _ok(seed: int, liveness: float = 0.95, quality: float = 0.85, base=PERSON) -> tuple[dict, None]:
    return {"embedding": _vec(seed, base, 0.3), "quality_score": quality, "liveness": {"score": liveness}, "dimension": 64}, None


def test_one_bad_sample_does_not_abort_enrollment():
    results = [_ok(1), (None, "No face detected"), _ok(2), _ok(3, liveness=0.6), _ok(4)]
    decision = face_policy.decide_enrollment(results, **ENROLL)
    assert decision.ok
    assert decision.accepted == [0, 2, 3, 4]
    assert decision.rejected == [{"index": 1, "reason": "Không thấy khuôn mặt trong ảnh"}]


def test_rejected_samples_are_reported_by_index_with_vietnamese_reasons():
    results = [_ok(1), _ok(2, liveness=0.3), _ok(3, quality=0.4), (None, "Exactly one face must be present"), _ok(5)]
    decision = face_policy.decide_enrollment(results, **ENROLL)
    assert not decision.ok
    assert [r["index"] for r in decision.rejected] == [1, 2, 3]
    assert "giả mạo" in decision.rejected[0]["reason"]
    assert "mờ" in decision.rejected[1]["reason"]
    assert "nhiều hơn một" in decision.rejected[2]["reason"]
    assert "2/5" in decision.message


def test_uncertain_liveness_on_every_sample_is_refused():
    results = [_ok(i, liveness=0.7) for i in range(5)]
    decision = face_policy.decide_enrollment(results, **ENROLL)
    assert not decision.ok
    assert "khuôn mặt thật" in decision.message


def test_a_sample_of_another_person_is_dropped():
    other = np.random.default_rng(99).normal(size=64)
    results = [_ok(1), _ok(2), _ok(3), _ok(4, base=other)]
    decision = face_policy.decide_enrollment(results, **ENROLL)
    assert decision.ok
    assert decision.accepted == [0, 1, 2]
    assert decision.rejected[0]["index"] == 3
    assert "khác" in decision.rejected[0]["reason"]


@pytest.mark.parametrize(
    "liveness,best,runner_up,matched,review",
    [
        (0.3, 0.9, None, False, True),   # spoof
        (0.95, 0.30, None, False, True),  # stranger
        (0.95, 0.90, None, True, False),  # clear match -> auto approve
        (0.65, 0.90, None, True, True),   # uncertain liveness -> review
        (0.95, 0.55, None, True, True),   # weak match -> review
        (0.95, 0.70, 0.67, True, True),   # two students too close -> review
        (0.95, 0.70, 0.20, True, False),
    ],
)
def test_recognition_decision(liveness, best, runner_up, matched, review):
    decision = face_policy.decide_recognition(liveness=liveness, best=best, runner_up=runner_up, **RECOG)
    assert (decision.matched, decision.review_required) == (matched, review)
    if review:
        assert decision.reason


def test_rank_reports_runner_up_of_a_different_student_only():
    rows = face_matcher._normalise(np.asarray([[1, 0, 0], [0.99, 0.1, 0], [0.6, 0.8, 0]], dtype=np.float32))
    best, student, runner_up = face_matcher.rank(rows, np.asarray([7, 7, 8]), np.asarray([1.0, 0, 0], dtype=np.float32))
    assert student == 7
    assert best == pytest.approx(1.0)
    assert runner_up == pytest.approx(0.6)  # the second row of student 7 is not a rival


def test_rank_without_rival_has_no_runner_up():
    rows = face_matcher._normalise(np.asarray([[1, 0, 0]], dtype=np.float32))
    assert face_matcher.rank(rows, np.asarray([7]), np.asarray([1.0, 0, 0], dtype=np.float32))[2] is None
