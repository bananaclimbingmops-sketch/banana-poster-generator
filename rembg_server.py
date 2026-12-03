"""
rembg 抠图微服务
- 监听 5001 端口
- POST /api/remove-bg：接收图片文件，返回透明背景 PNG（base64）
- 支持两种抠图模式（通过 mode 参数选择）：
    mode=free（默认）：使用本地 u2netp 轻量模型，免费，速度快，精度一般
    mode=premium：调用 Poof API，按账号额度计费
- 自动将图片缩放到最大 MAX_SIZE px，避免大图超时
- 懒加载模型：第一次请求时才加载模型，节省内存
- 空闲超时：10 分钟无请求自动退出，由 Node.js 按需重启
"""
import os
import io
import sys
import base64
import logging
import threading
import requests as http_requests

from flask import Flask, request, jsonify
from flask_cors import CORS
from PIL import Image

app = Flask(__name__)
CORS(app)

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# 只使用 Poof 环境配置；health 仅报告是否配置，不验证密钥或账号额度。
POOF_API_KEY = os.environ.get("POOF_API_KEY", "").strip()
POOF_API_URL = "https://api.poof.bg/v1/remove"

POOF_ERRORS = {
    "POOF_NOT_CONFIGURED": (503, "精准抠图服务尚未配置，请选择免费抠图或稍后重试"),
    "POOF_AUTH_ERROR": (503, "精准抠图服务认证失败，请联系管理员或选择免费抠图"),
    "POOF_CREDITS_EXHAUSTED": (402, "精准抠图额度已用尽，请选择免费抠图或联系管理员充值"),
    "POOF_RATE_LIMITED": (429, "精准抠图请求过于频繁，请稍后重试或选择免费抠图"),
    "POOF_TIMEOUT": (504, "精准抠图请求超时，请稍后重试"),
    "POOF_CONNECTION_ERROR": (503, "精准抠图服务暂不可用，请稍后重试"),
    "POOF_UPSTREAM_ERROR": (502, "精准抠图服务处理失败，请稍后重试"),
    "POOF_INVALID_OUTPUT": (502, "精准抠图未返回有效透明PNG，请稍后重试"),
}


class PoofError(Exception):
    def __init__(self, reason_code: str):
        self.reason_code = reason_code
        self.status_code, message = POOF_ERRORS[reason_code]
        super().__init__(message)

# ── 懒加载：模型在第一次请求时才加载 ────────────────────────────────────────
_session = None
_session_lock = threading.Lock()

def get_session():
    global _session
    if _session is None:
        with _session_lock:
            if _session is None:
                from rembg import new_session
                logger.info("Loading rembg model (u2netp)...")
                _session = new_session("u2netp")
                logger.info("Model loaded successfully.")
    return _session

# ── 空闲超时自动退出（10 分钟无请求） ────────────────────────────────────────
IDLE_TIMEOUT = 600  # 秒
_idle_timer = None
_idle_lock = threading.Lock()

def _exit_due_to_idle():
    logger.info("Idle timeout reached (10 min), exiting rembg service.")
    sys.exit(0)

def reset_idle_timer():
    global _idle_timer
    with _idle_lock:
        if _idle_timer is not None:
            _idle_timer.cancel()
        _idle_timer = threading.Timer(IDLE_TIMEOUT, _exit_due_to_idle)
        _idle_timer.daemon = True
        _idle_timer.start()

# 启动时开始计时
reset_idle_timer()

# 最大输入尺寸（像素），超过则缩放
MAX_SIZE_FREE = 512
MAX_SIZE_PREMIUM = 1200


def resize_if_needed(image_bytes: bytes, max_size: int) -> bytes:
    """如果图片尺寸超过 max_size，等比缩放后返回 PNG bytes"""
    img = Image.open(io.BytesIO(image_bytes))
    w, h = img.size
    if max(w, h) <= max_size:
        if img.format == "PNG":
            return image_bytes
        buf = io.BytesIO()
        img.convert("RGBA").save(buf, format="PNG")
        return buf.getvalue()
    ratio = max_size / max(w, h)
    new_w, new_h = int(w * ratio), int(h * ratio)
    img = img.resize((new_w, new_h), Image.LANCZOS)
    buf = io.BytesIO()
    img.convert("RGBA").save(buf, format="PNG")
    logger.info(f"Resized image from {w}x{h} to {new_w}x{new_h}")
    return buf.getvalue()


