#!/usr/bin/env python3
"""
Happy Video Studio - 本地 Web 控制台与 Google Colab 云端 GPU 代理服务
支持双模式：
1. 数字人老师（准实时对话）：LLM 流式回答 -> 按句切分 -> Colab (Edge-TTS + MuseTalk 1.5) 实时口型渲染 -> 前端无缝连播
2. 文生视频（Wan2.1）：提交提示词 -> Colab GPU 渲染 -> 自动保存本地作品库
零第三方依赖，仅使用 Python 3 标准库即可运行。
"""

import http.server
import json
import mimetypes
import os
import queue
import re
import socketserver
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import webbrowser
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
VIDEOS_DIR = BASE_DIR / "videos"
AVATAR_CLIPS_DIR = VIDEOS_DIR / "avatar_clips"
CONFIG_PATH = BASE_DIR / "config.json"
HISTORY_PATH = VIDEOS_DIR / "history.json"

VIDEOS_DIR.mkdir(parents=True, exist_ok=True)
AVATAR_CLIPS_DIR.mkdir(parents=True, exist_ok=True)

DEFAULT_PERSONA = (
    "你是一位耐心、专业、表达生动的 AI 数字人老师。"
    "请用自然口语回答学生提问，每次回答控制在 2 到 4 句短句以内，"
    "不要使用 Markdown 符号、星号、项目符号或编号，直接输出适合朗读的中文句子。"
)

DEFAULT_CONFIG = {
    "server_url": "",
    "api_key": "",
    "avatar_server_url": "",
    "avatar_api_key": "",
    "llm_provider": "gemini",  # gemini | openai
    "llm_api_key": "",
    "llm_model": "gemini-2.5-flash",
    "llm_base_url": "https://api.deepseek.com/v1",
    "tts_voice": "zh-CN-XiaoxiaoNeural",
    "teacher_persona": DEFAULT_PERSONA,
}

data_lock = threading.Lock()
active_jobs = {}  # job_id -> Wan2.1 metadata
avatar_sessions = {}  # session_id -> threading.Event (cancel flag)


def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        try:
            saved = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                cfg.update(saved)
        except Exception:
            pass
    return cfg


