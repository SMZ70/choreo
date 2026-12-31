"""Shared Checklist — FastAPI backend with live WebSocket sync.

Design goals: robust, dependency-light, no build step. The frontend is
plain static files; every mutation broadcasts the full (tiny) state to all
connected browsers so clients never drift out of sync.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime
from pathlib import Path
from typing import Annotated

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import AfterValidator, BaseModel, Field

from . import db

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"

app = FastAPI(title="Shared Checklist")


@app.middleware("http")
async def method_override(request, call_next):
    """Allow PATCH/DELETE to be tunnelled over POST via a header.

    Some reverse proxies only permit GET/HEAD/POST. The frontend sends those
    verbs as POST + `X-HTTP-Method-Override`, which we translate back here so
    the same code works directly and behind a restrictive proxy.
    """
    if request.method == "POST":
        ovr = request.headers.get("x-http-method-override", "").upper()
        if ovr in ("PATCH", "DELETE", "PUT"):
            request.scope["method"] = ovr
    return await call_next(request)


# ---------------------------------------------------------------------------
# WebSocket hub
# ---------------------------------------------------------------------------

class Hub:
    def __init__(self) -> None:
        self._clients: set[WebSocket] = set()
        self._lock = asyncio.Lock()

    async def join(self, ws: WebSocket) -> None:
        await ws.accept()
        async with self._lock:
            self._clients.add(ws)

    async def leave(self, ws: WebSocket) -> None:
        async with self._lock:
            self._clients.discard(ws)

    async def broadcast(self, payload: dict) -> None:
        msg = json.dumps(payload)
        async with self._lock:
            dead = []
            for ws in self._clients:
                try:
                    await ws.send_text(msg)
                except Exception:
                    dead.append(ws)
            for ws in dead:
                self._clients.discard(ws)


hub = Hub()


async def push_state() -> None:
    await hub.broadcast({"type": "state", "data": db.get_state()})


@app.on_event("startup")
def _startup() -> None:
    db.init()


# ---------------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------------

class ListCreate(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    emoji: str = Field(default="📝", max_length=8)
    color: str = Field(default="indigo", max_length=20)
    kind: str = Field(default="generic", max_length=20)


class ListPatch(BaseModel):
    name: str | None = Field(default=None, max_length=80)
    emoji: str | None = Field(default=None, max_length=8)
    color: str | None = Field(default=None, max_length=20)
    kind: str | None = Field(default=None, max_length=20)
    archived: int | None = None


def _check_due(v: str) -> str:
    if v:
        datetime.strptime(v, "%Y-%m-%dT%H:%M" if "T" in v else "%Y-%m-%d")
    return v


# '' (none), 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:MM', in the household's local time
Due = Annotated[str, Field(pattern=r"^(\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?)?$"), AfterValidator(_check_due)]
TagName = Annotated[str, Field(min_length=1, max_length=40)]


class ItemCreate(BaseModel):
    text: str = Field(min_length=1, max_length=500)
    note: str = Field(default="", max_length=2000)
    by: str = Field(default="", max_length=40)
    assignee: str = Field(default="", max_length=40)
    qty: int = Field(default=1, ge=1, le=9999)
    parent_id: str | None = Field(default=None, max_length=32)
    tags: list[str] = Field(default_factory=list, max_length=50)
    due: Due = ""


class ItemPatch(BaseModel):
    text: str | None = Field(default=None, max_length=500)
    note: str | None = Field(default=None, max_length=2000)
    done: bool | None = None
    position: float | None = None
    assignee: str | None = Field(default=None, max_length=40)
    qty: int | None = Field(default=None, ge=1, le=9999)
    tags: list[str] | None = Field(default=None, max_length=50)
    due: Due | None = None
    by: str = Field(default="", max_length=40)


class SubItem(BaseModel):
    text: str = Field(min_length=1, max_length=500)
    assignee: str = Field(default="", max_length=40)


class BulkItem(ItemCreate):
    tag_names: list[TagName] = Field(default_factory=list, max_length=20)
    children: list[SubItem] = Field(default_factory=list, max_length=50)


class BulkCreate(BaseModel):
    items: list[BulkItem] = Field(min_length=1, max_length=300)
    by: str = Field(default="", max_length=40)


class TemplateItem(BaseModel):
    text: str = Field(min_length=1, max_length=500)
    note: str = Field(default="", max_length=2000)
    assignee: str = Field(default="", max_length=40)
    qty: int = Field(default=1, ge=1, le=9999)
    tag_names: list[TagName] = Field(default_factory=list, max_length=20)
    days_before: int = Field(default=0, ge=0, le=60)   # relative to the day the template is used for
    time: str = Field(default="", pattern=r"^([01]\d:[0-5]\d|2[0-3]:[0-5]\d)?$")
    children: list[SubItem] = Field(default_factory=list, max_length=50)


class TemplateBody(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    items: list[TemplateItem] = Field(min_length=1, max_length=300)


class TagBody(BaseModel):
    name: str = Field(min_length=1, max_length=40)


class Order(BaseModel):
    order: list[str]


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------

@app.get("/api/state")
def api_state() -> dict:
    return db.get_state()


@app.post("/api/lists")
async def api_create_list(body: ListCreate) -> dict:
    lid = db.create_list(body.name.strip(), body.emoji, body.color, body.kind)
    await push_state()
    return {"id": lid}


@app.patch("/api/lists/{list_id}")
async def api_patch_list(list_id: str, body: ListPatch) -> dict:
    db.update_list(list_id, body.model_dump(exclude_none=True))
    await push_state()
    return {"ok": True}


@app.delete("/api/lists/{list_id}")
async def api_delete_list(list_id: str) -> dict:
    db.delete_list(list_id)
    await push_state()
    return {"ok": True}


@app.post("/api/lists/reorder")
async def api_reorder_lists(body: Order) -> dict:
    db.reorder_lists(body.order)
    await push_state()
    return {"ok": True}


@app.post("/api/lists/{list_id}/items")
async def api_create_item(list_id: str, body: ItemCreate) -> dict:
    iid = db.create_item(list_id, body.text.strip(), body.note.strip(), body.by,
                         body.assignee, body.qty, body.parent_id, body.tags, body.due)
    if iid is None:
        return JSONResponse({"error": "list not found"}, status_code=404)
    await push_state()
    return {"id": iid}


@app.post("/api/lists/{list_id}/items/bulk")
async def api_create_items(list_id: str, body: BulkCreate) -> dict:
    ids = db.create_items(list_id, [i.model_dump() for i in body.items], body.by)
    if ids is None:
        return JSONResponse({"error": "list not found"}, status_code=404)
    await push_state()
    return {"ids": ids}


@app.get("/api/lists/{list_id}/history")
def api_history(list_id: str) -> dict:
    return {"items": db.get_history(list_id)}


@app.delete("/api/lists/{list_id}/history")
async def api_clear_history(list_id: str) -> dict:
    n = db.clear_history(list_id)
    await push_state()
    return {"deleted": n}


@app.post("/api/lists/{list_id}/templates")
async def api_create_template(list_id: str, body: TemplateBody) -> dict:
    tid = db.create_template(list_id, body.name.strip(), [i.model_dump() for i in body.items])
    if tid is None:
        return JSONResponse({"error": "list not found"}, status_code=404)
    await push_state()
    return {"id": tid}


@app.patch("/api/templates/{template_id}")
async def api_update_template(template_id: str, body: TemplateBody) -> dict:
    db.update_template(template_id, body.name.strip(), [i.model_dump() for i in body.items])
    await push_state()
    return {"ok": True}


@app.delete("/api/templates/{template_id}")
async def api_delete_template(template_id: str) -> dict:
    db.delete_template(template_id)
    await push_state()
    return {"ok": True}


@app.patch("/api/items/{item_id}")
async def api_patch_item(item_id: str, body: ItemPatch) -> dict:
    db.update_item(item_id, body.model_dump(exclude={"by"}, exclude_none=True), body.by)
    await push_state()
    return {"ok": True}


@app.delete("/api/items/{item_id}")
async def api_delete_item(item_id: str) -> dict:
    db.delete_item(item_id)
    await push_state()
    return {"ok": True}


@app.post("/api/lists/{list_id}/clear-completed")
async def api_clear_completed(list_id: str) -> dict:
    n = db.clear_completed(list_id)
    await push_state()
    return {"cleared": n}


@app.post("/api/lists/{list_id}/items/reorder")
async def api_reorder_items(list_id: str, body: Order) -> dict:
    db.reorder_items(list_id, body.order)
    await push_state()
    return {"ok": True}


@app.post("/api/lists/{list_id}/tags")
async def api_create_tag(list_id: str, body: TagBody) -> dict:
    name = " ".join(body.name.split())
    if not name:
        return JSONResponse({"error": "empty name"}, status_code=422)
    tid = db.create_tag(list_id, name)
    if tid is None:
        return JSONResponse({"error": "list not found"}, status_code=404)
    await push_state()
    return {"id": tid}


@app.patch("/api/tags/{tag_id}")
async def api_rename_tag(tag_id: str, body: TagBody) -> dict:
    name = " ".join(body.name.split())
    if not name:
        return JSONResponse({"error": "empty name"}, status_code=422)
    if not db.rename_tag(tag_id, name):
        return JSONResponse({"error": "name already used"}, status_code=409)
    await push_state()
    return {"ok": True}


@app.delete("/api/tags/{tag_id}")
async def api_delete_tag(tag_id: str) -> dict:
    db.delete_tag(tag_id)
    await push_state()
    return {"ok": True}


@app.get("/api/health")
def api_health() -> dict:
    return {"ok": True}


# ---------------------------------------------------------------------------
# WebSocket
# ---------------------------------------------------------------------------

@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket) -> None:
    await hub.join(ws)
    try:
        # Send current state immediately on connect.
        await ws.send_text(json.dumps({"type": "state", "data": db.get_state()}))
        while True:
            # We don't need inbound messages; keep the socket alive and
            # drain pings/keepalives so disconnects are detected.
            await ws.receive_text()
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        await hub.leave(ws)


# ---------------------------------------------------------------------------
# Static frontend (mounted last so /api and /ws win)
# ---------------------------------------------------------------------------

@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
