import asyncio
import os
from pathlib import Path
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from sqlmodel import Session

from . import auth, retention
from .api import router
from .db import get_engine
from . import mcp_http
from .ui_api import router as ui_router
from .ui_threads import router as ui_threads_router


async def purge_forever(every_seconds: int = 3600):
    while True:
        with Session(get_engine()) as s:
            retention.purge(s)
        await asyncio.sleep(every_seconds)


@asynccontextmanager
async def lifespan(_: FastAPI):
    auth.check_transport()
    with Session(get_engine()) as s:
        auth.ensure_setup_code(s)
    task = asyncio.create_task(purge_forever())
    async with mcp_http.gate.running():
        yield
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task


app = FastAPI(title="Parley", lifespan=lifespan)
app.include_router(router)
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
    if path not in ("", "index.html") and f.is_file() and root.resolve() in f.parents:
        return FileResponse(f)
    # Without this a browser may reuse its copy for a while, and open an old build.
    return FileResponse(root / "index.html", headers={"Cache-Control": "no-cache"})
