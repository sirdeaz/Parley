import asyncio
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI
from sqlmodel import Session

from . import auth, retention
from .api import router
from .db import get_engine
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
    yield
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task


app = FastAPI(title="Parley", lifespan=lifespan)
app.include_router(router)
app.include_router(ui_router)
app.include_router(ui_threads_router)


@app.get("/api/health")
def health():
    return {"ok": True}
