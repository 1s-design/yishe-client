"""通用工具函数包。"""

from .file_utils import validate_job_inputs
from .ps_image_guard import detect_real_image_format, ensure_ps_compatible_image
from .image_utils import (
    apply_overlays_to_image,
    compose_contain_with_cover_background,
    match_overlay_for_artboard,
    resize_image_in_tiles,
)
from .photoshop_process import (
    close_photoshop_process,
    ensure_photoshop_running,
    create_photoshop_session,
    find_photoshop_executable,
    is_photoshop_running,
    start_photoshop,
)

__all__ = [
    # 文件工具
    "validate_job_inputs",
    # Photoshop 图片格式守卫
    "detect_real_image_format",
    "ensure_ps_compatible_image",
    # 图像工具
    "compose_contain_with_cover_background",
    "resize_image_in_tiles",
    "apply_overlays_to_image",
    "match_overlay_for_artboard",
    # Photoshop 进程管理
    "is_photoshop_running",
    "find_photoshop_executable",
    "start_photoshop",
    "ensure_photoshop_running",
    "create_photoshop_session",
    "close_photoshop_process",
]

