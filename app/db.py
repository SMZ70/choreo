"""SQLite storage layer for the shared checklist app.

Uses a single connection with WAL mode and a write lock. For a two-user
home LAN app this is rock solid: WAL gives concurrent readers, and the
lock serializes the handful of writes we ever do.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Any

DB_PATH = Path(os.environ.get("CHECKLIST_DB", Path(__file__).resolve().parent.parent / "data" / "checklist.db"))

_LOCK = threading.RLock()
_CONN: sqlite3.Connection | None = None


def _now() -> float:
    return time.time()


def new_id() -> str:
    return uuid.uuid4().hex[:12]


SCHEMA = """
CREATE TABLE IF NOT EXISTS lists (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    emoji      TEXT NOT NULL DEFAULT '📝',
    color      TEXT NOT NULL DEFAULT 'indigo',
    kind       TEXT NOT NULL DEFAULT 'generic',
    position   REAL NOT NULL DEFAULT 0,
    archived   INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
    id         TEXT PRIMARY KEY,
    list_id    TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    text       TEXT NOT NULL,
    note       TEXT NOT NULL DEFAULT '',
    done       INTEGER NOT NULL DEFAULT 0,
    position   REAL NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL DEFAULT '',
    done_by    TEXT NOT NULL DEFAULT '',
    assignee   TEXT NOT NULL DEFAULT '',
    qty        INTEGER NOT NULL DEFAULT 1,
    parent_id  TEXT,
    created_at REAL NOT NULL,
    done_at    REAL,
    due        TEXT NOT NULL DEFAULT '',     -- '', 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:MM', local time
    archived   INTEGER NOT NULL DEFAULT 0    -- done and moved to the history by hand
);

CREATE INDEX IF NOT EXISTS idx_items_list ON items(list_id);

