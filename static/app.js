"use strict";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const State = {
  lists: [],
  people: [],               // names known to the server
  currentId: localStorage.getItem("checklist.current") || null,
  user: localStorage.getItem("checklist.user") || null,
  filter: "all",            // all | mine | <name> | unassigned
  addAssignee: "",          // who the next new item is assigned to ("" = anyone)
  addQty: 1,                // quantity for the next new shopping item
  tagFilter: "all",         // all | none | <tag id>
  addTags: [],              // tag ids for the item being typed
  addTagsTouched: false,    // true once the user picked tags by hand
  todayOnly: false,         // tasks: show only what is due by today
  addDue: null,             // due date for the item being typed (null = follow the filter)
  collapseDone: localStorage.getItem("checklist.collapseDone") === "1",
};

// Shopping mode is a per-list UI preference, stored locally per device.
function isShopMode(listId) { return localStorage.getItem("checklist.shop." + listId) === "1"; }
function setShopMode(listId, on) { localStorage.setItem("checklist.shop." + listId, on ? "1" : "0"); }

// The people filter is remembered per list, per device.
function loadFilter(listId) { return localStorage.getItem("checklist.filter." + listId) || "all"; }
function saveFilter(listId, val) { localStorage.setItem("checklist.filter." + listId, val); }

// Same for the tag filter. Falls back to "all" when its tag is gone.
function loadTagFilter(list) {
  const f = localStorage.getItem("checklist.tagfilter." + list.id) || "all";
  const tags = tagsOf(list);
  return tags.length && (f === "none" || tags.some((t) => t.id === f)) ? f : "all";
}
function saveTagFilter(listId, val) { localStorage.setItem("checklist.tagfilter." + listId, val); }

// "Today" is remembered too, and drops out once nothing on the list has a date.
function loadToday(list) {
  return localStorage.getItem("checklist.today." + list.id) === "1" && list.items.some((i) => !i.done && i.due);
}
function saveToday(listId, on) { localStorage.setItem("checklist.today." + listId, on ? "1" : "0"); }

// --- Tags: free-form labels (a store, a room, ...) on shopping and task lists ---
function usesTags(list) { return !!list && (list.kind === "shopping" || list.kind === "tasks"); }
function tagsOf(list) { return (list && list.tags) || []; }
function itemTags(list, it) { return tagsOf(list).filter((t) => (it.tags || []).includes(t.id)); }
function tagColor(t) { return `--tc:var(--t-${t.color || 0})`; }
function tagInner(t) { return `<span class="dot"></span><span dir="auto">${esc(t.name)}</span>`; }

// Subtask collapse state, per item, per device. Expanded by default.
function isCollapsed(itemId) { return localStorage.getItem("checklist.collapse." + itemId) === "1"; }
function setCollapsed(itemId, on) { localStorage.setItem("checklist.collapse." + itemId, on ? "1" : "0"); }

// --- Tree helpers (one level deep) ---
function childrenOf(list, parentId) {
  return list.items
    .filter((i) => i.parent_id === parentId)
    .sort((a, b) => (a.position || 0) - (b.position || 0));
}
function hasChildren(list, itemId) { return list.items.some((i) => i.parent_id === itemId); }
// "Leaves" are the things you actually tick: childless top-level items + all children.
function leavesOf(list) { return list.items.filter((i) => !hasChildren(list, i.id)); }

const EMOJIS = ["📝","🏠","🛒","✅","🧹","🍳","🧺","💼","✈️","🎁","💪","📚","🐱","🌱","🔧","💡"];
const COLORS = ["indigo","emerald","rose","amber","sky","violet","slate"];
const AV_PALETTE = ["#4f46e5","#0f9d78","#e2445c","#e08a00","#2f8fd8","#8b5cf6","#d4428a"];

// Everyone the app knows about: the current user plus whoever appears in the
// data (as assignee, creator, or completer), history included.
function peopleList() {
  const seen = new Set();
  const out = [];
  const add = (n) => { if (n && !seen.has(n)) { seen.add(n); out.push(n); } };
  add(State.user);
  State.people.forEach(add);
  return out;
}
function personColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return AV_PALETTE[h % AV_PALETTE.length];
}
function avatarHTML(name, cls = "av") {
  if (!name) return `<span class="${cls}" style="background:var(--text-dim)">·</span>`;
  return `<span class="${cls}" style="background:${personColor(name)}">${esc(name[0].toUpperCase())}</span>`;
}

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

// Base path the app is served under ("/" locally, "/<long-path>/" behind a proxy).
const BASE = (() => {
  let p = location.pathname;
  if (!p.endsWith("/")) p = p.replace(/[^/]*$/, "");
  return p || "/";
})();

function api(path, opts = {}) {
  const url = path.startsWith("/") ? BASE + path.slice(1) : path;
  let { method = "GET", headers, ...rest } = opts;
  headers = { "Content-Type": "application/json", ...(headers || {}) };
  // Tunnel PATCH/DELETE over POST so it works behind GET/HEAD/POST-only proxies.
  if (method === "PATCH" || method === "DELETE") {
    headers["X-HTTP-Method-Override"] = method;
    method = "POST";
  }
  return fetch(url, { method, headers, ...rest }).then((r) => {
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  });
}

function currentList() {
  return State.lists.find((l) => l.id === State.currentId) || State.lists[0] || null;
}

// ---------------------------------------------------------------------------
// WebSocket live sync (with reconnect)
// ---------------------------------------------------------------------------
let ws = null;
let wsRetry = 0;

