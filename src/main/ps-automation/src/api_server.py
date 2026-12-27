"""
PSD 智能对象替换 API 服务
基于 FastAPI 提供 HTTP 接口
"""

import os
import sys
import re
import uuid
from pathlib import Path
from typing import Optional, List, Dict, Any, Union
from datetime import datetime

# 设置标准输出和错误输出为 UTF-8 编码且开启行缓冲，避免 Windows 缓冲延迟问题
if sys.platform == 'win32':
    import io
    # 重新配置标准输出和错误输出为 UTF-8 且开启行缓冲
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8', errors='replace', line_buffering=True)
    if hasattr(sys.stderr, 'reconfigure'):
        sys.stderr.reconfigure(encoding='utf-8', errors='replace', line_buffering=True)
    # 设置环境变量
    os.environ['PYTHONIOENCODING'] = 'utf-8'
    os.environ['PYTHONUNBUFFERED'] = '1'

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, HTMLResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field, validator, model_validator
import uvicorn

# 添加项目路径
# PyInstaller 打包后的路径处理
if getattr(sys, 'frozen', False):
    # 打包后：始终使用 exe 所在目录，而非 _MEIPASS 临时目录
    # 临时目录路径过长，可能导致 Photoshop saveAs 失败
    project_root = Path(sys.executable).parent
else:
    # 开发模式
    project_root = Path(__file__).parent.parent

sys.path.insert(0, str(project_root))

# 默认输出目录（与服务启动文件同级的 output 目录）
DEFAULT_EXPORT_DIR = project_root / "output"

# 允许进入 /processPsd 的图片格式；WebP 会被接受但统一先转成 PNG，避免 Photoshop 直接处理 WebP 出现未知问题
SUPPORTED_IMAGE_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.bmp', '.tiff', '.tif', '.webp'}


def normalize_webp_to_png(image_path: Optional[str]) -> Optional[str]:
    """按文件内容而非扩展名做 PS 格式守卫，统一将 WebP / 伪装扩展名图片栅格化为 PNG。

    素材缓存中存在大量「扩展名 .png/.jpg，实际内容 WebP」的文件，只按后缀判断
    会让 WebP 绕过转换进入 Photoshop。这里与核心替换层共用同一守卫，
    保证送入 PS 的图片内容与扩展名都是 PS 原生格式。
    """
    try:
        from src.utils.ps_image_guard import ensure_ps_compatible_image
    except ImportError:
        from .utils.ps_image_guard import ensure_ps_compatible_image
    return ensure_ps_compatible_image(image_path)


def sanitize_filename_component(value: Optional[str], fallback: str = "output", max_length: int = 120) -> str:
    """生成 Windows/Photoshop 友好的文件名片段。"""
    text = str(value or "").strip()
    if not text:
        text = fallback
    text = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", text)
    text = re.sub(r"\s+", "_", text).strip(" ._")
    if not text:
        text = fallback
    reserved_names = {
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    }
    if text.upper() in reserved_names:
        text = f"{text}_file"
    if len(text) > max_length:
        text = text[:max_length].rstrip(" ._") or fallback
    return text


def sanitize_output_filename(filename: str, fallback_stem: str = "output") -> str:
    """清洗完整导出文件名，并保留 png 后缀。"""
    filename_path = Path(str(filename or "").strip())
    stem = sanitize_filename_component(filename_path.stem, fallback=fallback_stem)
    suffix = filename_path.suffix.lower() if filename_path.suffix else ".png"
    if suffix != ".png":
        suffix = ".png"
    return f"{stem}{suffix}"


def generate_unique_filename(original_filename: Optional[str], psd_path: Path) -> str:
    """
    生成带时间戳与随机短码的唯一文件名，防止同模板并发/连续导出时文件被覆盖。
    只截断前缀 stem，确保唯一后缀永远不会被 max_length 截断。
    
    Args:
        original_filename: 原始文件名（可选，如 None 则使用 PSD 文件名）
        psd_path: PSD 文件路径，用于生成默认文件名
    
    Returns:
        带时间戳和随机短码的唯一文件名
    """
    # 生成时间戳（YYYYMMDD_HHMMSS_毫秒）+ 6位随机十六进制，确保唯一性
    now = datetime.now()
    timestamp = now.strftime("%Y%m%d_%H%M%S_%f")[:-3]
    unique_tag = f"{timestamp}_{uuid.uuid4().hex[:6]}"
    
    if original_filename:
        filename_path = Path(original_filename)
        # 仅截断原始前缀，为 _{unique_tag} 留足空间，避免二次截断切掉时间戳
        stem = sanitize_filename_component(filename_path.stem, fallback="result", max_length=64)
        suffix = filename_path.suffix or ".png"
        return sanitize_output_filename(f"{stem}_{unique_tag}{suffix}", fallback_stem="result")
    else:
        # 仅截断 PSD 前缀，为 _export_{unique_tag} 留足空间，避免长 PSD 名切掉时间戳导致覆盖
        psd_stem = sanitize_filename_component(psd_path.stem, fallback="psd", max_length=64)
        return sanitize_output_filename(f"{psd_stem}_export_{unique_tag}.png", fallback_stem="psd")

def format_time(seconds: float) -> str:
    """
    格式化处理时间为易读格式
    
    Args:
        seconds: 处理时间(秒)
    
    Returns:
        格式化的时间字符串
    
    Examples:
        >>> format_time(5.23)
        '5.23秒'
        >>> format_time(90.5)
        '1分30.50秒'
        >>> format_time(3665.2)
        '1小时1分5.20秒'
    """
    if seconds < 60:
        return f"{seconds:.2f}秒"
    elif seconds < 3600:
        minutes = int(seconds // 60)
        secs = seconds % 60
        return f"{minutes}分{secs:.2f}秒"
    else:
        hours = int(seconds // 3600)
        minutes = int((seconds % 3600) // 60)
        secs = seconds % 60
        return f"{hours}小时{minutes}分{secs:.2f}秒"


# 导入功能模块
try:
    from src.psd_img_replace_smartobject import process_psd_with_image, process_psd_with_image_multi
except ImportError:
    # 如果相对导入失败，尝试绝对导入
    import importlib.util
    module_path = Path(__file__).parent / "psd-img-replace-smartobject.py"
    spec = importlib.util.spec_from_file_location("psd_replace", module_path)
    psd_replace = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(psd_replace)
    process_psd_with_image = psd_replace.process_psd_with_image
    process_psd_with_image_multi = psd_replace.process_psd_with_image_multi

# 导入 Photoshop 状态检测服务
try:
    from src.services import check_photoshop_status, analyze_psd, analyze_psd_runtime
except ImportError:
    # 如果相对导入失败，尝试绝对导入
    import importlib.util
    service_path = Path(__file__).parent / "services" / "photoshop_status_service.py"
    spec = importlib.util.spec_from_file_location("ps_status", service_path)
    ps_status = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ps_status)
    check_photoshop_status = ps_status.check_photoshop_status
    
    # 导入 PSD 分析服务
    analysis_path = Path(__file__).parent / "services" / "psd_analysis_service.py"
    spec = importlib.util.spec_from_file_location("psd_analysis", analysis_path)
    psd_analysis = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(psd_analysis)
    analyze_psd = psd_analysis.analyze_psd
    
    runtime_analysis_path = Path(__file__).parent / "services" / "runtime_psd_analysis_service.py"
    spec = importlib.util.spec_from_file_location("runtime_psd_analysis", runtime_analysis_path)
    runtime_psd_analysis = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runtime_psd_analysis)
    analyze_psd_runtime = runtime_psd_analysis.analyze_psd_runtime

# Photoshop 启动工具
try:
    from src.utils.photoshop_process import start_photoshop, close_photoshop_process, restart_photoshop, is_photoshop_running
except ImportError:
    import importlib.util
    helper_path = Path(__file__).parent / "utils" / "photoshop_process.py"
    spec = importlib.util.spec_from_file_location("ps_proc", helper_path)
    ps_proc = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ps_proc)
    start_photoshop = ps_proc.start_photoshop
    close_photoshop_process = ps_proc.close_photoshop_process
    restart_photoshop = ps_proc.restart_photoshop
    is_photoshop_running = ps_proc.is_photoshop_running

# 创建 FastAPI 应用
app = FastAPI(
    title="PSD 智能对象替换服务",
    description="""
## PSD 智能对象替换 API 服务

提供 PSD 智能对象替换和导出功能的 HTTP API 接口。

### 主要功能

- ✅ 替换 PSD 中的智能对象图层
- ✅ 自动缩放图片适配智能对象尺寸
- ✅ 导出处理后的图片
- ✅ 详细的错误信息和日志

### 使用说明

1. 确保 Photoshop 已安装并可访问
2. 提供正确的文件路径（PSD、图片、导出目录）
3. 可选指定智能对象名称，不指定则替换第一个找到的

### 注意事项

- 建议以管理员权限运行服务，避免权限问题
- 由于 Photoshop 限制，不支持并发处理
    """,
    version="1.0.0",
    docs_url="/docs",  # Swagger UI 路径
    openapi_url="/openapi.json",  # OpenAPI JSON 路径
    # 自定义 Swagger UI 配置
    swagger_ui_parameters={
        "deepLinking": True,  # 启用深度链接
        "displayRequestDuration": True,  # 显示请求耗时
        "filter": True,  # 启用过滤器
        "tryItOutEnabled": True,  # 启用"试用"功能
        "requestSnippetsEnabled": True,  # 启用请求代码片段
        "defaultModelsExpandDepth": 2,  # 默认展开模型深度
        "defaultModelExpandDepth": 2,  # 默认展开模型深度
    }
)

# 配置 CORS 中间件
# 注意：如果 allow_credentials=True，不能使用 allow_origins=["*"]
# 必须明确列出允许的来源
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",  # Vite 开发服务器
        "http://localhost:5174",  # Vite 备用端口
        "http://localhost:5175",  # Vite 客户端当前开发端口
        "http://localhost:1521",  # admin 本地开发端口
        "http://localhost:3000",  # 其他可能的开发服务器
        "http://localhost:1519",  # 本地客户端
        "http://localhost:1520",  # 主服务器
        "https://1s.design",  # 生产主域名
        "https://1s.design:1520",  # 生产服务器
    ],
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],  # 明确指定允许的方法
    allow_headers=["*"],  # 允许所有请求头
    expose_headers=["*"],  # 暴露所有响应头
)

# ---- 任务忙闲追踪：处理类请求进行中时看门狗推迟重启 PS ----
import sys as _sys_mg

_mg_mod = None
for _mg_key in ("src.utils.memory_guard", "utils.memory_guard", "memory_guard"):
    if _mg_key in _sys_mg.modules:
        _mg_mod = _sys_mg.modules[_mg_key]
        break
if _mg_mod is None:
    try:
        from .utils import memory_guard as _mg_mod
    except ImportError:
        import importlib.util as _il_mg
        _mg_file = Path(__file__).parent / "utils" / "memory_guard.py"
        _spec_mg = _il_mg.spec_from_file_location("memory_guard", _mg_file)
        _mg_mod = _il_mg.module_from_spec(_spec_mg)
        _sys_mg.modules["memory_guard"] = _mg_mod
        _spec_mg.loader.exec_module(_mg_mod)

