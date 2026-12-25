"""Run the browser against real Uvicorn processes with isolated listings and notes."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from threading import Thread
import time

import uvicorn

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import app  # noqa: E402
from datastore import PropertyStore, write_listings  # noqa: E402


def exercise(directory, public):
    os.environ["WHS_READ_ONLY"] = "1" if public else "0"
    os.environ.pop("REALTOR_SCRAPING_AUTHORIZED", None)
    app.store = PropertyStore(str(directory / "properties.json"), str(directory / "research.json"))
    app.COMPACT_FILE = str(directory / "properties.compact.json")
    app.DATA_JS_FILE = str(directory / "data.js")
    server = uvicorn.Server(uvicorn.Config(app.app, log_level="warning"))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        thread = Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 10
            while not server.started:
                if not thread.is_alive() or time.monotonic() >= deadline:
                    raise RuntimeError("Uvicorn did not start")
                time.sleep(.05)
            subprocess.run(["node", "tests/backend_qa.cjs", str(sock.getsockname()[1]),
                            "public" if public else "private"], cwd=ROOT, check=True, timeout=90)
        finally:
            server.should_exit = True
            thread.join(timeout=10)
            if thread.is_alive():
                raise RuntimeError("Uvicorn did not stop")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        rows = json.loads((ROOT / "properties.json").read_text(encoding="utf-8"))[:8]
        write_listings(rows, str(root / "properties.json"))
        exercise(root, False)
        state = (root / "research.json").read_bytes()
        assert b"isolated-browser-note" in state
        assert b"recovered-after-failure" in state
        exercise(root, True)
        assert (root / "research.json").read_bytes() == state