def remove_bg_free(image_bytes: bytes) -> bytes:
    """使用本地 u2netp 模型抠图（免费）"""
    from rembg import remove
    input_bytes = resize_if_needed(image_bytes, MAX_SIZE_FREE)
    output_bytes = remove(input_bytes, session=get_session())
    logger.info(f"[free] u2netp done. Output: {len(output_bytes)} bytes")
    return output_bytes


def remove_bg_premium(image_bytes: bytes) -> bytes:
    """Poof 单次请求，失败不重试、不回退原图；不读取或记录上游错误正文。"""
    if not POOF_API_KEY:
        raise PoofError("POOF_NOT_CONFIGURED")

    input_bytes = resize_if_needed(image_bytes, MAX_SIZE_PREMIUM)
    try:
        resp = http_requests.post(
            POOF_API_URL,
            files={"file": ("photo.png", input_bytes, "image/png")},
            data={"format": "png", "channels": "rgba", "size": "full", "crop": "false"},
            headers={"x-api-key": POOF_API_KEY},
            timeout=60,
            allow_redirects=False,
        )
    except http_requests.Timeout:
        raise PoofError("POOF_TIMEOUT") from None
    except http_requests.ConnectionError:
        raise PoofError("POOF_CONNECTION_ERROR") from None
    except http_requests.RequestException:
        raise PoofError("POOF_UPSTREAM_ERROR") from None

    if resp.status_code != 200:
        reason = {
            401: "POOF_AUTH_ERROR", 403: "POOF_AUTH_ERROR",
            402: "POOF_CREDITS_EXHAUSTED", 429: "POOF_RATE_LIMITED",
        }.get(resp.status_code, "POOF_UPSTREAM_ERROR")
        raise PoofError(reason)

    try:
        with Image.open(io.BytesIO(resp.content)) as img:
            if img.format != "PNG":
                raise ValueError("not PNG")
            img.verify()
        with Image.open(io.BytesIO(resp.content)) as img:
            alpha_min, alpha_max = img.convert("RGBA").getchannel("A").getextrema()
            if alpha_min == 255 or alpha_max == 0:
                raise ValueError("opaque or empty output")
    except Exception:
        raise PoofError("POOF_INVALID_OUTPUT") from None
    logger.info("[premium] Poof done. Output: %s bytes", len(resp.content))
    return resp.content


@app.route("/api/remove-bg", methods=["POST"])
def remove_bg():
    reset_idle_timer()  # 重置空闲计时器

    # 同时兼容 'file' 和 'image' 字段名
    file = request.files.get("file") or request.files.get("image")
    if file is None:
        return jsonify({"error": "No file provided"}), 400

    if not file.content_type or not file.content_type.startswith("image/"):
        return jsonify({"error": "Invalid file type, must be an image"}), 400

    # mode 参数：free（默认）或 premium
    mode = request.form.get("mode", "free").strip().lower()
    if mode not in ("free", "premium"):
        mode = "free"

    try:
        input_bytes = file.read()
        logger.info("Processing image: size=%s bytes, mode=%s", len(input_bytes), mode)

        if mode == "premium":
            output_bytes = remove_bg_premium(input_bytes)
        else:
            output_bytes = remove_bg_free(input_bytes)

        b64 = base64.b64encode(output_bytes).decode("utf-8")
        data_url = f"data:image/png;base64,{b64}"

        return jsonify({"success": True, "result": b64, "imageUrl": data_url, "mode": mode,
                        "provider": "poof" if mode == "premium" else "u2netp"})

    except PoofError as e:
        logger.warning("rembg failed (mode=%s, reason=%s)", mode, e.reason_code)
        return jsonify({"success": False, "error_code": "REMBG_FAILED",
                        "reason_code": e.reason_code, "error": str(e)}), e.status_code
    except Exception:
        logger.error("rembg processing failed (mode=%s)", mode)
        return jsonify({"success": False, "error_code": "REMBG_FAILED",
                        "reason_code": "REMBG_PROCESSING_ERROR", "error": "抠图处理失败，请检查图片后重试"}), 502


@app.route("/api/health", methods=["GET"])
def health():
    reset_idle_timer()  # 健康检查也重置计时器
    return jsonify({
        "status": "ok",
        "model": "u2netp",
        "premium_available": bool(POOF_API_KEY),
        "premium_provider": "poof",
    })


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5001, debug=False, threaded=True)