# 耗时的处理类端点（这些请求执行期间 PS 正在干活，重启会打断任务）
_PROCESSING_PATHS = {"/processPsd", "/analyzePsd", "/analyzePsdRuntime"}


@app.middleware("http")
async def track_processing_jobs(request: Request, call_next):
    if request.url.path in _PROCESSING_PATHS:
        _mg_mod.job_begin()
        try:
            return await call_next(request)
        finally:
            _mg_mod.job_end()
    return await call_next(request)


@app.middleware("http")
async def allow_private_network_access(request: Request, call_next):
    """
    允许来自安全上下文（如 https 管理后台）访问本机 localhost 服务。

    Chrome 等浏览器对 Public -> Private/Local 的访问会发起 PNA 预检，
    如果响应缺少 Access-Control-Allow-Private-Network: true，会直接拦截请求。
    """
    response = await call_next(request)

    if request.method == "OPTIONS" and request.headers.get("access-control-request-private-network") == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"

    return response


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    """全局捕获 FastAPI 参数校验失败异常，格式化为清晰友好的错误信息，避免前端仅收到模糊的 422 状态码"""
    errors = exc.errors()
    formatted = []
    for err in errors:
        loc = ".".join(str(l) for l in err.get("loc", []) if l != "body")
        msg = err.get("msg", "")
        formatted.append(f"[{loc}] {msg}" if loc else msg)
    combined = "; ".join(formatted) if formatted else str(exc)
    logger.warning(f"请求参数验证失败 (422): {combined}")
    return JSONResponse(
        status_code=422,
        content={
            "detail": combined,
            "errors": errors,
            "message": f"参数校验失败 (422): {combined}"
        }
    )

# ========== 请求/响应模型 ==========

class Position(BaseModel):
    """位置配置"""
    x: float = Field(..., ge=0, description="x 坐标（相对于智能对象左上角）", example=100)
    y: float = Field(..., ge=0, description="y 坐标（相对于智能对象左上角）", example=50)
    unit: str = Field(
        "px",
        description="单位：'px'（像素）或 '%'（百分比）",
        example="px"
    )
    
    @validator('unit')
    def validate_unit(cls, v):
        """验证单位"""
        if v not in {'px', '%'}:
            raise ValueError(f"单位必须是 'px' 或 '%'，当前值: {v}")
        return v
    
    @validator('x', 'y')
    def validate_percentage_range(cls, v, values):
        """验证百分比范围"""
        if 'unit' in values and values['unit'] == '%' and (v < 0 or v > 100):
            raise ValueError(f"百分比值必须在 0-100 之间，当前值: {v}")
        return v


class Size(BaseModel):
    """尺寸配置"""
    width: float = Field(..., gt=0, description="宽度", example=800)
    height: float = Field(..., gt=0, description="高度", example=600)
    unit: str = Field(
        "px",
        description="单位：'px'（像素）或 '%'（百分比）",
        example="px"
    )
    
    @validator('unit')
    def validate_unit(cls, v):
        """验证单位"""
        if v not in {'px', '%'}:
            raise ValueError(f"单位必须是 'px' 或 '%'，当前值: {v}")
        return v
    
    @validator('width', 'height')
    def validate_percentage_range(cls, v, values):
        """验证百分比范围"""
        if 'unit' in values and values['unit'] == '%' and (v < 0 or v > 100):
            raise ValueError(f"百分比值必须在 0-100 之间，当前值: {v}")
        return v


class CustomOptions(BaseModel):
    """自定义模式配置"""
    position: Position = Field(..., description="位置配置")
    size: Size = Field(..., description="尺寸配置")
    child_resize_mode: str = Field(
        "contain",
        description="""
        在指定区域内的缩放模式
        
        - "cover"：铺满指定区域，居中裁剪（保持宽高比，可能裁剪）
        - "contain"：保持全部显示，在区域内居中（保持宽高比，可能有留白）
        """,
        example="contain"
    )
    
    @validator('child_resize_mode')
    def validate_child_resize_mode(cls, v):
        """验证 child_resize_mode"""
        if v not in {'cover', 'contain'}:
            raise ValueError(f"child_resize_mode 必须是 'cover' 或 'contain'，当前值: {v}")
        return v


class SmartObjectConfig(BaseModel):
    """单个智能对象的配置"""
    smart_object_name: Optional[str] = Field(
        None,
        description="智能对象图层名称（可选，不指定则按搜索顺序匹配）",
        example="图片"
    )
    image_path: str = Field(
        ...,
        description="素材图片路径（支持 JPG/PNG/BMP/TIFF 格式）",
        example=r"D:\images\image.jpg"
    )
    background_image_path: Optional[str] = Field(
        None,
        description=(
            "contain 模式下可选背景图路径。处理时背景图会先按 cover 铺满智能对象画布，"
            "再将素材图按 contain 居中叠放，适合满印产品避免透明留白。"
        ),
        example=r"D:\images\background.jpg"
    )
    resize_mode: Optional[str] = Field(
        None,
        description="图片缩放模式（可选，未指定则使用 defaults.resize_mode）",
        example="custom"
    )
    custom_options: Optional[CustomOptions] = Field(
        None,
        description="自定义模式配置（仅当 resize_mode='custom' 时必需）",
        example=None
    )
    tile_size: Optional[int] = Field(
        None,
        ge=64,
        le=2048,
        description="图片缩放分块尺寸（可选，未指定则使用 defaults.tile_size）",
        example=512
    )
    rotation: Optional[float] = Field(
        0,
        ge=-360,
        le=360,
        description="图片旋转角度（度），在裁剪/缩放之前旋转原图。0=不旋转，支持 90/180/270 或任意角度。",
        example=90
    )

    @validator('image_path')
    def validate_image(cls, v):
        """验证图片文件路径格式（不检查文件是否存在，文件存在性检查在实际处理时进行）"""
        path = Path(v)
        valid_extensions = SUPPORTED_IMAGE_EXTENSIONS
        if path.suffix.lower() not in valid_extensions:
            raise ValueError(f"不支持的图片格式: {v}，支持的格式: {', '.join(valid_extensions)}")
        # 只验证格式，不检查文件是否存在
        # 返回原始路径字符串，让实际处理函数来处理路径解析
        return v

    @validator('background_image_path')
    def validate_background_image(cls, v):
        """验证背景图片文件路径格式（可选，不检查文件是否存在，实际处理时检查）。"""
        if v is None or not str(v).strip():
            return None
        path = Path(v)
        valid_extensions = SUPPORTED_IMAGE_EXTENSIONS
        if path.suffix.lower() not in valid_extensions:
            raise ValueError(f"不支持的背景图片格式: {v}，支持的格式: {', '.join(valid_extensions)}")
        return str(v).strip()
    
    @validator('resize_mode')
    def validate_resize_mode(cls, v):
        """验证缩放模式"""
        if v is None:
            return v
        valid_modes = {'stretch', 'contain', 'cover', 'custom'}
        if v not in valid_modes:
            raise ValueError(f"不支持的缩放模式: {v}，支持的模式: {', '.join(valid_modes)}")
        return v
    
    @model_validator(mode='after')
    def validate_custom_options(self):
        """验证自定义模式配置（缺少时自愈回退为 contain，避免直接抛 422 终止批次）"""
        if self.resize_mode == 'custom':
            if self.custom_options is None:
                logger.warning("SmartObjectConfig 中 resize_mode='custom' 但未提供 custom_options，自动降级为 'contain'")
                self.resize_mode = 'contain'
        return self


class ColorLayerConfig(BaseModel):
    """单个颜色控制图层配置"""
    layer_name: Optional[str] = Field(
        None,
        description="颜色控制图层名称（可选，不指定则优先按路径匹配）",
        example="Deskmat Color"
    )
    layer_path: Optional[str] = Field(
        None,
        description="颜色控制图层完整路径（推荐）",
        example="画板 1/Deskmat/Deskmat Color"
    )
    color: str = Field(
        ...,
        description="目标颜色，支持 #RRGGBB 或 #RGB",
        example="#FFFFFF"
    )

    @validator('color')
    def validate_color(cls, v):
        normalized = str(v or '').strip()
        if normalized.startswith('#'):
            normalized = normalized[1:]
        if len(normalized) == 3:
            normalized = ''.join(ch * 2 for ch in normalized)
        if len(normalized) != 6:
            raise ValueError("颜色必须是 #RRGGBB 或 #RGB 格式")
        int(normalized, 16)
        return f"#{normalized.upper()}"

    @model_validator(mode='after')
    def validate_reference(self):
        return self


class DefaultOptions(BaseModel):
    """全局默认配置"""
    resize_mode: str = Field(
        "contain",
        description="默认图片缩放模式",
        example="contain"
    )
    custom_options: Optional[CustomOptions] = Field(
        None,
        description="默认自定义模式配置（仅当 resize_mode='custom' 时有效）",
        example=None
    )
    background_image_path: Optional[str] = Field(
        None,
        description="默认背景图路径。smart_objects 未单独指定时使用，仅在最终 resize_mode 为 contain 时生效。",
        example=r"D:\images\background.jpg"
    )
    tile_size: int = Field(
        512,
        ge=64,
        le=2048,
        description="默认图片缩放分块尺寸",
        example=512
    )
    rotation: float = Field(
        0,
        ge=-360,
        le=360,
        description="默认旋转角度（度），在裁剪/缩放之前旋转原图。0=不旋转。",
        example=0
    )
    
    @validator('resize_mode')
    def validate_resize_mode(cls, v):
        """验证缩放模式"""
        valid_modes = {'stretch', 'contain', 'cover', 'custom'}
        if v not in valid_modes:
            raise ValueError(f"不支持的缩放模式: {v}，支持的模式: {', '.join(valid_modes)}")
        return v

    @validator('background_image_path')
    def validate_background_image(cls, v):
        if v is None or not str(v).strip():
            return None
        path = Path(v)
        valid_extensions = SUPPORTED_IMAGE_EXTENSIONS
        if path.suffix.lower() not in valid_extensions:
            raise ValueError(f"不支持的背景图片格式: {v}，支持的格式: {', '.join(valid_extensions)}")
        return str(v).strip()


class OverlaySize(BaseModel):
    """贴片尺寸配置（height 可省略 = 按宽等比）"""
    width: float = Field(..., gt=0, description="宽度", example=15)
    height: Optional[float] = Field(None, gt=0, description="高度（省略则按宽等比）", example=None)
    unit: str = Field("px", description="单位：'px'（像素）或 '%'（百分比）", example="%")

    @validator('unit')
    def validate_unit(cls, v):
        if v not in {'px', '%'}:
            raise ValueError(f"单位必须是 'px' 或 '%'，当前值: {v}")
        return v


class OverlayImageConfig(BaseModel):
    """导出后贴片（徽章）图片配置"""
    image_path: str = Field(
        ...,
        description="贴片图片路径（建议带透明通道的 PNG）",
        example=r"D:\badges\sale.png"
    )
    position: Optional[Position] = Field(
        None,
        description="贴片左上角在成品图上的位置（可选，默认左上角 0,0）",
        example={"x": 82, "y": 4, "unit": "%"}
    )
    size: Optional[OverlaySize] = Field(
        None,
        description=(
            "贴片尺寸（可选）。只给 width 时高度按原图等比；"
            "width/height 都给则按给定值缩放；省略则使用贴片原图分辨率"
        ),
        example={"width": 15, "unit": "%"}
    )
    opacity: float = Field(
        100,
        ge=0,
        le=100,
        description="透明度 0-100，默认 100（不透明）",
        example=100
    )

    @validator('image_path')
    def validate_image(cls, v):
        path = Path(v)
        valid_extensions = SUPPORTED_IMAGE_EXTENSIONS
        if path.suffix.lower() not in valid_extensions:
            raise ValueError(f"不支持的贴片图片格式: {v}，支持的格式: {', '.join(valid_extensions)}")
        return v