function connectWS() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}${BASE}ws`);
  ws.onopen = () => { wsRetry = 0; setConn(true); };
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "state") setState(msg.data);
    } catch (e) { /* ignore */ }
  };
  ws.onclose = () => {
    setConn(false);
    wsRetry = Math.min(wsRetry + 1, 6);
    setTimeout(connectWS, 400 * wsRetry);
  };
  ws.onerror = () => { try { ws.close(); } catch (e) {} };
}

function setConn(on) {
  const el = $("#conn");
  if (el) el.classList.toggle("off", !on);
}

function setState(data) {
  // Rebuilding rows under a finger would kill the drag; wait for the drop.
  if (Sorter.busy) { Sorter.whenIdle(() => setState(data)); return; }
  State.lists = data.lists || [];
  State.people = data.people || [];
  if (!State.lists.find((l) => l.id === State.currentId)) {
    State.currentId = State.lists[0] ? State.lists[0].id : null;
  }
  render();
  if (tagPicker) tagPicker.refresh();
}

function refresh() {
  return api("/api/state").then(setState).catch(() => {});
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function render() {
  renderNav();
  renderMain();
  updateAssignBtn();
  updateQtyWidget();
  renderTagRow();
}

// Subtasks count under their parent's tags and date unless they have their own.
function inherited(list, it, field) {
  if (it[field] && it[field].length) return it[field];
  const parent = it.parent_id && list.items.find((i) => i.id === it.parent_id);
  return (parent && parent[field]) || "";
}
function isDueToday(list, it) {
  const due = inherited(list, it, "due");
  return !!due && due.slice(0, 10) <= isoDay();
}
function itemMatchesTagFilter(list, it) {
  const f = State.tagFilter;
  if (f === "all") return true;
  const own = inherited(list, it, "tags");
  return f === "none" ? !own.length : own.includes(f);
}
function itemVisible(list, it) {
  if (list.kind === "tasks" && !itemMatchesFilter(it)) return false;
  if (State.todayOnly && !isDueToday(list, it)) return false;
  return !usesTags(list) || itemMatchesTagFilter(list, it);
}

function itemMatchesFilter(it) {
  const f = State.filter;
  if (f === "all") return true;
  if (f === "mine") return it.assignee && it.assignee === State.user;
  if (f === "unassigned") return !it.assignee;
  return it.assignee === f;
}

function renderFilterBar(list) {
  const bar = $("#filter-bar");
  const scroll = bar.scrollLeft;
  bar.innerHTML = "";
  // People filters only make sense for task lists.
  if (!list || list.kind !== "tasks") { bar.classList.add("hidden"); return; }
  bar.classList.remove("hidden");
  const active = leavesOf(list).filter((i) => !i.done);
  const countFor = (pred) => active.filter(pred).length;

  const chips = [];
  chips.push({ key: "all", label: "All", count: active.length, plain: true });
  if (State.user) chips.push({ key: "mine", label: "Mine", count: countFor((i) => i.assignee === State.user), av: State.user });
  peopleList().forEach((p) => {
    if (p === State.user && State.filter !== p) { /* still show, Mine is separate */ }
    chips.push({ key: p, label: p, count: countFor((i) => i.assignee === p), av: p });
  });
  chips.push({ key: "unassigned", label: "Anyone", count: countFor((i) => !i.assignee), plain: true });

  chips.forEach((c) => {
    const b = document.createElement("button");
    b.className = "filter-chip" + (c.plain ? " plain" : "") + (State.filter === c.key ? " active" : "");
    b.innerHTML = (c.av ? avatarHTML(c.av, "av") : "") +
      `<span>${esc(c.label)}</span><span class="fc-count">${c.count}</span>`;
    b.onclick = () => { saveFilter(list.id, c.key); State.filter = c.key; render(); };
    bar.appendChild(b);
  });
  bar.scrollLeft = scroll;
}

// Second filter row: "Today" (tasks) and the list's tags.
function renderTagBar(list) {
  const bar = $("#tag-bar");
  const scroll = bar.scrollLeft;
  bar.innerHTML = "";
  const isTasks = !!list && list.kind === "tasks";
  const tags = usesTags(list) ? tagsOf(list) : [];
  const dated = isTasks && list.items.some((i) => !i.done && i.due);
  bar.classList.toggle("hidden", !tags.length && !dated);
  if (!tags.length && !dated) return;
  const active = leavesOf(list).filter((i) => !i.done);
  const tagsIn = (i) => inherited(list, i, "tags");
  if (dated) {
    const b = document.createElement("button");
    const n = active.filter((i) => isDueToday(list, i)).length;
    b.className = "filter-chip plain" + (State.todayOnly ? " active" : "") + (n || State.todayOnly ? "" : " none-left");
    b.setAttribute("aria-pressed", State.todayOnly);
    b.innerHTML = `<span>📅 Today</span><span class="fc-count">${n}</span>`;
    b.onclick = () => { saveToday(list.id, !State.todayOnly); render(); };
    bar.appendChild(b);
  }
  const chip = (key, html, count, style) => {
    const b = document.createElement("button");
    const on = State.tagFilter === key;
    b.className = "filter-chip" + (style ? "" : " plain") + (on ? " active" : "") + (count || on ? "" : " none-left");
    if (style) b.style.cssText = style;
    b.setAttribute("aria-pressed", on);
    b.innerHTML = `${html}<span class="fc-count">${count}</span>`;
    b.onclick = () => {
      saveTagFilter(list.id, on ? "all" : key);     // tapping the active tag clears it
      State.addTagsTouched = false;
      render();
    };
    bar.appendChild(b);
  };
  // Task lists already have an "All" chip among the people.
  if (!isTasks) chip("all", "<span>All</span>", active.length);
  tags.forEach((t) => chip(t.id, tagInner(t), active.filter((i) => tagsIn(i).includes(t.id)).length, tagColor(t)));
  if (!isTasks) chip("none", "<span>No tag</span>", active.filter((i) => !tagsIn(i).length).length);
  bar.scrollLeft = scroll;
}

// Same key as _text_key() in db.py: ignores case, spacing, letter variants.
function textKey(s) {
  return s.normalize("NFKC").toLowerCase().replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/[\s\u200c]+/g, "");
}

// Tags the next item gets unless the user picks others: the filtered tag, or
// whatever the same item carried the last time it was on the list.
function suggestTags(list, text) {
  if (State.tagFilter !== "all" && State.tagFilter !== "none") return [State.tagFilter];
  const past = (list.tag_memory || {})[textKey(text)];
  return past ? [...past] : [];
}

// Date for the next item unless the user picks one: today while "Today" is on.
function nextDue(list) {
  if (!list || list.kind !== "tasks") return "";
  return State.addDue !== null ? State.addDue : (State.todayOnly ? isoDay() : "");
}

// The chip row under the "add" field. Shown only while something is typed.
function renderTagRow() {
  const row = $("#tag-row");
  const list = currentList();
  const text = $("#item-input").value.trim();
  const show = usesTags(list) && text !== "";
  row.classList.toggle("hidden", !show);
  $("#main").classList.toggle("composing", show);
  if (!show) return;
  const isTasks = list.kind === "tasks";
  const tags = tagsOf(list);
  State.addTags = State.addTagsTouched
    ? State.addTags.filter((id) => tags.some((t) => t.id === id))
    : suggestTags(list, text);

  const due = nextDue(list);
  const day = due.slice(0, 10);
  const setDue = (v) => { State.addDue = v; renderTagRow(); };
  const setTags = (ids) => { State.addTags = ids; State.addTagsTouched = true; renderTagRow(); };
  const openDialog = (focusTag) => openItemDialog({
    title: text, tags: State.addTags, due: isTasks ? nextDue(list) : null, forNewItem: true, focusTag,
    onChange: (c) => { if (c.tags) setTags(c.tags); if (c.due !== undefined) setDue(c.due); },
  });
  $("#tr-days").classList.toggle("hidden", !isTasks);
  $("#tr-date").classList.toggle("hidden", !isTasks);
  if (isTasks) {
    drawPickChips($("#tr-days"), DAY_CHIPS(), [day], (id, on) => setDue(on ? "" : id));
    const custom = due && (due.length > 10 || !DAY_CHIPS().some((d) => d.id === day));
    $("#tr-date").textContent = custom ? "📅 " + dueLabel(due) : "📅 Date";
    $("#tr-date").classList.toggle("active", !!custom);
    $("#tr-date").onclick = () => openDialog(false);
  }
  $("#tr-new").textContent = tags.length || isTasks ? "＋ Tag" : "＋ Tag it: a store, a type…";
  $("#tr-new").onclick = () => openDialog(true);
  drawPickChips($("#tr-tags"), tagOptions(list), State.addTags, (id, on) => {
    setTags(on ? State.addTags.filter((x) => x !== id) : [...State.addTags, id]);
  });
}

function renderNav() {
  const nav = $("#list-nav");
  nav.innerHTML = "";
  State.lists.forEach((l) => {
    const open = leavesOf(l).filter((i) => !i.done).length;
    const btn = document.createElement("button");
    btn.className = "list-link" + (l.id === State.currentId ? " active" : "");
    btn.dataset.id = l.id;
    btn.innerHTML = `<span class="ll-emoji">${esc(l.emoji)}</span>
      <span class="ll-name" dir="auto">${esc(l.name)}</span>
      <span class="ll-count">${open}</span>`;
    btn.onclick = () => selectList(l.id);
    nav.appendChild(btn);
  });
}

let renderedView = "";      // list and filters currently on screen
function renderMain() {
  const l = currentList();
  const nameEl = $("#list-name");
  const emojiEl = $("#list-emoji");
  const items = $("#items");
  // Emptying the list resets its scroll position, so put it back afterwards.
  const scroll = items.scrollTop;
  items.innerHTML = "";

  if (!l) {
    nameEl.textContent = "No lists";
    emojiEl.textContent = "📋";
    $("#progress-wrap").classList.add("hidden");
    $("#empty-state").classList.remove("hidden");
    $("#empty-state").querySelector("p").textContent = "Create your first list to get started.";
    return;
  }

  State.currentId = l.id;
  document.documentElement.style.setProperty("--accent", colorVar(l.color));
  document.documentElement.style.setProperty("--accent-soft", colorSoft(l.color));
  nameEl.textContent = l.name;
  nameEl.dir = "auto";
  emojiEl.textContent = l.emoji;

  // ---- Type-driven UI ----
  const isShopping = l.kind === "shopping";
  const isTasks = l.kind === "tasks";
  const shopMode = isShopping && isShopMode(l.id);

  $("#assign-btn").classList.toggle("hidden", !isTasks);         // assignees: tasks only
  $("#qty-widget").classList.toggle("hidden", !isShopping);      // quantity: shopping only
  $("#shop-mode-btn").classList.toggle("hidden", !isShopping);   // shopping mode: shopping only
  $("#shop-mode-btn").classList.toggle("on", shopMode);
  $("#item-input").placeholder = isShopping
    ? "Add an item…"
    : (isTasks ? "Add a task…" : "Add an item…");
  items.classList.toggle("shopping", shopMode);
  items.classList.toggle("flat", !l.items.some((i) => i.parent_id));   // no subtasks, no chevron column

  // Progress counts the leaves (what you actually tick), not container parents.
  const leaves = leavesOf(l);
  const total = leaves.length;
  const doneCount = leaves.filter((i) => i.done).length;
  const pct = total ? Math.round((doneCount / total) * 100) : 0;
  $("#progress-wrap").classList.toggle("hidden", total === 0);
  $("#progress-fill").style.width = pct + "%";
  $("#progress-text").textContent = isShopping ? `${doneCount}/${total} bought` : `${doneCount}/${total}`;

  State.filter = loadFilter(l.id);
  State.tagFilter = usesTags(l) ? loadTagFilter(l) : "all";
  State.todayOnly = isTasks && loadToday(l);
  renderFilterBar(l);
  renderTagBar(l);

  // Only top-level items drive the sections. A parent matches the filter if it
  // or any of its children match (children render under it for context).
  const topMatches = (it) => {
    return itemVisible(l, it) || childrenOf(l, it.id).some((c) => itemVisible(l, c));
  };
  const top = l.items.filter((i) => !i.parent_id && topMatches(i));
  const active = top.filter((i) => !i.done).sort((a, b) => (a.position || 0) - (b.position || 0));
  const done = top.filter((i) => i.done).sort((a, b) => (b.done_at || 0) - (a.done_at || 0));

  $("#empty-state").classList.toggle("hidden", top.length !== 0);
  if (top.length === 0) {
    const tag = tagsOf(l).find((t) => t.id === State.tagFilter);
    $("#empty-state").querySelector("p").textContent =
      l.items.length === 0 ? "Nothing here yet. Add your first item above."
      : State.todayOnly ? "Nothing here is due today."
      : tag ? `Nothing tagged \u2068${tag.name}\u2069 yet. Items you add now get this tag.`
            : "No items match this filter.";
  }

  $("#empty-template").classList.toggle("hidden", !(l.items.length === 0 && (l.templates || []).length));

  active.forEach((it) => appendItemTree(items, it, l));

  if (done.length) {
    const divider = document.createElement("li");
    divider.className = "section-divider" + (State.collapseDone ? " collapsed" : "");
    divider.innerHTML = `<span class="chev">▾</span> ${isShopping ? "Bought" : "Completed"} · ${done.length}`;
    divider.onclick = () => {
      State.collapseDone = !State.collapseDone;
      localStorage.setItem("checklist.collapseDone", State.collapseDone ? "1" : "0");
      render();
    };
    items.appendChild(divider);
    if (!State.collapseDone) {
      done.forEach((it) => appendItemTree(items, it, l));
    }
  }
  const view = [l.id, State.filter, State.tagFilter, State.todayOnly].join("|");
  items.scrollTop = view === renderedView ? scroll : 0;     // another list or filter starts at the top
  renderedView = view;
}

// Which parent currently has its inline "add subtask" input open (null = none).
let addSubtaskFor = null;

function appendItemTree(container, it, l) {
  container.appendChild(renderItem(it, l));
  const kids = childrenOf(l, it.id);
  const adding = addSubtaskFor === it.id;              // force-expand while adding
  if ((kids.length && !isCollapsed(it.id)) || adding) {
    kids.forEach((ch) => container.appendChild(renderItem(ch, l)));
    if (adding) container.appendChild(renderSubtaskInput(it, l));
  }
}

function renderSubtaskInput(parent, l) {
  const li = document.createElement("li");
  li.className = "item child subtask-input-row";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "subtask-input";
  input.dir = "auto";
  input.placeholder = "Add a subtask, Enter to save…";
  input.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const v = input.value.trim();
      if (!v) { addSubtaskFor = null; render(); return; }   // empty Enter closes it
      input.value = "";
      api(`/api/lists/${l.id}/items`, {
        method: "POST",
        body: JSON.stringify({ text: v, by: State.user || "", parent_id: parent.id }),
      }).then(refresh).catch(() => toast("Could not add subtask"));
    } else if (e.key === "Escape") {
      addSubtaskFor = null;
      render();
    }
  };
  li.appendChild(input);
  setTimeout(() => input.focus(), 0);
  return li;
}

function renderItem(it, list) {
  const isShopping = list.kind === "shopping";
  const isTasks = list.kind === "tasks";
  const shopMode = isShopping && isShopMode(list.id);
  const isChild = !!it.parent_id;
  const kids = childrenOf(list, it.id);
  const isParentRow = kids.length > 0;
  const doneKids = kids.filter((k) => k.done).length;

  const li = document.createElement("li");
  li.className = "item" + (it.done ? " done" : "") + (isChild ? " child" : "") + (isParentRow ? " parent" : "");
  li.dataset.id = it.id;
  li.dataset.parent = it.parent_id || "root";

  // Chevron to collapse/expand a parent; a spacer keeps leaf rows aligned.
  const chevron = document.createElement("span");
  chevron.className = "twisty";
  if (isParentRow) {
    chevron.innerHTML = "<span>▾</span>";
    chevron.classList.toggle("collapsed", isCollapsed(it.id));
    chevron.title = "Collapse / expand";
    chevron.onclick = (e) => { e.stopPropagation(); setCollapsed(it.id, !isCollapsed(it.id)); render(); };
  }

  // Drag handle; a plain tap opens the quick moves.
  const grip = document.createElement("button");
  grip.className = "grip";
  grip.setAttribute("aria-label", "Move");
  grip.title = "Hold and drag to move";
  grip.style.visibility = it.done ? "hidden" : "visible";
  grip.onclick = (e) => { e.stopPropagation(); openMoveMenu(grip, it, list); };
  grip.addEventListener("touchmove", Sorter.holdStill, { passive: false });

  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.className = "check";
  cb.checked = it.done;
  // A parent's box is derived: checked when all children done, dash when some.
  if (isParentRow) cb.indeterminate = doneKids > 0 && doneKids < kids.length;
  cb.onchange = () => toggleItem(it, cb.checked);

  const body = document.createElement("div");
  body.className = "item-body";
  const text = document.createElement("div");
  text.className = "item-text";
  text.textContent = it.text;
  text.dir = "auto";
  if (!shopMode) {
    text.title = "Click to edit";
    text.onclick = () => editItemText(it, text);
  }
  body.appendChild(text);
  if (it.note) {
    const note = document.createElement("div");
    note.className = "item-note";
    note.textContent = it.note;
    note.dir = "auto";
    body.appendChild(note);
  }

  const meta = document.createElement("div");
  meta.className = "item-meta";
  if (isParentRow) {
    meta.insertAdjacentHTML("beforeend", `<span class="subprog">${doneKids}/${kids.length}</span>`);
  }
  // Assignee lives on the things you actually do (leaves), not container parents.
  if (isTasks && !isParentRow) {
    const chip = document.createElement("span");
    chip.className = "assignee-chip" + (it.assignee ? "" : " unassigned");
    chip.innerHTML = it.assignee
      ? `${avatarHTML(it.assignee, "av")}<span>${esc(it.assignee)}</span>`
      : `<span>+ assign</span>`;
    chip.title = "Assign to someone";
    chip.onclick = (e) => {
      e.stopPropagation();
      openPeoplePopover(chip, it.assignee, (name) => {
        api(`/api/items/${it.id}`, { method: "PATCH", body: JSON.stringify({ assignee: name }) })
          .then(refresh).catch(() => toast("Could not assign"));
      });
    };
    meta.appendChild(chip);
  }
  if (usesTags(list) && !isChild) {
    const own = itemTags(list, it);
    const due = isTasks && !it.done ? it.due : "";
    const openPicker = (e) => {
      e.stopPropagation();
      let queue = Promise.resolve();                 // keep quick changes in order
      openItemDialog({
        title: it.text, tags: own.map((t) => t.id), due: isTasks ? it.due || "" : null,
        onDelete: () => {
          if (!confirm(isParentRow ? `Delete "${it.text}" and its ${kids.length} subtask(s)?` : `Delete "${it.text}"?`)) return;
          closeModal();
          deleteItem(it);
        },
        onChange: (change) => {
          queue = queue.then(() => api(`/api/items/${it.id}`, { method: "PATCH", body: JSON.stringify(change) }))
            .then(refresh).catch(() => toast("Could not save"));
        },
      });
    };
    const chip = (cls, html, style) => {
      const b = document.createElement(shopMode ? "span" : "button");
      b.className = cls;
      b.innerHTML = html;
      if (style) b.style.cssText = style;
      if (!shopMode) {
        b.title = isTasks ? "Change date and tags" : "Change tags";
        b.onclick = openPicker;
        li.classList.add("has-dialog");              // deleting lives there on touch screens
      }
      meta.appendChild(b);
    };
    if (due) chip("tag-chip due-chip" + (isOverdue(due) ? " overdue" : ""), `<span>📅 ${esc(dueLabel(due))}</span>`);
    own.forEach((t) => chip("tag-chip", tagInner(t), tagColor(t)));
    if (!own.length && !due && !it.done && !shopMode) chip("tag-chip empty-tag", isTasks ? "＋ date, tag" : "＋ tag");
  }
  // "+ subtask" on top-level items of task/general lists.
  if (!isShopping && !isChild) {
    const addSub = document.createElement("button");
    addSub.className = "add-sub";
    addSub.textContent = "＋ subtask";
    addSub.onclick = (e) => {
      e.stopPropagation();
      addSubtaskFor = it.id;
      setCollapsed(it.id, false);
      render();
    };
    meta.appendChild(addSub);
  }
  if (it.done && it.done_by) meta.insertAdjacentHTML("beforeend", `<span class="tag">✓ ${esc(it.done_by)}</span>`);
  else if (!isParentRow && it.created_by) meta.insertAdjacentHTML("beforeend", `<span class="tag">added by ${esc(it.created_by)}</span>`);
  if (meta.childNodes.length) body.appendChild(meta);

  li.append(chevron, grip, cb, body);

  // Quantity stepper for shopping lists
  if (isShopping) {
    const qty = document.createElement("div");
    qty.className = "item-qty";
    const minus = document.createElement("button"); minus.textContent = "−"; minus.setAttribute("aria-label", "Less");
    const val = document.createElement("span"); val.className = "q-val"; val.textContent = "×" + (it.qty || 1);
    const plus = document.createElement("button"); plus.textContent = "＋"; plus.setAttribute("aria-label", "More");
    minus.onclick = (e) => { e.stopPropagation(); changeQty(it, -1); };
    plus.onclick = (e) => { e.stopPropagation(); changeQty(it, +1); };
    qty.append(minus, val, plus);
    li.appendChild(qty);
  }

  const del = document.createElement("button");
  del.className = "item-del";
  del.textContent = "✕";
  del.title = "Delete";
  del.onclick = (e) => {
    e.stopPropagation();
    if (isParentRow && !confirm(`Delete "${it.text}" and its ${kids.length} subtask(s)?`)) return;
    deleteItem(it);
  };
  li.appendChild(del);

  if (shopMode) {
    // Whole row is one big tap target; checkbox is just an indicator.
    cb.style.pointerEvents = "none";
    li.onclick = () => toggleItem(it, !it.done);
  }
  return li;
}

function changeQty(it, delta) {
  const next = Math.max(1, (it.qty || 1) + delta);
  if (next === (it.qty || 1)) return;
  api(`/api/items/${it.id}`, { method: "PATCH", body: JSON.stringify({ qty: next }) })
    .then(refresh).catch(() => toast("Could not update quantity"));
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------
function selectList(id) {
  State.currentId = id;
  State.addTagsTouched = false;
  State.addDue = null;
  localStorage.setItem("checklist.current", id);
  closeSidebar();
  render();
}

function addItem() {
  const input = $("#item-input");
  const text = input.value.trim();
  const l = currentList();
  if (!l) return;
  if (!text) { openBulkDialog(); return; }           // nothing typed: offer to add several
  const tags = usesTags(l) ? [...State.addTags] : [];
  const due = nextDue(l);
  input.value = "";
  input.focus();
  State.addTagsTouched = false;
  State.addDue = null;
  renderTagRow();
  const payload = { text, by: State.user || "", tags, due };
  if (l.kind === "tasks") payload.assignee = State.addAssignee || "";
  if (l.kind === "shopping") payload.qty = State.addQty || 1;
  api(`/api/lists/${l.id}/items`, {
    method: "POST",
    body: JSON.stringify(payload),
  }).then(() => {
    State.addQty = 1;
    updateQtyWidget();
    if (!itemVisible(l, payload)) toast("Added. The current filter hides it.");
    return refresh();
  }).catch(() => toast("Could not add item"));
}

function toggleItem(it, done) {
  api(`/api/items/${it.id}`, {
    method: "PATCH",
    body: JSON.stringify({ done, by: State.user || "" }),
  }).then(refresh).catch(() => toast("Could not update"));
}

function deleteItem(it) {
  api(`/api/items/${it.id}`, { method: "DELETE" }).then(refresh).catch(() => toast("Could not delete"));
}

function editItemText(it, el) {
  const input = document.createElement("input");
  input.type = "text";
  input.value = it.text;
  input.dir = "auto";
  input.className = "inline-edit";
  input.style.cssText = "width:100%;font-size:15px;padding:4px 6px;border:1px solid var(--accent);border-radius:8px;background:var(--bg);color:var(--text);outline:none;";
  el.replaceWith(input);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  const save = () => {
    const v = input.value.trim();
    if (v && v !== it.text) {
      api(`/api/items/${it.id}`, { method: "PATCH", body: JSON.stringify({ text: v }) })
        .then(refresh).catch(() => toast("Could not save"));
    } else {
      render();
    }
  };
  input.onblur = save;
  input.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); input.blur(); }
    if (e.key === "Escape") { input.onblur = null; render(); }
  };
}

function clearCompleted() {
  const l = currentList();
  if (!l) return;
  api(`/api/lists/${l.id}/clear-completed`, { method: "POST" }).then(refresh).catch(() => {});
}

function deleteList() {
  const l = currentList();
  if (!l) return;
  if (!confirm(`Delete the list "${l.name}" and all its items?`)) return;
  api(`/api/lists/${l.id}`, { method: "DELETE" }).then(refresh).catch(() => {});
}

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------
// Save a new order for the open items of one scope ("root" or a parent's id).
// `shown` holds the visible ones; items hidden by a filter keep their slots.
// `message` is shown with an Undo button; pass "" to skip it.
function applyOrder(listId, scope, shown, message = "Moved") {
  const list = State.lists.find((l) => l.id === listId);
  if (!list) return;
  const open = list.items
    .filter((i) => !i.done && (i.parent_id || "root") === scope)
    .sort((a, b) => (a.position || 0) - (b.position || 0));
  const known = new Set(open.map((i) => i.id));
  const next = shown.filter((id) => known.has(id));
  const visible = new Set(next);
  const before = open.map((i) => i.id);
  const order = before.map((id) => (visible.has(id) ? next.shift() : id));
  // Show it right away, then tell the server.
  const byId = new Map(open.map((i) => [i.id, i]));
  order.forEach((id, k) => { byId.get(id).position = k; });
  render();
  api(`/api/lists/${listId}/items/reorder`, { method: "POST", body: JSON.stringify({ order }) })
    .catch(() => toast("Could not save the order")).then(refresh);
  if (message && order.some((id, k) => id !== before[k])) {
    toast(message, { label: "Undo", run: () => applyOrder(listId, scope, before, "") });
  }
}

// Open top-level rows as currently shown, or the siblings of a subtask.
function shownIds(scope) {
  return $$(`#items .item[data-parent="${scope}"]:not(.done)`).map((x) => x.dataset.id).filter(Boolean);
}

