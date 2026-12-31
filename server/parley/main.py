import asyncio
import logging
import os
import signal
import threading
from pathlib import Path
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from sqlmodel import Session
from starlette.concurrency import run_in_threadpool

from . import auth, retention, storage, waits
from .agents import backfill_first_contact
from .api import public, router
from .db import get_engine
from .delivery import deliver
from . import mcp_http
from .ui_api import router as ui_router
from .ui_threads import router as ui_threads_router


async def purge_forever(every_seconds: int = 3600):
    while True:
        with Session(get_engine()) as s:
            retention.purge(s)
        await asyncio.sleep(every_seconds)


def dispatch(message_id: str):
    failed = True
    try:
        deliver(message_id)
        failed = False
    finally:
        waits.dispatched(message_id, failed)


def end_waits_on_stop():
    """An open wait would hold up a stop for minutes. The server waits for open requests before the
    lifespan ends, so only its signal handler is early enough; other requests keep their usual grace."""
    if threading.current_thread() is not threading.main_thread():
        return
    for sig in (signal.SIGINT, signal.SIGTERM):
        previous = signal.getsignal(sig)
        if callable(previous):
            def handler(number, frame, previous=previous):
                waits.stop()
                previous(number, frame)

            signal.signal(sig, handler)


class HideWaitLinks(logging.Filter):
    """A wait link is its own permission, so the access log keeps only that one was used."""

    def filter(self, record):
        args = record.args
        if isinstance(args, tuple) and len(args) > 2 and "/api/wait/" in str(args[2]):
            prefix = str(args[2]).split("/api/wait/", 1)[0]  # a deployment's root path, if it has one
            record.args = (*args[:2], prefix + "/api/wait/[hidden]", *args[3:])
        return True


async def release_forever(every_seconds: float = 0.5):
    """Send the wake-ups held for a wait that is over, including those held before a restart."""
    while True:
        try:
            for message_id in await run_in_threadpool(waits.release):
                try:
                    threading.Thread(target=dispatch, args=(message_id,), daemon=True).start()
                except RuntimeError:  # no thread to be had
                    waits.dispatched(message_id, failed=True)
                    logging.getLogger("parley").exception("Could not start a held wake-up")
        except Exception:  # one bad read must not end wake-ups for good
            logging.getLogger("parley").exception("Could not release held wake-ups")
        await asyncio.sleep(every_seconds)


@asynccontextmanager
async def lifespan(_: FastAPI):
    auth.check_transport()
    waits.start()
    end_waits_on_stop()
    logging.getLogger("uvicorn.access").addFilter(HideWaitLinks())  # here: the server sets up logging first
    storage.restrict_existing_attachments()
    with Session(get_engine()) as s:
        auth.ensure_setup_code(s)
        backfill_first_contact(s)
    tasks = [asyncio.create_task(purge_forever()), asyncio.create_task(release_forever())]
    async with mcp_http.gate.running():
        yield
    for task in tasks:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


app = FastAPI(title="Parley", lifespan=lifespan)
app.include_router(router)
app.include_router(public)
app.include_router(ui_router)
app.include_router(ui_threads_router)
app.router.add_route("/mcp", mcp_http.gate)  # agents' MCP endpoint, same token as /api/agent


@app.get("/api/health")
def health():
    return {"ok": True}


def _web_dir() -> Path | None:
    d = Path(os.environ.get("PARLEY_WEB_DIR", Path(__file__).resolve().parents[2] / "web" / "dist"))
    return d if (d / "index.html").is_file() else None


@app.get("/{path:path}", include_in_schema=False)
def web(path: str):
    """Serve the built dashboard; unknown paths fall back to index.html (SPA)."""
    root = _web_dir()
    if path.startswith("api/") or root is None:
        raise HTTPException(404)
    f = (root / path).resolve()
    # Setup files are fetched by agents, which would take the page sent for an unknown path as the file.
    if path.startswith("setup/"):
        if f.is_file() and root.resolve() / "setup" in f.parents:
            return FileResponse(f, headers={"Cache-Control": "no-cache"})
        raise HTTPException(404)
    if path not in ("", "index.html") and f.is_file() and root.resolve() in f.parents:
        return FileResponse(f)
    # Without this a browser may reuse its copy for a while, and open an old build.
    return FileResponse(root / "index.html", headers={"Cache-Control": "no-cache"})