class OverlayConfig(BaseModel):
    """单个画板（根图层）的贴片配置"""
    artboard: Union[int, str] = Field(
        ...,
        description=(
            "目标画板：数字 = 第 N 张（从 1 起，对齐导出文件名 artboard1/2/3）；"
            "字符串 = 根图层名称精确匹配"
        ),
        example=1
    )
    images: List[OverlayImageConfig] = Field(
        default_factory=list,
        description="该画板上的贴片列表，按数组顺序从下往上叠（后面的盖住前面的）",
        example=[]
    )

    @validator('artboard', pre=True)
    def validate_artboard(cls, v):
        if isinstance(v, bool):
            raise ValueError("artboard 不能是布尔值")
        if isinstance(v, int):
            if v < 1:
                raise ValueError(f"artboard 序号从 1 开始，当前值: {v}")
            return v
        if isinstance(v, str):
            name = v.strip()
            if not name:
                raise ValueError("artboard 图层名不能为空")
            return name
        raise ValueError(f"artboard 必须是数字或字符串，当前值: {v}")


class ProcessRequest(BaseModel):
    """处理请求模型（支持新旧两种格式）"""
    psd_path: str = Field(
        ...,
        description="PSD 套图文件路径",
        example=r"D:\templates\template.psd"
    )
    # ========== 新格式：支持多个智能对象 ==========
    smart_objects: Optional[list[SmartObjectConfig]] = Field(
        None,
        description="""
        智能对象配置数组（新格式，推荐使用）
        
        **使用说明**：
        - 如果提供了此字段，将使用新格式处理多个智能对象
        - 每个智能对象可以单独配置图片路径、缩放模式等参数
        - 如果数组只有一个配置，但 PSD 中有多个智能对象，会自动复用该配置
        - 如果数组配置数量少于智能对象数量，会循环复用配置
        
        **配置复用规则**：
        - 如果 smart_objects 数组只有 1 个配置，会复用给所有找到的智能对象
        - 如果 smart_objects 数组有多个配置，按顺序匹配智能对象
        - 如果某个智能对象指定了 smart_object_name，优先按名称匹配
        
        **示例**：
        ```json
        {
          "smart_objects": [
            {
              "smart_object_name": "左图",
              "image_path": "D:\\images\\left.png",
              "resize_mode": "custom",
              "custom_options": {...}
            },
            {
              "smart_object_name": "右图",
              "image_path": "D:\\images\\right.png",
              "resize_mode": "cover"
            }
          ]
        }
        ```
        """,
        example=None
    )
    color_layers: Optional[list[ColorLayerConfig]] = Field(
        None,
        description="""
        颜色控制图层配置数组（与 smart_objects 同级）

        **使用说明**：
        - 该能力当前已临时停用，传入后会被忽略
        - 保留字段仅用于兼容旧调用方，避免请求结构报错
        - 后续恢复时再重新启用颜色图层处理

        **示例**：
        ```json
        {
          "color_layers": [
            {
              "layer_path": "画板 1/Deskmat/Deskmat Color",
              "color": "#1F1F1F"
            }
          ]
        }
        ```
        """,
        example=None
    )
    defaults: Optional[DefaultOptions] = Field(
        None,
        description="""
        全局默认配置（仅当使用 smart_objects 时有效）
        
        **作用**：为 smart_objects 中的配置提供默认值
        
        **使用说明**：
        - 如果 smart_objects 中某个配置未指定 resize_mode，使用 defaults.resize_mode
        - 如果 smart_objects 中某个配置未指定 tile_size，使用 defaults.tile_size
        - 如果 smart_objects 中某个配置未指定 custom_options，使用 defaults.custom_options
        
        **示例**：
        ```json
        {
          "defaults": {
            "resize_mode": "contain",
            "tile_size": 512
          },
          "smart_objects": [
            {
              "image_path": "D:\\images\\img1.png"
              // resize_mode 和 tile_size 会使用 defaults 中的值
            }
          ]
        }
        ```
        """,
        example=None
    )
    # ========== 导出后贴片（徽章） ==========
    overlays: Optional[list[OverlayConfig]] = Field(
        None,
        description="""
        导出后贴片（徽章）配置数组（可选）

        **作用**：所有智能对象处理完成、按根图层导出成品图后，再把贴片叠到成品图**最上层**。
        与 `background_image_path`（作用于智能对象内容、垫在下面）不同，本字段只影响最终导出的图片。

        **使用说明**：
        - 一条配置对应一个画板（根图层）：`artboard` 指定目标，`images` 是该画板上的贴片列表
        - 不在 `overlays` 中出现的画板 = 不贴任何贴片
        - `images` 数组按顺序从下往上叠（后面的盖住前面的）
        - 支持多个贴片、不同画板贴不同贴片

        **artboard 取值**：
        - 数字：第 N 张（从 1 起，对齐导出文件名中的 artboard1/2/3）
        - 字符串：根图层名称精确匹配

        **示例**：只给第 1、3 张贴促销角标
        ```json
        {
          "overlays": [
            {
              "artboard": 1,
              "images": [
                {
                  "image_path": "D:\\\\badges\\\\sale.png",
                  "position": {"x": 82, "y": 4, "unit": "%"},
                  "size": {"width": 15, "unit": "%"}
                }
              ]
            },
            {
              "artboard": 3,
              "images": [
                {
                  "image_path": "D:\\\\badges\\\\sale.png",
                  "position": {"x": 82, "y": 4, "unit": "%"},
                  "size": {"width": 15, "unit": "%"}
                }
              ]
            }
          ]
        }
        ```
        """,
        example=None
    )
    # ========== 旧格式：向后兼容（单个智能对象） ==========
    image_path: Optional[str] = Field(
        None,
        description="""
        素材图片路径（旧格式，向后兼容）
        
        **注意**：如果提供了 smart_objects，此字段会被忽略
        如果未提供 smart_objects，则使用此字段（旧格式）
        """,
        example=r"D:\images\image.jpg"
    )
    background_image_path: Optional[str] = Field(
        None,
        description="背景图片路径（旧格式，向后兼容）。仅在 resize_mode='contain' 时生效。",
        example=r"D:\images\background.jpg"
    )
    export_dir: Optional[str] = Field(
        None,
        description="导出目录路径（可选，不指定则使用服务启动文件同级目录下的 output 目录）",
        example=r"D:\output"
    )
    smart_object_name: Optional[str] = Field(
        None,
        description="智能对象图层名称（可选，不指定则替换第一个找到的）",
        example="图片"
    )
    output_filename: Optional[str] = Field(
        None,
        description="导出文件名（可选，默认使用 PSD文件名_export.png）。注意：实际文件名会自动添加时间戳以确保唯一性，防止文件被覆盖",
        example="result.png"
    )
    tile_size: int = Field(
        512,
        ge=64,
        le=2048,
        description="""
        图片缩放分块尺寸（64-2048，默认512）
        
        **作用**：控制图片缩放时的分块处理大小，用于降低内存占用。
        
        **工作原理**：
        - 将大图片分成多个小块进行处理
        - 每个块的大小 = tile_size x tile_size 像素
        - 逐个处理每个块，处理完立即释放内存
        
        **推荐值**：
        - 512（默认）：适合大多数情况
        - 1024：适合中等大小图片（2000-5000像素）
        - 2048：适合超大图片（>5000像素）
        - 256：内存受限环境
        
        **性能影响**：
        - 较小值：内存占用更低，但处理时间稍长
        - 较大值：处理速度更快，但内存占用稍高
        """,
        example=512
    )
    resize_mode: str = Field(
        "contain",
        description="""
        图片缩放模式（默认 "contain"）
        
        **作用**：控制当素材图片与智能对象比例不一致时的处理方式。
        
        **可选值**：
        
        - **"stretch"**：拉伸填充模式
          - 不保持宽高比
          - 图片会被强制拉伸到智能对象的尺寸
          - ⚠️ **会变形**，可能导致图片看起来被压缩或拉伸
        
        - **"contain"**（推荐，默认）：完整显示模式
          - 保持图片宽高比
          - 完整显示整张图片
          - 如果比例不匹配，留白区域使用透明背景
          - ✅ **不会变形**，图片保持原始比例
          - 注意：透明背景会保存为 PNG 格式
        
        - **"cover"**：填充覆盖模式
          - 保持图片宽高比
          - 填充整个智能对象区域
          - 如果比例不匹配，会裁剪图片边缘部分
          - ✅ **不会变形**，但可能丢失部分内容
        
        - **"custom"**：自定义模式
          - 精确控制素材图在智能对象中的位置和尺寸
          - 支持像素（px）和百分比（%）单位
          - 可选择是否保持宽高比
          - 需要提供 `custom_options` 参数
          - 详见 `custom_options` 字段说明
        
        **使用建议**：
        - 大多数情况：使用 "contain"（默认），保证图片不变形
        - 需要填满区域且可以接受裁剪：使用 "cover"
        - 明确需要变形效果：使用 "stretch"（不推荐）
        - 需要精确控制位置和尺寸：使用 "custom"
        
        **示例场景**：
        - 智能对象 1000x1000，素材图 800x1200（竖图）
          - "contain": 图片完整显示，上下留白区域为透明背景
          - "cover": 图片填满，左右会被裁剪
          - "stretch": 图片被压缩成正方形（变形）
          - "custom": 根据 custom_options 精确控制位置和尺寸
        """,
        example="contain"
    )
    custom_options: Optional[CustomOptions] = Field(
        None,
        description="""
        自定义模式配置（仅当 resize_mode="custom" 时必需）
        
        **使用说明**：
        - 当 `resize_mode="custom"` 时，此参数必须提供
        - 当 `resize_mode` 为其他值时，此参数会被忽略
        
        **配置项**：
        
        - **position**：位置配置
          - `x`: x 坐标（相对于智能对象左上角）
          - `y`: y 坐标（相对于智能对象左上角）
          - `unit`: 单位，"px"（像素）或 "%"（百分比），默认 "px"
        
        - **size**：尺寸配置
          - `width`: 宽度
          - `height`: 高度
          - `unit`: 单位，"px"（像素）或 "%"（百分比），默认 "px"
        
        - **child_resize_mode**：在指定区域内的缩放模式（默认 "contain"）
          - "cover"：铺满指定区域，居中裁剪（保持宽高比，可能裁剪）
          - "contain"：保持全部显示，在区域内居中（保持宽高比，可能有留白）
        
        **示例**：
        ```json
        {
          "resize_mode": "custom",
          "custom_options": {
            "position": {
              "x": 100,
              "y": 50,
              "unit": "px"
            },
            "size": {
              "width": 800,
              "height": 600,
              "unit": "px"
            },
            "child_resize_mode": "contain"
          }
        }
        ```
        
        **cover 模式示例**：
        ```json
        {
          "resize_mode": "custom",
          "custom_options": {
            "position": {
              "x": 0,
              "y": 0,
              "unit": "px"
            },
            "size": {
              "width": 800,
              "height": 600,
              "unit": "px"
            },
            "child_resize_mode": "cover"
          }
        }
        ```
        """,
        example=None
    )
    rotation: Optional[float] = Field(
        0,
        ge=-360,
        le=360,
        description="图片旋转角度（度），在裁剪/缩放之前旋转原图。0=不旋转，支持 90/180/270 或任意角度。",
        example=90
    )
    engine: Optional[str] = Field(
        "photoshop",
        description="""
        出图引擎（默认 "photoshop"）

        **可选值**：
        - **"photoshop"**（默认）：原有 Photoshop 链路，行为与历史版本完全一致
        - **"photon"**：Photon Studio 无 PS 链路，设备未安装 Photoshop 时使用

        两种引擎的入参（smart_objects / defaults / overlays / rotation 等）与出参完全一致。
        """,
        example="photoshop"
    )
    verbose: bool = Field(
        True,
        description="""
        是否显示详细信息（默认True）
        
        **作用**：控制是否显示详细的处理过程日志。
        
        **verbose=true**（默认）：
        - 显示素材图信息（尺寸、格式、大小等）
        - 显示 PSD 文件信息（尺寸、分辨率、图层等）
        - 显示智能对象详细信息（名称、尺寸、位置等）
        - 显示处理过程的每个步骤
        - 显示验证信息
        
        **verbose=false**（静默模式）：
        - 只显示关键信息（开始、完成、错误）
        - 减少日志输出
        - 适合生产环境或批量处理
        
        **使用建议**：
        - 调试时：使用 true，便于排查问题
        - 生产环境：使用 false，减少日志干扰
        """,
        example=True
    )
    
    class Config:
        json_schema_extra = {
            "example":  {
                            "defaults": {
                            "resize_mode": "contain",
                            "tile_size": 512
                            },
                            "output_filename": "result.png",
                            "psd_path": "D:\\freepik\\双相框可用\\7484117.psd",
                            "smart_objects": [
                            {
                                "custom_options": {
                                "position": {
                                    "unit": "px",
                                    "x": 100,
                                    "y": 50
                                },
                                "size": {
                                    "height": 600,
                                    "unit": "px",
                                    "width": 800
                                },
                                "child_resize_mode": "contain"
                                },
                                "image_path": "D:\\workspace\\yishe-ps\\examples\\re.jpg",
                                "resize_mode": "custom",
                                "smart_object_name": "左图",
                                "tile_size": 512
                            },
                            {
                                "image_path": "D:\\workspace\\yishe-ps\\examples\\sq.jpg",
                                "resize_mode": "cover",
                                "smart_object_name": "右图",
                                "tile_size": 1024
                            }
                            ],
                            "verbose": True
                        }
        }
    
    @validator('engine')
    def validate_engine(cls, v):
        """出图引擎归一化；未知引擎直接报错，避免静默走错链路。"""
        normalized = str(v or "photoshop").strip().lower()
        if normalized not in {"photoshop", "photon"}:
            raise ValueError(f"不支持的 engine: {v}（可选 photoshop / photon）")
        return normalized

    @validator('psd_path')
    def validate_psd_path_exists(cls, v):
        """验证 PSD 文件路径是否存在"""
        path = Path(v)
        if not path.exists():
            raise ValueError(f"PSD 文件路径不存在: {v}")
        return str(path.absolute())
    
    @validator('image_path')
    def validate_image_path(cls, v):
        """验证图片文件路径（仅当使用旧格式时，v 不为 None）"""
        # 如果 v 为 None，说明使用新格式，跳过验证
        if v is None:
            return v
        path = Path(v)
        if not path.exists():
            raise ValueError(f"图片文件路径不存在: {v}")
        return str(path.absolute())

    @validator('background_image_path')
    def validate_background_image_path(cls, v):
        """验证旧格式背景图片文件路径（可选）。"""
        if v is None or not str(v).strip():
            return None
        path = Path(v)
        if not path.exists():
            raise ValueError(f"背景图片文件路径不存在: {v}")
        return str(path.absolute())
    
    @validator('export_dir')
    def validate_export_dir(cls, v):
        """验证导出目录（允许不存在，会自动创建）"""
        # 如果为 None，返回 None（将使用默认路径）
        if v is None:
            return None
        path = Path(v)
        # 检查是否是文件路径（不应该有扩展名）
        if path.suffix:
            raise ValueError(f"export_dir 必须是目录路径，不能是文件: {v}")
        # 如果目录不存在，尝试创建（检查父目录是否存在）
        if not path.exists():
            # 检查父目录是否存在
            parent = path.parent
            if parent != path and not parent.exists():
                raise ValueError(f"无法创建导出目录，父目录不存在: {v}")
            # 尝试创建目录以验证权限
            try:
                path.mkdir(parents=True, exist_ok=True)
            except PermissionError:
                raise ValueError(f"没有权限创建导出目录: {v}")
            except Exception as e:
                raise ValueError(f"无法创建导出目录: {v}, 错误: {e}")
        # 检查是否有写入权限
        if not os.access(path, os.W_OK):
            raise ValueError(f"导出目录没有写入权限: {v}")
        return str(path.absolute())
    
    @validator('psd_path')
    def validate_psd(cls, v):
        """验证 PSD 文件"""
        path = Path(v)
        if path.suffix.lower() != '.psd':
            raise ValueError(f"文件必须是 PSD 格式: {v}")
        return v
    
    @validator('image_path')
    def validate_image(cls, v):
        """验证图片文件"""
        if v is None:
            return v
        path = Path(v)
        valid_extensions = SUPPORTED_IMAGE_EXTENSIONS
        if path.suffix.lower() not in valid_extensions:
            raise ValueError(f"不支持的图片格式: {v}，支持的格式: {', '.join(valid_extensions)}")
        return v

    @validator('background_image_path')
    def validate_background_image(cls, v):
        """验证旧格式背景图片文件格式。"""
        if v is None:
            return v
        path = Path(v)
        valid_extensions = SUPPORTED_IMAGE_EXTENSIONS
        if path.suffix.lower() not in valid_extensions:
            raise ValueError(f"不支持的背景图片格式: {v}，支持的格式: {', '.join(valid_extensions)}")
        return v
    
    @validator('resize_mode')
    def validate_resize_mode(cls, v):
        """验证缩放模式"""
        valid_modes = {'stretch', 'contain', 'cover', 'custom'}
        if v not in valid_modes:
            raise ValueError(f"不支持的缩放模式: {v}，支持的模式: {', '.join(valid_modes)}")
        return v
    
    @model_validator(mode='after')
    def validate_custom_options(self):
        """验证自定义模式配置"""
        if self.resize_mode == 'custom':
            if self.custom_options is None:
                raise ValueError("当 resize_mode='custom' 时，custom_options 必须提供")
        # 非 custom 模式时，custom_options 会被忽略，允许为 None 或提供
        
        return self
    
    @model_validator(mode='after')
    def validate_request_format(self):
        """验证请求格式：确保新旧格式的兼容性"""
        # 如果提供了 smart_objects，使用新格式
        if self.smart_objects is not None:
            if len(self.smart_objects) == 0:
                raise ValueError("smart_objects 数组不能为空，至少需要提供一个配置")
            # 新格式：确保 defaults 的 resize_mode 和 custom_options 匹配
            if self.defaults and self.defaults.resize_mode == 'custom':
                if self.defaults.custom_options is None:
                    raise ValueError("当 defaults.resize_mode='custom' 时，defaults.custom_options 必须提供")
            return self
        
        # 如果未提供 smart_objects，使用旧格式，必须提供 image_path
        if self.image_path is None:
            raise ValueError("必须提供 image_path（旧格式）或 smart_objects（新格式）之一")
        
        return self