def save_config(updates: dict) -> dict:
    with data_lock:
        cfg = load_config()
        for k in DEFAULT_CONFIG:
            if k in updates and updates[k] is not None:
                val = str(updates[k]).strip()
                if k in ("server_url", "avatar_server_url", "llm_base_url"):
                    val = val.rstrip("/")
                cfg[k] = val
        CONFIG_PATH.write_text(
            json.dumps(cfg, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return cfg


def _read_history_unlocked() -> list:
    items = []
    if HISTORY_PATH.exists():
        try:
            raw = json.loads(HISTORY_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                items = [it for it in raw if (VIDEOS_DIR / it.get("filename", "")).exists()]
        except Exception:
            items = []

    known_files = {it.get("filename") for it in items}
    discovered = False
    for mp4 in sorted(VIDEOS_DIR.glob("*.mp4"), key=lambda p: p.stat().st_mtime, reverse=True):
        if mp4.name.startswith(".") or mp4.name in known_files:
            continue
        discovered = True
        items.append(
            {
                "id": mp4.stem,
                "filename": mp4.name,
                "url": f"/videos/{mp4.name}",
                "local_path": str(mp4),
                "prompt": f"本地已生成视频 ({mp4.stem})",
                "negative_prompt": "",
                "width": 832,
                "height": 480,
                "num_frames": 81,
                "num_inference_steps": 30,
                "guidance_scale": 5.0,
                "elapsed": 0,
                "created_at": int(mp4.stat().st_mtime),
            }
        )

    items.sort(key=lambda x: x.get("created_at", 0), reverse=True)
    if discovered:
        try:
            HISTORY_PATH.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass
    return items


def load_history() -> list:
    with data_lock:
        return _read_history_unlocked()


def save_history(items: list) -> None:
    with data_lock:
        HISTORY_PATH.write_text(
            json.dumps(items, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )


def prepend_history(entry: dict) -> None:
    with data_lock:
        items = _read_history_unlocked()
        items = [it for it in items if it.get("id") != entry.get("id")]
        items.insert(0, entry)
        HISTORY_PATH.write_text(
            json.dumps(items, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )


download_lock = threading.Lock()


def download_and_record_job(job_id: str) -> dict:
    """将 Colab 已完成的视频下载到本地 ./videos/ 并写入 history.json（幂等、线程安全）"""
    filename = f"{job_id}.mp4"
    local_path = VIDEOS_DIR / filename

    with download_lock:
        if not local_path.exists():
            with colab_request("GET", f"/download/{job_id}", timeout=180) as dl:
                tmp_path = VIDEOS_DIR / f".{filename}.part"
                with open(tmp_path, "wb") as f:
                    while True:
                        chunk = dl.read(65536)
                        if not chunk:
                            break
                        f.write(chunk)
                tmp_path.replace(local_path)

        meta = active_jobs.pop(job_id, None)
        # 如果已经在 history 里且没有新 meta，直接返回已有记录
        if meta is None:
            for it in load_history():
                if it.get("id") == job_id:
                    return it
            meta = {}

        entry = {
            "id": job_id,
            "filename": filename,
            "url": f"/videos/{filename}",
            "local_path": str(local_path),
            "prompt": meta.get("prompt", f"云端视频 ({job_id})"),
            "negative_prompt": meta.get("negative_prompt", ""),
            "width": meta.get("width", 832),
            "height": meta.get("height", 480),
            "num_frames": meta.get("num_frames", 81),
            "num_inference_steps": meta.get("num_inference_steps", 30),
            "guidance_scale": meta.get("guidance_scale", 5.0),
            "elapsed": round(time.time() - meta.get("created_at", time.time()), 1) if meta.get("created_at") else 0,
            "created_at": int(time.time()),
        }
        prepend_history(entry)
        return entry


def watch_job_background(job_id: str) -> None:
    """后台兜底轮询：即使刷新或关闭网页，也自动把 Colab 生成完的视频下载到本地"""
    for _ in range(360):  # 最多盯 30 分钟
        time.sleep(5)
        if job_id not in active_jobs:
            return
        try:
            with colab_request("GET", f"/status/{job_id}", timeout=15) as resp:
                st = json.loads(resp.read().decode("utf-8"))
            status_val = st.get("status")
            if status_val == "done":
                download_and_record_job(job_id)
                return
            if status_val == "error":
                active_jobs.pop(job_id, None)
                return
        except Exception:
            continue


def remote_request(server_url: str, api_key: str, method: str, path: str, payload=None, raw_body=None, content_type=None, timeout: int = 30):
    server_url = server_url.strip().rstrip("/")
    api_key = api_key.strip()
    if not server_url or not api_key:
        raise ValueError("尚未配置 Colab SERVER_URL 或 API_KEY，请先点击右上角进行配置。")

    url = f"{server_url}{path}"
    headers = {
        "X-API-Key": api_key,
        "User-Agent": "HappyVideoStudio/2.0",
    }
    body = None
    if raw_body is not None:
        body = raw_body
        if content_type:
            headers["Content-Type"] = content_type
    elif payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    return urllib.request.urlopen(req, timeout=timeout)


def colab_request(method: str, path: str, payload=None, timeout: int = 30):
    cfg = load_config()
    return remote_request(cfg["server_url"], cfg["api_key"], method, path, payload=payload, timeout=timeout)


def avatar_request(method: str, path: str, payload=None, raw_body=None, content_type=None, timeout: int = 60):
    cfg = load_config()
    return remote_request(
        cfg["avatar_server_url"],
        cfg["avatar_api_key"],
        method,
        path,
        payload=payload,
        raw_body=raw_body,
        content_type=content_type,
        timeout=timeout,
    )


def clean_spoken_text(text: str) -> str:
    # 去掉常见 Markdown 符号，让口语朗读更自然
    text = re.sub(r"[*#`>_~]", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def iter_llm_tokens(cfg: dict, question: str, chat_history: list, cancel_event: threading.Event):
    """流式调用 Gemini 或 OpenAI 兼容接口，逐段产出文本 token"""
    provider = cfg.get("llm_provider", "gemini")
    api_key = cfg.get("llm_api_key", "").strip()
    model = cfg.get("llm_model", "").strip()
    persona = cfg.get("teacher_persona", DEFAULT_PERSONA).strip() or DEFAULT_PERSONA

    if not api_key:
        raise ValueError("尚未配置大模型 API Key（Gemini 或 OpenAI 兼容接口），请先在「数字人配置」中填写。")

    if provider == "gemini":
        model = model or "gemini-2.5-flash"
        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/"
            f"{urllib.parse.quote(model)}:streamGenerateContent?alt=sse&key={urllib.parse.quote(api_key)}"
        )
        contents = []
        for msg in chat_history[-8:]:
            role = "model" if msg.get("role") == "assistant" else "user"
            txt = str(msg.get("content", "")).strip()
            if txt:
                contents.append({"role": role, "parts": [{"text": txt}]})
        contents.append({"role": "user", "parts": [{"text": question}]})

        payload = {
            "system_instruction": {"parts": [{"text": persona}]},
            "contents": contents,
            "generationConfig": {"temperature": 0.7, "maxOutputTokens": 400},
        }
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=45) as resp:
            for raw_line in resp:
                if cancel_event.is_set():
                    break
                line = raw_line.decode("utf-8", errors="ignore").strip()
                if not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if not data_str or data_str == "[DONE]":
                    continue
                try:
                    obj = json.loads(data_str)
                    parts = obj.get("candidates", [{}])[0].get("content", {}).get("parts", [])
                    for p in parts:
                        chunk = p.get("text", "")
                        if chunk:
                            yield chunk
                except Exception:
                    continue
    else:
        base_url = (cfg.get("llm_base_url") or "https://api.deepseek.com/v1").rstrip("/")
        model = model or "deepseek-chat"
        url = f"{base_url}/chat/completions"
        messages = [{"role": "system", "content": persona}]
        for msg in chat_history[-8:]:
            role = "assistant" if msg.get("role") == "assistant" else "user"
            txt = str(msg.get("content", "")).strip()
            if txt:
                messages.append({"role": role, "content": txt})
        messages.append({"role": "user", "content": question})

        payload = {
            "model": model,
            "messages": messages,
            "stream": True,
            "temperature": 0.7,
            "max_tokens": 400,
        }
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {api_key}",
            },
        )
        with urllib.request.urlopen(req, timeout=45) as resp:
            for raw_line in resp:
                if cancel_event.is_set():
                    break
                line = raw_line.decode("utf-8", errors="ignore").strip()
                if not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if not data_str or data_str == "[DONE]":
                    break
                try:
                    obj = json.loads(data_str)
                    delta = obj.get("choices", [{}])[0].get("delta", {}).get("content", "")
                    if delta:
                        yield delta
                except Exception:
                    continue


def split_sentences_stream(token_iter, cancel_event: threading.Event):
    """把流式 token 实时切分成适合 TTS+口型渲染的短句"""
    buf = ""
    punct_pattern = re.compile(r"([。！？!?；;\n]+)")

    for token in token_iter:
        if cancel_event.is_set():
            break
        buf += token
        while True:
            m = punct_pattern.search(buf)
            if not m:
                # 防止单句过长导致首句等待太久（超过 45 字在逗号处切分）
                if len(buf) >= 45:
                    cm = re.search(r"([，,])", buf[18:])
                    if cm:
                        cut = 18 + cm.end()
                        sentence = clean_spoken_text(buf[:cut])
                        buf = buf[cut:]
                        if sentence:
                            yield sentence
                        continue
                break
            cut = m.end()
            candidate = buf[:cut]
            # 过短的标点段先合并，避免 2 个字就发一次请求
            if len(clean_spoken_text(candidate)) < 6 and len(buf) < 28:
                break
            sentence = clean_spoken_text(candidate)
            buf = buf[cut:]
            if sentence:
                yield sentence

    if not cancel_event.is_set():
        rem = clean_spoken_text(buf)
        if rem:
            yield rem


class StudioHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        if args and str(args[0]).startswith(("POST", "DELETE")):
            super().log_message(format, *args)

    def send_json(self, data, status: int = 200):
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def send_sse_event(self, event_name: str, data: dict):
        chunk = f"event: {event_name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode("utf-8")
        self.wfile.write(chunk)
        self.wfile.flush()

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def serve_file(self, file_path: Path, download: bool = False):
        if not file_path.exists() or not file_path.is_file():
            self.send_json({"error": "File not found"}, status=404)
            return

        ctype, _ = mimetypes.guess_type(str(file_path))
        if not ctype:
            ctype = "application/octet-stream"
        file_size = file_path.stat().st_size

        range_header = self.headers.get("Range")
        if range_header and range_header.startswith("bytes="):
            try:
                range_spec = range_header.replace("bytes=", "").split(",")[0]
                start_str, end_str = range_spec.split("-")
                start = int(start_str) if start_str else 0
                end = int(end_str) if end_str else file_size - 1
                end = min(end, file_size - 1)
                if start > end or start < 0:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{file_size}")
                    self.end_headers()
                    return
                chunk_len = end - start + 1
                self.send_response(206)
                self.send_header("Content-Type", ctype)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                self.send_header("Content-Length", str(chunk_len))
                self.end_headers()
                with open(file_path, "rb") as f:
                    f.seek(start)
                    remaining = chunk_len
                    while remaining > 0:
                        chunk = f.read(min(65536, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
                return
            except Exception:
                pass

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(file_size))
        if download:
            self.send_header("Content-Disposition", f'attachment; filename="{file_path.name}"')
        self.end_headers()
        with open(file_path, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def handle_avatar_ask_sse(self):
        try:
            body = self.read_json()
        except Exception as e:
            self.send_json({"error": f"无效请求体：{e}"}, status=400)
            return

        question = str(body.get("question", "")).strip()
        chat_history = body.get("history", [])
        if not question:
            self.send_json({"error": "请输入要提问的内容"}, status=400)
            return

        cfg = load_config()
        session_id = f"av_{int(time.time())}_{uuid.uuid4().hex[:6]}"
        cancel_event = threading.Event()
        with data_lock:
            # 新提问自动打断之前的回答
            for old_ev in avatar_sessions.values():
                old_ev.set()
            avatar_sessions.clear()
            avatar_sessions[session_id] = cancel_event

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()

        start_ts = time.time()
        self.send_sse_event("session", {"session_id": session_id})

        sentence_q: queue.Queue = queue.Queue()
        sse_q: queue.Queue = queue.Queue()

        def llm_producer():
            full_text = []
            try:
                def token_gen():
                    for tok in iter_llm_tokens(cfg, question, chat_history, cancel_event):
                        full_text.append(tok)
                        sse_q.put(("token", {"text": tok}))
                        yield tok

                idx = 0
                for sent in split_sentences_stream(token_gen(), cancel_event):
                    if cancel_event.is_set():
                        break
                    sentence_q.put((idx, sent))
                    sse_q.put(("sentence", {"index": idx, "text": sent}))
                    idx += 1
            except Exception as e:
                sse_q.put(("error", {"message": f"大模型响应失败：{e}"}))
            finally:
                sentence_q.put(None)
                sse_q.put(("llm_done", {"full_text": "".join(full_text)}))

        def avatar_worker():
            try:
                while True:
                    item = sentence_q.get()
                    if item is None:
                        break
                    idx, sent = item
                    if cancel_event.is_set():
                        continue
                    clip_start = time.time()
                    try:
                        with avatar_request(
                            "POST",
                            "/avatar/speak",
                            payload={
                                "text": sent,
                                "voice": cfg.get("tts_voice", "zh-CN-XiaoxiaoNeural"),
                            },
                            timeout=90,
                        ) as resp:
                            video_bytes = resp.read()
                        if cancel_event.is_set():
                            continue
                        filename = f"{session_id}_{idx:02d}.mp4"
                        out_path = AVATAR_CLIPS_DIR / filename
                        out_path.write_bytes(video_bytes)
                        sse_q.put(
                            (
                                "clip_ready",
                                {
                                    "index": idx,
                                    "text": sent,
                                    "url": f"/videos/avatar_clips/{filename}",
                                    "clip_ms": int((time.time() - clip_start) * 1000),
                                    "total_ms": int((time.time() - start_ts) * 1000),
                                },
                            )
                        )
                    except Exception as e:
                        sse_q.put(("error", {"message": f"数字人云端渲染第 {idx + 1} 句失败：{e}"}))
                        break
            finally:
                sse_q.put(("done", {"session_id": session_id}))

        t_llm = threading.Thread(target=llm_producer, daemon=True)
        t_av = threading.Thread(target=avatar_worker, daemon=True)
        t_llm.start()
        t_av.start()

        try:
            while True:
                ev_name, ev_data = sse_q.get()
                self.send_sse_event(ev_name, ev_data)
                if ev_name == "done":
                    break
        except (BrokenPipeError, ConnectionResetError):
            cancel_event.set()
        finally:
            with data_lock:
                avatar_sessions.pop(session_id, None)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/api/config":
            self.send_json(load_config())
            return

        if path == "/api/test-connection":
            try:
                with colab_request("GET", "/status/__ping__", timeout=10):
                    self.send_json({"ok": True, "message": "已连接到 Wan2.1 文生视频 GPU 服务"})
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    self.send_json({"ok": True, "message": "已连接到 Wan2.1 文生视频 GPU 服务"})
                elif e.code == 401:
                    self.send_json({"ok": False, "message": "API Key 不正确，请核对 Colab 输出"}, status=401)
                else:
                    self.send_json({"ok": False, "message": f"远端返回 HTTP {e.code}"}, status=502)
            except Exception as e:
                self.send_json({"ok": False, "message": f"无法连接 Colab 服务：{e}"}, status=502)
            return

        if path == "/api/avatar/test":
            try:
                with avatar_request("GET", "/avatar/health", timeout=10) as resp:
                    info = json.loads(resp.read().decode("utf-8"))
                    engine = info.get("engine", "MuseTalk")
                    self.send_json({"ok": True, "message": f"已连接到数字人 GPU 服务（引擎：{engine}）", "info": info})
            except urllib.error.HTTPError as e:
                if e.code == 401:
                    self.send_json({"ok": False, "message": "数字人 API Key 不正确"}, status=401)
                else:
                    self.send_json({"ok": False, "message": f"数字人服务返回 HTTP {e.code}"}, status=502)
            except Exception as e:
                self.send_json({"ok": False, "message": f"无法连接数字人 GPU 服务：{e}"}, status=502)
            return

        if path == "/api/avatar/idle":
            try:
                with avatar_request("GET", "/avatar/idle", timeout=20) as resp:
                    data = resp.read()
                    ctype = resp.headers.get("Content-Type", "video/mp4")
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)
            except Exception as e:
                self.send_json({"error": str(e)}, status=502)
            return

        if path == "/api/system-info":
            target = query.get("target", ["avatar"])[0]
            t0 = time.time()
            try:
                req_fn = avatar_request if target == "avatar" else colab_request
                raw = None
                last_err = None
                for ep in ("/system-info", "/system/info"):
                    try:
                        with req_fn("GET", ep, timeout=10) as resp:
                            raw = json.loads(resp.read().decode("utf-8"))
                        break
                    except urllib.error.HTTPError as e:
                        last_err = e
                        if e.code == 404:
                            continue
                        raise
                if raw is None:
                    raise last_err or RuntimeError("远端未提供硬件信息接口")

                # 兼容两种格式：LTX-2 的 /system-info 扁平结构 与 /system/info 嵌套结构
                if "ram" in raw and isinstance(raw["ram"], dict):
                    info = raw
                else:
                    raw_gpu = raw.get("gpu") or {}
                    ram_total = float(raw.get("ram_total_gb") or 0)
                    ram_avail = float(raw.get("ram_available_gb") or 0)
                    disk_total = float(raw.get("disk_total_gb") or 0)
                    disk_free = float(raw.get("disk_free_gb") or 0)
                    info = {
                        "gpu": {
                            "available": bool(raw_gpu),
                            "name": raw_gpu.get("name", "无 GPU"),
                            "vram_used_gb": raw_gpu.get("vram_used_gb", 0),
                            "vram_total_gb": raw_gpu.get("vram_total_gb", 0),
                            "util_pct": raw_gpu.get("util_pct"),
                            "temp_c": raw_gpu.get("temp_c"),
                            "driver": "BF16 支持" if raw_gpu.get("bf16") else "-",
                            "cuda": raw_gpu.get("cuda", "-"),
                        },
                        "cpu": {"model": "Cloud vCPU", "cores": raw.get("cpu_cores", "-")},
                        "ram": {
                            "used_gb": round(max(0.0, ram_total - ram_avail), 1),
                            "total_gb": round(ram_total, 1),
                        },
                        "disk": {
                            "used_gb": round(max(0.0, disk_total - disk_free), 1),
                            "total_gb": round(disk_total, 1),
                        },
                        "runtime": {
                            "os": "Google Colab Linux",
                            "python": "-",
                            "torch": "-",
                            "hostname": "colab-gpu",
                            "uptime_sec": 0,
                            "model": "LTX-2.3 Distilled (24fps 音画同步)" if target == "t2v" else "MuseTalk 1.5",
                        },
                    }

                info["ping_ms"] = int((time.time() - t0) * 1000)
                info["target"] = target
                self.send_json({"ok": True, "info": info})
            except ValueError as e:
                self.send_json({"ok": False, "error": str(e)}, status=400)
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    self.send_json(
                        {
                            "ok": False,
                            "error": "当前 Colab 服务端未开启 /system-info 接口，请更新第 3 格代码后重试。",
                        },
                        status=404,
                    )
                elif e.code == 401:
                    self.send_json({"ok": False, "error": "API Key 校验失败"}, status=401)
                else:
                    self.send_json({"ok": False, "error": f"远端返回 HTTP {e.code}"}, status=502)
            except Exception as e:
                self.send_json({"ok": False, "error": f"无法获取云端硬件信息：{e}"}, status=502)
            return

        if path == "/api/history":
            self.send_json({"items": load_history()})
            return

        if path.startswith("/api/status/"):
            job_id = path.split("/api/status/", 1)[1].strip("/")
            try:
                with colab_request("GET", f"/status/{job_id}", timeout=20) as resp:
                    st = json.loads(resp.read().decode("utf-8"))
            except Exception as e:
                self.send_json({"status": "error", "error": f"查询状态失败：{e}"}, status=502)
                return

            if st.get("status") == "done":
                try:
                    entry = download_and_record_job(job_id)
                except Exception as e:
                    self.send_json({"status": "error", "error": f"视频下载失败：{e}"}, status=502)
                    return
                self.send_json({"status": "done", "item": entry})
                return

            self.send_json(st)
            return

        if path.startswith("/videos/avatar_clips/"):
            filename = os.path.basename(path.split("/videos/avatar_clips/", 1)[1])
            self.serve_file(AVATAR_CLIPS_DIR / filename, download=False)
            return

        if path.startswith("/videos/"):
            filename = os.path.basename(path.split("/videos/", 1)[1])
            download = query.get("download", ["0"])[0] == "1"
            self.serve_file(VIDEOS_DIR / filename, download=download)
            return

        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        target = (WEB_DIR / rel).resolve()
        if not str(target).startswith(str(WEB_DIR.resolve())) or not target.exists():
            target = WEB_DIR / "index.html"
        self.serve_file(target)

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path

        if path == "/api/config":
            try:
                body = self.read_json()
                cfg = save_config(body)
                self.send_json({"ok": True, "config": cfg})
            except Exception as e:
                self.send_json({"ok": False, "error": str(e)}, status=400)
            return

        if path == "/api/avatar/ask":
            self.handle_avatar_ask_sse()
            return

        if path == "/api/avatar/cancel":
            with data_lock:
                for ev in avatar_sessions.values():
                    ev.set()
                avatar_sessions.clear()
            self.send_json({"ok": True})
            return

        if path == "/api/avatar/upload":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                ctype = self.headers.get("Content-Type", "application/octet-stream")
                with avatar_request("POST", "/avatar/upload", raw_body=raw, content_type=ctype, timeout=180) as resp:
                    res = json.loads(resp.read().decode("utf-8"))
                self.send_json(res)
            except Exception as e:
                self.send_json({"ok": False, "error": f"上传老师形象失败：{e}"}, status=502)
            return

        if path == "/api/generate":
            try:
                body = self.read_json()
                prompt = str(body.get("prompt", "")).strip()
                if not prompt:
                    self.send_json({"error": "请输入视频提示词"}, status=400)
                    return

                payload = {
                    "prompt": prompt,
                    "negative_prompt": str(
                        body.get(
                            "negative_prompt",
                            "worst quality, inconsistent motion, blurry, jittery, distorted",
                        )
                    ),
                    "width": int(body.get("width", 832)),
                    "height": int(body.get("height", 480)),
                    "num_frames": int(body.get("num_frames", 121)),
                    "num_inference_steps": int(body.get("num_inference_steps", 8)),
                    "guidance_scale": float(body.get("guidance_scale", 1.0)),
                }

                with colab_request("POST", "/submit", payload=payload, timeout=30) as resp:
                    res = json.loads(resp.read().decode("utf-8"))

                job_id = res["job_id"]
                active_jobs[job_id] = {**payload, "created_at": time.time()}
                threading.Thread(target=watch_job_background, args=(job_id,), daemon=True).start()
                self.send_json({"job_id": job_id, "status": "queued"})
            except ValueError as e:
                self.send_json({"error": str(e)}, status=400)
            except urllib.error.HTTPError as e:
                detail = e.read().decode("utf-8", errors="ignore")
                self.send_json({"error": f"Colab 服务拒绝请求 (HTTP {e.code})：{detail}"}, status=502)
            except Exception as e:
                self.send_json({"error": f"无法连接 Colab 服务：{e}"}, status=502)
            return

        if path == "/api/sync-colab":
            try:
                with colab_request("GET", "/list", timeout=15) as resp:
                    remote = json.loads(resp.read().decode("utf-8"))
                synced = 0
                for item in remote.get("items", []):
                    jid = item.get("id")
                    if not jid:
                        continue
                    local_path = VIDEOS_DIR / f"{jid}.mp4"
                    if not local_path.exists():
                        if jid not in active_jobs and item.get("prompt"):
                            active_jobs[jid] = {"prompt": item.get("prompt")}
                        download_and_record_job(jid)
                        synced += 1
                self.send_json({"ok": True, "synced": synced, "items": load_history()})
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    self.send_json(
                        {"ok": False, "error": "当前 Colab 第 3 格是旧版，暂不支持列出云端历史；已自动扫描本地 ./videos/ 目录。"},
                        status=404,
                    )
                else:
                    self.send_json({"ok": False, "error": f"同步失败 (HTTP {e.code})"}, status=502)
            except Exception as e:
                self.send_json({"ok": False, "error": f"同步失败：{e}"}, status=502)
            return

        self.send_json({"error": "Not found"}, status=404)

    def do_DELETE(self):
        path = urllib.parse.urlparse(self.path).path
        if path.startswith("/api/history/"):
            job_id = path.split("/api/history/", 1)[1].strip("/")
            items = load_history()
            kept = []
            removed = None
            for it in items:
                if it.get("id") == job_id:
                    removed = it
                else:
                    kept.append(it)
            if removed:
                file_path = VIDEOS_DIR / removed["filename"]
                if file_path.exists():
                    try:
                        file_path.unlink()
                    except Exception:
                        pass
                save_history(kept)
                self.send_json({"ok": True})
                return
            self.send_json({"error": "记录不存在"}, status=404)
            return

        self.send_json({"error": "Not found"}, status=404)


class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    port = int(os.environ.get("PORT", "8765"))
    host = os.environ.get("HOST", "127.0.0.1")
    url = f"http://{host}:{port}"

    server = ThreadedHTTPServer((host, port), StudioHandler)
    print("=" * 56)
    print("  Happy Video Studio 已启动")
    print(f"  打开浏览器访问: {url}")
    print(f"  视频本地保存目录: {VIDEOS_DIR}")
    print("  按 Ctrl+C 停止服务")
    print("=" * 56)

    if os.environ.get("NO_BROWSER") != "1":
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n服务已停止。")
        server.server_close()


if __name__ == "__main__":
    main()
