"""图像处理相关的工具函数。"""

from pathlib import Path
from PIL import Image
from enum import Enum
from typing import Literal, Optional, Union


class ResizeMode(str, Enum):
    """图片缩放模式枚举"""
    STRETCH = "stretch"  # 拉伸填充（会变形）
    CONTAIN = "contain"  # 保持宽高比，完整显示（可能有留白）
    COVER = "cover"  # 保持宽高比，填充目标区域（可能裁剪）
    CUSTOM = "custom"  # 自定义模式，精确控制位置和尺寸


def resize_image_in_tiles(
    img: Image.Image, 
    target_size: tuple[int, int], 
    tile_size: int,
    mode: Literal["stretch", "contain", "cover", "custom"] = "stretch",
    background_color: tuple[int, ...] = (255, 255, 255),
    custom_options: Optional[dict] = None
) -> Image.Image:
    """分块缩放大尺寸图片，降低内存占用。
    
    参考 ps_client 中的实现，通过分块处理避免大图片一次性加载到内存。
    
    Args:
        img: 原始图像对象
        target_size: 目标尺寸 (width, height)，对于 custom 模式，这是智能对象的尺寸
        tile_size: 每个块的尺寸，默认值取决于调用方
        mode: 缩放模式
            - "stretch": 拉伸填充，不保持宽高比（会变形）
            - "contain": 保持宽高比，完整显示图片（留白区域使用透明背景）
            - "cover": 保持宽高比，填充目标区域（可能裁剪）
            - "custom": 自定义模式，精确控制位置和尺寸（需要 custom_options）
        background_color: 背景色参数（已废弃，contain 模式使用透明背景）
        custom_options: 自定义模式配置（仅当 mode="custom" 时使用）
            - position: {x, y, unit} - 位置配置
            - size: {width, height, unit} - 尺寸配置
            - child_resize_mode: "cover" 或 "contain" - 在指定区域内的缩放模式
        
    Returns:
        缩放后的图像对象
    """
    orig_width, orig_height = img.size
    target_width, target_height = target_size
    
    # 如果是 stretch 模式，使用原来的分块处理逻辑
    if mode == "stretch":
        scale_x = target_width / orig_width
        scale_y = target_height / orig_height
        
        # 如果原图是 RGBA 模式，创建 RGBA 画布以保留透明通道
        # 否则使用原图模式
        if img.mode == "RGBA":
            resized_img = Image.new("RGBA", (target_width, target_height), (0, 0, 0, 0))
        else:
            resized_img = Image.new(img.mode, (target_width, target_height))
        
        for top in range(0, orig_height, tile_size):
            bottom = min(top + tile_size, orig_height)
            for left in range(0, orig_width, tile_size):
                right = min(left + tile_size, orig_width)
                box = (left, top, right, bottom)
                tile = img.crop(box)

                out_left = int(left * scale_x)
                out_top = int(top * scale_y)
                out_right = int(right * scale_x)
                out_bottom = int(bottom * scale_y)

                tile_resized = tile.resize((out_right - out_left, out_bottom - out_top), Image.LANCZOS)
                
                # 如果图片是 RGBA 模式，使用 alpha 通道作为遮罩以保留透明效果
                if tile_resized.mode == "RGBA":
                    resized_img.paste(tile_resized, (out_left, out_top), tile_resized)
                else:
                    resized_img.paste(tile_resized, (out_left, out_top))

                tile.close()
                del tile_resized
        return resized_img
    
    # contain 和 cover 模式：先整体缩放保持宽高比，然后创建目标画布
    if mode == "contain":
        # contain 模式：保持宽高比，完整显示，留白区域使用透明背景
        scale = min(target_width / orig_width, target_height / orig_height)
        new_width = int(orig_width * scale)
        new_height = int(orig_height * scale)
        # 先缩放图片
        scaled_img = img.resize((new_width, new_height), Image.LANCZOS)
        
        # 转换为 RGBA 模式以支持透明背景
        if scaled_img.mode != "RGBA":
            scaled_img = scaled_img.convert("RGBA")
        
        # 创建透明背景的目标图像（RGBA 模式）
        resized_img = Image.new("RGBA", (target_width, target_height), (0, 0, 0, 0))
        # 居中粘贴（使用 RGBA 图片的 alpha 通道作为遮罩）
        offset_x = (target_width - new_width) // 2
        offset_y = (target_height - new_height) // 2
        resized_img.paste(scaled_img, (offset_x, offset_y), scaled_img)
        scaled_img.close()
        return resized_img
    
    elif mode == "cover":
        # cover 模式：保持宽高比，填充目标区域（可能裁剪）
        scale = max(target_width / orig_width, target_height / orig_height)
        new_width = int(orig_width * scale)
        new_height = int(orig_height * scale)
        # 先缩放图片
        scaled_img = img.resize((new_width, new_height), Image.LANCZOS)
        # 居中裁剪到目标尺寸
        offset_x = (new_width - target_width) // 2
        offset_y = (new_height - target_height) // 2
        resized_img = scaled_img.crop((offset_x, offset_y, offset_x + target_width, offset_y + target_height))
        scaled_img.close()
        return resized_img
    
    elif mode == "custom":
        # custom 模式：根据 custom_options 精确控制位置和尺寸
        if custom_options is None:
            raise ValueError("custom 模式需要提供 custom_options 参数")
        
        # 解析配置
        position = custom_options.get('position', {})
        size = custom_options.get('size', {})
        child_resize_mode = custom_options.get('child_resize_mode', 'contain')
        
        # ========== 第一步：计算区域位置和尺寸（相对于智能对象尺寸） ==========
        # 计算位置
        pos_x = position.get('x', 0)
        pos_y = position.get('y', 0)
        pos_unit = position.get('unit', 'px')
        
        # 将位置转换为像素（如果是百分比，相对于智能对象尺寸）
        if pos_unit == '%':
            pos_x = int(target_width * pos_x / 100)
            pos_y = int(target_height * pos_y / 100)
        else:
            pos_x = int(pos_x)
            pos_y = int(pos_y)
        
        # 计算区域尺寸
        size_width = size.get('width', target_width)
        size_height = size.get('height', target_height)
        size_unit = size.get('unit', 'px')
        
        # 将尺寸转换为像素（如果是百分比，相对于智能对象尺寸）
        if size_unit == '%':
            size_width = target_width * size_width / 100
            size_height = target_height * size_height / 100
        
        # 转换为整数像素
        size_width = int(size_width)
        size_height = int(size_height)
        
        # 确保区域尺寸有效
        if size_width <= 0 or size_height <= 0:
            raise ValueError(f"指定的区域尺寸无效: {size_width} x {size_height}")
        
        # ========== 第二步：在指定区域内按 child_resize_mode 缩放图片 ==========
        if child_resize_mode == 'cover':
            # cover 模式：铺满指定区域，居中裁剪
            scale = max(size_width / orig_width, size_height / orig_height)
            new_width = int(orig_width * scale)
            new_height = int(orig_height * scale)
            # 先缩放图片
            scaled_img = img.resize((new_width, new_height), Image.LANCZOS)
            # 居中裁剪到区域尺寸
            offset_x = (new_width - size_width) // 2
            offset_y = (new_height - size_height) // 2
            scaled_img = scaled_img.crop((offset_x, offset_y, offset_x + size_width, offset_y + size_height))
        elif child_resize_mode == 'contain':
            # contain 模式：保持全部显示，在区域内居中
            scale = min(size_width / orig_width, size_height / orig_height)
            new_width = int(orig_width * scale)
            new_height = int(orig_height * scale)
            # 先缩放图片
            scaled_img = img.resize((new_width, new_height), Image.LANCZOS)
        else:
            raise ValueError(f"不支持的 child_resize_mode: {child_resize_mode}，支持的值: 'cover', 'contain'")
        
        # 转换为 RGBA 模式以支持透明背景
        if scaled_img.mode != "RGBA":
            scaled_img = scaled_img.convert("RGBA")
        
        # ========== 第三步：创建智能对象尺寸的画布，并在指定位置粘贴图片 ==========
        # 创建透明背景的目标图像（RGBA 模式，使用智能对象的尺寸）
        resized_img = Image.new("RGBA", (target_width, target_height), (0, 0, 0, 0))
        
        if child_resize_mode == 'contain':
            # contain 模式：在区域内居中粘贴
            offset_x = (size_width - new_width) // 2
            offset_y = (size_height - new_height) // 2
            resized_img.paste(scaled_img, (pos_x + offset_x, pos_y + offset_y), scaled_img)
        else:
            # cover 模式：直接粘贴（已经裁剪到区域尺寸）
            resized_img.paste(scaled_img, (pos_x, pos_y), scaled_img)
        
        scaled_img.close()
        return resized_img
    
    else:
        raise ValueError(f"不支持的缩放模式: {mode}，支持的模式: stretch, contain, cover, custom")