// After a move, keep the row where the eye is and let it flash once.
function revealItem(id, top = null) {
  const row = $(`#items .item[data-id="${id}"]`);
  if (!row) return;
  const box = $("#items");
  if (top !== null) box.scrollTop += row.getBoundingClientRect().top - top;
  else row.scrollIntoView({ block: "center" });
  row.classList.add("moved");
  setTimeout(() => row.classList.remove("moved"), 900);
}

function initSorting() {
  makeSortable($("#items"), {
    rows: ".item",
    handle: ".grip",
    scope: (row) => row.dataset.parent,
    enabled: (row) => !row.classList.contains("done") && !$("#items").classList.contains("shopping"),
    onDrop: (ids, id, top, changed) => {
      const list = currentList();
      const item = list && list.items.find((i) => i.id === id);
      if (changed && item) applyOrder(list.id, item.parent_id || "root", ids);
      revealItem(id, top);
    },
  });
  makeSortable($("#list-nav"), {
    rows: ".list-link",
    onDrop: (ids, id, top, changed) => {
      if (!changed) return;
      State.lists.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
      renderNav();
      api("/api/lists/reorder", { method: "POST", body: JSON.stringify({ order: ids }) }).catch(() => {}).then(refresh);
    },
  });
}

// Quick moves for a tap on the handle.
function openMoveMenu(anchor, it, list) {
  closePeoplePopover();
  const scope = it.parent_id || "root";
  const ids = shownIds(scope);
  const at = ids.indexOf(it.id);
  const pop = document.createElement("div");
  pop.className = "popover people-pop";
  const add = (label, run, off) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.disabled = !!off;
    b.onclick = (e) => { e.stopPropagation(); closePeoplePopover(); run(); };
    pop.appendChild(b);
  };
  const moveTo = (k) => {
    const next = ids.filter((id) => id !== it.id);
    next.splice(k, 0, it.id);
    applyOrder(list.id, scope, next);
    revealItem(it.id);
  };
  add("⤒ Move to top", () => moveTo(0), at <= 0);
  add("⤓ Move to bottom", () => moveTo(ids.length - 1), at === ids.length - 1);
  if (scope === "root") add("⇅ Arrange the list…", openArrangeDialog);
  showPopover(pop, anchor);
}

