"use strict";

// Drag to reorder that works the same with a finger and a mouse.
//
// - With a handle, only the handle drags; the rest of the row is free for
//   scrolling and tapping. Without one, the whole row drags.
// - A mouse drags as soon as it moves. A finger has to rest for a moment first:
//   a swipe that happens to start on a handle is a scroll, not a move.
// - While dragging, the list shrinks to one line per row (class "sorting"), so
//   far more of it is in reach, and the grabbed row stays under the finger.
// - Near an edge the list scrolls by itself, faster the closer you get.
//
// Sorter.busy is true from press to drop. The DOM must not be rebuilt then;
// hand the work to Sorter.whenIdle() instead.

const Sorter = {
  busy: false,
  endedAt: -1e9,   // when the last drag was dropped
  waiting: null,
  dragging: false,
  // touchmove listener (not passive) for handles: stops scrolling once lifted
  holdStill: (e) => { if (Sorter.dragging && e.cancelable) e.preventDefault(); },
  whenIdle(fn) { if (this.busy) this.waiting = fn; else fn(); },
  release() {
    this.busy = false;
    const fn = this.waiting;
    this.waiting = null;
    if (fn) fn();
  },
};

// options:
//   rows      selector of a row; every sortable row has data-id
//   handle    selector of the drag handle inside a row; leave out to drag whole rows
//   scope     (row) => key; a row only moves among rows with the same key
//   enabled   (row) => can it be moved right now
//   onDrop    (ids, id, top) => void; ids of the scope in their new order, the
//             moved one, and where on screen it was dropped
function makeSortable(scroller, options) {
  const HOLD = 320, HANDLE_HOLD = 240, EDGE = 70, TOP_SPEED = 1.1;   // ms, ms, px, px per ms
  const scope = options.scope || (() => "");
  const enabled = options.enabled || (() => true);
  let press = null;    // finger is down, not dragging yet
  let drag = null;

  const sortable = (row) => row.dataset.id && enabled(row);

  scroller.addEventListener("pointerdown", (e) => {
    if (press || drag) { if (drag && e.pointerId !== drag.pointer) finish(false); return; }
    if (e.button || !e.isPrimary) return;
    const row = e.target.closest(options.rows);
    if (!row || !scroller.contains(row) || !sortable(row)) return;
    const onHandle = !!(options.handle && e.target.closest(options.handle));
    if (options.handle && !onHandle) return;
    press = { row, onHandle, pointer: e.pointerId, touch: e.pointerType !== "mouse", x: e.clientX, y: e.clientY };
    Sorter.busy = true;
    if (press.touch) press.timer = setTimeout(begin, onHandle ? HANDLE_HOLD : HOLD);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  });

  // Without this the browser would scroll under a lifted row. With handles the
  // listener goes on each handle instead, which keeps normal scrolling fast.
  if (!options.handle) scroller.addEventListener("touchmove", Sorter.holdStill, { passive: false });
  scroller.addEventListener("contextmenu", (e) => { if (drag || (press && press.touch)) e.preventDefault(); });
  // The release after a drag is not a tap.
  scroller.addEventListener("click", (e) => {
    if (performance.now() - Sorter.endedAt < 350) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  function move(e) {
    if (drag) {
      if (e.pointerId === drag.pointer) { drag.y = e.clientY; }
      return;
    }
    if (!press || e.pointerId !== press.pointer) return;
    const far = Math.hypot(e.clientX - press.x, e.clientY - press.y);
    press.lastY = e.clientY;
    if (press.touch) { if (far > 8) dropPress(); }   // moved before the hold was over: a scroll
    else if (far > 4) begin();
  }
  function up(e) {
    if (drag && e.pointerId === drag.pointer) finish(true);
    else if (press && e.pointerId === press.pointer) dropPress();
  }
  function cancel(e) {
    if (drag && e.pointerId === drag.pointer) finish(false);
    else if (press && e.pointerId === press.pointer) dropPress();
  }
  function key(e) { if (e.key === "Escape" && drag) finish(false); }

  function unlisten() {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", key);
  }
  function dropPress() {
    clearTimeout(press.timer);
    press = null;
    unlisten();
    setTimeout(() => { if (!press && !drag) Sorter.release(); }, 60);   // let the click through first
  }

  function begin() {
    const { row, pointer, touch } = press;
    const y = press.lastY || press.y;
    clearTimeout(press.timer);
    press = null;
    Sorter.dragging = true;
    window.addEventListener("keydown", key);
    const group = scope(row);
    const rows = [...scroller.querySelectorAll(options.rows)].filter((r) => sortable(r) && scope(r) === group);
    scroller.classList.add("sorting", "sorting-" + (group || "all"));
    row.classList.add("lifted");
    document.body.classList.add("is-dragging");
    if (touch && navigator.vibrate) navigator.vibrate(12);

    // The rows just got shorter: scroll so the grabbed one is under the finger
    // again, padding the ends when the list cannot scroll that far.
    const h = row.offsetHeight;
    let want = scroller.scrollTop + row.getBoundingClientRect().top - (y - h / 2);
    if (want < 0) { scroller.style.paddingTop = parseFloat(getComputedStyle(scroller).paddingTop) - want + "px"; want = 0; }
    const max = scroller.scrollHeight - scroller.clientHeight;
    if (want > max) scroller.style.paddingBottom = parseFloat(getComputedStyle(scroller).paddingBottom) + want - max + "px";
    scroller.scrollTop = want;

    // Positions in scroll-independent coordinates, measured once.
    const s = scroller.scrollTop;
    const spots = rows.map((r) => { const b = r.getBoundingClientRect(); return { top: b.top + s, h: b.height }; });
    const from = rows.indexOf(row);
    const step = h + (parseFloat(getComputedStyle(row).marginBottom) || 0);
    const box = scroller.getBoundingClientRect();
    drag = { row, rows, spots, from, to: from, h, step, pointer, y, top: box.top, bottom: Math.min(box.bottom, window.innerHeight), t: performance.now() };
    requestAnimationFrame(tick);
  }

  function tick(now) {
    if (!drag || drag.done) return;
    const dt = Math.min(40, now - drag.t);
    drag.t = now;
    const over = drag.y < drag.top + EDGE ? drag.y - (drag.top + EDGE) : drag.y > drag.bottom - EDGE ? drag.y - (drag.bottom - EDGE) : 0;
    if (over) {
      const pull = Math.max(-1, Math.min(1, over / EDGE));
      scroller.scrollTop += Math.sign(pull) * (0.15 + 0.85 * pull * pull) * TOP_SPEED * dt;
    }
    place();
    requestAnimationFrame(tick);
  }

  function place() {
    const { row, rows, spots, from, h, step } = drag;
    const first = spots[0].top, last = spots[spots.length - 1];
    const top = Math.max(first - 8, Math.min(last.top + last.h - h + 8, drag.y - h / 2 + scroller.scrollTop));
    row.style.transform = `translateY(${top - spots[from].top}px)`;
    // A neighbour makes room once the dragged row covers half of it.
    let to = from;
    for (let i = from - 1; i >= 0 && top < spots[i].top + spots[i].h / 2; i--) to = i;
    for (let i = from + 1; i < rows.length && top + h > spots[i].top + spots[i].h / 2; i++) to = i;
    if (to === drag.to) return;
    drag.to = to;
    rows.forEach((r, i) => {
      if (i === from) return;
      const shift = i >= to && i < from ? step : i <= to && i > from ? -step : 0;
      r.style.transform = shift ? `translateY(${shift}px)` : "";
    });
  }

  function finish(commit) {
    const d = drag;
    if (!d || d.done) return;
    d.done = true;
    Sorter.dragging = false;
    unlisten();
    if (commit) place();
    const to = commit ? d.to : d.from;
    const a = d.spots[d.from], b = d.spots[to];
    const end = to > d.from ? b.top + b.h - d.h : b.top;
    d.row.classList.add("settling");
    d.row.style.transform = `translateY(${end - a.top}px)`;
    if (!commit) d.rows.forEach((r) => { if (r !== d.row) r.style.transform = ""; });
    Sorter.endedAt = performance.now();
    setTimeout(() => {
      const top = d.row.getBoundingClientRect().top;
      const ids = d.rows.map((r) => r.dataset.id);
      const id = ids.splice(d.from, 1)[0];
      ids.splice(to, 0, id);
      d.rows.forEach((r) => { r.style.transform = ""; });
      d.row.classList.remove("lifted", "settling");
      scroller.className = scroller.className.replace(/\s*\bsorting\S*/g, "");
      scroller.style.paddingTop = scroller.style.paddingBottom = "";
      document.body.classList.remove("is-dragging");
      drag = null;
      Sorter.release();
      options.onDrop(ids, id, top, to !== d.from);
    }, 140);
  }
}
