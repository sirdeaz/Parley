from contextlib import asynccontextmanager

from fastapi import FastAPI
from sqlmodel import Session

from . import auth
from .api import router
from .db import get_engine
from .ui_api import router as ui_router


@asynccontextmanager
async def lifespan(_: FastAPI):
    auth.check_transport()
    with Session(get_engine()) as s:
        auth.ensure_setup_code(s)
    yield


app = FastAPI(title="Parley", lifespan=lifespan)
app.include_router(router)
app.include_router(ui_router)


@app.get("/api/health")
def health():
    return {"ok": True}