// ---------------------------------------------------------------------------
// List menu popover
// ---------------------------------------------------------------------------
function openListMenu() {
  const menu = $("#list-menu");
  const btn = $("#list-menu-btn");
  const r = btn.getBoundingClientRect();
  const list = currentList();
  const isTasks = !!list && list.kind === "tasks";
  $("#menu-tags").classList.toggle("hidden", !usesTags(list));
  $("#menu-history").classList.toggle("hidden", !isTasks);
  $("#menu-clear").textContent = isTasks ? "🧹 Move finished to history" : "🧹 Clear completed";
  menu.classList.remove("hidden");
  menu.style.top = r.bottom + 6 + "px";
  menu.style.left = Math.max(8, r.right - menu.offsetWidth) + "px";
}
function closeListMenu() { $("#list-menu").classList.add("hidden"); }

// Reusable people picker popover. onPick receives the chosen name, or "" for unassigned.
let peoplePop = null;
function closePeoplePopover() { if (peoplePop) { peoplePop.remove(); peoplePop = null; } }
function openPeoplePopover(anchor, current, onPick) {
  closePeoplePopover();
  const pop = document.createElement("div");
  pop.className = "popover people-pop";
  const options = [{ name: "", label: "Anyone" }, ...peopleList().map((n) => ({ name: n, label: n }))];
  options.forEach((o) => {
    const b = document.createElement("button");
    b.innerHTML = `<span class="pp-row">${o.name ? avatarHTML(o.name, "av") : avatarHTML("", "av")}<span>${esc(o.label)}</span>${o.name === current ? " ✓" : ""}</span>`;
    b.onclick = (e) => { e.stopPropagation(); closePeoplePopover(); onPick(o.name); };
    pop.appendChild(b);
  });
  showPopover(pop, anchor);
}
function showPopover(pop, anchor) {
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  let left = r.left;
  let top = r.bottom + 6;
  if (left + pop.offsetWidth > window.innerWidth - 8) left = window.innerWidth - pop.offsetWidth - 8;
  if (top + pop.offsetHeight > window.innerHeight - 8) top = r.top - pop.offsetHeight - 6;
  pop.style.left = Math.max(8, left) + "px";
  pop.style.top = Math.max(8, top) + "px";
  peoplePop = pop;
}