class ProcessResponse(BaseModel):
    """处理响应模型"""
    success: bool = Field(..., description="是否成功")
    message: str = Field(..., description="响应消息")
    data: Optional[dict] = Field(None, description="响应数据")
    timestamp: str = Field(..., description="处理时间戳")
    
    class Config:
        json_schema_extra = {
            "example": {
                "success": True,
                "message": "处理成功",
                "data": {
                    "export_path": r"D:\output\result.png",
                    "export_file": "result.png",
                    "export_dir": r"D:\output",
                    "file_size": 1234567,
                    "file_size_mb": 1.18,
                    "processing_time": 5.23,
                    "processing_time_formatted": "5.23秒"
                },
                "timestamp": "2024-01-01T12:00:00"
            }
        }


class HealthResponse(BaseModel):
    """健康检查响应模型"""
    status: str = Field(..., description="服务状态")
    version: str = Field(..., description="服务版本")
    timestamp: str = Field(..., description="检查时间")
    features: Optional[List[str]] = Field(default=None, description="支持的功能特性列表")
    capabilities: Optional[Dict[str, Any]] = Field(default=None, description="详细功能能力描述")
    engines: Optional[Dict[str, Any]] = Field(default=None, description="出图引擎状态（photoshop / photon）")


class PhotoshopStatusRequest(BaseModel):
    """Photoshop 状态检测请求模型"""
    test_connection: bool = Field(
        False,
        description="""
        是否测试 Photoshop COM 连接（默认 False）
        
        **作用**：控制是否进行实际的 COM 连接测试。
        
        **test_connection=false**（默认，快速模式）：
        - 只检查进程是否运行
        - 检查 COM 接口是否注册
        - 不进行实际连接测试
        - ⚡ **速度快**，适合频繁检查
        
        **test_connection=true**（完整模式）：
        - 执行所有基础检查
        - 额外进行实际的 COM 连接测试
        - 验证 Photoshop 是否真正可用
        - ⏱️ **速度较慢**（需要几秒），但更准确
        - 适合在开始处理前确认 PS 完全可用
        
        **使用建议**：
        - 日常监控：使用 false（快速）
        - 处理前检查：使用 true（确保可用）
        """,
        example=False
    )


class PhotoshopStatusResponse(BaseModel):
    """Photoshop 状态检测响应模型"""
    is_running: bool = Field(..., description="Photoshop 进程是否运行")
    is_available: bool = Field(..., description="Photoshop 是否可用（运行且可连接）")
    executable_path: Optional[str] = Field(None, description="Photoshop 可执行文件路径")
    com_registered: bool = Field(..., description="COM 接口是否注册")
    connection_test: Optional[dict] = Field(None, description="连接测试结果（如果 test_connection=true）")
    diagnostics: str = Field(..., description="诊断信息")
    timestamp: str = Field(..., description="检测时间戳")
    
    class Config:
        json_schema_extra = {
            "example": {
                "is_running": True,
                "is_available": True,
                "executable_path": r"C:\Program Files\Adobe\Adobe Photoshop 2024\Photoshop.exe",
                "com_registered": True,
                "connection_test": {
                    "success": True,
                    "error": None,
                    "version": "25.0.0"
                },
                "diagnostics": "✅ Photoshop 进程正在运行\n✅ Photoshop COM 接口已注册\n✅ 找到 Photoshop 可执行文件: C:\\Program Files\\Adobe\\Adobe Photoshop 2024\\Photoshop.exe",
                "timestamp": "2024-01-01T12:00:00"
            }
        }


