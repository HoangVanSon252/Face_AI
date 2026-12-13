import enum
from sqlalchemy import Column, BigInteger, String, DateTime, Enum, ForeignKey, Date, Boolean, SmallInteger, CheckConstraint, UniqueConstraint
from sqlalchemy.orm import relationship
from sqlalchemy.sql import func
from app.database import Base

class SemesterStatusEnum(str, enum.Enum):
    PLANNED = "PLANNED"
    ACTIVE = "ACTIVE"
    CLOSED = "CLOSED"

class SectionStatusEnum(str, enum.Enum):
    PLANNED = "PLANNED"
    OPEN = "OPEN"
    CLOSED = "CLOSED"
    CANCELLED = "CANCELLED"


class AdministrativeClass(Base):
    __tablename__ = "administrative_classes"

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    code = Column(String(50), unique=True, nullable=False)
    name = Column(String(150), nullable=True)
    department = Column(String(150), nullable=True)
    created_at = Column(DateTime, nullable=False, default=func.now())
    updated_at = Column(DateTime, nullable=False, default=func.now(), onupdate=func.now())

class EnrollmentStatusEnum(str, enum.Enum):
    ENROLLED = "ENROLLED"
    DROPPED = "DROPPED"
    COMPLETED = "COMPLETED"

class Semester(Base):
    __tablename__ = "semesters"

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    code = Column(String(30), unique=True, nullable=False)
    name = Column(String(100), nullable=False)
    start_date = Column(Date, nullable=False)
    end_date = Column(Date, nullable=False)
    status = Column(Enum(SemesterStatusEnum), nullable=False, default=SemesterStatusEnum.PLANNED)
    
    created_at = Column(DateTime, nullable=False, default=func.now())

    # Đảm bảo ngày kết thúc >= ngày bắt đầu
    __table_args__ = (
        CheckConstraint('end_date >= start_date', name='ck_semesters_dates'),
    )

    class_sections = relationship("ClassSection", back_populates="semester")

class Course(Base):
    __tablename__ = "courses"

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    course_code = Column(String(30), unique=True, nullable=False)
    course_name = Column(String(200), nullable=False)
    credits = Column(SmallInteger, nullable=False)
    is_active = Column(Boolean, nullable=False, default=True)
    
    created_at = Column(DateTime, nullable=False, default=func.now())
    updated_at = Column(DateTime, nullable=False, default=func.now(), onupdate=func.now())

    # Tín chỉ từ 1 đến 20
    __table_args__ = (
        CheckConstraint('credits BETWEEN 1 AND 20', name='ck_courses_credits'),
    )

    class_sections = relationship("ClassSection", back_populates="course")
    class_links = relationship("SubjectClass", back_populates="course", cascade="all, delete-orphan")

class ClassSection(Base):
    __tablename__ = "class_sections"

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    section_code = Column(String(40), nullable=False)
    course_id = Column(BigInteger, ForeignKey("courses.id", ondelete="RESTRICT"), nullable=False)
    semester_id = Column(BigInteger, ForeignKey("semesters.id", ondelete="RESTRICT"), nullable=False)
    lecturer_id = Column(BigInteger, ForeignKey("lecturers.user_id", ondelete="RESTRICT"), nullable=False)
    room = Column(String(50), nullable=True)
    # Fixed weekly slot (app.core.time_slots): 0 = Monday ... 6 = Sunday, slot 1..3.
    weekday = Column(SmallInteger, nullable=True)
    slot = Column(SmallInteger, nullable=True)
    status = Column(Enum(SectionStatusEnum), nullable=False, default=SectionStatusEnum.PLANNED)
    
    created_at = Column(DateTime, nullable=False, default=func.now())
    updated_at = Column(DateTime, nullable=False, default=func.now(), onupdate=func.now())

    # Một học kỳ không được có 2 lớp học phần trùng mã
    __table_args__ = (
        UniqueConstraint('semester_id', 'section_code', name='uk_sections_semester_code'),
        CheckConstraint('weekday IS NULL OR weekday BETWEEN 0 AND 6', name='ck_sections_weekday'),
        CheckConstraint('slot IS NULL OR slot BETWEEN 1 AND 3', name='ck_sections_slot'),
    )

    course = relationship("Course", back_populates="class_sections")
    semester = relationship("Semester", back_populates="class_sections")
    
    # Liên kết với Lecturer bên user.py
    lecturer = relationship("Lecturer", back_populates="assigned_sections", primaryjoin="ClassSection.lecturer_id == Lecturer.user_id")
    enrollments = relationship("Enrollment", back_populates="section", cascade="all, delete-orphan")
    subject_links = relationship("SubjectClass", back_populates="section", cascade="all, delete-orphan")
    # sessions điểm danh sẽ thêm ở bước sau

class SubjectClass(Base):
    __tablename__ = "subject_classes"

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    course_id = Column(BigInteger, ForeignKey("courses.id", ondelete="CASCADE"), nullable=False)
    section_id = Column(BigInteger, ForeignKey("class_sections.id", ondelete="CASCADE"), nullable=False)
    created_at = Column(DateTime, nullable=False, default=func.now())

    __table_args__ = (
        UniqueConstraint('course_id', 'section_id', name='uk_subject_classes_course_section'),
    )

    course = relationship("Course", back_populates="class_links")
    section = relationship("ClassSection", back_populates="subject_links")


class Enrollment(Base):
    __tablename__ = "enrollments"

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    section_id = Column(BigInteger, ForeignKey("class_sections.id", ondelete="CASCADE"), nullable=False)
    student_id = Column(BigInteger, ForeignKey("students.user_id", ondelete="RESTRICT"), nullable=False)
    status = Column(Enum(EnrollmentStatusEnum), nullable=False, default=EnrollmentStatusEnum.ENROLLED)
    
    enrolled_at = Column(DateTime, nullable=False, default=func.now())
    updated_at = Column(DateTime, nullable=False, default=func.now(), onupdate=func.now())

    # Sinh viên không được đăng ký 2 lần vào cùng 1 lớp học phần
    __table_args__ = (
        UniqueConstraint('section_id', 'student_id', name='uk_enrollments_section_student'),
    )

    section = relationship("ClassSection", back_populates="enrollments")
    # Liên kết với Student bên user.py
    student = relationship("Student", back_populates="enrollments", primaryjoin="Enrollment.student_id == Student.user_id")
