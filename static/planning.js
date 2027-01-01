"use strict";

// Planning helpers for lists: due dates, adding many items at once, reusable
// templates, arranging a whole list, and the history of finished tasks. Shares globals with app.js.

// ---------------------------------------------------------------------------
// Dates. A due value is "", "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM", local time.
// ---------------------------------------------------------------------------
const pad2 = (n) => String(n).padStart(2, "0");
function isoDay(offset = 0, from = null) {
  const b = from ? new Date(from + "T12:00") : new Date();
  const d = new Date(b.getFullYear(), b.getMonth(), b.getDate() + offset);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function daysBetween(from, to) {
  return Math.round((new Date(to + "T12:00") - new Date(from + "T12:00")) / 864e5);
}
function makeDue(day, time) { return day ? day + (time ? "T" + time : "") : ""; }

function dayLabel(day) {
  const diff = daysBetween(isoDay(), day);
  const near = { "-1": "Yesterday", 0: "Today", 1: "Tomorrow" }[diff];
  if (near) return near;
  const d = new Date(day + "T12:00");
  if (diff > 1 && diff < 7) return d.toLocaleDateString("en-GB", { weekday: "short" });
  const year = d.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year });
}
function dueLabel(due) {
  const [day, time] = due.split("T");
  return dayLabel(day) + (time ? " " + time : "");
}
function isOverdue(due) {
  const [day, time] = due.split("T");
  if (day !== isoDay()) return day < isoDay();
  const now = new Date();
  return !!time && time < `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
}

const DAY_CHIPS = () => [
  { id: isoDay(), html: '<span class="dot"></span><span>Today</span>', style: "--tc:var(--accent)" },
  { id: isoDay(1), html: '<span class="dot"></span><span>Tomorrow</span>', style: "--tc:var(--accent)" },
];
const tagOptions = (list) => tagsOf(list).map((t) => ({ id: t.id, html: tagInner(t), style: tagColor(t) }));
const peopleOptions = () => peopleList().map((n) => ({
  id: n, html: `<span class="dot"></span><span dir="auto">${esc(n)}</span>`, style: `--tc:${personColor(n)}`,
}));

// "Today / Tomorrow / pick a date", optionally with a time. Returns redraw().
function wireWhen(box, get, set, withTime = true) {
  box.innerHTML = `<div class="tp-chips"></div>
    <div class="when-inputs"><input type="date" aria-label="Date" />${withTime ? '<input type="time" aria-label="Time" />' : ""}</div>`;
  const chips = box.querySelector(".tp-chips");
  const date = box.querySelector("[type=date]");
  const time = box.querySelector("[type=time]");
  const draw = () => {
    const [d = "", t = ""] = get().split("T");
    drawPickChips(chips, DAY_CHIPS(), [d], (id, on) => { set(on ? "" : makeDue(id, t)); draw(); });
    if (date.value !== d) date.value = d;
    if (time && time.value !== t) time.value = t;
  };
  date.onchange = () => { set(makeDue(date.value, time ? time.value : "")); draw(); };
  // A time without a date means today.
  if (time) time.onchange = () => { set(makeDue(date.value || (time.value ? isoDay() : ""), time.value)); draw(); };
  draw();
  return draw;
}

// ---------------------------------------------------------------------------
// Add several items at once
// ---------------------------------------------------------------------------
// One item per line; list markers from pasted text ("- ", "1. ", "[ ]") are dropped.
function parseLines(text) {
  const marker = /^\s*(?:[-*•▪◦–☐☑✓✔]+\s*|[\d۰-۹]+[.)]\s+|\[[ xX]?\]\s*)/;
  return text.split(/\r?\n/)
    .map((l) => l.replace(marker, "").replace(marker, "").trim().slice(0, 500))
    .filter(Boolean);
}

function openBulkDialog(prefill = "") {
  const list = currentList();
  if (!list) return;
  const listId = list.id;
  const isTasks = list.kind === "tasks";
  let who = State.addAssignee || "";
  let due = State.todayOnly ? isoDay() : "";
  let tags = suggestTags(list, "");
  const modal = $("#modal");
  modal.innerHTML = `
    <h2>Add several</h2>
    <textarea class="bulk-text" rows="6" placeholder="One per line"></textarea>
    ${isTasks ? '<label>Who</label><div class="tp-chips" id="bulk-who"></div><label>When</label><div id="bulk-when"></div>' : ""}
    ${tagsOf(list).length && usesTags(list) ? '<label>Tags</label><div class="tp-chips" id="bulk-tags"></div>' : ""}
    <div class="modal-actions">
      <button class="btn-ghost" id="bulk-cancel">Cancel</button>
      <button class="primary" id="bulk-add"></button>
    </div>`;
  const area = modal.querySelector("textarea");
  const add = $("#bulk-add");
  const count = () => {
    const n = parseLines(area.value).length;
    add.textContent = n ? `Add ${n}` : "Add";
    add.disabled = !n;
  };
  area.value = prefill;
  area.oninput = count;
  if (isTasks) {
    const drawWho = () => drawPickChips($("#bulk-who"), peopleOptions(), [who], (id, on) => { who = on ? "" : id; drawWho(); });
    drawWho();
    wireWhen($("#bulk-when"), () => due, (v) => { due = v; });
  }
  if ($("#bulk-tags")) {
    const drawTags = () => drawPickChips($("#bulk-tags"), tagOptions(list), tags, (id, on) => {
      tags = on ? tags.filter((x) => x !== id) : [...tags, id];
      drawTags();
    });
    drawTags();
  }
  $("#bulk-cancel").onclick = closeModal;
  add.onclick = () => {
    const now = State.lists.find((l) => l.id === listId) || list;
    const items = parseLines(area.value).map((text) => ({
      text, due, assignee: who, tags: tags.length || !usesTags(now) ? tags : suggestTags(now, text),
    }));
    if (!items.length) return;
    add.disabled = true;
    addMany(listId, items).then(() => {
      if ($("#item-input").value.trim() && prefill) { $("#item-input").value = ""; renderTagRow(); }
    }).catch(() => { add.disabled = false; });
  };
  count();
  showTopModal();
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
}

function addMany(listId, items) {
  return api(`/api/lists/${listId}/items/bulk`, {
    method: "POST", body: JSON.stringify({ items, by: State.user || "" }),
  }).then(() => {
    closeModal();
    toast(items.length === 1 ? "Added 1 item" : `Added ${items.length} items`);
    return refresh();
  }).catch((e) => { toast("Could not add the items"); throw e; });
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------
const itemKey = (i) => textKey(i.text) + "|" + (i.assignee || "");

// Template items from list or history items. Dates become "n days before" the
// latest date among them, so the set can be reused for another day.
function toTemplateItems(items) {
  const days = items.map((i) => (i.due || "").split("T")[0]).filter(Boolean).sort();
  const last = days[days.length - 1];
  const seen = new Set();
  return items.filter((i) => !seen.has(itemKey(i)) && seen.add(itemKey(i))).map((i) => {
    const [day, time = ""] = (i.due || "").split("T");
    return {
      text: i.text, note: i.note || "", assignee: i.assignee || "", qty: i.qty || 1, tag_names: i.tag_names || [],
      days_before: day ? Math.min(60, daysBetween(day, last)) : 0, time,
      children: (i.children || []).map((c) => ({ text: c.text, assignee: c.assignee || "" })),
    };
  });
}
function listAsTemplateItems(list) {
  return toTemplateItems(list.items.filter((i) => !i.parent_id).map((i) => ({
    ...i, tag_names: itemTags(list, i).map((t) => t.name), children: childrenOf(list, i.id),
  })));
}

function openTemplatesDialog() {
  const list = currentList();
  const all = list.templates || [];
  const modal = $("#modal");
  modal.innerHTML = `
    <h2>Templates</h2>
    <p class="modal-hint">Save a set you use again and again, like guests or a weekly clean, and add it back in one go.</p>
    <div class="tpl-list"></div>
    <div class="modal-actions">
      <button class="btn-ghost tp-manage" id="tpl-new">＋ From this list</button>
      <button class="primary" id="tpl-close">Done</button>
    </div>`;
  all.forEach((t) => {
    const b = document.createElement("button");
    b.className = "tpl-row";
    b.innerHTML = `<span dir="auto">${esc(t.name)}</span><span class="ll-count">${t.items.length}</span>`;
    b.onclick = () => openTemplate(t);
    modal.querySelector(".tpl-list").appendChild(b);
  });
  $("#tpl-new").onclick = () => {
    const items = listAsTemplateItems(list);
    if (!items.length) { toast("This list is empty"); return; }
    openTemplateEditor(list, { name: "", items });
  };
  $("#tpl-close").onclick = closeModal;
  showTopModal();
}

function assigneeChip(name, onPick) {
  const chip = document.createElement("button");
  const draw = (n) => {
    chip.className = "assignee-chip" + (n ? "" : " unassigned");
    chip.innerHTML = n ? `${avatarHTML(n, "av")}<span>${esc(n)}</span>` : "<span>+ assign</span>";
    chip.onclick = (e) => {
      e.stopPropagation();
      openPeoplePopover(chip, n, (picked) => { draw(picked); onPick(picked); });
    };
  };
  draw(name);
  return chip;
}

const beforeLabel = (n) => (n === 0 ? "On the day" : n === 1 ? "1 day before" : n === 7 ? "1 week before" : `${n} days before`);

// Add a template to the list: untick what is not needed, pick the day, done.
function openTemplate(t) {
  const list = currentList();
  const isTasks = list.kind === "tasks";
  const open = new Set(list.items.filter((i) => !i.done && !i.parent_id).map(itemKey));
  const picks = t.items.map((i) => ({ ...i, was: i.assignee, on: !open.has(itemKey(i)), dup: open.has(itemKey(i)) }));
  let day = "";
  const modal = $("#modal");
  modal.innerHTML = `
    <h2 class="tp-title" dir="auto">${esc(t.name)}</h2>
    ${isTasks ? '<label>For which day? (optional)</label><div id="tpl-when"></div>' : ""}
    <div class="tpl-items"></div>
    <div class="modal-actions">
      <button class="btn-ghost tp-manage" id="tpl-edit">Edit</button>
      <button class="btn-ghost" id="tpl-toggle"></button>
      <button class="primary" id="tpl-add"></button>
    </div>`;
  const rows = [];
  const count = () => {
    const n = picks.filter((p) => p.on).length;
    rows.forEach((r, k) => { r.classList.toggle("off", !picks[k].on); r.querySelector(".check").checked = picks[k].on; });
    $("#tpl-toggle").textContent = n ? "None" : "All";
    $("#tpl-add").textContent = n ? `Add ${n}` : "Add";
    $("#tpl-add").disabled = !n;
  };
  picks.forEach((p) => {
    const row = document.createElement("div");
    row.className = "tpl-item";
    const info = [
      p.children.length ? `${p.children.length} subtask${p.children.length > 1 ? "s" : ""}` : "",
      p.days_before ? beforeLabel(p.days_before) : "", p.time, p.dup ? "already on the list" : "",
    ].filter(Boolean).join(" · ");
    row.innerHTML = `<input type="checkbox" class="check" tabindex="-1" />
      <div class="tpl-text"><div dir="auto">${esc(p.text)}</div>${info ? `<small>${esc(info)}</small>` : ""}</div>`;
    row.onclick = () => { p.on = !p.on; count(); };
    if (isTasks) row.appendChild(assigneeChip(p.assignee, (n) => { p.assignee = n; }));
    modal.querySelector(".tpl-items").appendChild(row);
    rows.push(row);
  });
  if (isTasks) wireWhen($("#tpl-when"), () => day, (v) => { day = v; }, false);
  $("#tpl-toggle").onclick = () => { const on = !picks.some((p) => p.on); picks.forEach((p) => { p.on = on; }); count(); };
  $("#tpl-edit").onclick = () => openTemplateEditor(list, t);
  $("#tpl-add").onclick = () => {
    const today = isoDay();
    const items = picks.filter((p) => p.on).map((p) => {
      let when = day ? isoDay(-p.days_before, day) : "";
      if (when && when < today) when = day < today ? day : today;       // preparation day already gone
      return {
        text: p.text, note: p.note, assignee: p.assignee, qty: p.qty, tag_names: p.tag_names, due: makeDue(when, p.time),
        children: p.children.map((c) => ({ text: c.text, assignee: c.assignee === p.was ? p.assignee : c.assignee })),
      };
    });
    $("#tpl-add").disabled = true;
    addMany(list.id, items).catch(() => { $("#tpl-add").disabled = false; });
  };
  count();
  showTopModal();
}

function openTemplateEditor(list, template) {
  const isTasks = list.kind === "tasks";
  const items = JSON.parse(JSON.stringify(template.items));
  const modal = $("#modal");
  modal.innerHTML = `
    <h2>${template.id ? "Edit template" : "New template"}</h2>
    <input type="text" id="te-name" maxlength="60" dir="auto" placeholder="Name, e.g. Guests" value="${escAttr(template.name)}" />
    <div class="tpl-items edit"></div>
    <div class="tp-new"><input type="text" id="te-new" maxlength="500" dir="auto" placeholder="Add an item…" enterkeyhint="done" /><button class="tp-add">Add</button></div>
    <div class="modal-actions">
      ${template.id ? '<button class="btn-ghost tp-manage danger" id="te-delete">Delete</button>' : ""}
      <button class="btn-ghost" id="te-cancel">Cancel</button>
      <button class="primary" id="te-save">Save</button>
    </div>`;
  const box = modal.querySelector(".tpl-items");
  const textRow = (obj, cls, onRemove) => {
    const row = document.createElement("div");
    row.className = "te-row " + cls;
    row.innerHTML = `<input type="text" maxlength="500" dir="auto" aria-label="Item" value="${escAttr(obj.text)}" /><button class="te-del" aria-label="Remove">✕</button>`;
    row.querySelector("input").oninput = (e) => { obj.text = e.target.value; };
    row.querySelector(".te-del").onclick = onRemove;
    return row;
  };
  const draw = () => {
    const scroll = box.scrollTop;
    box.innerHTML = "";
    items.forEach((it, k) => {
      const wrap = document.createElement("div");
      wrap.className = "te-item";
      wrap.appendChild(textRow(it, "", () => { items.splice(k, 1); draw(); }));
      it.children.forEach((c, j) => wrap.appendChild(textRow(c, "sub", () => { it.children.splice(j, 1); draw(); })));
      if (isTasks) {
        const opts = document.createElement("div");
        opts.className = "te-opts";
        opts.appendChild(assigneeChip(it.assignee, (n) => {
          it.children.forEach((c) => { if (c.assignee === it.assignee) c.assignee = n; });
          it.assignee = n;
        }));
        const sel = document.createElement("select");
        sel.setAttribute("aria-label", "When");
        [...new Set([0, 1, 2, 3, 7, it.days_before])].sort((a, b) => a - b)
          .forEach((n) => sel.add(new Option(beforeLabel(n), n, false, n === it.days_before)));
        sel.onchange = () => { it.days_before = Number(sel.value); };
        opts.appendChild(sel);
        wrap.appendChild(opts);
      }
      box.appendChild(wrap);
    });
    box.scrollTop = scroll;
  };
  const input = $("#te-new");
  const add = () => {
    const lines = parseLines(input.value);
    if (!lines.length) return;
    lines.forEach((text) => items.push({ text, note: "", assignee: "", qty: 1, tag_names: [], days_before: 0, time: "", children: [] }));
    input.value = "";
    input.focus();
    draw();
    box.scrollTop = box.scrollHeight;
  };
  modal.querySelector(".tp-add").onclick = add;
  input.onkeydown = (e) => { if (e.key === "Enter") add(); };
  $("#te-cancel").onclick = closeModal;
  if (template.id) $("#te-delete").onclick = () => {
    if (!confirm(`Delete the template "${template.name}"? Tasks already on the list stay.`)) return;
    api(`/api/templates/${template.id}`, { method: "DELETE" }).then(refresh).then(openTemplatesDialog).catch(() => toast("Could not delete template"));
  };
  $("#te-save").onclick = () => {
    add();
    const name = $("#te-name").value.trim();
    if (!name) { $("#te-name").focus(); toast("Give the template a name"); return; }
    const clean = items.map((i) => ({ ...i, text: i.text.trim(), children: i.children.filter((c) => c.text.trim()) })).filter((i) => i.text);
    if (!clean.length) { toast("Add at least one item"); return; }
    const body = JSON.stringify({ name, items: clean });
    const req = template.id
      ? api(`/api/templates/${template.id}`, { method: "PATCH", body })
      : api(`/api/lists/${list.id}/templates`, { method: "POST", body });
    req.then(() => { closeModal(); toast("Template saved"); return refresh(); }).catch(() => toast("Could not save template"));
  };
  draw();
  showTopModal();
  if (!template.name) $("#te-name").focus();
}

// ---------------------------------------------------------------------------
// Arrange a whole list: tap the items in the order you want, or sort them
// ---------------------------------------------------------------------------
function openArrangeDialog() {
  const list = currentList();
  if (!list) return;
  const isTasks = list.kind === "tasks";
  let rows = shownIds("root").map((id) => list.items.find((i) => i.id === id)).filter(Boolean);
  if (rows.length < 2) { toast("Nothing to arrange yet"); return; }
  let picked = [];
  const modal = $("#modal");
  modal.innerHTML = `
    <h2>Arrange</h2>
    <p class="modal-hint">Tap the items in the order you want them: first, second, third… The rest stay below.</p>
    <div class="tp-chips arr-sort"></div>
    <div class="tpl-items arr-items"></div>
    <div class="modal-actions">
      <button class="btn-ghost tp-manage" id="arr-reset">Start over</button>
      <button class="btn-ghost" id="arr-cancel">Cancel</button>
      <button class="primary" id="arr-save">Save</button>
    </div>`;
  const box = modal.querySelector(".arr-items");
  const original = [...rows];

  // Rows never move while tapping, only the numbers change.
  const number = () => {
    box.querySelectorAll(".arr-row").forEach((r) => {
      const k = picked.indexOf(r.dataset.id);
      r.classList.toggle("on", k >= 0);
      r.querySelector(".arr-no").textContent = k >= 0 ? k + 1 : "";
    });
    $("#arr-reset").disabled = !picked.length && rows.every((r, k) => r === original[k]);
  };
  const draw = () => {
    box.innerHTML = "";
    rows.forEach((i) => {
      const r = document.createElement("button");
      r.className = "arr-row";
      r.dataset.id = i.id;
      r.innerHTML = `<span class="arr-no"></span><span class="tpl-text" dir="auto">${esc(i.text)}</span>
        ${isTasks && i.due ? `<small>${esc(dueLabel(i.due))}</small>` : ""}${isTasks && i.assignee ? avatarHTML(i.assignee, "av") : ""}`;
      r.onclick = () => {
        picked = picked.includes(i.id) ? picked.filter((x) => x !== i.id) : [...picked, i.id];
        number();
      };
      box.appendChild(r);
    });
    box.scrollTop = 0;
    number();
  };

  // Stable sorts; items without a value go last.
  const sortBy = (key) => {
    const k = new Map(rows.map((i) => [i, key(i)]));
    rows = [...rows].sort((a, b) => {
      const x = k.get(a), y = k.get(b);
      return x === y ? 0 : x === "" ? 1 : y === "" ? -1 : x < y ? -1 : 1;
    });
    picked = [];
    draw();
  };
  const people = peopleList();
  const tags = tagsOf(list);
  const sorts = [];
  if (isTasks && rows.some((i) => i.due)) sorts.push(["📅 By date", (i) => i.due || ""]);
  if (isTasks && rows.some((i) => i.assignee)) sorts.push(["👤 By person", (i) => (i.assignee ? people.indexOf(i.assignee) : "")]);
  if (rows.some((i) => (i.tags || []).length)) sorts.push(["🏷️ By tag", (i) => { const t = itemTags(list, i)[0]; return t ? tags.indexOf(t) : ""; }]);
  const bar = modal.querySelector(".arr-sort");
  bar.classList.toggle("hidden", !sorts.length);
  sorts.forEach(([label, key]) => {
    const b = document.createElement("button");
    b.className = "filter-chip plain";
    b.textContent = label;
    b.onclick = () => sortBy(key);
    bar.appendChild(b);
  });

  $("#arr-reset").onclick = () => { rows = [...original]; picked = []; draw(); };
  $("#arr-cancel").onclick = closeModal;
  $("#arr-save").onclick = () => {
    closeModal();
    applyOrder(list.id, "root", [...picked, ...rows.map((i) => i.id).filter((id) => !picked.includes(id))]);
    $("#items").scrollTop = 0;
    toast("Order saved");
  };
  draw();
  showTopModal();
}

// ---------------------------------------------------------------------------
// History of finished tasks
// ---------------------------------------------------------------------------
function openHistoryDialog() {
  const list = currentList();
  const modal = $("#modal");
  modal.innerHTML = `
    <h2>History</h2>
    <p class="modal-hint">Finished tasks move here after a day.</p>
    <div class="hist"></div>
    <div class="modal-actions">
      <button class="btn-ghost tp-manage danger hidden" id="hist-clear">Delete all</button>
      <button class="primary" id="hist-close">Done</button>
    </div>`;
  const box = modal.querySelector(".hist");
  const load = () => api(`/api/lists/${list.id}/history`).then(({ items }) => {
    const scroll = box.scrollTop;
    box.innerHTML = items.length ? "" : '<p class="modal-hint">Nothing here yet.</p>';
    $("#hist-clear").classList.toggle("hidden", !items.length);
    const days = new Map();
    items.forEach((i) => {
      const d = new Date((i.done_at || 0) * 1000);
      const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      if (!days.has(key)) days.set(key, []);
      days.get(key).push(i);
    });
    days.forEach((group, day) => {
      const head = document.createElement("div");
      head.className = "hist-day";
      head.innerHTML = `<span>${esc(dayLabel(day))} · ${group.length}</span><button class="add-sub">Save as template</button>`;
      head.querySelector("button").onclick = () => openTemplateEditor(list, { name: "", items: toTemplateItems([...group].reverse()) });
      box.appendChild(head);
      group.forEach((i) => {
        const row = document.createElement("div");
        row.className = "hist-row";
        row.innerHTML = `<div class="tpl-text"><div dir="auto">${esc(i.text)}</div>
          <small>${i.done_by ? "✓ " + esc(i.done_by) : ""}${i.children.length ? ` · ${i.children.length} subtasks` : ""}</small></div>
          <button class="btn-ghost">Put back</button>`;
        row.querySelector("button").onclick = () => {
          api(`/api/items/${i.id}`, { method: "PATCH", body: JSON.stringify({ done: false, by: State.user || "" }) })
            .then(refresh).then(load).then(() => toast("Back on the list")).catch(() => toast("Could not put it back"));
        };
        box.appendChild(row);
      });
    });
    box.scrollTop = scroll;
  }).catch(() => toast("Could not load the history"));
  $("#hist-clear").onclick = () => {
    if (!confirm("Delete the whole history of this list? This cannot be undone.")) return;
    api(`/api/lists/${list.id}/history`, { method: "DELETE" }).then(refresh).then(load).catch(() => toast("Could not delete the history"));
  };
  $("#hist-close").onclick = closeModal;
  load().then(showTopModal);
}
