"""Loopback Clearcoat launcher. Starts a dedicated ComfyUI only on demand."""
import json
import os
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser

ROOT = Path(__file__).resolve().parent
COMFY = Path(os.environ.get("COMFY_HOME", Path.home() / "ComfyUI")).resolve()
ORIGIN = "http://127.0.0.1:8321"
IDLE = 60
lock = threading.Lock()
child = None
last_used = 0
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def queue_state():
    try:
        with opener.open("http://127.0.0.1:8188/queue", timeout=2) as response:
            info = json.load(response)
        return bool(info["queue_pending"] or info["queue_running"])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def ensure_studio():
    global child, last_used
    with lock:
        last_used = time.monotonic()
        if queue_state() is not None:
            return
        if child is None or child.poll() is not None:
            if not (COMFY / "main.py").is_file():
                raise RuntimeError("Set COMFY_HOME to the folder containing ComfyUI main.py.")
            python = os.environ.get("COMFY_PYTHON")
            if not python:
                python = next((str(COMFY / p) for p in (
                    "venv/Scripts/python.exe", ".venv/Scripts/python.exe",
                    "venv/bin/python", ".venv/bin/python", "../python_embeded/python.exe"
                ) if (COMFY / p).is_file()), sys.executable)
            child = subprocess.Popen([python, "main.py", "--listen", "127.0.0.1",
                "--port", "8188", "--enable-cors-header", ORIGIN,
                "--disable-all-custom-nodes", "--disable-auto-launch",
                "--disable-pinned-memory", "--fast-disk", "--disable-cuda-malloc"], cwd=COMFY)
        for _ in range(180):
            if child.poll() is not None:
                raise RuntimeError("ComfyUI exited. Check its Python environment and port 8188.")
            if queue_state() is not None:
                last_used = time.monotonic()
                return
            time.sleep(1)
        raise RuntimeError("ComfyUI startup timed out. Check the launcher console.")


def stop_owned(proc):
    if proc.poll() is not None:
        return
    if os.name == "nt":
        # Windows venv delegates to a second python.exe that owns CUDA.
        subprocess.run(["taskkill.exe", "/PID", str(proc.pid), "/T", "/F"], check=False)
    else:
        proc.terminate()


def monitor():
    global last_used, child
    while True:
        time.sleep(5)
        with lock:
            if child is None or child.poll() is not None:
                continue
            busy = queue_state()
            if busy is True:
                last_used = time.monotonic()
            elif busy is False and time.monotonic() - last_used >= IDLE:
                # Never terminate a separately started ComfyUI instance.
                stop_owned(child)
                if child.poll() is None and os.name == "nt":
                    continue
                child.wait(timeout=10)
                child = None
                print("ComfyUI idle. Released GPU.", flush=True)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def send_head(self):
        file = Path(self.translate_path(self.path)).resolve()
        if file == ROOT:
            file = ROOT / "index.html"
        if not file.is_relative_to(ROOT) or file.suffix.lower() not in {
            ".html", ".css", ".js", ".png", ".jpg", ".svg", ".webmanifest", ".json", ".webp"
        } or not file.is_file() or any(part.startswith(".") for part in file.relative_to(ROOT).parts):
            self.send_error(404)
            return None
        return super().send_head()

    def do_POST(self):
        if (self.path != "/__studio" or self.headers.get("Origin") != ORIGIN
                or self.headers.get("Host") != "127.0.0.1:8321"
                or self.headers.get("X-Clearcoat") != "start"):
            return self.send_error(403)
        try:
            ensure_studio()
        except (RuntimeError, OSError) as error:
            self.send_response(503)
            self.end_headers()
            self.wfile.write(str(error).encode())
            return
        self.send_response(204)
        self.end_headers()


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 8321), Handler)
    threading.Thread(target=monitor, daemon=True).start()
    print("Clearcoat ready at " + ORIGIN, flush=True)
    if "--no-browser" not in sys.argv:
        webbrowser.open(ORIGIN)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        if child and child.poll() is None and queue_state() is False:
            stop_owned(child)
