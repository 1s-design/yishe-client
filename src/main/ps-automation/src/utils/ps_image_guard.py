"""Photoshop 图片格式守卫。

Photoshop 原生只稳定支持 PNG / JPEG / BMP / TIFF。实际生产中发现素材缓存里
存在大量「扩展名是 .png/.jpg，但文件内容其实是 WebP」的文件，仅按扩展名判断
会让 WebP 直接绕过转换进入 PS，引发未知异常甚至 PS 崩溃。

本模块按文件头魔数检测真实格式，在进入 PS / Pillow 处理前统一把
WebP、GIF、SVG、扩展名与内容不符、无扩展名等图片栅格化为 PNG，
且绝不覆盖用户原始文件。
"""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Optional, Union

from PIL import Image, ImageOps

# Photoshop 原生稳定支持的格式
PS_NATIVE_FORMATS = {"PNG", "JPEG", "BMP", "TIFF"}
EXT_TO_FORMAT = {
    ".png": "PNG",
    ".jpg": "JPEG",
    ".jpeg": "JPEG",
    ".bmp": "BMP",
    ".tif": "TIFF",
    ".tiff": "TIFF",
}


def detect_real_image_format(path: Union[str, Path]) -> Optional[str]:
    """通过文件头魔数识别真实图片格式，不做完整解码。"""
    try:
        with open(path, "rb") as file:
            head = file.read(128)
    except OSError:
        return None

    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "WEBP"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "PNG"
    if head[:3] == b"\xff\xd8\xff":
        return "JPEG"
    if head[:2] == b"BM":
        return "BMP"
    if head[:4] in (b"II*\x00", b"MM\x00*"):
        return "TIFF"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "GIF"
    stripped = head.lstrip().lower()
    if stripped.startswith(b"<svg") or stripped.startswith(b"<?xml"):
        return "SVG"
    return None


def _content_fingerprint(path: Path) -> str:
    digest = hashlib.md5()
    digest.update(path.name.encode("utf-8", errors="ignore"))
    try:
        stat = path.stat()
        digest.update(str(stat.st_size).encode("ascii"))
        with open(path, "rb") as file:
            digest.update(file.read(65536))
    except OSError:
        pass
    return digest.hexdigest()[:10]


def ensure_ps_compatible_image(image_path: Optional[Union[str, Path]]) -> Optional[str]:
    """确保交给 Photoshop / Pillow 的图片内容与扩展名都是 PS 原生格式。

    - 真实格式与扩展名一致且属于 PNG/JPEG/BMP/TIFF：原样返回，零开销；
    - WebP / GIF / SVG / 扩展名与内容不符 / 无扩展名：转成同目录的 PNG
      并返回新路径，不覆盖原始素材；同内容转换产物可复用。
    """
    if not image_path:
        return image_path

    path = Path(str(image_path))
    if not path.is_file():
        # 文件不存在交给后续流程报明确错误
        return str(path)

    real_format = detect_real_image_format(path)
    ext_format = EXT_TO_FORMAT.get(path.suffix.lower())
    if real_format in PS_NATIVE_FORMATS and real_format == ext_format:
        return str(path)

    reason = (
        "文件内容为WebP但扩展名不符"
        if real_format == "WEBP"
        else "扩展名与实际格式不符"
        if real_format and ext_format and real_format != ext_format
        else f"非PS原生格式({real_format or '未知'})"
    )
    target = path.with_name(
        f"{path.stem}__pspng_{_content_fingerprint(path)}.png"
    )
    if target.is_file() and detect_real_image_format(target) == "PNG":
        print(f"    ♻️ [PS图片守卫] 复用已转换PNG: {path.name} -> {target.name} ({reason})")
        return str(target)

    with Image.open(path) as raw:
        raw.load()
        try:
            img = ImageOps.exif_transpose(raw) or raw
        except Exception:
            img = raw
        has_alpha = (
            img.mode in ("RGBA", "LA")
            or "transparency" in img.info
        )
        converted = img.convert("RGBA") if has_alpha else img.convert("RGB")
        try:
            converted.save(target, format="PNG")
        finally:
            if converted is not img:
                converted.close()

    print(f"    🔄 [PS图片守卫] {reason}，已转换为PNG: {path.name} -> {target.name}")
    return str(target)