// Toggle chips. Nothing may move or be rebuilt under a finger, so
// chips keep their size when selected and are only rebuilt when the tags change.
function drawPickChips(box, options, selected, onToggle) {
  const sig = JSON.stringify(options);
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    box.innerHTML = "";
    options.forEach((o) => {
      const b = document.createElement("button");
      b.className = "filter-chip pick";
      b.dataset.id = o.id;
      b.style.cssText = o.style;
      b.innerHTML = o.html;
      box.appendChild(b);
    });
  }
  box.querySelectorAll(".pick").forEach((b) => {
    const on = selected.includes(b.dataset.id);
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on);
    b.onclick = () => onToggle(b.dataset.id, on);
  });
}

// Date (tasks) and tags of one item. onChange receives { due } or { tags } with
// the full new value after every change. Pass due: null to leave dates out.
let tagPicker = null;      // { refresh } while open
function openItemDialog({ title, tags, due, onChange, onDelete = null, forNewItem = false, focusTag = false }) {
  const listId = currentList().id;
  let selected = [...tags];
  const modal = $("#modal");
  modal.innerHTML = `
    <h2 class="tp-title" dir="auto">${esc(title)}</h2>
    ${due !== null ? '<label>When</label><div class="tp-when"></div><label>Tags</label>' : ""}
    <div class="tp-chips tp-tags"></div>
    <div class="tp-new">
      <input type="text" maxlength="40" dir="auto" placeholder="${due !== null ? "New tag: a room, a topic…" : "New tag: a store, a type…"}" aria-label="New tag" enterkeyhint="done" />
      <button class="tp-add">Add</button>
    </div>
    <div class="modal-actions">
      ${onDelete ? '<button class="btn-ghost danger tp-delete">Delete</button>' : ""}
      <button class="btn-ghost tp-manage">Edit tags</button>
      <button class="primary tp-done">Done</button>
    </div>`;
  const listTags = () => tagsOf(State.lists.find((l) => l.id === listId));
  const chips = modal.querySelector(".tp-tags");
  const draw = () => {
    chips.classList.toggle("hidden", !listTags().length);
    modal.querySelector(".tp-manage").classList.toggle("hidden", !listTags().length);
    drawPickChips(chips, tagOptions({ tags: listTags() }), selected, (id, on) => {
      selected = on ? selected.filter((x) => x !== id) : [...selected, id];
      draw();
      onChange({ tags: selected });
    });
  };
  if (due !== null) wireWhen(modal.querySelector(".tp-when"), () => due, (v) => { due = v; onChange({ due }); });
  // Tapping a tag while typing must not close the on-screen keyboard.
  chips.onmousedown = (e) => e.preventDefault();

  const input = modal.querySelector(".tp-new input");
  const close = () => { closeModal(); if (forNewItem) $("#item-input").focus(); };
  const create = () => {
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    close();
    createTag(listId, name).then((id) => refresh().then(() => {
      if (!selected.includes(id)) selected = [...selected, id];
      onChange({ tags: selected });
    })).catch(() => toast("Could not add tag"));
  };
  modal.querySelector(".tp-add").onclick = create;
  input.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); create(); }
    if (e.key === "Escape") close();
  };
  modal.querySelector(".tp-done").onclick = () => { if (input.value.trim()) create(); else close(); };
  modal.querySelector(".tp-manage").onclick = openTagsModal;
  if (onDelete) modal.querySelector(".tp-delete").onclick = onDelete;

  draw();
  showTopModal();
  tagPicker = { refresh: draw };
  if (focusTag || (due === null && !listTags().length)) input.focus();
}

