from __future__ import annotations

import gc
import re
from pathlib import Path
from typing import Optional

from PIL import Image
try:
    from photoshop import Session
    from photoshop.api import ActionDescriptor, ActionReference
    from photoshop.api.enumerations import DialogModes
except ImportError:
    Session = None
    ActionDescriptor = None
    ActionReference = None
    DialogModes = None

from .utils import ensure_ps_compatible_image, resize_image_in_tiles, validate_job_inputs
from .utils.memory_guard import purge_photoshop


def _safe_temp_stem(value: str, fallback: str = "image", max_length: int = 90) -> str:
    text = str(value or "").strip()
    if not text:
        text = fallback
    text = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", text)
    text = re.sub(r"\s+", "_", text).strip(" ._")
    if not text:
        text = fallback
    if len(text) > max_length:
        text = text[:max_length].rstrip(" ._") or fallback
    return text


def pick_layer(doc, artboard_name: Optional[str]):
    """选择目标图层，如果指定了画板名称则查找对应画板。"""
    if artboard_name:
        for artboard in doc.layerSets:
            if artboard.name == artboard_name:
                artboard.visible = True
                if artboard.layers:
                    return artboard.layers[0]
                return artboard
        raise ValueError(f"未找到名为 {artboard_name} 的图层组/画板")
    return doc.activeLayer or doc.layers[0]


def _prepare_resized_image(png_path: Path, smart_doc, export_dir: Path, tile_size: int) -> Path:
    """准备缩放后的图片文件。"""
    png_path = Path(ensure_ps_compatible_image(png_path))
    with Image.open(png_path) as img:
        # 保留透明通道：RGBA、LA 模式保持原样，P 模式如果有透明通道则转换为 RGBA
        # 只有不包含透明通道的图片才转换为 RGB
        if img.mode == "P":
            # 调色板模式：检查是否有透明通道
            if "transparency" in img.info:
                img = img.convert("RGBA")
            else:
                img = img.convert("RGB")
        elif img.mode == "LA":
            # LA 模式（灰度+透明）：转换为 RGBA 以保持透明通道
            img = img.convert("RGBA")
        # RGBA 模式保持不变，直接使用
        # RGB 等其他模式也保持不变
        
        target_width = int(smart_doc.width)
        target_height = int(smart_doc.height)
        resized_img = resize_image_in_tiles(img, (target_width, target_height), tile_size)

        # 如果图片有透明通道（RGBA 模式），保存为 PNG 格式以保留透明通道
        safe_stem = _safe_temp_stem(png_path.stem)
        if resized_img.mode == "RGBA":
            resized_path = export_dir / f"{safe_stem}_resized.png"
        else:
            suffix = png_path.suffix if png_path.suffix.lower() in {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff"} else ".png"
            resized_path = export_dir / f"{safe_stem}_resized{suffix}"
        resized_img.save(resized_path, dpi=(int(smart_doc.resolution), int(smart_doc.resolution)))

    resized_img.close()
    gc.collect()
    return resized_path


def replace_layer_contents(session: Session, doc, layer, png_path: Path, export_dir: Path, tile_size: int) -> None:
    """替换图层中的智能对象内容。"""
    doc.activeLayer = layer
    string_id = session.app.stringIDToTypeID

    edit_contents_id = string_id("placedLayerEditContents")
    placed_layer_id = string_id("placedLayer")
    ordinal_id = string_id("ordinal")
    target_enum_id = string_id("targetEnum")

    ref = ActionReference()
    ref.putEnumerated(placed_layer_id, ordinal_id, target_enum_id)

    desc = ActionDescriptor()
    desc.putReference(string_id("null"), ref)

    session.app.executeAction(edit_contents_id, desc, DialogModes.DisplayNoDialogs)

    smart_doc = session.active_document
    resized_path = _prepare_resized_image(png_path, smart_doc, export_dir, tile_size)

    place_desc = ActionDescriptor()
    place_desc.putPath(string_id("null"), str(resized_path))
    place_desc.putBoolean(string_id("antiAlias"), True)
    session.app.executeAction(string_id("placeEvent"), place_desc, DialogModes.DisplayNoDialogs)

    # 用 executeAction("save") + DisplayNoDialogs 保存智能对象
    # 避免 smart_doc.save() 触发「磁盘拷贝已修改」模态弹窗卡住流程
    try:
        save_desc = ActionDescriptor()
        session.app.executeAction(string_id("save"), save_desc, DialogModes.DisplayNoDialogs)
        smart_doc.close()
    except Exception as save_err:
        print(f"⚠️ executeAction('save') 失败: {save_err}，尝试 close(SaveChanges)")
        try:
            smart_doc.close(2)  # 2 = SaveChanges.YES
        except Exception as close_err:
            print(f"⚠️ close 也失败: {close_err}")

    # 清理 PS 内部缓存（撤销历史/剪贴板/智能对象缓存），防止长期运行内存累积
    try:
        purge_photoshop(session.app)
    except Exception as purge_err:
        print(f"⚠️ 清理 PS 缓存失败: {purge_err}")
    gc.collect()


def replace_and_export(
    png_path: Path,
    psd_path: Path,
    export_dir: Path,
    artboard_name: Optional[str] = None,
    tile_size: int = 512,
) -> Path:
    """执行一次套图流程并返回导出的 PNG 路径。
    
    Args:
        png_path: 待替换的图片路径
        psd_path: PSD 模板路径
        export_dir: 导出目录
        artboard_name: 可选的画板/图层组名称
        tile_size: 缩放分块尺寸，默认 512
        
    Returns:
        导出的 PNG 文件路径
    """
    validate_job_inputs(png_path, psd_path, export_dir)

    export_path = export_dir / f"{png_path.stem}_export.png"

    with Session() as session:
        app = session.app
        # 关闭 PS 模态对话框，防止磁盘文件变更后的「是否更新」弹窗卡住
        try:
            app.displayDialogs = DialogModes.No
        except Exception:
            try:
                app.displayDialogs = 3
            except Exception:
                pass
        doc = app.open(str(psd_path))

        try:
            target_layer = pick_layer(doc, artboard_name)
            replace_layer_contents(session, doc, target_layer, png_path, export_dir, tile_size)

            options = session.ExportOptionsSaveForWeb()
            doc.exportDocument(str(export_path), exportAs=session.ExportType.SaveForWeb, options=options)
        finally:
            # 无论成功失败都关闭文档并清理缓存，避免异常路径下文档滞留导致内存累积
            try:
                doc.close()
            except Exception as close_err:
                print(f"⚠️ 关闭主文档失败: {close_err}")
            try:
                purge_photoshop(app)
            except Exception as purge_err:
                print(f"⚠️ 清理 PS 缓存失败: {purge_err}")

    gc.collect()
    return export_path
