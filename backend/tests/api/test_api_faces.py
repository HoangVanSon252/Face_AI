"""Face enrollment, recognition in a session and erasure, through the HTTP API.

The AI service is faked (conftest.fake_analyze_face): a frame names a person, and
the same person always yields the same embedding, so the real matching, liveness
tiers and review rules run unchanged."""
from conftest import NO_FACE_IMAGE, error_code, face_image

from app.api.v1.endpoints import faces
from app.models.attendance import AttendanceRecord, ReviewStatusEnum, SessionStatusEnum
from app.models.face import FaceEmbedding


def _enroll(world, student, person=None, *, by=None, liveness=0.95, quality=0.9, images=None, consent=True):
    images = images or [face_image(person or student.username, liveness, quality) for _ in range(3)]
    return world.client.post(
        f"/api/v1/students/{student.id}/face-profiles", headers=world.auth(by or student),
        json={"consent": consent, "samples": [{"image_base64": img, "is_primary": i == 0} for i, img in enumerate(images)]},
    )


def _recognize(world, session, person_image, user=None):
    return world.client.post(f"/api/v1/sessions/{session.id}/recognitions",
                             json={"image_base64": person_image}, headers=world.auth(user or world.lecturer))


# ─── Enrollment ─────────────────────────────────────────────────────────────
def test_student_registers_their_face(world):
    res = _enroll(world, world.student)
    assert res.status_code == 201
    body = res.json()
    assert body["status"] == "ACTIVE" and body["sample_count"] == 3 and body["embedding_dimension"] == 512
    assert world.client.get("/api/v1/students/me/face-profile", headers=world.auth(world.student)).status_code == 200
    assert world.client.get("/api/v1/auth/me", headers=world.auth(world.student)).json()["has_face_registered"] is True


def test_embeddings_are_not_stored_in_plain_text(world):
    _enroll(world, world.student)
    stored = world.query(FaceEmbedding)
    assert stored and all(isinstance(e.embedding_data, str) and e.embedding_data.startswith("v1:") for e in stored)


def test_photos_of_a_photo_are_rejected_per_sample(world):
    res = _enroll(world, world.student, liveness=0.3)
    assert res.status_code == 422 and error_code(res) == "FACE_SAMPLES_REJECTED"
    rejected = res.json()["error"]
    assert [r["index"] for r in rejected] == [0, 1, 2]
    assert all("giả mạo" in r["reason"] for r in rejected)
    assert world.client.get("/api/v1/students/me/face-profile", headers=world.auth(world.student)).status_code == 404


def test_blurry_samples_are_rejected(world):
    res = _enroll(world, world.student, quality=0.3)
    assert res.status_code == 422 and "mờ" in res.json()["error"][0]["reason"]


def test_a_profile_cannot_mix_two_people(world):
    images = [face_image("sv.son"), face_image("sv.son"), face_image("nguoi.khac"), face_image("sv.son")]
    res = _enroll(world, world.student, images=images)
    # The odd one out is dropped; three good samples remain, so enrollment succeeds.
    assert res.status_code == 201 and res.json()["sample_count"] == 3
    images = [face_image("sv.son"), face_image("nguoi.khac"), face_image("nguoi.thu3")]
    assert _enroll(world, world.student2, images=images).status_code == 422


def test_a_frame_without_a_face_is_reported_not_fatal(world):
    images = [face_image("sv.son"), NO_FACE_IMAGE, face_image("sv.son"), face_image("sv.son")]
    res = _enroll(world, world.student, images=images)
    assert res.status_code == 201 and res.json()["sample_count"] == 3


def test_consent_is_required(world):
    res = _enroll(world, world.student, consent=False)
    assert res.status_code == 422


def test_a_student_cannot_register_someone_elses_face(world):
    assert _enroll(world, world.student2, "sv.son", by=world.student).status_code == 403


def test_re_registering_replaces_the_old_samples(world):
    _enroll(world, world.student)
    _enroll(world, world.student)
    assert len(world.query(FaceEmbedding)) == 3


