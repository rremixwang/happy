#!/usr/bin/env python3
"""
Happy Video Studio - 本地 Web 控制台与 Google Colab 云端 GPU 代理服务
零第三方依赖，仅使用 Python 3 标准库即可运行。
"""

import http.server
import json
import mimetypes
import os
import socketserver
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
VIDEOS_DIR = BASE_DIR / "videos"
CONFIG_PATH = BASE_DIR / "config.json"
HISTORY_PATH = VIDEOS_DIR / "history.json"

VIDEOS_DIR.mkdir(parents=True, exist_ok=True)

data_lock = threading.Lock()
active_jobs = {}  # job_id -> metadata waiting to download


def load_config() -> dict:
    if CONFIG_PATH.exists():
        try:
            return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"server_url": "", "api_key": ""}


def save_config(cfg: dict) -> None:
    with data_lock:
        CONFIG_PATH.write_text(
            json.dumps(
                {
                    "server_url": cfg.get("server_url", "").strip().rstrip("/"),
                    "api_key": cfg.get("api_key", "").strip(),
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )


def load_history() -> list:
    if HISTORY_PATH.exists():
        try:
            items = json.loads(HISTORY_PATH.read_text(encoding="utf-8"))
            # 过滤掉本地文件已被删除的记录
            return [it for it in items if (VIDEOS_DIR / it["filename"]).exists()]
        except Exception:
            pass
    return []


def save_history(items: list) -> None:
    with data_lock:
        HISTORY_PATH.write_text(
            json.dumps(items, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )


def prepend_history(entry: dict) -> None:
    items = load_history()
    items = [it for it in items if it.get("id") != entry.get("id")]
    items.insert(0, entry)
    save_history(items)


def colab_request(method: str, path: str, payload=None, timeout: int = 30):
    cfg = load_config()
    server_url = cfg.get("server_url", "").rstrip("/")
    api_key = cfg.get("api_key", "")
    if not server_url or not api_key:
        raise ValueError("尚未配置 Colab SERVER_URL 或 API_KEY，请先点击右上角进行配置。")

    url = f"{server_url}{path}"
    body = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {
        "X-API-Key": api_key,
        "User-Agent": "HappyVideoStudio/1.0",
    }
    if body is not None:
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    return urllib.request.urlopen(req, timeout=timeout)


class StudioHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        # 精简终端日志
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

        # 支持视频拖动进度条 (HTTP Range)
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
            self.send_header(
                "Content-Disposition",
                f'attachment; filename="{file_path.name}"',
            )
        self.end_headers()
        with open(file_path, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/api/config":
            cfg = load_config()
            self.send_json(cfg)
            return

        if path == "/api/test-connection":
            try:
                with colab_request("GET", "/status/__ping__", timeout=10) as resp:
                    self.send_json({"ok": True, "message": "已连接到 Google Colab GPU 服务"})
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    # 404 Job not found 表示接口连通且 API Key 校验通过
                    self.send_json({"ok": True, "message": "已连接到 Google Colab GPU 服务"})
                elif e.code == 401:
                    self.send_json({"ok": False, "message": "API Key 不正确，请核对 Colab 输出"}, status=401)
                else:
                    self.send_json({"ok": False, "message": f"远端返回 HTTP {e.code}"}, status=502)
            except Exception as e:
                self.send_json({"ok": False, "message": f"无法连接 Colab 服务：{e}"}, status=502)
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
                filename = f"{job_id}.mp4"
                local_path = VIDEOS_DIR / filename
                if not local_path.exists():
                    try:
                        with colab_request("GET", f"/download/{job_id}", timeout=180) as dl:
                            tmp_path = VIDEOS_DIR / f".{filename}.part"
                            with open(tmp_path, "wb") as f:
                                while True:
                                    chunk = dl.read(65536)
                                    if not chunk:
                                        break
                                    f.write(chunk)
                            tmp_path.replace(local_path)
                    except Exception as e:
                        self.send_json({"status": "error", "error": f"视频下载失败：{e}"}, status=502)
                        return

                meta = active_jobs.pop(job_id, {})
                entry = {
                    "id": job_id,
                    "filename": filename,
                    "url": f"/videos/{filename}",
                    "local_path": str(local_path),
                    "prompt": meta.get("prompt", ""),
                    "negative_prompt": meta.get("negative_prompt", ""),
                    "width": meta.get("width", 832),
                    "height": meta.get("height", 480),
                    "num_frames": meta.get("num_frames", 81),
                    "num_inference_steps": meta.get("num_inference_steps", 30),
                    "guidance_scale": meta.get("guidance_scale", 5.0),
                    "elapsed": round(time.time() - meta.get("created_at", time.time()), 1),
                    "created_at": int(time.time()),
                }
                prepend_history(entry)
                self.send_json({"status": "done", "item": entry})
                return

            self.send_json(st)
            return

        if path.startswith("/videos/"):
            filename = os.path.basename(path.split("/videos/", 1)[1])
            download = query.get("download", ["0"])[0] == "1"
            self.serve_file(VIDEOS_DIR / filename, download=download)
            return

        # 静态网页资源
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
                save_config(body)
                self.send_json({"ok": True, "config": load_config()})
            except Exception as e:
                self.send_json({"ok": False, "error": str(e)}, status=400)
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
                            "画面模糊，畸形，低画质，静止不动，闪烁，水印，文字乱码",
                        )
                    ),
                    "width": int(body.get("width", 832)),
                    "height": int(body.get("height", 480)),
                    "num_frames": int(body.get("num_frames", 81)),
                    "num_inference_steps": int(body.get("num_inference_steps", 30)),
                    "guidance_scale": float(body.get("guidance_scale", 5.0)),
                }

                with colab_request("POST", "/submit", payload=payload, timeout=30) as resp:
                    res = json.loads(resp.read().decode("utf-8"))

                job_id = res["job_id"]
                active_jobs[job_id] = {**payload, "created_at": time.time()}
                self.send_json({"job_id": job_id, "status": "queued"})
            except ValueError as e:
                self.send_json({"error": str(e)}, status=400)
            except urllib.error.HTTPError as e:
                detail = e.read().decode("utf-8", errors="ignore")
                self.send_json({"error": f"Colab 服务拒绝请求 (HTTP {e.code})：{detail}"}, status=502)
            except Exception as e:
                self.send_json({"error": f"无法连接 Colab 服务：{e}"}, status=502)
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
    print(f"  Happy Video Studio 已启动")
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