// A dialog pinned near the top, clear of the on-screen keyboard.
function showTopModal() {
  tagPicker = null;
  $("#modal-backdrop").classList.add("top");
  $("#modal-backdrop").classList.remove("hidden");
}

function createTag(listId, name) {
  return api(`/api/lists/${listId}/tags`, { method: "POST", body: JSON.stringify({ name }) }).then((r) => r.id);
}

// Rename, delete, or add the current list's tags.
function openTagsModal() {
  const listId = currentList().id;
  const modal = $("#modal");
  modal.innerHTML = `
    <h2>Tags</h2>
    <p class="modal-hint">A tag can be a store, a type, or anything you want to filter by.</p>
    <div class="tags-edit"></div>
    <div class="tp-new">
      <input type="text" maxlength="40" dir="auto" placeholder="New tag" aria-label="New tag" enterkeyhint="done" />
      <button class="tp-add">Add</button>
    </div>
    <div class="modal-actions"><button class="primary" id="tags-done">Done</button></div>`;
  const draw = () => {
    const list = State.lists.find((l) => l.id === listId);
    const box = modal.querySelector(".tags-edit");
    box.innerHTML = "";
    tagsOf(list).forEach((t) => {
      const count = list.items.filter((i) => (i.tags || []).includes(t.id)).length;
      const row = document.createElement("div");
      row.className = "te-row";
      row.style.cssText = tagColor(t);
      row.innerHTML = `<span class="dot"></span>
        <input type="text" maxlength="40" dir="auto" aria-label="Tag name" enterkeyhint="done" value="${escAttr(t.name)}" />
        <button class="te-del" aria-label="Delete tag">🗑️</button>`;
      const name = row.querySelector("input");
      name.onkeydown = (e) => { if (e.key === "Enter") name.blur(); };
      name.onchange = () => {
        const v = name.value.trim();
        if (!v) { name.value = t.name; return; }
        api(`/api/tags/${t.id}`, { method: "PATCH", body: JSON.stringify({ name: v }) })
          .then(() => { t.name = v; return refresh(); })
          .catch((err) => {
            name.value = t.name;
            toast(err.message === "HTTP 409" ? "There is already a tag with that name" : "Could not rename tag");
          });
      };
      row.querySelector(".te-del").onclick = () => {
        if (count && !confirm(`Delete the tag "${t.name}"? Its ${count} item(s) stay on the list.`)) return;
        api(`/api/tags/${t.id}`, { method: "DELETE" }).then(refresh).then(draw).catch(() => toast("Could not delete tag"));
      };
      box.appendChild(row);
    });
  };
  const input = modal.querySelector(".tp-new input");
  const add = () => {
    const v = input.value.trim();
    if (!v) return;
    input.value = "";
    input.focus();
    createTag(listId, v).then(refresh).then(draw).catch(() => toast("Could not add tag"));
  };
  modal.querySelector(".tp-add").onclick = add;
  input.onkeydown = (e) => { if (e.key === "Enter") add(); };
  $("#tags-done").onclick = closeModal;
  draw();
  showTopModal();
}