def test_student_erases_their_face_data(world):
    _enroll(world, world.student)
    url = f"/api/v1/students/{world.student.id}/face-profile"
    assert world.client.delete(url, headers=world.auth(world.lecturer)).status_code == 403
    assert world.client.delete(url, headers=world.auth(world.student)).status_code == 204
    assert world.query(FaceEmbedding) == []
    assert world.client.get(url, headers=world.auth(world.student)).status_code == 404


def test_detect_frame_reports_faces_for_hands_free_capture(world, monkeypatch):
    monkeypatch.setattr(faces, "detect_faces_fast", lambda _img: {"face_count": 1, "faces": [{"confidence": 0.98765}]})
    res = world.client.post("/api/v1/face/detect-frame", json={"image_base64": face_image("x")}, headers=world.auth(world.student))
    assert res.status_code == 200 and res.json()["detected"] is True and res.json()["confidence"] == 0.9877


# ─── Recognition ────────────────────────────────────────────────────────────
def test_recognised_student_is_checked_in_and_auto_approved(world):
    _enroll(world, world.student)
    _enroll(world, world.student2)
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    res = _recognize(world, session, face_image("sv.son"))
    assert res.status_code == 201
    body = res.json()
    assert body["matched"] is True and body["student_id"] == world.student.id
    assert body["review_required"] is False and body["confidence_score"] > 0.99
    record = world.get(AttendanceRecord, body["attendance_record_id"])
    assert record.review_status == ReviewStatusEnum.AUTO_APPROVED and record.status.value == "PRESENT"


def test_the_same_student_is_not_checked_in_twice(world):
    _enroll(world, world.student)
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    assert _recognize(world, session, face_image("sv.son")).status_code == 201
    res = _recognize(world, session, face_image("sv.son"))
    assert res.status_code == 409 and error_code(res) == "ALREADY_CHECKED_IN"


def test_an_unknown_face_is_not_matched(world):
    _enroll(world, world.student)
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    body = _recognize(world, session, face_image("nguoi.la")).json()
    assert body["matched"] is False and body["reason"].startswith("Không khớp")
    assert world.query(AttendanceRecord) == []


def test_a_student_of_another_class_is_never_matched(world):
    _enroll(world, world.outsider)
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    assert _recognize(world, session, face_image("sv.ngoai")).json()["matched"] is False


def test_uncertain_liveness_goes_to_the_review_queue(world):
    _enroll(world, world.student)
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    body = _recognize(world, session, face_image("sv.son", liveness=0.65)).json()
    assert body["matched"] is True and body["review_required"] is True
    queue = world.client.get(f"/api/v1/sessions/{session.id}/review-queue", headers=world.auth(world.lecturer)).json()
    assert [r["student_id"] for r in queue] == [world.student.id]


def test_a_spoof_is_refused(world):
    _enroll(world, world.student)
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    body = _recognize(world, session, face_image("sv.son", liveness=0.2)).json()
    assert body["matched"] is False and "giả mạo" in body["reason"]


def test_no_face_gives_a_hint_not_an_error(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    res = _recognize(world, session, NO_FACE_IMAGE)
    assert res.status_code == 201 and res.json() == {
        "matched": False, "student_id": None, "attendance_record_id": None, "confidence_score": None,
        "quality_score": 0.0, "review_required": False, "reason": "Không thấy khuôn mặt trong ảnh"}


def test_recognition_needs_an_open_session(world):
    _enroll(world, world.student)
    session = world.session(world.section_)
    res = _recognize(world, session, face_image("sv.son"))
    assert res.status_code == 409 and res.json()["message"] == "Buổi học này chưa mở điểm danh hoặc đã đóng."


def test_check_in_after_the_late_mark_is_late(world):
    _enroll(world, world.student)
    session = world.session(world.section_, status=SessionStatusEnum.OPEN, start_offset_min=-40, late_after_min=15)
    record_id = _recognize(world, session, face_image("sv.son")).json()["attendance_record_id"]
    assert world.get(AttendanceRecord, record_id).status.value == "LATE"


def test_only_staff_of_the_section_run_recognition(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    assert _recognize(world, session, face_image("sv.son"), user=world.student).status_code == 403
    assert _recognize(world, session, face_image("sv.son"), user=world.other_lecturer).status_code == 403
