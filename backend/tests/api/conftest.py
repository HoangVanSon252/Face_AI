"""HTTP-level integration harness: the real FastAPI app, routers, schemas, CRUD and
services, with only the external systems replaced.

* MySQL  -> SQLite in memory (one fresh database per test)
* Redis  -> a small in-memory fake (token revocation, login lockout, logs, pub/sub)
* AI     -> a fake analyze_face: the "image" names a person, the same person always
            gives the same 512-d embedding, so matching behaves like the real model
* S3     -> off (evidence photos are optional)

Run:  pytest tests/api
"""
import fnmatch
import time
import zlib
from datetime import date, datetime, timedelta

import numpy as np
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import BigInteger, create_engine
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.models  # noqa: F401 - registers every table on Base.metadata
from app.api import dependencies
from app.api.v1.endpoints import faces
from app.core import security
from app.core.config import settings
from app.core.limiter import limiter
from app.database import Base
from app.main import app
from app.models.attendance import AttendanceSession, SessionStatusEnum
from app.models.course import ClassSection, Course, Enrollment, Semester, SemesterStatusEnum
from app.models.user import Lecturer, RoleEnum, Student, User, UserStatusEnum
from app.services import face_matcher, notifications, system_log, token_store
from app.services.realtime import realtime_service


# SQLite only auto-increments "INTEGER PRIMARY KEY", not BIGINT.
@compiles(BigInteger, "sqlite")
def _bigint_sqlite(_type, _compiler, **_kw):
    return "INTEGER"


PASSWORD = "Eduface@Test2026"
_PASSWORD_HASH = security.get_password_hash(PASSWORD)  # bcrypt once, not per user
EMBEDDING_DIM = 512


# ─── Redis ──────────────────────────────────────────────────────────────────
class FakeRedis:
    """The subset of redis-py the app uses, kept in a dict. TTLs are honoured."""

    def __init__(self):
        self.data: dict = {}
        self.expires: dict = {}
        self.published: list = []

    def _alive(self, key):
        exp = self.expires.get(key)
        if exp is not None and exp <= time.time():
            self.data.pop(key, None)
            self.expires.pop(key, None)
        return key in self.data

    def get(self, key):
        return self.data[key] if self._alive(key) else None

    def set(self, key, value, ex=None, nx=False, **_):
        if nx and self._alive(key):
            return None
        self.data[key] = str(value)
        if ex:
            self.expires[key] = time.time() + int(ex)
        else:
            self.expires.pop(key, None)
        return True

    def delete(self, *keys):
        removed = 0
        for key in keys:
            if self._alive(key):
                removed += 1
            self.data.pop(key, None)
            self.expires.pop(key, None)
        return removed

    def exists(self, *keys):
        return sum(1 for key in keys if self._alive(key))

    def incr(self, key, amount=1):
        value = int(self.get(key) or 0) + amount
        self.data[key] = str(value)
        return value

    def expire(self, key, seconds):
        if not self._alive(key):
            return False
        self.expires[key] = time.time() + int(seconds)
        return True

    def getdel(self, key):
        value = self.get(key)
        self.delete(key)
        return value

    def mget(self, keys):
        return [self.get(key) for key in keys]

    def lpush(self, key, *values):
        items = self.data.setdefault(key, [])
        for value in values:
            items.insert(0, value)
        return len(items)

    def ltrim(self, key, start, end):
        if key in self.data:
            self.data[key] = self.data[key][start:end + 1]
        return True

    def lrange(self, key, start, end):
        items = self.data.get(key, [])
        return items[start:] if end == -1 else items[start:end + 1]

    def keys(self, pattern="*"):
        return [key for key in list(self.data) if self._alive(key) and fnmatch.fnmatch(key, pattern)]

    def publish(self, channel, message):
        self.published.append((channel, message))
        return 0

    def ping(self):
        return True

    def pipeline(self, transaction=True):
        return _Pipeline(self)


class _Pipeline:
    def __init__(self, redis):
        self._redis = redis
        self._calls = []

    def __getattr__(self, name):
        def queue(*args, **kwargs):
            self._calls.append((name, args, kwargs))
            return self
        return queue

    def execute(self):
        calls, self._calls = self._calls, []
        return [getattr(self._redis, name)(*args, **kwargs) for name, args, kwargs in calls]


# ─── AI ─────────────────────────────────────────────────────────────────────
def face_image(person: str, liveness: float = 0.95, quality: float = 0.9) -> str:
    """A stand-in for a webcam frame showing `person` (passes the 100-char minimum)."""
    return f"FAKE|{person}|{liveness}|{quality}|".ljust(120, "A")


NO_FACE_IMAGE = "NOFACE|".ljust(120, "A")


def embedding_of(person: str) -> list[float]:
    rng = np.random.default_rng(zlib.crc32(person.encode()))
    vector = rng.normal(size=EMBEDDING_DIM)
    return (vector / np.linalg.norm(vector)).astype(float).tolist()


def fake_analyze_face(image_base64: str, select_largest: bool = False) -> dict:
    if image_base64.startswith("NOFACE"):
        raise HTTPException(status_code=422, detail="No face detected")
    _, person, liveness, quality, _ = image_base64.split("|", 4)
    return {
        "embedding": embedding_of(person),
        "dimension": EMBEDDING_DIM,
        "quality_score": float(quality),
        "liveness": {"score": float(liveness), "is_live": float(liveness) >= 0.8},
    }


# ─── App wiring ─────────────────────────────────────────────────────────────
@pytest.fixture
def redis_fake(monkeypatch):
    fake = FakeRedis()
    for module in (token_store, system_log, notifications):
        monkeypatch.setattr(module, "_redis", fake)
    monkeypatch.setattr(realtime_service, "_redis", None)
    return fake


