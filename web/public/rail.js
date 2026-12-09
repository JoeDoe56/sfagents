/**
 * Semantic scroll rail: one small dot per conversation section along the
 * right edge, oldest at the top and the newest at the bottom.
 *
 * Mouse hover expands the titles and highlights the title under the pointer;
 * clicking jumps, and the wheel scrolls the title list. Touch/pen retain
 * press-drag-release navigation, with edge scrolling for long histories.
 * Keyboard: focus the rail, Enter or an arrow key
 * opens it, arrows move, Enter jumps, Escape closes.
 */

const ROW_HEIGHT = 34;
const DOT_SLOT = 12;
const EDGE = 56;
const MAX_SPEED = 16; // px per frame at the very edge
const LIST_PAD = 0; // the list has no vertical padding: a sliver of the next pill would show in it

/**
 * Also used, mirrored (`.rail.left`), for the repositories on the left edge.
 * An entry may carry `detail` (dimmer text after the title, in the same pill)
 * and `tone` (a class on its dot: busy, conflict, off). `idPrefix` keeps the
 * row ids of two rails apart. `onJump` gets the entry and its row.
 */
export function createRail({ root, dots, list, onJump, onOpenChange, idPrefix = 'rail' }) {
  let sections = [];
  let open = false;
  let pointer = null; // { id, y }
  let hovering = false;
  let mouseY = null;
  let mouseX = null;
  let carry = 0; // edge-scroll distance not yet turned into a row step
  let wheelCarry = 0;
  let snapTop = 0; // where the list rests: always a whole number of rows
  let viaKeys = false; // the highlight came from the keyboard: scrolling must not move it
  let mousePressed = false;
  let highlight = -1;
  let active = null; // section id currently in view
  let raf = 0;
  const vibrate = (ms) => {
    try {
      navigator.vibrate?.(ms);
    } catch {
      // not supported
    }
  };

  // ------------------------------------------------------------ rendering

  function renderDots() {
    dots.replaceChildren();
    const height = root.clientHeight || 0;
    const fit = Math.max(1, Math.floor(height / DOT_SLOT));
    const shown = sections.length > fit ? sections.slice(sections.length - fit) : sections;
    root.classList.toggle('overflowing', sections.length > fit);
    for (const s of shown) {
      const d = document.createElement('span');
      d.className = `rail-dot${s.depth > 0 ? ' sub' : ''}${s.id === active ? ' active' : ''}${s.tone ? ` ${s.tone}` : ''}`;
      d.dataset.id = s.id;
      dots.append(d);
    }
  }

  function renderList() {
    const inner = document.createElement('div');
    inner.className = 'rail-inner';
    sections.forEach((s, i) => {
      const row = document.createElement('div');
      row.className = `rail-row depth-${Math.min(s.depth ?? 0, 3)}${i === highlight ? ' highlighted' : ''}${s.id === active ? ' active' : ''}`;
      row.id = `${idPrefix}-${s.id}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(i === highlight));
      row.dataset.index = String(i);
      const label = document.createElement('span');
      label.textContent = s.title;
      if (s.detail) {
        const detail = document.createElement('small');
        detail.className = 'rail-detail';
        detail.textContent = s.detail;
        label.append(detail);
      }
      row.append(label);
      inner.append(row);
    });
    list.replaceChildren(inner);
  }

  /** Highlights a row; -1 clears it (the finger is not over a pill). */
  function setHighlight(i) {
    if (i === highlight || i < -1 || i >= sections.length) return;
    const rows = list.querySelectorAll('.rail-row');
    rows[highlight]?.classList.remove('highlighted');
    rows[highlight]?.setAttribute('aria-selected', 'false');
    highlight = i;
    if (i < 0) {
      root.removeAttribute('aria-activedescendant');
      return;
    }
    rows[i]?.classList.add('highlighted');
    rows[i]?.setAttribute('aria-selected', 'true');
    root.setAttribute('aria-activedescendant', `${idPrefix}-${sections[i].id}`);
    vibrate(4);
  }

  /** The row whose pill is under (x, y), or -1 when the point is not over a pill. */
  function rowAt(x, y) {
    if (x === null || x === undefined || y === null || y === undefined) return -1;
    const rows = list.querySelectorAll('.rail-row');
    for (let i = 0; i < rows.length; i++) {
      const pill = rows[i].firstElementChild;
      if (!pill) continue;
      const r = pill.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return i;
    }
    return -1;
  }

  // The list rests only on whole rows, so no pill is ever cut off.
  const reduced = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const maxTop = () => Math.max(0, list.scrollHeight - list.clientHeight);
  function snapped(top) {
    const max = maxTop();
    return Math.min(max, Math.max(0, max - Math.round((max - top) / ROW_HEIGHT) * ROW_HEIGHT));
  }
  /** Makes the list exactly as tall as a whole number of rows (plus its padding). */
  function fit() {
    const room = root.clientHeight - 2 * LIST_PAD;
    list.style.height = room < ROW_HEIGHT ? '' : `${Math.floor(room / ROW_HEIGHT) * ROW_HEIGHT + 2 * LIST_PAD}px`;
  }
  function scrollRail(top, smooth) {
    snapTop = snapped(top);
    list.scrollTo({ top: snapTop, behavior: smooth && !reduced() ? 'smooth' : 'auto' });
  }
  function stepRows(n) {
    // Instant: a smooth scroll would show pills cut in half on the way.
    scrollRail(snapTop + n * ROW_HEIGHT, false);
  }
  /** Scrolls just far enough, by whole rows, to show row i. */
  function reveal(i, smooth) {
    const row = list.querySelectorAll('.rail-row')[i];
    if (!row) return;
    const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
    if (top - LIST_PAD < snapTop) scrollRail(top - LIST_PAD, smooth);
    else if (top + ROW_HEIGHT + LIST_PAD > snapTop + list.clientHeight) scrollRail(top + ROW_HEIGHT + LIST_PAD - list.clientHeight, smooth);
  }

  function expand(initial) {
    if (open || sections.length === 0) return;
    open = true;
    root.classList.add('open');
    fit();
    renderList();
    // Newest section at the bottom: start scrolled to the end.
    list.scrollTop = list.scrollHeight;
    snapTop = snapped(list.scrollTop);
    carry = 0;
    wheelCarry = 0;
    highlight = -1;
    if (initial !== undefined) {
      setHighlight(initial);
      reveal(initial, false);
    }
    onOpenChange?.(true);
  }

  function collapse(jump) {
    if (!open) return;
    open = false;
    mousePressed = false;
    carry = 0;
    wheelCarry = 0;
    cancelAnimationFrame(raf);
    raf = 0;
    root.classList.remove('open');
    root.removeAttribute('aria-activedescendant');
    const target = jump && highlight >= 0 ? sections[highlight] : null;
    const targetRow = target ? list.querySelectorAll('.rail-row')[highlight] : null;
    highlight = -1;
    onOpenChange?.(false);
    if (target) onJump(target, targetRow);
  }

  // Edge auto-scroll while the pointer is held near the top or bottom.
  function tick() {
    raf = 0;
    if (!open || !pointer) return;
    const r = list.getBoundingClientRect();
    let speed = 0;
    if (pointer.y < r.top + EDGE) speed = -MAX_SPEED * Math.min(1, (r.top + EDGE - pointer.y) / EDGE);
    else if (pointer.y > r.bottom - EDGE) speed = MAX_SPEED * Math.min(1, (pointer.y - (r.bottom - EDGE)) / EDGE);
    if (speed) {
      // Held near an edge the list steps one whole row at a time, faster nearer the edge.
      carry += speed;
      const steps = Math.trunc(carry / ROW_HEIGHT);
      if (steps) {
        carry -= steps * ROW_HEIGHT;
        stepRows(steps);
      }
    } else carry = 0;
    raf = requestAnimationFrame(tick);
  }

  // ------------------------------------------------------------ pointer

  root.addEventListener('pointerenter', (e) => {
    if (e.pointerType !== 'mouse') return;
    hovering = true;
    mouseX = e.clientX;
    mouseY = e.clientY;
    viaKeys = false;
    expand();
    if (open) setHighlight(rowAt(mouseX, mouseY));
  });
  root.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return;
    hovering = false;
    mouseX = null;
    mouseY = null;
    mousePressed = false;
    if (!pointer) collapse(false);
  });
  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || sections.length === 0) return;
    e.preventDefault();
    viaKeys = false;
    if (e.pointerType === 'mouse') {
      mousePressed = true;
      mouseX = e.clientX;
      mouseY = e.clientY;
      expand();
      setHighlight(rowAt(mouseX, mouseY));
      return;
    }
    pointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
    try {
      root.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    expand();
    setHighlight(rowAt(e.clientX, e.clientY));
    if (!raf) raf = requestAnimationFrame(tick);
  });
  root.addEventListener('pointermove', (e) => {
    if (!pointer && e.pointerType === 'mouse' && open) {
      viaKeys = false;
      mouseX = e.clientX;
      mouseY = e.clientY;
      setHighlight(rowAt(mouseX, mouseY));
      return;
    }
    if (!pointer || e.pointerId !== pointer.id) return;
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    setHighlight(rowAt(e.clientX, e.clientY));
    e.preventDefault();
  });
  const release = (e) => {
    if (!pointer || e.pointerId !== pointer.id) return;
    pointer = null;
    collapse(e.type === 'pointerup');
  };
  root.addEventListener('pointerup', release);
  root.addEventListener('pointercancel', release);
  root.addEventListener('click', (e) => {
    if (!mousePressed || !open) return;
    mousePressed = false;
    setHighlight(rowAt(e.clientX, e.clientY));
    collapse(true);
  });
  root.addEventListener('lostpointercapture', (e) => {
    if (pointer && e.pointerId === pointer.id) {
      pointer = null;
      collapse(false);
    }
  });
  // While open with a mouse, the wheel scrolls the titles.
  root.addEventListener(
    'wheel',
    (e) => {
      if (!open) return;
      e.preventDefault();
      e.stopPropagation();
      wheelCarry += e.deltaY * (e.deltaMode === 1 ? ROW_HEIGHT : e.deltaMode === 2 ? list.clientHeight : 1);
      const steps = Math.trunc(wheelCarry / ROW_HEIGHT);
      if (steps) {
        wheelCarry -= steps * ROW_HEIGHT;
        stepRows(steps);
      }
    },
    { passive: false },
  );
  // Rows move under a held finger or pointer as the list scrolls: the highlight follows what is under it now.
  list.addEventListener(
    'scroll',
    () => {
      if (!open || viaKeys) return;
      setHighlight(pointer ? rowAt(pointer.x, pointer.y) : rowAt(mouseX, mouseY));
    },
    { passive: true },
  );

  // ------------------------------------------------------------ keyboard

  root.addEventListener('keydown', (e) => {
    if (!sections.length) return;
    viaKeys = true;
    const current = Math.max(0, sections.findIndex((s) => s.id === active));
    if (!open && ['Enter', ' ', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      expand(active ? current : sections.length - 1);
      return;
    }
    if (!open) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlight(Math.max(0, Math.min(sections.length - 1, highlight + (e.key === 'ArrowUp' ? -1 : 1))));
      reveal(highlight, true);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      setHighlight(e.key === 'Home' ? 0 : sections.length - 1);
      reveal(highlight, true);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      collapse(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      collapse(false);
    }
  });
  root.addEventListener('blur', () => {
    if (!pointer && !hovering) collapse(false);
  });

  new ResizeObserver(() => {
    if (!open) renderDots();
    else {
      fit();
      snapTop = snapped(list.scrollTop);
    }
  }).observe(root);

  return {
    /** Replaces the section index (oldest first). */
    setSections(next) {
      sections = next || [];
      root.hidden = sections.length === 0;
      if (!sections.length) collapse(false);
      if (!open) renderDots();
      else {
        const top = list.scrollTop;
        highlight = Math.min(highlight, sections.length - 1);
        fit();
        renderList();
        list.scrollTop = top;
        snapTop = snapped(top);
        if (highlight >= 0) root.setAttribute('aria-activedescendant', `${idPrefix}-${sections[highlight].id}`);
      }
    },
    /** Marks the section currently in view. */
    setActive(id) {
      if (id === active) return;
      active = id;
      for (const d of dots.children) d.classList.toggle('active', d.dataset.id === id);
    },
    get open() {
      return open;
    },
    get sections() {
      return sections;
    },
  };
}
