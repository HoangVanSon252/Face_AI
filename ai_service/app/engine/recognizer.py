import tempfile
from functools import lru_cache
from pathlib import Path

import numpy as np
from insightface.app import FaceAnalysis

from app.core.config import settings
from app.engine.onnx_options import session_options


def _detection_and_recognition_only(name: str) -> str:
    """A folder holding only the detector and ArcFace models of the pack.

    FaceAnalysis loads every .onnx of a pack before dropping the ones outside
    allowed_modules; the unused 3D-landmark model alone (~140 MB) pushed startup
    past 512 MB. Symlinks keep the downloaded pack untouched.
    """
    from insightface.utils.storage import ensure_available

    full = Path(ensure_available("models", name, root="~/.insightface"))
    wanted = [f for f in full.glob("*.onnx") if f.name.startswith(("det_", "w600k_"))]
    if not any(f.name.startswith("det_") for f in wanted) or not any(f.name.startswith("w600k_") for f in wanted):
        return name  # unknown pack layout: let InsightFace load it as usual
    slim = Path(tempfile.gettempdir()) / f"insightface-{name}-det-rec"
    slim.mkdir(parents=True, exist_ok=True)
    for f in wanted:
        link = slim / f.name
        if not link.exists():
            link.symlink_to(f)
    return str(slim)


@lru_cache(maxsize=1)
def get_face_app() -> FaceAnalysis:
    # Only detection (bbox + 5-point kps) and ArcFace embeddings are used; the
    # 3D/106-point landmark and gender/age models would add CPU to every face.
    app = FaceAnalysis(
        name=_detection_and_recognition_only(settings.FACE_MODEL_NAME),
        allowed_modules=["detection", "recognition"],
        providers=settings.model_providers_list,
        sess_options=session_options(),
    )
    app.prepare(ctx_id=-1, det_size=(settings.DETECTION_SIZE,
                settings.DETECTION_SIZE))
    return app


def detect_faces(image: np.ndarray):
    return get_face_app().get(image)


def estimate_quality(face, image: np.ndarray) -> float:
    """
    Quality chỉ dùng cho quyết định review queue:
    detection confidence + kích thước khuôn mặt.
    Không phải liveness score.
    """
    x1, y1, x2, y2 = [float(value) for value in face.bbox]
    face_area = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    image_area = image.shape[0] * image.shape[1]

    size_score = min(face_area / max(image_area * 0.12, 1), 1.0)
    detection_score = float(face.det_score)
    return round((detection_score * 0.7) + (size_score * 0.3), 4)