function updateQtyWidget() {
  const v = $("#qty-value");
  if (v) v.textContent = State.addQty;
}

function updateAssignBtn() {
  const name = State.addAssignee;
  const av = $("#assign-av");
  const label = $("#assign-label");
  if (av) {
    av.style.background = name ? personColor(name) : "var(--text-dim)";
    av.textContent = name ? name[0].toUpperCase() : "·";
  }
  if (label) label.textContent = name || "Anyone";
}

// ---------------------------------------------------------------------------
// Modal: create / edit list
// ---------------------------------------------------------------------------
function openListModal(existing) {
  const edit = !!existing;
  let sel = {
    name: existing ? existing.name : "",
    emoji: existing ? existing.emoji : "📝",
    color: existing ? existing.color : "indigo",
    kind: existing ? existing.kind : "generic",
  };
  const modal = $("#modal");
  modal.innerHTML = `
    <h2>${edit ? "Edit list" : "New list"}</h2>
    <label>Name</label>
    <input type="text" id="m-name" maxlength="80" placeholder="e.g. Groceries" value="${escAttr(sel.name)}" dir="auto" />
    <label>Icon</label>
    <div class="emoji-row" id="m-emoji">${EMOJIS.map((e) => `<button class="emoji-opt${e===sel.emoji?" sel":""}" data-e="${e}">${e}</button>`).join("")}</div>
    <label>Color</label>
    <div class="color-row" id="m-color">${COLORS.map((c) => `<button class="color-opt${c===sel.color?" sel":""}" data-c="${c}" style="background:${colorVar(c)}"></button>`).join("")}</div>
    <label>Type — this shapes how the list behaves</label>
    <div class="kind-row" id="m-kind">
      <button class="kind-opt${sel.kind==="tasks"?" sel":""}" data-k="tasks">✅ Tasks</button>
      <button class="kind-opt${sel.kind==="shopping"?" sel":""}" data-k="shopping">🛒 Shopping</button>
      <button class="kind-opt${sel.kind==="generic"?" sel":""}" data-k="generic">📝 General</button>
    </div>
    <div class="kind-hint" id="m-kind-hint"></div>
    <div class="modal-actions">
      <button class="btn-ghost" id="m-cancel">Cancel</button>
      <button class="primary" id="m-save">${edit ? "Save" : "Create"}</button>
    </div>`;
  $("#modal-backdrop").classList.remove("hidden");
  const nameInput = $("#m-name");
  nameInput.focus();

  modal.querySelector("#m-emoji").onclick = (e) => {
    const b = e.target.closest(".emoji-opt"); if (!b) return;
    sel.emoji = b.dataset.e;
    modal.querySelectorAll(".emoji-opt").forEach((x) => x.classList.toggle("sel", x === b));
  };
  modal.querySelector("#m-color").onclick = (e) => {
    const b = e.target.closest(".color-opt"); if (!b) return;
    sel.color = b.dataset.c;
    modal.querySelectorAll(".color-opt").forEach((x) => x.classList.toggle("sel", x === b));
  };
  const KIND_HINTS = {
    tasks: "Assign items to people, set dates and tags, filter by who or by today, and keep a history.",
    shopping: "Add quantities (×2, ×3), tag items by store or type, and switch on Shopping Mode for big one-tap buying.",
    generic: "A plain checklist — just items you tick off. No people, no quantities.",
  };
  const kindHint = modal.querySelector("#m-kind-hint");
  const setKindHint = () => { kindHint.textContent = KIND_HINTS[sel.kind] || ""; };
  setKindHint();
  modal.querySelector("#m-kind").onclick = (e) => {
    const b = e.target.closest(".kind-opt"); if (!b) return;
    sel.kind = b.dataset.k;
    modal.querySelectorAll(".kind-opt").forEach((x) => x.classList.toggle("sel", x === b));
    setKindHint();
  };
  $("#m-cancel").onclick = closeModal;
  $("#m-save").onclick = () => {
    const name = nameInput.value.trim();
    if (!name) { nameInput.focus(); return; }
    const payload = { name, emoji: sel.emoji, color: sel.color, kind: sel.kind };
    const req = edit
      ? api(`/api/lists/${existing.id}`, { method: "PATCH", body: JSON.stringify(payload) })
      : api("/api/lists", { method: "POST", body: JSON.stringify(payload) });
    req.then((res) => {
      closeModal();
      if (!edit && res && res.id) State.currentId = res.id;
      return refresh();
    }).catch(() => toast("Could not save list"));
  };
  nameInput.onkeydown = (e) => { if (e.key === "Enter") $("#m-save").click(); };
}

