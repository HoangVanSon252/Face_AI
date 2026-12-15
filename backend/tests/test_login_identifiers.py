"""The sign-in box takes a username, an email or a student/lecturer code, in any case."""
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.crud import crud_user
from app.database import Base
from app.models.user import Lecturer, RoleEnum, Student, User, UserStatusEnum


@pytest.fixture()
def db():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine, tables=[User.__table__, Student.__table__, Lecturer.__table__])
    session = sessionmaker(bind=engine)()
    def user(uid, username, email, role):
        session.add(User(id=uid, username=username, email=email, password_hash="x", full_name=username,
                         role=role, status=UserStatusEnum.ACTIVE))
    user(1, "sv2024001", "an.nguyen@ptit.edu.vn", RoleEnum.STUDENT)
    user(2, "gv01", "thay.b@ptit.edu.vn", RoleEnum.LECTURER)
    session.flush()
    session.add(Student(user_id=1, student_code="SV2024001"))
    session.add(Lecturer(user_id=2, lecturer_code="GV-CNTT-01"))
    session.commit()
    yield session
    session.close()


@pytest.mark.parametrize("login,expected", [
    ("sv2024001", 1), ("SV2024001", 1), ("  Sv2024001 ", 1),
    ("an.nguyen@ptit.edu.vn", 1), ("AN.NGUYEN@PTIT.EDU.VN", 1),
    ("gv01", 2), ("gv-cntt-01", 2), ("thay.b@ptit.edu.vn", 2),
])
def test_username_email_or_code_any_case(db, login, expected):
    assert crud_user.get_user_for_login(db, login).id == expected


@pytest.mark.parametrize("login", ["", "   ", "nobody", "nobody@ptit.edu.vn", "SV2024002"])
def test_unknown_logins(db, login):
    assert crud_user.get_user_for_login(db, login) is None


def test_duplicate_lecturer_code_is_a_conflict_not_a_crash(db):
    from app.core.exceptions import APIException
    from app.schemas.user import UserCreate
    from app.services.user_service import UserService

    with pytest.raises(APIException) as err:
        UserService.create_user(db, UserCreate(
            username="gv02", email="gv02@ptit.edu.vn", password="x" * 12, full_name="GV 2",
            role=RoleEnum.LECTURER, lecturer={"lecturer_code": "GV-CNTT-01"},
        ))
    assert err.value.status_code == 409