class PhotonStatusResponse(BaseModel):
    """Photon Studio 状态检测响应模型"""
    is_available: bool = Field(..., description="Photon 出图引擎是否可用（CLI 已安装；真正出图时才按需启动 Photon）")
    installed: bool = Field(False, description="本机是否已安装 Photon CLI")
    cli_path: Optional[str] = Field(None, description="Photon CLI 可执行文件路径")
    version: Optional[str] = Field(None, description="Photon CLI 版本")
    error: Optional[str] = Field(None, description="不可用时的原因")
    timestamp: str = Field(..., description="检测时间戳")


class SmartObjectInfo(BaseModel):
    """智能对象信息模型"""
    name: str = Field(..., description="智能对象名称")
    path: str = Field(..., description="智能对象完整路径（包含父图层）")
    visible: bool = Field(..., description="是否可见")
    opacity: float = Field(..., description="不透明度（0.0-1.0）")
    blend_mode: str = Field(..., description="混合模式")
    position: dict = Field(..., description="位置信息（x, y, left, top, right, bottom）")
    size: dict = Field(..., description="尺寸信息（width, height, aspect_ratio）")
    bounds: Optional[dict] = Field(None, description="边界框信息")
    smart_object: Optional[dict] = Field(None, description="智能对象特定信息")
    transform: Optional[dict] = Field(None, description="变换矩阵信息")
    has_effects: bool = Field(..., description="是否有图层效果")
    effects: Optional[list] = Field(None, description="图层效果列表")
    has_mask: bool = Field(..., description="是否有图层蒙版")
    mask: Optional[dict] = Field(None, description="图层蒙版信息")


class PSDAnalysisRequest(BaseModel):
    """PSD 分析请求模型"""
    psd_path: str = Field(
        ...,
        description="PSD 文件路径",
        example=r"D:\templates\template.psd"
    )
    
    @validator('psd_path')
    def validate_psd_path(cls, v):
        """验证 PSD 文件路径"""
        path = Path(v)
        if not path.exists():
            raise ValueError(f"PSD 文件不存在: {v}")
        if path.suffix.lower() != '.psd':
            raise ValueError(f"文件必须是 PSD 格式: {v}")
        return str(path.absolute())


class PSDAnalysisResponse(BaseModel):
    """PSD 分析响应模型"""
    file_info: dict = Field(..., description="文件基本信息")
    document_info: dict = Field(..., description="文档信息（尺寸、分辨率等）")
    smart_objects: list = Field(..., description="智能对象列表（详细信息）")
    statistics: dict = Field(..., description="统计信息")
    layer_structure: list = Field(..., description="图层树结构（含层级、可见性、类型等）")
    artboards: list = Field(..., description="画板列表（包含每个画板的尺寸、位置和智能对象）")
    timestamp: str = Field(..., description="分析时间戳")
    
    class Config:
        json_schema_extra = {
            "example": {
                "file_info": {
                    "file_path": r"D:\templates\template.psd",
                    "file_name": "template.psd",
                    "file_size": 12345678,
                    "file_size_mb": 11.78
                },
                "document_info": {
                    "width": 1920,
                    "height": 1080,
                    "color_mode": "RGB",
                    "depth": 8,
                    "channels": 3,
                    "resolution": {
                        "horizontal": 72.0,
                        "vertical": 72.0,
                        "unit": "pixels/inch"
                    }
                },
                "smart_objects": [
                    {
                        "name": "图片",
                        "path": "图片",
                        "visible": True,
                        "opacity": 1.0,
                        "blend_mode": "normal",
                        "position": {
                            "x": 100,
                            "y": 50,
                            "left": 100,
                            "top": 50,
                            "right": 900,
                            "bottom": 650
                        },
                        "size": {
                            "width": 800,
                            "height": 600,
                            "aspect_ratio": 1.3333
                        },
                        "bounds": {
                            "x1": 100,
                            "y1": 50,
                            "x2": 900,
                            "y2": 650
                        },
                        "smart_object": {
                            "unique_id": "12345",
                            "file_type": "embedded"
                        },
                        "has_effects": False,
                        "has_mask": False
                    }
                ],
                "statistics": {
                    "total_smart_objects": 1,
                    "total_layers": 5,
                    "has_smart_objects": True
                },
                "layer_structure": [
                    {
                        "name": "组1",
                        "path": "组1",
                        "type": "group",
                        "visible": True,
                        "opacity": 1.0,
                        "blend_mode": "normal",
                        "depth": 0,
                        "children": [
                            {
                                "name": "图片",
                                "path": "组1/图片",
                                "type": "smart_object",
                                "visible": True,
                                "opacity": 1.0,
                                "blend_mode": "normal",
                                "depth": 1,
                                "children": []
                            }
                        ]
                    }
                ],
                "timestamp": "2024-01-01T12:00:00"
            }
        }


SERVICE_VERSION = "1.2.267"

SERVICE_FEATURES = [
    "rotation",
    "multi_smart_objects",
    "background_image",
    "custom_options",
    "unbuffered_logging",
    "photon_engine",
]

SERVICE_CAPABILITIES = {
    "rotation": {
        "supported": True,
        "description": "支持在裁剪/缩放前旋转素材原图 (-360° ~ 360°)",
        "scope": ["smart_objects[].rotation", "defaults.rotation", "root.rotation"],
        "unit": "degrees",
        "range": [-360, 360],
        "clockwise": True,
    },
    "multi_smart_objects": {
        "supported": True,
        "description": "支持单个 PSD 模板内匹配与替换多个智能对象图层",
    },
    "background_image": {
        "supported": True,
        "description": "contain 模式下支持铺满底图背景合成",
    },
    "custom_options": {
        "supported": True,
        "description": "精确指定素材放置坐标、尺寸与内部缩放模式",
    },
    "unbuffered_logging": {
        "supported": True,
        "description": "标准输出已开启行缓冲与自动冲刷，实时记录处理日志",
    },
}

SUPPORTED_PARAMETERS = {
    "root": [
        "psd_path (string, 必需): PSD 文件绝对路径",
        "engine (string, 可选): 出图引擎 photoshop(默认) / photon",
        "smart_objects (array, 可选): 智能对象配置列表",
        "defaults (object, 可选): 默认配置参数 (resize_mode, rotation, tile_size)",
        "export_dir (string, 可选): 导出目录路径",
        "output_filename (string, 可选): 导出文件名",
        "rotation (float, 可选): 全局旋转角度 (-360~360)",
        "verbose (bool, 可选): 是否打印详细过程日志",
        "image_path (string, 兼容单图模式): 素材图片路径",
        "resize_mode (string, 兼容单图模式): 缩放模式",
        "tile_size (int, 兼容单图模式): 分块尺寸",
    ],
    "smart_objects[]": [
        "image_path (string, 必需): 素材图片绝对路径",
        "smart_object_name (string, 可选): 目标智能对象图层名称（精确或包含匹配）",
        "rotation (float, 可选, 推荐): 顺时针旋转角度 (-360° ~ 360°)",
        "resize_mode (string, 可选): contain / cover / stretch / custom",
        "tile_size (int, 可选): 图片处理分块尺寸 (64 ~ 2048)",
        "background_image_path (string, 可选): contain 模式下背景图绝对路径",
        "custom_options (object, 可选): 自定义模式下的 position 与 size",
    ],
    "defaults": [
        "resize_mode (string, 可选): 默认缩放模式",
        "rotation (float, 可选): 默认旋转角度",
        "tile_size (int, 可选): 默认分块尺寸",
        "background_image_path (string, 可选): 默认背景图",
        "custom_options (object, 可选): 默认自定义配置",
    ],
}


def render_status_dashboard_html() -> str:
    """生成极简风格的易设 PS 自动化服务状态看板 HTML"""
    pid = os.getpid()
    now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>yishe-ps-automation</title>
  <style>
    * {{ box-sizing: border-box; margin: 0; padding: 0; }}
    body {{
      background: #0d0e11;
      color: #d1d5db;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      padding: 40px 24px;
      line-height: 1.6;
    }}
    .container {{
      max-width: 620px;
      margin: 0 auto;
    }}
    .header {{
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 14px;
      border-bottom: 1px solid #1f232b;
      margin-bottom: 24px;
    }}
    .title {{
      font-size: 15px;
      font-weight: 600;
      color: #f3f4f6;
    }}
    .status {{
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      color: #34d399;
    }}
    .status-dot {{
      width: 6px;
      height: 6px;
      background: #10b981;
      border-radius: 50%;
    }}
    .section-label {{
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: #6b7280;
      margin: 20px 0 8px 0;
    }}
    .table {{
      width: 100%;
      border: 1px solid #1f232b;
      border-radius: 6px;
      background: #12151b;
      font-size: 13px;
      border-collapse: collapse;
      overflow: hidden;
    }}
    .table tr {{
      border-bottom: 1px solid #1a1e26;
    }}
    .table tr:last-child {{
      border-bottom: none;
    }}
    .table td {{
      padding: 8px 14px;
      vertical-align: middle;
    }}
    .table td.k {{
      color: #9ca3af;
      width: 140px;
      white-space: nowrap;
    }}
    .table td.v {{
      color: #e5e7eb;
    }}
    .tag {{
      display: inline-block;
      padding: 1px 6px;
      background: rgba(16, 185, 129, 0.12);
      color: #34d399;
      border-radius: 4px;
      font-size: 11px;
      margin-left: 6px;
    }}
    .links {{
      display: flex;
      gap: 16px;
      margin-top: 24px;
      font-size: 12px;
    }}
    .links a {{
      color: #60a5fa;
      text-decoration: none;
    }}
    .links a:hover {{
      text-decoration: underline;
    }}
    .hint {{
      margin-top: 28px;
      font-size: 11px;
      color: #4b5563;
    }}
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="title">yishe-ps-automation</div>
      <div class="status">
        <span class="status-dot"></span> ONLINE
      </div>
    </div>

    <div class="section-label">Instance</div>
    <table class="table">
      <tr><td class="k">version</td><td class="v">v{SERVICE_VERSION}</td></tr>
      <tr><td class="k">port</td><td class="v">1595</td></tr>
      <tr><td class="k">pid</td><td class="v">{pid}</td></tr>
      <tr><td class="k">time</td><td class="v">{now_str}</td></tr>
    </table>

    <div class="section-label">Capabilities</div>
    <table class="table">
      <tr><td class="k">rotation</td><td class="v">supported (-360° ~ 360°) <span class="tag">active</span></td></tr>
      <tr><td class="k">smart_objects</td><td class="v">multi-slot matching</td></tr>
      <tr><td class="k">background_image</td><td class="v">contain-with-cover synthesis</td></tr>
      <tr><td class="k">custom_options</td><td class="v">position & size override</td></tr>
      <tr><td class="k">line_buffering</td><td class="v">enabled (realtime flush)</td></tr>
    </table>

    <div class="links">
      <a href="/docs">/docs</a>
      <a href="/health">/health</a>
      <a href="/photoshopStatus">/photoshopStatus</a>
      <a href="/photonStatus">/photonStatus</a>
    </div>

    <div class="hint">
      Tip: API client requests receive JSON status automatically.
    </div>
  </div>