@pytest.fixture
def db_factory():
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autocommit=False, autoflush=False, expire_on_commit=False)
    yield factory
    engine.dispose()


@pytest.fixture
def client(db_factory, redis_fake, monkeypatch):
    def get_test_db():
        db = db_factory()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[dependencies.get_db] = get_test_db
    monkeypatch.setattr(limiter, "enabled", False)
    monkeypatch.setattr(settings, "COOKIE_SECURE", False)
    monkeypatch.setattr(faces, "analyze_face", fake_analyze_face)
    monkeypatch.setattr(faces, "storage_configured", lambda: False)
    face_matcher.clear_cache()
    # No `with`: the lifespan (S3 bucket, Redis pub/sub) is not started.
    test_client = TestClient(app, base_url="http://localhost", raise_server_exceptions=False)
    yield test_client
    app.dependency_overrides.pop(dependencies.get_db, None)
    face_matcher.clear_cache()


# ─── Data ───────────────────────────────────────────────────────────────────
class World:
    """A semester running today, one course, one ca học in room A101 taught by
    `lecturer`, with `student` and `student2` enrolled. `outsider` is not enrolled."""

    def __init__(self, db_factory, client):
        self.db_factory = db_factory
        self.client = client
        self._n = 0

    # users
    def user(self, role: RoleEnum, username: str | None = None, *, code: str | None = None,
             full_name: str | None = None, status=UserStatusEnum.ACTIVE) -> User:
        self._n += 1
        username = username or f"{role.value.lower()}{self._n}"
        with self.db_factory() as db:
            user = User(
                username=username, email=f"{username}@test.edu.vn", password_hash=_PASSWORD_HASH,
                full_name=full_name or f"Người dùng {username}", role=role, status=status,
            )
            db.add(user)
            db.flush()
            if role == RoleEnum.STUDENT:
                db.add(Student(user_id=user.id, student_code=code or f"SV{user.id:04d}"))
            elif role == RoleEnum.LECTURER:
                db.add(Lecturer(user_id=user.id, lecturer_code=code or f"GV{user.id:04d}"))
            db.commit()
            db.refresh(user)
            return user

    def auth(self, user: User) -> dict:
        return {"Authorization": f"Bearer {security.create_access_token(user.id)}"}

    # academic
    def semester(self, code="2026-HK1") -> Semester:
        today = date.today()
        with self.db_factory() as db:
            item = Semester(code=code, name=f"Học kỳ {code}", start_date=today - timedelta(days=30),
                            end_date=today + timedelta(days=90), status=SemesterStatusEnum.ACTIVE)
            db.add(item)
            db.commit()
            return item

    def course(self, code="INT1448", name="Phát triển phần mềm") -> Course:
        with self.db_factory() as db:
            item = Course(course_code=code, course_name=name, credits=3, is_active=True)
            db.add(item)
            db.commit()
            return item

    def section(self, course: Course, semester: Semester, lecturer: User, code="INT1448-N1", room="A101") -> ClassSection:
        with self.db_factory() as db:
            item = ClassSection(section_code=code, course_id=course.id, semester_id=semester.id,
                                lecturer_id=lecturer.id, room=room)
            db.add(item)
            db.commit()
            return item

    def enroll(self, section: ClassSection, *students: User) -> None:
        with self.db_factory() as db:
            for student in students:
                db.add(Enrollment(section_id=section.id, student_id=student.id))
            db.commit()

    def session(self, section: ClassSection, *, status=SessionStatusEnum.SCHEDULED, start_offset_min=-5,
                length_min=120, late_after_min=15, session_no: int | None = None) -> AttendanceSession:
        now = datetime.utcnow()
        start = now + timedelta(minutes=start_offset_min)
        with self.db_factory() as db:
            number = session_no or (db.query(AttendanceSession).filter(AttendanceSession.section_id == section.id).count() + 1)
            item = AttendanceSession(
                section_id=section.id, session_no=number, title=f"Buổi {number}",
                scheduled_start_at=start, scheduled_end_at=start + timedelta(minutes=length_min),
                late_after_at=start + timedelta(minutes=late_after_min), status=status,
                opened_at=now if status == SessionStatusEnum.OPEN else None, created_by=section.lecturer_id,
            )
            db.add(item)
            db.commit()
            return item

    def get(self, model, pk):
        with self.db_factory() as db:
            return db.get(model, pk)

    def query(self, model, **filters):
        with self.db_factory() as db:
            return db.query(model).filter_by(**filters).all()


@pytest.fixture
def world(db_factory, client) -> World:
    w = World(db_factory, client)
    w.admin = w.user(RoleEnum.ADMIN, "admin")
    w.lecturer = w.user(RoleEnum.LECTURER, "gv.the", code="GV-01", full_name="Quản Trọng Thế")
    w.other_lecturer = w.user(RoleEnum.LECTURER, "gv.hieu", code="GV-02", full_name="Phạm Quang Hiếu")
    w.student = w.user(RoleEnum.STUDENT, "sv.son", code="RA25018", full_name="Hoàng Văn Sơn")
    w.student2 = w.user(RoleEnum.STUDENT, "sv.an", code="RA25001", full_name="Nguyễn Văn An")
    w.outsider = w.user(RoleEnum.STUDENT, "sv.ngoai", code="RA25099", full_name="Sinh Viên Ngoài")
    w.semester_ = w.semester()
    w.course_ = w.course()
    w.section_ = w.section(w.course_, w.semester_, w.lecturer)
    w.enroll(w.section_, w.student, w.student2)
    return w


def iso(dt: datetime) -> str:
    return dt.replace(microsecond=0).isoformat() + "Z"


def error_code(response) -> str | None:
    try:
        return response.json().get("code")
    except ValueError:
        return None