function closeModal() {
  $("#modal-backdrop").classList.add("hidden");
  $("#modal-backdrop").classList.remove("top");
  tagPicker = null;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------
function openIdentityModal() {
  const modal = $("#modal");
  // Offer existing people (from the data) as quick picks; otherwise just type a name.
  const known = peopleList().filter((n) => n !== State.user);
  const quick = known.length
    ? `<div class="people-grid">${known.map((n) =>
        `<button class="person-opt" data-n="${escAttr(n)}"><span class="pa" style="background:${personColor(n)}">${esc(n[0].toUpperCase())}</span>${esc(n)}</button>`
      ).join("")}</div><label>Or enter a name</label>`
    : "";
  modal.innerHTML = `
    <h2>Who's using this?</h2>
    <p style="color:var(--text-dim);font-size:14px;margin:-8px 0 16px">So we can show who added and completed items.</p>
    ${quick}
    <input type="text" id="who-custom" maxlength="40" placeholder="Your name" dir="auto" />
    <div class="modal-actions">
      <button class="primary" id="who-save">Continue</button>
    </div>`;
  $("#modal-backdrop").classList.remove("hidden");
  const grid = modal.querySelector(".people-grid");
  if (grid) grid.onclick = (e) => {
    const b = e.target.closest(".person-opt"); if (!b) return;
    setUser(b.dataset.n);
  };
  $("#who-save").onclick = () => {
    const v = $("#who-custom").value.trim();
    if (v) setUser(v);
  };
  $("#who-custom").onkeydown = (e) => { if (e.key === "Enter") $("#who-save").click(); };
}

function setUser(name) {
  State.user = name;
  localStorage.setItem("checklist.user", name);
  closeModal();
  updateWho();
}

function updateWho() {
  $("#who-name").textContent = State.user || "Pick name";
  $("#who-avatar").textContent = State.user ? State.user[0].toUpperCase() : "?";
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function colorVar(c) { return getComputedStyle(document.documentElement).getPropertyValue("--c-" + c).trim() || "#4f46e5"; }
function colorSoft(c) {
  const map = { indigo:"#eceafe", emerald:"#dcf5ee", rose:"#fde3e8", amber:"#fcefd6", sky:"#dceefb", violet:"#efe8fe", slate:"#e8ecf2" };
  if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
    const dmap = { indigo:"#272152", emerald:"#123a30", rose:"#3d1b24", amber:"#3a2e12", sky:"#13304a", violet:"#2c1f4d", slate:"#222834" };
    return dmap[c] || "#272152";
  }
  return map[c] || "#eceafe";
}
function esc(s) { const d = document.createElement("div"); d.textContent = s == null ? "" : String(s); return d.innerHTML; }
function escAttr(s) { return esc(s).replace(/"/g, "&quot;"); }

let toastTimer = null;
function toast(msg, action = null) {
  const t = $("#toast");
  t.textContent = msg;
  if (action) {
    const b = document.createElement("button");
    b.textContent = action.label;
    b.onclick = () => { t.classList.add("hidden"); action.run(); };
    t.appendChild(b);
  }
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), action ? 6000 : 2600);
}

function openSidebar() {
  $("#sidebar").classList.add("open");
  if (!$("#sidebar-scrim")) {
    const s = document.createElement("div");
    s.id = "sidebar-scrim";
    s.onclick = closeSidebar;
    document.body.appendChild(s);
  }
}
function closeSidebar() {
  $("#sidebar").classList.remove("open");
  const s = $("#sidebar-scrim");
  if (s) s.remove();
}

// ---------------------------------------------------------------------------
// Wire up
// ---------------------------------------------------------------------------
// Optional, deployment-specific identity remapping. If a deployment renames a
// person, drop an identity-aliases.json next to the app ({"Old":"New"}) and
// devices still holding the old name self-heal on load. Absent by default.
function applyIdentityAliases() {
  fetch(BASE + "identity-aliases.json", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((map) => {
      if (map && State.user && map[State.user]) {
        State.user = map[State.user];
        localStorage.setItem("checklist.user", State.user);
        updateWho();
        render();
      }
    })
    .catch(() => {});
}

function init() {
  updateWho();
  applyIdentityAliases();
  initSorting();
  $("#add-item-btn").onclick = addItem;
  $("#item-input").onkeydown = (e) => { if (e.key === "Enter") addItem(); };
  $("#item-input").oninput = () => {
    if (!$("#item-input").value.trim()) { State.addTagsTouched = false; State.addDue = null; }
    renderTagRow();
  };
  // Pasting several lines offers to add them as separate items.
  $("#item-input").onpaste = (e) => {
    const pasted = (e.clipboardData && e.clipboardData.getData("text")) || "";
    if (parseLines(pasted).length < 2) return;
    e.preventDefault();
    openBulkDialog($("#item-input").value + pasted);
  };
  $("#empty-template").onclick = openTemplatesDialog;
  // Coming back to the app: dates may have moved on and the socket may have slept.
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  // Tapping a tag must not steal focus (and the keyboard) from the text field.
  $("#tag-row").onmousedown = (e) => e.preventDefault();
  $("#add-list-btn").onclick = () => openListModal(null);
  $("#who-btn").onclick = openIdentityModal;
  $("#menu-btn").onclick = openSidebar;
  $("#assign-btn").onclick = (e) => {
    e.stopPropagation();
    openPeoplePopover($("#assign-btn"), State.addAssignee, (name) => {
      State.addAssignee = name;
      updateAssignBtn();
      $("#item-input").focus();
    });
  };
  $("#qty-minus").onclick = () => { State.addQty = Math.max(1, State.addQty - 1); updateQtyWidget(); $("#item-input").focus(); };
  $("#qty-plus").onclick = () => { State.addQty = Math.min(9999, State.addQty + 1); updateQtyWidget(); $("#item-input").focus(); };
  $("#shop-mode-btn").onclick = () => {
    const l = currentList();
    if (!l) return;
    setShopMode(l.id, !isShopMode(l.id));
    render();
  };

  $("#list-menu-btn").onclick = (e) => { e.stopPropagation(); openListMenu(); };
  $("#list-menu").onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    closeListMenu();
    if (b.dataset.act === "edit") openListModal(currentList());
    if (b.dataset.act === "tags") openTagsModal();
    if (b.dataset.act === "bulk") openBulkDialog();
    if (b.dataset.act === "arrange") openArrangeDialog();
    if (b.dataset.act === "templates") openTemplatesDialog();
    if (b.dataset.act === "history") openHistoryDialog();
    if (b.dataset.act === "clear") clearCompleted();
    if (b.dataset.act === "delete") deleteList();
  };
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#list-menu") && !e.target.closest("#list-menu-btn")) closeListMenu();
    if (!e.target.closest(".people-pop") && !e.target.closest(".assignee-chip") && !e.target.closest("#assign-btn") && !e.target.closest(".grip")) closePeoplePopover();
    // Tapping away from an open "add subtask" box closes it.
    if (addSubtaskFor && !e.target.closest(".subtask-input-row") && !e.target.closest(".add-sub")) {
      addSubtaskFor = null;
      render();
    }
  });
  $("#modal-backdrop").onclick = (e) => { if (e.target.id === "modal-backdrop" && State.user) closeModal(); };

  if (!State.user) openIdentityModal();

  refresh();
  connectWS();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register(BASE + "sw.js?v=16").catch(() => {});
  }
}

document.addEventListener("DOMContentLoaded", init);