-- Free-form labels (a store, a type, ...). They belong to a list and outlive
-- the items that use them, so clearing bought items keeps the labels around.
CREATE TABLE IF NOT EXISTS tags (
    id         TEXT PRIMARY KEY,
    list_id    TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    color      INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS item_tags (
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    tag_id  TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (item_id, tag_id)
);

-- Which tags an item text carried last, so a repeat purchase is tagged by
-- itself even after the bought items were cleared.
CREATE TABLE IF NOT EXISTS tag_memory (
    list_id  TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    item_key TEXT NOT NULL,
    tag_id   TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (list_id, item_key, tag_id)
);

-- Reusable sets of items. The items are a JSON array, see TemplateItem in main.py.
CREATE TABLE IF NOT EXISTS templates (
    id         TEXT PRIMARY KEY,
    list_id    TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    items      TEXT NOT NULL,
    created_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tags_list ON tags(list_id);
CREATE INDEX IF NOT EXISTS idx_item_tags_tag ON item_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_tag_memory_tag ON tag_memory(tag_id);
"""


def connect() -> sqlite3.Connection:
    global _CONN
    if _CONN is None:
        DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.executescript(SCHEMA)
        _migrate(conn)
        conn.commit()
        _CONN = conn
    return _CONN


def _migrate(conn: sqlite3.Connection) -> None:
    """Additive, idempotent migrations for existing databases."""
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(items)").fetchall()}
    if "assignee" not in cols:
        conn.execute("ALTER TABLE items ADD COLUMN assignee TEXT NOT NULL DEFAULT ''")
    if "qty" not in cols:
        conn.execute("ALTER TABLE items ADD COLUMN qty INTEGER NOT NULL DEFAULT 1")
    if "parent_id" not in cols:
        conn.execute("ALTER TABLE items ADD COLUMN parent_id TEXT")
    if "due" not in cols:
        conn.execute("ALTER TABLE items ADD COLUMN due TEXT NOT NULL DEFAULT ''")
    if "archived" not in cols:
        conn.execute("ALTER TABLE items ADD COLUMN archived INTEGER NOT NULL DEFAULT 0")
    # Create the index after the column is guaranteed to exist (fresh or migrated).
    conn.execute("CREATE INDEX IF NOT EXISTS idx_items_parent ON items(parent_id)")


def init() -> None:
    with _LOCK:
        conn = connect()
        # Seed with a friendly example only if completely empty.
        count = conn.execute("SELECT COUNT(*) AS c FROM lists").fetchone()["c"]
        if count == 0:
            _seed(conn)


def _seed(conn: sqlite3.Connection) -> None:
    now = _now()
    chores = new_id()
    shopping = new_id()
    conn.execute(
        "INSERT INTO lists(id,name,emoji,color,kind,position,created_at) VALUES(?,?,?,?,?,?,?)",
        (chores, "House chores", "🏠", "emerald", "tasks", 0, now),
    )
    conn.execute(
        "INSERT INTO lists(id,name,emoji,color,kind,position,created_at) VALUES(?,?,?,?,?,?,?)",
        (shopping, "Shopping", "🛒", "indigo", "shopping", 1, now),
    )
    starter = [
        (chores, "Water the plants", 0),
        (chores, "Take out recycling", 1),
        (shopping, "Milk", 0),
        (shopping, "Coffee beans", 1),
    ]
    for list_id, text, pos in starter:
        conn.execute(
            "INSERT INTO items(id,list_id,text,position,created_at) VALUES(?,?,?,?,?)",
            (new_id(), list_id, text, pos, now),
        )
    conn.commit()


# ---------------------------------------------------------------------------
# Reads
# ---------------------------------------------------------------------------

HISTORY_AFTER = 24 * 3600  # finished tasks leave the list for the history after a day


def _history_ids(items: list[dict[str, Any]], kinds: dict[str, str]) -> set[str]:
    """Finished top-level tasks that belong to the history; subtasks follow their parent."""
    cutoff = _now() - HISTORY_AFTER
    return {
        i["id"] for i in items
        if i["done"] and not i["parent_id"] and kinds.get(i["list_id"]) == "tasks"
        and (i["archived"] or (i["done_at"] or 0) < cutoff)
    }


def get_state() -> dict[str, Any]:
    with _LOCK:
        conn = connect()
        lists = [dict(r) for r in conn.execute(
            "SELECT * FROM lists WHERE archived=0 ORDER BY position, created_at"
        ).fetchall()]
        items = [dict(r) for r in conn.execute(
            "SELECT i.* FROM items i JOIN lists l ON l.id=i.list_id "
            "WHERE l.archived=0 ORDER BY i.position, i.created_at"
        ).fetchall()]
        tags = [dict(r) for r in conn.execute(
            "SELECT id, list_id, name, color FROM tags ORDER BY created_at, id"
        ).fetchall()]
        links = conn.execute(
            "SELECT it.item_id, it.tag_id FROM item_tags it JOIN tags t ON t.id=it.tag_id "
            "ORDER BY t.created_at, t.id"
        ).fetchall()
        # Everyone who ever used the app, so names survive when their tasks go to the history.
        people = [r["name"] for r in conn.execute(
            "SELECT name FROM (SELECT assignee AS name FROM items UNION ALL SELECT created_by FROM items "
            "UNION ALL SELECT done_by FROM items) WHERE name<>'' GROUP BY name ORDER BY COUNT(*) DESC, name"
        ).fetchall()]
        templates = conn.execute("SELECT id, list_id, name, items FROM templates ORDER BY created_at").fetchall()
        remembered = conn.execute("SELECT list_id, item_key, tag_id FROM tag_memory").fetchall()
    memory: dict[str, dict[str, list[str]]] = {}
    for r in remembered:
        memory.setdefault(r["list_id"], {}).setdefault(r["item_key"], []).append(r["tag_id"])
    tags_by_list: dict[str, list] = {}
    for t in tags:
        tags_by_list.setdefault(t.pop("list_id"), []).append(t)
    tags_by_item: dict[str, list[str]] = {}
    for r in links:
        tags_by_item.setdefault(r["item_id"], []).append(r["tag_id"])
    templates_by_list: dict[str, list] = {}
    for r in templates:
        templates_by_list.setdefault(r["list_id"], []).append(
            {"id": r["id"], "name": r["name"], "items": json.loads(r["items"])}
        )
    history = _history_ids(items, {l["id"]: l["kind"] for l in lists})
    history_count: dict[str, int] = {}
    by_list: dict[str, list] = {l["id"]: [] for l in lists}
    for it in items:
        if it["id"] in history:
            history_count[it["list_id"]] = history_count.get(it["list_id"], 0) + 1
        if it["id"] in history or it["parent_id"] in history:
            continue
        it["done"] = bool(it["done"])
        it["tags"] = tags_by_item.get(it["id"], [])
        by_list.setdefault(it["list_id"], []).append(it)
    for l in lists:
        l["items"] = by_list.get(l["id"], [])
        l["tags"] = tags_by_list.get(l["id"], [])
        l["tag_memory"] = memory.get(l["id"], {})
        l["templates"] = templates_by_list.get(l["id"], [])
        l["history_count"] = history_count.get(l["id"], 0)
    return {"lists": lists, "people": people}


def get_history(list_id: str) -> list[dict[str, Any]]:
    """Finished tasks that left the list, newest first, each with its subtasks."""
    with _LOCK:
        conn = connect()
        kinds = {r["id"]: r["kind"] for r in conn.execute("SELECT id, kind FROM lists WHERE id=?", (list_id,))}
        items = [dict(r) for r in conn.execute(
            "SELECT * FROM items WHERE list_id=? ORDER BY position, created_at", (list_id,)
        ).fetchall()]
        links = conn.execute(
            "SELECT it.item_id, t.name FROM item_tags it JOIN tags t ON t.id=it.tag_id "
            "WHERE t.list_id=? ORDER BY t.created_at", (list_id,)
        ).fetchall()
    names: dict[str, list[str]] = {}
    for r in links:
        names.setdefault(r["item_id"], []).append(r["name"])
    ids = _history_ids(items, kinds)
    out = []
    for it in sorted((i for i in items if i["id"] in ids), key=lambda i: -(i["done_at"] or 0)):
        it["tag_names"] = names.get(it["id"], [])
        it["children"] = [c for c in items if c["parent_id"] == it["id"]]
        out.append(it)
    return out


# ---------------------------------------------------------------------------
# List mutations
# ---------------------------------------------------------------------------

def create_list(name: str, emoji: str, color: str, kind: str) -> str:
    with _LOCK:
        conn = connect()
        pos = conn.execute("SELECT COALESCE(MAX(position),-1)+1 AS p FROM lists WHERE archived=0").fetchone()["p"]
        lid = new_id()
        conn.execute(
            "INSERT INTO lists(id,name,emoji,color,kind,position,created_at) VALUES(?,?,?,?,?,?,?)",
            (lid, name, emoji, color, kind, pos, _now()),
        )
        conn.commit()
        return lid


def update_list(list_id: str, fields: dict[str, Any]) -> None:
    allowed = {"name", "emoji", "color", "kind", "position", "archived"}
    sets = {k: v for k, v in fields.items() if k in allowed and v is not None}
    if not sets:
        return
    with _LOCK:
        conn = connect()
        cols = ", ".join(f"{k}=?" for k in sets)
        conn.execute(f"UPDATE lists SET {cols} WHERE id=?", (*sets.values(), list_id))
        conn.commit()


def delete_list(list_id: str) -> None:
    with _LOCK:
        conn = connect()
        conn.execute("DELETE FROM lists WHERE id=?", (list_id,))
        conn.commit()


def reorder_lists(order: list[str]) -> None:
    with _LOCK:
        conn = connect()
        for pos, lid in enumerate(order):
            conn.execute("UPDATE lists SET position=? WHERE id=?", (pos, lid))
        conn.commit()


# ---------------------------------------------------------------------------
# Tag mutations
# ---------------------------------------------------------------------------

TAG_COLORS = 8  # size of the palette in static/styles.css (--t-0 ... --t-7)


def _text_key(name: str) -> str:
    """Comparison key (textKey() in app.js mirrors it): ignores case, spacing, and Arabic/Persian letter variants."""
    s = unicodedata.normalize("NFKC", name).casefold()
    s = s.replace("ي", "ی").replace("ك", "ک").replace("\u200c", "")
    return "".join(s.split())


def _find_tag(conn: sqlite3.Connection, list_id: str, name: str) -> str | None:
    key = _text_key(name)
    for r in conn.execute("SELECT id, name FROM tags WHERE list_id=?", (list_id,)).fetchall():
        if _text_key(r["name"]) == key:
            return r["id"]
    return None


def create_tag(list_id: str, name: str) -> str | None:
    """Create a tag, or return the existing one with an equivalent name."""
    with _LOCK:
        conn = connect()
        if not conn.execute("SELECT 1 FROM lists WHERE id=?", (list_id,)).fetchone():
            return None
        existing = _find_tag(conn, list_id, name)
        if existing:
            return existing
        used = [r["color"] for r in conn.execute("SELECT color FROM tags WHERE list_id=?", (list_id,)).fetchall()]
        color = min(range(TAG_COLORS), key=lambda c: (used.count(c), c))
        tid = new_id()
        conn.execute(
            "INSERT INTO tags(id,list_id,name,color,created_at) VALUES(?,?,?,?,?)",
            (tid, list_id, name, color, _now()),
        )
        conn.commit()
        return tid


def rename_tag(tag_id: str, name: str) -> bool:
    """Rename a tag. False if another tag in the list already has that name."""
    with _LOCK:
        conn = connect()
        row = conn.execute("SELECT list_id FROM tags WHERE id=?", (tag_id,)).fetchone()
        if not row:
            return True
        if _find_tag(conn, row["list_id"], name) not in (None, tag_id):
            return False
        conn.execute("UPDATE tags SET name=? WHERE id=?", (name, tag_id))
        conn.commit()
        return True


def delete_tag(tag_id: str) -> None:
    """Remove the label only; the items that carried it stay."""
    with _LOCK:
        conn = connect()
        conn.execute("DELETE FROM tags WHERE id=?", (tag_id,))
        conn.commit()


def _set_item_tags(conn: sqlite3.Connection, item_id: str, list_id: str, tag_ids: list[str]) -> None:
    conn.execute("DELETE FROM item_tags WHERE item_id=?", (item_id,))
    # Selecting from tags drops ids that are unknown or belong to another list.
    for tid in dict.fromkeys(tag_ids):
        conn.execute(
            "INSERT INTO item_tags(item_id,tag_id) SELECT ?, id FROM tags WHERE id=? AND list_id=?",
            (item_id, tid, list_id),
        )
    text = conn.execute("SELECT text FROM items WHERE id=?", (item_id,)).fetchone()["text"]
    key = _text_key(text)
    conn.execute("DELETE FROM tag_memory WHERE list_id=? AND item_key=?", (list_id, key))
    conn.execute(
        "INSERT INTO tag_memory(list_id,item_key,tag_id) SELECT ?, ?, tag_id FROM item_tags WHERE item_id=?",
        (list_id, key, item_id),
    )


# ---------------------------------------------------------------------------
# Template mutations
# ---------------------------------------------------------------------------

def create_template(list_id: str, name: str, items: list[dict[str, Any]]) -> str | None:
    with _LOCK:
        conn = connect()
        if not conn.execute("SELECT 1 FROM lists WHERE id=?", (list_id,)).fetchone():
            return None
        tid = new_id()
        conn.execute(
            "INSERT INTO templates(id,list_id,name,items,created_at) VALUES(?,?,?,?,?)",
            (tid, list_id, name, json.dumps(items, ensure_ascii=False), _now()),
        )
        conn.commit()
        return tid


def update_template(template_id: str, name: str, items: list[dict[str, Any]]) -> None:
    with _LOCK:
        conn = connect()
        conn.execute("UPDATE templates SET name=?, items=? WHERE id=?",
                     (name, json.dumps(items, ensure_ascii=False), template_id))
        conn.commit()


def delete_template(template_id: str) -> None:
    with _LOCK:
        conn = connect()
        conn.execute("DELETE FROM templates WHERE id=?", (template_id,))
        conn.commit()


# ---------------------------------------------------------------------------
# Item mutations
# ---------------------------------------------------------------------------

def _set_done(conn: sqlite3.Connection, iid: str, done: int, by: str) -> None:
    conn.execute(
        "UPDATE items SET done=?, done_by=?, done_at=?, archived=0 WHERE id=?",
        (1 if done else 0, by if done else "", _now() if done else None, iid),
    )


def _reconcile_parent(conn: sqlite3.Connection, parent_id: str, by: str) -> None:
    """A parent's done state is derived: done only when all its children are."""
    rows = conn.execute("SELECT done FROM items WHERE parent_id=?", (parent_id,)).fetchall()
    if not rows:
        return
    all_done = all(r["done"] for r in rows)
    _set_done(conn, parent_id, 1 if all_done else 0, by)


def create_item(list_id: str, text: str, note: str, by: str,
                assignee: str = "", qty: int = 1, parent_id: str | None = None,
                tags: list[str] | None = None, due: str = "") -> str | None:
    with _LOCK:
        conn = connect()
        exists = conn.execute("SELECT 1 FROM lists WHERE id=?", (list_id,)).fetchone()
        if not exists:
            return None
        # Enforce one level of nesting: a parent must exist, belong to this list,
        # and itself be top-level. Otherwise the new item is created top-level.
        if parent_id:
            p = conn.execute("SELECT parent_id, list_id FROM items WHERE id=?", (parent_id,)).fetchone()
            if not p or p["list_id"] != list_id or p["parent_id"]:
                parent_id = None
        if parent_id:
            pos = conn.execute(
                "SELECT COALESCE(MAX(position),-1)+1 AS p FROM items WHERE parent_id=?", (parent_id,)
            ).fetchone()["p"]
        else:
            pos = conn.execute(
                "SELECT COALESCE(MAX(position),-1)+1 AS p FROM items WHERE list_id=? AND parent_id IS NULL",
                (list_id,),
            ).fetchone()["p"]
        iid = new_id()
        conn.execute(
            "INSERT INTO items(id,list_id,text,note,position,created_by,assignee,qty,parent_id,created_at,due) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (iid, list_id, text, note, pos, by, assignee, max(1, int(qty)), parent_id, _now(), due),
        )
        if tags:
            _set_item_tags(conn, iid, list_id, tags)
        # A fresh (undone) child reopens a previously-complete parent.
        if parent_id:
            _reconcile_parent(conn, parent_id, by)
        conn.commit()
        return iid


def create_items(list_id: str, items: list[dict[str, Any]], by: str) -> list[str] | None:
    """Add many items at once. Tags may be given by name; missing ones are created."""
    with _LOCK:
        ids = []
        for it in items:
            tags = list(it["tags"])
            for name in it["tag_names"]:
                tid = create_tag(list_id, name)
                if tid:
                    tags.append(tid)
            iid = create_item(list_id, it["text"], it["note"], by, it["assignee"], it["qty"], None, tags, it["due"])
            if iid is None:
                return None
            ids.append(iid)
            for ch in it["children"]:
                create_item(list_id, ch["text"], "", by, ch["assignee"], 1, iid)
        return ids


def update_item(item_id: str, fields: dict[str, Any], by: str) -> None:
    with _LOCK:
        conn = connect()
        row = conn.execute("SELECT * FROM items WHERE id=?", (item_id,)).fetchone()
        if not row:
            return
        sets: dict[str, Any] = {}
        if "text" in fields and fields["text"] is not None:
            sets["text"] = fields["text"]
        if "note" in fields and fields["note"] is not None:
            sets["note"] = fields["note"]
        if "assignee" in fields and fields["assignee"] is not None:
            sets["assignee"] = fields["assignee"]
        if "qty" in fields and fields["qty"] is not None:
            sets["qty"] = max(1, int(fields["qty"]))
        if "due" in fields and fields["due"] is not None:
            sets["due"] = fields["due"]
        if "position" in fields and fields["position"] is not None:
            sets["position"] = fields["position"]
        if sets:
            cols = ", ".join(f"{k}=?" for k in sets)
            conn.execute(f"UPDATE items SET {cols} WHERE id=?", (*sets.values(), item_id))

        if fields.get("tags") is not None:
            _set_item_tags(conn, item_id, row["list_id"], fields["tags"])

        # Done is handled separately so it can cascade across parent/children.
        if "done" in fields and fields["done"] is not None:
            done = 1 if fields["done"] else 0
            children = conn.execute("SELECT id FROM items WHERE parent_id=?", (item_id,)).fetchall()
            if children:
                # Toggling a parent toggles all of its children, then itself.
                for ch in children:
                    _set_done(conn, ch["id"], done, by)
                _set_done(conn, item_id, done, by)
            else:
                _set_done(conn, item_id, done, by)
                if row["parent_id"]:
                    _reconcile_parent(conn, row["parent_id"], by)
        conn.commit()


def delete_item(item_id: str) -> None:
    with _LOCK:
        conn = connect()
        row = conn.execute("SELECT parent_id FROM items WHERE id=?", (item_id,)).fetchone()
        # Cascade: remove any children, then the item itself.
        conn.execute("DELETE FROM items WHERE parent_id=?", (item_id,))
        conn.execute("DELETE FROM items WHERE id=?", (item_id,))
        if row and row["parent_id"]:
            _reconcile_parent(conn, row["parent_id"], "")
        conn.commit()


def clear_completed(list_id: str) -> int:
    with _LOCK:
        conn = connect()
        kind = conn.execute("SELECT kind FROM lists WHERE id=?", (list_id,)).fetchone()
        if kind and kind["kind"] == "tasks":
            # Tasks keep a history, so clearing only moves them there.
            cur = conn.execute(
                "UPDATE items SET archived=1 WHERE list_id=? AND done=1 AND archived=0 AND parent_id IS NULL "
                "AND done_at>=?", (list_id, _now() - HISTORY_AFTER)
            )
            conn.commit()
            return cur.rowcount
        cur = conn.execute("DELETE FROM items WHERE list_id=? AND done=1", (list_id,))
        # A parent that lost some done children may need its state recomputed.
        for p in conn.execute(
            "SELECT DISTINCT parent_id FROM items WHERE list_id=? AND parent_id IS NOT NULL", (list_id,)
        ).fetchall():
            _reconcile_parent(conn, p["parent_id"], "")
        conn.commit()
        return cur.rowcount


def clear_history(list_id: str) -> int:
    """Delete the history of a list for good."""
    ids = [it["id"] for it in get_history(list_id)]
    with _LOCK:
        conn = connect()
        for iid in ids:
            conn.execute("DELETE FROM items WHERE parent_id=? OR id=?", (iid, iid))
        conn.commit()
    return len(ids)


def reorder_items(list_id: str, order: list[str]) -> None:
    with _LOCK:
        conn = connect()
        for pos, iid in enumerate(order):
            conn.execute("UPDATE items SET position=? WHERE id=? AND list_id=?", (pos, iid, list_id))
        conn.commit()