def _resize_cover(img: Image.Image, target_size: tuple[int, int]) -> Image.Image:
    """保持宽高比铺满目标尺寸，并居中裁剪。"""
    orig_width, orig_height = img.size
    target_width, target_height = target_size
    scale = max(target_width / orig_width, target_height / orig_height)
    new_width = max(1, int(round(orig_width * scale)))
    new_height = max(1, int(round(orig_height * scale)))
    scaled_img = img.resize((new_width, new_height), Image.LANCZOS)
    offset_x = max(0, (new_width - target_width) // 2)
    offset_y = max(0, (new_height - target_height) // 2)
    result = scaled_img.crop((offset_x, offset_y, offset_x + target_width, offset_y + target_height))
    scaled_img.close()
    return result


def _resize_contain_on_canvas(img: Image.Image, target_size: tuple[int, int]) -> tuple[Image.Image, dict]:
    """保持宽高比完整显示到透明目标画布，并返回调试信息。"""
    orig_width, orig_height = img.size
    target_width, target_height = target_size
    scale = min(target_width / orig_width, target_height / orig_height)
    new_width = max(1, int(round(orig_width * scale)))
    new_height = max(1, int(round(orig_height * scale)))
    scaled_img = img.resize((new_width, new_height), Image.LANCZOS)

    if scaled_img.mode != "RGBA":
        scaled_img = scaled_img.convert("RGBA")

    canvas = Image.new("RGBA", (target_width, target_height), (0, 0, 0, 0))
    offset_x = (target_width - new_width) // 2
    offset_y = (target_height - new_height) // 2
    canvas.paste(scaled_img, (offset_x, offset_y), scaled_img)
    scaled_img.close()

    return canvas, {
        "scale": scale,
        "width": new_width,
        "height": new_height,
        "offset_x": offset_x,
        "offset_y": offset_y,
    }


def compose_contain_with_cover_background(
    design_img: Image.Image,
    background_img: Image.Image,
    target_size: tuple[int, int],
) -> tuple[Image.Image, dict]:
    """
    将背景图按 cover 铺满目标尺寸，再将设计图按 contain 居中叠放。

    返回合成后的 RGBA 图片和调试信息。调用方负责关闭返回图片。
    """
    target_width, target_height = target_size
    background_original_size = background_img.size
    design_original_size = design_img.size

    background = _resize_cover(background_img, target_size)
    if background.mode != "RGBA":
        background = background.convert("RGBA")

    design_layer, design_debug = _resize_contain_on_canvas(design_img, target_size)
    background.alpha_composite(design_layer)
    design_layer.close()

    bg_orig_width, bg_orig_height = background_original_size
    bg_scale = max(target_width / bg_orig_width, target_height / bg_orig_height)
    bg_scaled_width = max(1, int(round(bg_orig_width * bg_scale)))
    bg_scaled_height = max(1, int(round(bg_orig_height * bg_scale)))

    return background, {
        "background": {
            "original_width": bg_orig_width,
            "original_height": bg_orig_height,
            "scale": bg_scale,
            "scaled_width": bg_scaled_width,
            "scaled_height": bg_scaled_height,
            "crop_offset_x": max(0, (bg_scaled_width - target_width) // 2),
            "crop_offset_y": max(0, (bg_scaled_height - target_height) // 2),
        },
        "design": {
            "original_width": design_original_size[0],
            "original_height": design_original_size[1],
            **design_debug,
        },
        "target": {
            "width": target_width,
            "height": target_height,
        },
    }


def _resolve_px(value: float, unit: str, base: int) -> int:
    """把 px / % 值换算成像素。"""
    if unit == "%":
        return int(round(value / 100.0 * base))
    return int(round(value))


def match_overlay_for_artboard(
    overlays: list,
    artboard_index: int,
    artboard_name: Optional[str] = None,
) -> list:
    """从 overlays 配置里挑出命中当前画板的贴片列表。

    overlays 每项形如 {artboard: 1|"名字", images: [...]}。
    artboard 为数字时按导出序号（从 1 起）匹配；为字符串时按根图层名精确匹配。
    多条配置命中同一画板时，按 overlays 数组顺序合并 images。
    """
    if not overlays:
        return []

    matched = []
    for entry in overlays:
        if not isinstance(entry, dict):
            continue
        target = entry.get("artboard")
        hit = False
        if isinstance(target, bool):
            hit = False
        elif isinstance(target, int):
            hit = target == artboard_index
        elif isinstance(target, str):
            name = target.strip()
            if name == "*":
                hit = True
            elif artboard_name is not None:
                hit = name == artboard_name.strip()
        if hit:
            images = entry.get("images") or []
            if isinstance(images, list):
                matched.extend(images)
    return matched


def apply_overlays_to_image(
    img: Image.Image,
    overlay_images: list,
    verbose: bool = True,
) -> Image.Image:
    """把贴片按顺序叠到图片最上层（后者盖前者），返回合成后的 RGBA 图片。

    调用方负责关闭返回图片；传入的 img 不会被就地修改。

    每个贴片配置形如：
      {
        "image_path": "D:/badges/sale.png",
        "position": {"x": 82, "y": 4, "unit": "%"},
        "size": {"width": 15, "unit": "%"},   # height 可省略 = 按宽等比
        "opacity": 100
      }
    """
    if not overlay_images:
        return img if img.mode == "RGBA" else img.convert("RGBA")

    canvas = img.convert("RGBA")
    canvas_width, canvas_height = canvas.size

    for idx, item in enumerate(overlay_images, 1):
        if not isinstance(item, dict):
            if verbose:
                print(f"    ⚠️ 贴片[{idx}] 配置格式不正确，已跳过")
            continue

        stamp_path = item.get("image_path")
        if not stamp_path:
            if verbose:
                print(f"    ⚠️ 贴片[{idx}] 缺少 image_path，已跳过")
            continue

        from .ps_image_guard import ensure_ps_compatible_image

        path = Path(ensure_ps_compatible_image(stamp_path))
        if not path.exists():
            raise FileNotFoundError(f"贴片图文件不存在: {path}")

        with Image.open(path) as stamp_src:
            stamp = stamp_src.convert("RGBA")

        try:
            # ---------- 尺寸 ----------
            size_cfg = item.get("size") or {}
            size_unit = size_cfg.get("unit") or "px"
            width_val = size_cfg.get("width")
            height_val = size_cfg.get("height")

            if width_val is not None and str(width_val) != "":
                target_w = max(1, _resolve_px(float(width_val), size_unit, canvas_width))
                if height_val is not None and str(height_val) != "":
                    target_h = max(1, _resolve_px(float(height_val), size_unit, canvas_height))
                    stamp = stamp.resize((target_w, target_h), Image.LANCZOS)
                else:
                    # 只给宽度：高度按原图等比
                    aspect = stamp.height / max(1, stamp.width)
                    target_h = max(1, int(round(target_w * aspect)))
                    stamp = stamp.resize((target_w, target_h), Image.LANCZOS)
            # 都不给：保持徽章原分辨率

            # 大于画布时等比缩到能放下，避免夹取后看不见
            if stamp.width > canvas_width or stamp.height > canvas_height:
                scale = min(canvas_width / stamp.width, canvas_height / stamp.height)
                stamp = stamp.resize(
                    (max(1, int(stamp.width * scale)), max(1, int(stamp.height * scale))),
                    Image.LANCZOS,
                )
                if verbose:
                    print(f"    ⚠️ 贴片[{idx}] 超出画布，已等比缩小到 {stamp.width}x{stamp.height}")

            # ---------- 位置（徽章左上角） ----------
            pos_cfg = item.get("position") or {}
            pos_unit = pos_cfg.get("unit") or "px"
            pos_x = float(pos_cfg.get("x", 0))
            pos_y = float(pos_cfg.get("y", 0))
            paste_x = _resolve_px(pos_x, pos_unit, canvas_width)
            paste_y = _resolve_px(pos_y, pos_unit, canvas_height)

            # 夹取到画布内
            paste_x = max(0, min(paste_x, canvas_width - stamp.width))
            paste_y = max(0, min(paste_y, canvas_height - stamp.height))

            # ---------- 透明度 ----------
            opacity = item.get("opacity", 100)
            try:
                opacity = float(opacity)
            except (TypeError, ValueError):
                opacity = 100.0
            opacity = max(0.0, min(100.0, opacity))
            if opacity < 100:
                alpha = stamp.getchannel("A")
                alpha = alpha.point(lambda p: int(p * opacity / 100.0))
                stamp.putalpha(alpha)

            # ---------- 合成 ----------
            canvas.alpha_composite(stamp, dest=(paste_x, paste_y))
            if verbose:
                print(
                    f"    🏷️ 贴片[{idx}] '{path.name}' → 位置({paste_x},{paste_y}) "
                    f"尺寸{stamp.width}x{stamp.height} 透明度{opacity:g}%"
                )
        finally:
            stamp.close()

    return canvas