</body>
</html>
"""


# ========== 出图引擎分发 ==========

def _ensure_desktop_writable(path: Path) -> None:
    """服务以 root 启动时，把导出目录交给桌面用户，否则 Photon/Photoshop 无法写入。"""
    if os.name == "nt" or not hasattr(os, "geteuid") or os.geteuid() != 0:
        return

    target_uid = target_gid = None
    sudo_uid = (os.environ.get("SUDO_UID") or "").strip()
    sudo_gid = (os.environ.get("SUDO_GID") or "").strip()
    if sudo_uid.isdigit():
        target_uid = int(sudo_uid)
        target_gid = int(sudo_gid) if sudo_gid.isdigit() else target_uid
    else:
        try:
            parent_stat = path.parent.stat()
            target_uid, target_gid = parent_stat.st_uid, parent_stat.st_gid
        except OSError:
            pass

    try:
        if target_uid is not None:
            os.chown(path, target_uid, target_gid)
        os.chmod(path, 0o775)
    except OSError as exc:
        print(f"⚠️ API层: 调整导出目录权限失败（{path}）: {exc}")
        try:
            os.chmod(path, 0o777)
        except OSError:
            pass


def _prepare_export_dir(raw_dir: Optional[str]) -> str:
    """把客户端传来的导出目录转换成当前系统可用、且桌面端应用可写的目录。

    兼容 macOS/Linux 上收到 Windows 风格路径（\\Users\\xx、C:\\Users\\xx）的情况：
    反斜杠会被当作普通字符，最终导出到安装目录下的同名“怪目录”，Photon 也无法写入。
    """
    value = str(raw_dir or "").strip() or str(DEFAULT_EXPORT_DIR)
    if os.name != "nt":
        value = value.replace("\\", "/")
        value = re.sub(r"^[A-Za-z]:", "", value)

    try:
        path = Path(value).expanduser()
        path.mkdir(parents=True, exist_ok=True)
        _ensure_desktop_writable(path)
        return str(path)
    except OSError as exc:
        print(f"⚠️ API层: 导出目录不可用（{value}）: {exc}，回退到默认目录 {DEFAULT_EXPORT_DIR}")
        fallback = Path(DEFAULT_EXPORT_DIR).expanduser()
        fallback.mkdir(parents=True, exist_ok=True)
        _ensure_desktop_writable(fallback)
        return str(fallback)


def _dispatch_process_psd(engine: str, psd_path: str, config: dict):
    """按 engine 选链路。photoshop 分支的调用方式与历史版本完全一致。"""
    if engine == "photon":
        import contextlib
        import io as _io

        from src.engines.photon_engine import replace_and_export_psd_multi_photon

        print("🎨 API层: 使用 Photon 引擎出图（本机无需安装 Photoshop）")
        runner = lambda: replace_and_export_psd_multi_photon(  # noqa: E731
            psd_path=Path(psd_path),
            export_dir=Path(config["export_dir"]),
            smart_objects_config=config.get("smart_objects_config") or [],
            color_layer_configs=config.get("color_layer_configs") or [],
            output_filename=config.get("output_filename"),
            overlays=config.get("overlays"),
        )
        if not config.get("verbose", True):
            with contextlib.redirect_stdout(_io.StringIO()), contextlib.redirect_stderr(_io.StringIO()):
                return runner()
        return runner()

    return process_psd_with_image_multi(psd_path=psd_path, config=config)


_PHOTON_PROBE_CACHE: Dict[str, Any] = {"at": 0.0, "payload": None}
_PHOTON_PROBE_TTL_SECONDS = 300


def _probe_photon_status() -> dict:
    """被动探测本机 Photon Studio 是否已安装（带缓存）。

    这里只解析 CLI 路径与版本，绝不调用 session list/open 等命令：
    Photon CLI 在后台服务未运行时会自动拉起 Photon 应用，客户端空闲轮询
    状态时不应触发启动。真正出图时由 PhotonCli 按需启动 Photon。
    """
    import time

    cached = _PHOTON_PROBE_CACHE.get("payload")
    if cached is not None and time.time() - float(_PHOTON_PROBE_CACHE.get("at") or 0) < _PHOTON_PROBE_TTL_SECONDS:
        return cached

    payload: Dict[str, Any] = {
        "is_available": False,
        "installed": False,
        "cli_path": None,
        "version": None,
        "error": None,
    }
    try:
        from src.engines.photon_cli import PhotonCli

        cli = PhotonCli(default_timeout=30)
        # 先解析 CLI 路径：即使后续查询失败，也能让前端判断“Photon 已安装但不可执行”
        payload["cli_path"] = cli.cli_path
        payload["installed"] = True
        payload["version"] = cli.version()
        # 已安装且可执行即视为可用于出图（出图任务执行时再启动 Photon）
        payload["is_available"] = True
    except Exception as e:
        payload["error"] = str(e)

    _PHOTON_PROBE_CACHE["at"] = time.time()
    _PHOTON_PROBE_CACHE["payload"] = payload
    return payload


# ========== API 路由 ==========

@app.get(
    "/",
    tags=["基础"],
    summary="服务运行状态与特性看板",
    description="浏览器打开时展示可视化特性与版本诊断看板，API 客户端请求时返回详细状态与参数支持 JSON"
)
async def service_index(request: Request):
    """
    服务入口与状态看板
    - 浏览器直接访问 (Accept: text/html): 渲染可视化诊断看板页面
    - API / Curl 访问: 返回包含 version、capabilities、features、supported_parameters 的 JSON
    """
    accept = request.headers.get("accept", "")
    if "text/html" in accept:
        return HTMLResponse(content=render_status_dashboard_html(), status_code=200)

    return JSONResponse(content={
        "status": "healthy",
        "service": "yishe-ps-automation",
        "version": SERVICE_VERSION,
        "pid": os.getpid(),
        "features": SERVICE_FEATURES,
        "capabilities": SERVICE_CAPABILITIES,
        "supported_parameters": SUPPORTED_PARAMETERS,
        "endpoints": {
            "index": "/",
            "health": "/health",
            "docs": "/docs",
            "photoshopStatus": "/photoshopStatus",
            "photonStatus": "/photonStatus",
            "processPsd": "/processPsd"
        },
        "timestamp": datetime.now().isoformat()
    })


@app.get(
    "/health",
    response_model=HealthResponse,
    tags=["基础"],
    summary="健康检查",
    description="检查服务运行状态，包含当前支持的核心特性与能力"
)
async def health_check():
    """
    健康检查接口
    返回服务状态、版本、特性列表和时间戳
    """
    from fastapi.concurrency import run_in_threadpool

    photon_payload = await run_in_threadpool(_probe_photon_status)
    return HealthResponse(
        status="healthy",
        version=SERVICE_VERSION,
        features=SERVICE_FEATURES,
        capabilities=SERVICE_CAPABILITIES,
        engines={
            "photoshop": {"supported": True, "status_endpoint": "/photoshopStatus"},
            "photon": photon_payload,
        },
        timestamp=datetime.now().isoformat()
    )


@app.post(
    "/processPsd",
    response_model=ProcessResponse,
    tags=["处理"],
    summary="处理 PSD 文件（支持单个或多个智能对象）",
    description="""
    替换 PSD 中的智能对象并导出图片。

    **图片格式说明**：接受 jpg/jpeg/png/bmp/tiff/tif/webp；其中 WebP 会在进入 Photoshop/Photon 前统一转换为 PNG，
    避免 PS 直接处理 WebP 产生未知问题。

    **支持两种格式**：
    
    ### 1. 旧格式（向后兼容）：单个智能对象
    使用 `image_path`、`resize_mode` 等字段，适用于单个智能对象的场景。
    
    ### 2. 新格式（推荐）：多个智能对象
    使用 `smart_objects` 数组，支持为每个智能对象单独配置参数。
    
    **处理流程**：
    1. 打开 PSD 文件
    2. 查找智能对象图层
    3. 匹配配置和智能对象（按名称或按顺序）
    4. 逐个处理每个智能对象：
       - 打开智能对象文档
       - 缩放素材图片适配智能对象尺寸
       - 替换智能对象内容
       - 保存并关闭智能对象文档
    5. 导出主文档为 PNG 图片
    
    **新格式配置复用规则**：
    - 如果 `smart_objects` 数组只有 1 个配置，会复用给所有找到的智能对象
    - 如果 `smart_objects` 数组有多个配置，按顺序匹配智能对象
    - 如果某个配置指定了 `smart_object_name`，优先按名称匹配
    - 如果配置数量少于智能对象数量，会循环复用配置
    
    **参数说明**：
    
    **新格式参数**（推荐）：
    - `smart_objects`: 智能对象配置数组（必需，当使用新格式时）
      - 每个配置包含：`smart_object_name`（可选）、`image_path`（必需）、`resize_mode`（可选）、`custom_options`（可选）、`tile_size`（可选）
    - `defaults`: 全局默认配置（可选）
      - 当 `smart_objects` 中某个配置未指定参数时，使用此默认值
    
    **旧格式参数**（向后兼容）：
    - `image_path`: 素材图片路径（必需，当使用旧格式时）
    - `resize_mode`: 图片缩放模式（可选，默认 "contain"）
    - `custom_options`: 自定义模式配置（可选）
    - `tile_size`: 图片缩放分块尺寸（可选，默认512）
    - `smart_object_name`: 智能对象图层名称（可选）
    
    **通用参数**：
    - `psd_path`: PSD 套图文件路径（必需）
    - `export_dir`: 导出目录路径（可选，不指定则使用服务启动文件同级目录下的 output 目录）
    - `output_filename`: 导出文件名（可选，默认使用 `PSD文件名_export.png`）。注意：实际文件名会自动添加时间戳以确保唯一性，防止文件被覆盖
    - `verbose`: 是否显示详细信息（可选，默认true）
    
    **返回数据**：
    - `export_path`: 导出文件的完整路径
    - `export_file`: 导出文件名
    - `export_dir`: 导出目录
    - `file_size`: 文件大小（字节）
    - `file_size_mb`: 文件大小（MB）
    
    **使用示例**：
    
    1. **旧格式**（单个智能对象）：
    ```json
    {
      "psd_path": "D:\\template.psd",
      "image_path": "D:\\image.jpg",
      "resize_mode": "contain"
    }
    ```
    
    2. **新格式**（多个智能对象，每个单独配置）：
    ```json
    {
      "psd_path": "D:\\template.psd",
      "smart_objects": [
        {
          "smart_object_name": "左图",
          "image_path": "D:\\left.jpg",
          "resize_mode": "custom",
          "custom_options": {...}
        },
        {
          "smart_object_name": "右图",
          "image_path": "D:\\right.jpg",
          "resize_mode": "cover"
        }
      ]
    }
    ```
    
    3. **新格式**（单个配置复用给所有智能对象）：
    ```json
    {
      "psd_path": "D:\\template.psd",
      "smart_objects": [
        {
          "image_path": "D:\\image.jpg",
          "resize_mode": "custom",
          "custom_options": {...}
        }
      ]
    }
    ```
    """,
    response_description="处理结果，包含导出文件路径和相关信息"
)
async def process_psd(request: ProcessRequest, response: Response):
    """
    处理 PSD 文件：替换智能对象并导出
    
    详细说明请查看上方的 description。
    """
    try:
        # 使用默认导出目录（如果未指定），并兼容 Windows 风格路径 / 保证桌面端可写
        export_dir = _prepare_export_dir(request.export_dir)
        
        # 生成带时间戳的唯一文件名，防止文件被覆盖
        psd_path_obj = Path(request.psd_path)
        unique_filename = generate_unique_filename(request.output_filename, psd_path_obj)
        color_layer_configs = [item.dict() for item in request.color_layers] if request.color_layers else None
        if color_layer_configs:
            print(
                f"⚠️ API层: 颜色图层处理已临时停用，已忽略 {len(color_layer_configs)} 个颜色图层配置"
            )

        # 导出后贴片（徽章）配置
        overlays_config = [item.dict() for item in request.overlays] if request.overlays else None
        if overlays_config:
            print(f"🏷️ API层: 收到 {len(overlays_config)} 条导出后贴片(overlays)配置")
            for overlay in overlays_config:
                for overlay_image in overlay.get('images') or []:
                    if overlay_image.get('image_path'):
                        overlay_image['image_path'] = normalize_webp_to_png(overlay_image['image_path'])

        # 判断使用新格式还是旧格式
        if request.smart_objects is not None:
            # ========== 新格式：多个智能对象 ==========
            # 准备默认配置
            default_resize_mode = "contain"
            default_tile_size = 512
            default_custom_options = None
            default_background_image_path = None
            default_rotation = 0

            if request.defaults:
                default_resize_mode = request.defaults.resize_mode
                default_tile_size = request.defaults.tile_size
                default_background_image_path = request.defaults.background_image_path
                default_rotation = request.defaults.rotation
                if request.defaults.custom_options:
                    default_custom_options = request.defaults.custom_options.dict()

            # 转换 smart_objects 配置为处理函数需要的格式
            smart_objects_config = []
            for so_config in request.smart_objects:
                so_dict = {
                    'smart_object_name': so_config.smart_object_name,
                    'image_path': normalize_webp_to_png(so_config.image_path),
                    'resize_mode': so_config.resize_mode or default_resize_mode,
                    'tile_size': so_config.tile_size or default_tile_size,
                    'rotation': so_config.rotation if so_config.rotation is not None else default_rotation,
                }
                background_image_path = so_config.background_image_path or default_background_image_path
                if background_image_path:
                    so_dict['background_image_path'] = normalize_webp_to_png(background_image_path)
                # 处理 custom_options
                if so_config.resize_mode == 'custom' and so_config.custom_options:
                    so_dict['custom_options'] = so_config.custom_options.dict()
                elif so_dict['resize_mode'] == 'custom' and default_custom_options:
                    so_dict['custom_options'] = default_custom_options

                smart_objects_config.append(so_dict)

            # 详细打印接收到的配置参数
            print(f"\n" + "=" * 60)
            print(f"📥 [processPsd] 收到智能对象处理请求: PSD={request.psd_path}")
            print(f"   defaults 默认配置: resize_mode={default_resize_mode}, rotation={default_rotation}°, tile_size={default_tile_size}")
            print(f"   smart_objects 数量={len(smart_objects_config)}")
            for idx, so_item in enumerate(smart_objects_config):
                print(f"   [{idx+1}] 名称='{so_item.get('smart_object_name') or '(未指定名称)'}', 旋转={so_item.get('rotation')}°, 模式={so_item.get('resize_mode')}, 素材='{so_item.get('image_path')}'")
            print("=" * 60 + "\n")

            # 构建配置
            config = {
                'export_dir': export_dir,
                'output_filename': unique_filename,
                'verbose': request.verbose,
                'smart_objects_config': smart_objects_config,  # 新格式：传递配置数组
                'color_layer_configs': None,
                'overlays': overlays_config
            }

            # 调用处理函数（新格式）
            export_paths, processing_time = _dispatch_process_psd(
                request.engine,
                request.psd_path,
                config,
            )
        else:
            # ========== 旧格式：单个智能对象（向后兼容） ==========
            print(f"📋 检测到旧格式请求，转换为新格式并使用 process_psd_with_image_multi (旋转={request.rotation or 0}°)")

            smart_objects_config = []
            if request.image_path:
                # 构建单个智能对象的配置
                smart_object_config = {
                    'smart_object_name': request.smart_object_name,
                    'image_path': normalize_webp_to_png(request.image_path),
                    'resize_mode': request.resize_mode,
                    'tile_size': request.tile_size,
                    'rotation': request.rotation or 0,
                }
                if request.background_image_path:
                    smart_object_config['background_image_path'] = normalize_webp_to_png(request.background_image_path)

                # 如果使用自定义模式，添加 custom_options
                if request.resize_mode == 'custom' and request.custom_options:
                    smart_object_config['custom_options'] = request.custom_options.dict()

                smart_objects_config.append(smart_object_config)

            # 构建新格式的配置
            config = {
                'export_dir': export_dir,
                'output_filename': unique_filename,
                'verbose': request.verbose,
                'smart_objects_config': smart_objects_config,
                'color_layer_configs': None,
                'overlays': overlays_config
            }

            # 统一使用 process_psd_with_image_multi（默认方法）
            export_paths, processing_time = _dispatch_process_psd(
                request.engine,
                request.psd_path,
                config,
            )
        
        # 构建响应数据
        # 统一返回 export_files 数组格式，不管有没有画板
        # 重要：固定返回和分析出的画板一样数量的文件
        export_files = []
        
        # 先分析 PSD 获取画板数量
        expected_count = 1  # 默认1个（没有画板的情况）
        try:
            from src.services.psd_analysis_service import analyze_psd
            analysis_result = analyze_psd(str(request.psd_path))
            if analysis_result and 'statistics' in analysis_result:
                artboard_count = analysis_result['statistics'].get('artboard_count', 0)
                if artboard_count > 0:
                    expected_count = artboard_count
                    print(f"📊 API层: 分析出 {artboard_count} 个画板，将返回 {artboard_count} 个文件")
        except Exception as e:
            print(f"⚠️ API层: 分析PSD获取画板数量时出错: {e}")
        
        # export_paths 现在统一返回列表
        if isinstance(export_paths, list):
            # 处理列表中的每个路径（可能包含 None）
            for i, path in enumerate(export_paths):
                if path and path.exists():
                    # 成功导出的文件
                    export_files.append({
                        'export_path': str(path),
                        'export_file': path.name,
                        'export_dir': str(path.parent),
                        'file_size': path.stat().st_size,
                        'file_size_mb': round(path.stat().st_size / 1024 / 1024, 2),
                        'success': True
                    })
                else:
                    # 导出失败，添加占位符
                    export_files.append({
                        'export_path': None,
                        'export_file': None,
                        'export_dir': str(export_dir),
                        'file_size': 0,
                        'file_size_mb': 0,
                        'success': False,
                        'error': '导出失败' if path is None else '文件不存在'
                    })
        elif export_paths:
            # 兼容旧格式（单个路径）
            if export_paths.exists():
                export_files.append({
                    'export_path': str(export_paths),
                    'export_file': export_paths.name,
                    'export_dir': str(export_paths.parent),
                    'file_size': export_paths.stat().st_size,
                    'file_size_mb': round(export_paths.stat().st_size / 1024 / 1024, 2),
                    'success': True
                })
            else:
                export_files.append({
                    'export_path': None,
                    'export_file': None,
                    'export_dir': str(export_dir),
                    'file_size': 0,
                    'file_size_mb': 0,
                    'success': False,
                    'error': '文件不存在'
                })
        
        # 强制确保返回数量等于画板数量
        while len(export_files) < expected_count:
            export_files.append({
                'export_path': None,
                'export_file': None,
                'export_dir': str(export_dir),
                'file_size': 0,
                'file_size_mb': 0,
                'success': False,
                'error': '未导出'
            })
            print(f"📋 API层: 补充占位符，当前数量: {len(export_files)}/{expected_count}")
        
        # 如果多了，截断（理论上不应该发生）
        if len(export_files) > expected_count:
            export_files = export_files[:expected_count]
            print(f"📋 API层: 截断到 {expected_count} 个文件")
        
        print(f"📊 API层: 最终返回 {len(export_files)} 个文件（预期: {expected_count}）")
        
        # 简化返回格式：只返回数组
        response_data = {
            'export_files': export_files,
            'processing_time': round(processing_time, 2),  # 秒，保留2位小数
            'processing_time_formatted': format_time(processing_time)  # 格式化的时间字符串
        }
        
        # 设置缓存控制头，避免 Swagger UI 显示旧结果
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        
        return ProcessResponse(
            success=True,
            message="处理成功",
            data=response_data,
            timestamp=datetime.now().isoformat()
        )
        
    except FileNotFoundError as e:
        raise HTTPException(
            status_code=404,
            detail={
                "error": "文件不存在",
                "message": str(e),
                "suggestion": "请检查文件路径是否正确，确保文件存在"
            }
        )
    except PermissionError as e:
        raise HTTPException(
            status_code=403,
            detail={
                "error": "权限错误",
                "message": str(e),
                "suggestion": "请以管理员权限运行服务，或检查文件/目录的访问权限"
            }
        )
    except ValueError as e:
        raise HTTPException(
            status_code=400,
            detail={
                "error": "参数错误",
                "message": str(e),
                "suggestion": "请检查请求参数是否符合要求"
            }
        )
    except Exception as e:
        import traceback
        error_detail = {
            "error": "处理失败",
            "message": str(e),
            "type": type(e).__name__,
            "traceback": traceback.format_exc() if request.verbose else None
        }
        raise HTTPException(status_code=500, detail=error_detail)


@app.get(
    "/photoshopStatus",
    response_model=PhotoshopStatusResponse,
    tags=["Photoshop"],
    summary="检测 Photoshop 状态",
    description="""
    检测 Photoshop 是否启动、可用，以及连接状态。
    
    **功能说明**：
    - 检查 Photoshop 进程是否运行
    - 检查 Photoshop 可执行文件是否存在
    - 检查 COM 接口是否注册
    - 可选：测试实际的 COM 连接（需要 test_connection=true）
    
    **使用场景**：
    - 在处理 PSD 文件前，先检查 Photoshop 是否可用
    - 监控 Photoshop 运行状态
    - 诊断 Photoshop 连接问题
    
    **参数说明**：
    - `test_connection`（可选，默认 false）：
      - false：快速检查，只检查进程和注册表
      - true：完整检查，包括实际连接测试（较慢但更准确）
    
    **返回信息**：
    - `is_running`: Photoshop 进程是否运行
    - `is_available`: Photoshop 是否可用（运行且可连接）
    - `executable_path`: Photoshop 可执行文件路径
    - `com_registered`: COM 接口是否注册
    - `connection_test`: 连接测试结果（如果 test_connection=true）
    - `diagnostics`: 详细的诊断信息
    
    **使用建议**：
    - 日常监控：使用默认参数（快速检查）
    - 处理前确认：使用 `?test_connection=true`（确保完全可用）
    """,
    response_description="Photoshop 状态信息，包含运行状态、可用性和诊断信息"
)
async def get_photoshop_status(test_connection: bool = False):
    """
    检测 Photoshop 状态和可用性
    
    详细说明请查看上方的 description。
    """
    try:
        # 调用状态检测服务
        status_result = check_photoshop_status(test_connection=test_connection)
        
        return PhotoshopStatusResponse(
            is_running=status_result["is_running"],
            is_available=status_result["is_available"],
            executable_path=status_result.get("executable_path"),
            com_registered=status_result["com_registered"],
            connection_test=status_result.get("connection_test"),
            diagnostics=status_result["diagnostics"],
            timestamp=status_result["timestamp"]
        )
        
    except Exception as e:
        import traceback
        error_detail = {
            "error": "检测 Photoshop 状态失败",
            "message": str(e),
            "type": type(e).__name__,
            "traceback": traceback.format_exc()
        }
        raise HTTPException(status_code=500, detail=error_detail)


@app.get(
    "/photonStatus",
    response_model=PhotonStatusResponse,
    tags=["Photon"],
    summary="检测 Photon Studio 状态",
    description="""
    检测本机 Photon Studio 是否可用（不需要安装 Photoshop）。

    **检查内容**：
    - Photon CLI 是否已安装（环境变量 `PHOTON_CLI` / PATH / `~/.photon/bin` / 安装目录）
    - CLI 版本

    **不会启动 Photon**：只做被动探测；真正出图时才会按需启动 Photon。

    **使用场景**：客户端在派发前判断本机应使用 photoshop 还是 photon 引擎。
    """,
    response_description="Photon 可用性、安装状态、CLI 路径与版本"
)
async def get_photon_status():
    from fastapi.concurrency import run_in_threadpool

    payload = await run_in_threadpool(lambda: _probe_photon_status())
    return PhotonStatusResponse(
        is_available=bool(payload.get("is_available")),
        installed=bool(payload.get("installed")),
        cli_path=payload.get("cli_path"),
        version=payload.get("version"),
        error=payload.get("error"),
        timestamp=datetime.now().isoformat(),
    )


@app.post(
    "/startPhotoshop",
    tags=["Photoshop"],
    summary="启动 Photoshop（如果未运行）",
    description="尝试启动 Photoshop，如果已运行则直接返回成功。"
)
async def start_photoshop_handler(timeout: int = 30):
    """
    启动 Photoshop：
    - 如果已经运行，直接返回成功
    - 如果未运行，尝试在 timeout 秒内启动
    """
    try:
        ok = start_photoshop(timeout=timeout)
        if not ok:
            raise HTTPException(
                status_code=500,
                detail={
                    "error": "启动失败",
                    "message": "未能在指定时间内启动 Photoshop，请确认安装路径或手动启动。"
                }
            )
        return {
            "success": True,
            "message": "Photoshop 已运行或启动成功",
            "timestamp": datetime.now().isoformat()
        }
    except HTTPException:
        raise
    except Exception as e:
        import traceback
        raise HTTPException(
            status_code=500,
            detail={
                "error": "启动 Photoshop 失败",
                "message": str(e),
                "traceback": traceback.format_exc()
            }
        )


@app.post(
    "/stopPhotoshop",
    tags=["Photoshop"],
    summary="关闭 Photoshop",
    description="关闭正在运行的 Photoshop 进程。"
)
async def stop_photoshop_handler(force: bool = False):
    """
    关闭 Photoshop：
    - force=False：优雅关闭（terminate），等待进程正常退出
    - force=True：强制关闭（kill），立即终止进程
    """
    try:
        if not is_photoshop_running():
            return {
                "success": True,
                "message": "Photoshop 未运行",
                "timestamp": datetime.now().isoformat()
            }
        
        ok = close_photoshop_process(force=force)
        if not ok:
            raise HTTPException(
                status_code=500,
                detail={
                    "error": "关闭失败",
                    "message": "无法关闭 Photoshop 进程，请检查权限。"
                }
            )
        return {
            "success": True,
            "message": "Photoshop 已关闭",
            "timestamp": datetime.now().isoformat()
        }
    except HTTPException:
        raise
    except Exception as e:
        import traceback
        raise HTTPException(
            status_code=500,
            detail={
                "error": "关闭 Photoshop 失败",
                "message": str(e),
                "traceback": traceback.format_exc()
            }
        )


@app.post(
    "/restartPhotoshop",
    tags=["Photoshop"],
    summary="重启 Photoshop",
    description="先关闭 Photoshop（如果正在运行），然后重新启动。"
)
async def restart_photoshop_handler(timeout: int = 30):
    """
    重启 Photoshop：
    - 先关闭正在运行的 Photoshop
    - 然后重新启动 Photoshop
    - 如果未运行，直接启动
    """
    try:
        ok = restart_photoshop(timeout=timeout)
        if not ok:
            raise HTTPException(
                status_code=500,
                detail={
                    "error": "重启失败",
                    "message": "未能在指定时间内重启 Photoshop，请确认安装路径或手动启动。"
                }
            )
        return {
            "success": True,
            "message": "Photoshop 重启成功",
            "timestamp": datetime.now().isoformat()
        }
    except HTTPException:
        raise
    except Exception as e:
        import traceback
        raise HTTPException(
            status_code=500,
            detail={
                "error": "重启 Photoshop 失败",
                "message": str(e),
                "traceback": traceback.format_exc()
            }
        )


@app.post(
    "/analyzePsd",
    response_model=PSDAnalysisResponse,
    tags=["PSD 分析"],
    summary="分析 PSD 文件",
    description="""
    分析 PSD 文件，提取整体信息和智能对象详细信息。
    
    **功能说明**：
    - 提取 PSD 文件的整体尺寸、分辨率、颜色模式等信息
    - 查找并分析所有智能对象图层
    - 提取每个智能对象的详细信息：
      - 名称和路径
      - 位置（x, y, left, top, right, bottom）
      - 尺寸（width, height, aspect_ratio）
      - 边界框信息
      - 智能对象特定信息（unique_id, file_type等）
      - 变换矩阵信息
      - 图层效果和蒙版信息
    
    **使用场景**：
    - 在处理 PSD 文件前，先了解文件结构和智能对象信息
    - 获取智能对象的精确位置和尺寸，用于后续处理
    - 验证 PSD 文件是否包含智能对象
    - 分析 PSD 文件结构
    
    **技术说明**：
    - 使用 `psd-tools` 库进行解析（不需要 Photoshop 运行）
    - 跨平台支持（Windows、Mac、Linux）
    - 快速解析，无需启动 Photoshop
    
    **返回信息**：
    - `file_info`: 文件基本信息（路径、名称、大小）
    - `document_info`: 文档信息（宽度、高度、分辨率、颜色模式等）
    - `smart_objects`: 智能对象列表，每个包含详细信息
    - `statistics`: 统计信息（智能对象数量、图层总数等）
    
    **注意事项**：
    - 此接口不需要 Photoshop 运行
    - 如果 PSD 文件损坏或格式不正确，会返回错误
    - 某些复杂的智能对象信息可能无法完全提取
    """,
    response_description="PSD 文件分析结果，包含文档信息和智能对象详细信息"
)
async def analyze_psd_file(request: PSDAnalysisRequest):
    """
    分析 PSD 文件
    
    详细说明请查看上方的 description。
    """
    try:
        # 调用分析服务
        analysis_result = analyze_psd(request.psd_path)
        
        return PSDAnalysisResponse(
            file_info=analysis_result["file_info"],
            document_info=analysis_result["document_info"],
            smart_objects=analysis_result["smart_objects"],
            statistics=analysis_result["statistics"],
            layer_structure=analysis_result.get("layer_structure", []),
            artboards=analysis_result.get("artboards", []),
            timestamp=analysis_result["timestamp"]
        )
        
    except FileNotFoundError as e:
        raise HTTPException(
            status_code=404,
            detail={
                "error": "文件不存在",
                "message": str(e),
                "suggestion": "请检查文件路径是否正确，确保文件存在"
            }
        )
    except ValueError as e:
        raise HTTPException(
            status_code=400,
            detail={
                "error": "参数错误",
                "message": str(e),
                "suggestion": "请确保文件是 PSD 格式"
            }
        )
    except ImportError as e:
        raise HTTPException(
            status_code=500,
            detail={
                "error": "依赖库未安装",
                "message": str(e),
                "suggestion": "请运行: pip install psd-tools"
            }
        )
    except Exception as e:
        import traceback
        error_detail = {
            "error": "分析 PSD 文件失败",
            "message": str(e),
            "type": type(e).__name__,
            "traceback": traceback.format_exc()
        }
        raise HTTPException(status_code=500, detail=error_detail)


@app.post(
    "/analyzePsdRuntime",
    response_model=PSDAnalysisResponse,
    tags=["PSD 分析"],
    summary="运行时分析 PSD 文件",
    description="""
    使用 Photoshop 运行时文档对象分析 PSD。

    **功能说明**：
    - 先使用静态分析提取完整结构骨架
    - 再通过 Photoshop 打开文档，补采更接近真实的画板与智能对象几何信息
    - 适合用于静态分析中 `width/height/position` 为 0 的复杂 PSD

    **技术说明**：
    - 需要 Photoshop 已安装并可连接
    - 会自动启动 Photoshop（如果未运行）
    - 返回结构与 `/analyzePsd` 保持一致，但统计中会标记 `analysis_mode=runtime`
    """
)
async def analyze_psd_runtime_file(request: PSDAnalysisRequest):
    try:
        analysis_result = analyze_psd_runtime(request.psd_path)
        return PSDAnalysisResponse(
            file_info=analysis_result["file_info"],
            document_info=analysis_result["document_info"],
            smart_objects=analysis_result["smart_objects"],
            statistics=analysis_result["statistics"],
            layer_structure=analysis_result.get("layer_structure", []),
            artboards=analysis_result.get("artboards", []),
            timestamp=analysis_result["timestamp"]
        )
    except FileNotFoundError as e:
        raise HTTPException(
            status_code=404,
            detail={
                "error": "文件不存在",
                "message": str(e),
                "suggestion": "请检查文件路径是否正确，确保文件存在"
            }
        )
    except ValueError as e:
        raise HTTPException(
            status_code=400,
            detail={
                "error": "参数错误",
                "message": str(e),
                "suggestion": "请确保文件是 PSD 格式"
            }
        )
    except Exception as e:
        import traceback
        raise HTTPException(
            status_code=500,
            detail={
                "error": "运行时分析 PSD 文件失败",
                "message": str(e),
                "type": type(e).__name__,
                "traceback": traceback.format_exc()
            }
        )


# ------------------------- 内存看门狗 -------------------------

try:
    from .utils.memory_guard import start_memory_watchdog, get_memory_watchdog
except ImportError:
    # 复用上方中间件已加载的模块实例，保证任务忙闲计数与看门狗共享
    start_memory_watchdog = _mg_mod.start_memory_watchdog
    get_memory_watchdog = _mg_mod.get_memory_watchdog


@app.on_event("startup")
async def _start_ps_memory_watchdog():
    """服务启动时开启 Photoshop 内存看门狗。"""
    start_memory_watchdog()


@app.get("/memoryStatus", summary="查询 Photoshop 与系统提交内存状态")
async def memory_status():
    """返回 Photoshop 进程提交内存、系统提交内存及看门狗运行状态。"""
    wd = get_memory_watchdog()
    return {
        "success": True,
        "watchdog": wd.snapshot() if wd else {"enabled": False},
        "timestamp": datetime.now().isoformat(),
    }


# 注意：启动服务的入口文件已移动到项目根目录的 start_api_server.py
# 这里不再包含启动逻辑，只保留 API 定义
