from fastapi import FastAPI

from .api import router

app = FastAPI(title="Parley")
app.include_router(router)


@app.get("/api/health")
def health():
    return {"ok": True}
