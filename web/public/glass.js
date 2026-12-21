/**
 * sfgl glass for the bottom bar and the sheet.
 *
 * sfgl refracts a backdrop texture, not live DOM, so the chat behind the
 * glass is repainted into a 2D canvas (bubbles, their text, small system
 * lines and images) and handed to sfgl as an image backdrop. Bubble layout
 * is measured once in content coordinates and cached; scrolling only
 * repaints with a new offset. When the sheet turns opaque, its fill is
 * painted into the backdrop under the sheet, so the glass reads as a solid
 * sheet while keeping its rim.
 *
 * The canvas is repainted inside sfgl's own frame (the backdrop's update()
 * hook, with scrollLinked so a scroll asks for that frame immediately), so
 * the glass and the scrolled page change in the same vsync. Only the band
 * around the bar or sheet is painted, at reduced resolution: the glass
 * blurs it heavily anyway.
 */

import { createGlass, imageBackdrop } from './vendor/sfgl/src/index.js';
import { registerGlass, materials } from './vendor/sfgl/src/ui/index.js';

const SHEET_RGB = [26, 25, 28];

/**
 * The glass factory for the main bar sheet: it bends the conversation behind
 * it. The framework asks for one glass per layer, so this returns a function
 * that builds it (see `createSheet({layerGlass})`).
 * @param {{chat: HTMLElement, thread: HTMLElement}} where
 */
export function chatGlass({ chat, thread }) {
  return (options) => create({ chat, thread, ...options });
}

function create({ host, chat, thread, quality }) {
  const glass = createGlass({ quality: quality || 'auto' });
  const surface = glass.surface({ host, z: 3 });
  const unregister = registerGlass(glass);

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  let revision = 0;
  let scale = 1;
  let cache = null; // { width, placed: [...] } in content coordinates
  let sheet = null; // { left, top, width, height, radius, opaque }
  let dirty = true;
  let painted = { scrollTop: -1, chatTop: NaN, originTop: NaN, width: 0, height: 0 };

  function needsPaint() {
    if (dirty) return true;
    const r = chat.getBoundingClientRect();
    const o = surface.canvas.getBoundingClientRect();
    return chat.scrollTop !== painted.scrollTop || r.top !== painted.chatTop || o.top !== painted.originTop || innerWidth !== painted.width || innerHeight !== painted.height;
  }

  glass.setBackdrop(
    imageBackdrop(canvas, {
      fit: 'stretch',
      key: () => String(revision),
      scrollLinked: true,
      update: () => {
        if (needsPaint()) paint();
      },
    }),
  );

  function invalidateLayout() {
    cache = null;
    schedule();
  }

  /** Marks the backdrop stale; it is repainted in the next glass frame. */
  function schedule() {
    dirty = true;
    glass.requestRender();
  }

  /** Per element: paint items relative to the element's own top-left, reused while its signature and size are unchanged. */
  const elementCache = new WeakMap();
  const range = document.createRange();

  function wordsOf(el, ox, oy) {
    const out = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = node.nodeValue;
      if (!text || !text.trim()) continue;
      const style = getComputedStyle(node.parentElement);
      const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const re = /\S+/g;
      let m;
      while ((m = re.exec(text))) {
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        const rects = range.getClientRects();
        if (!rects.length) continue;
        const r = rects[0];
        out.push({ t: m[0], x: r.left - ox, y: r.top - oy + r.height / 2, font, color: style.color });
      }
    }
    return out;
  }

  function measureElement(el, r) {
    const ox = r.left;
    const oy = r.top;
    const items = [];
    const rel = (rect) => ({ x: rect.left - ox, y: rect.top - oy, w: rect.width, h: rect.height });
    if (el.classList.contains('msg')) {
      const side = el.classList.contains('out') ? 'out' : 'in';
      for (const child of el.children) {
        if (child.classList.contains('bubble') || child.classList.contains('typing')) {
          const style = getComputedStyle(child);
          items.push({
            kind: 'bubble',
            ...rel(child.getBoundingClientRect()),
            color: style.backgroundColor,
            tail: child.classList.contains('tail') ? side : null,
            radius: parseFloat(style.borderTopLeftRadius) || 20,
            blocks: [...child.querySelectorAll('pre')].map((pre) => rel(pre.getBoundingClientRect())),
            words: wordsOf(child, ox, oy),
          });
        } else if (child.classList.contains('media')) {
          for (const img of child.querySelectorAll('img')) items.push({ kind: 'image', img, ...rel(img.getBoundingClientRect()) });
          for (const chip of child.querySelectorAll('.file-chip')) {
            items.push({ kind: 'bubble', ...rel(chip.getBoundingClientRect()), color: getComputedStyle(chip).backgroundColor, radius: 18, blocks: [], words: wordsOf(chip, ox, oy) });
          }
        }
      }
    } else if (el.classList.contains('approval')) {
      items.push({ kind: 'bubble', x: 0, y: 0, w: r.width, h: r.height, color: '#1c1c1e', radius: 20, blocks: [], words: wordsOf(el, ox, oy) });
    } else {
      items.push({ kind: 'text', x: 0, y: 0, w: r.width, h: r.height, words: wordsOf(el, ox, oy) });
    }
    return items;
  }

  /**
   * Whether something in the thread moves without a DOM change the observers
   * see: a bubble's arrival (Web Animations: it rises from the text field, blue
   * fading in) or rows trailing a scroll (springyScroll's translate).
   * Positions and colours measured then are mid-motion; cached, they stayed
   * in the backdrop after the motion ended, so the glass showed blue where
   * there was none and missed the bubble where it really was.
   */
  function moving() {
    if (thread.getAnimations?.({ subtree: true }).some((a) => a.playState === 'running')) return true;
    for (const el of thread.children) if (el.style.translate) return true;
    return false;
  }
  let wasMoving = false;

  /** Positions of every thread element relative to the scroll content; text is measured only when an element changed. */
  function measure(fresh = false) {
    const chatRect = chat.getBoundingClientRect();
    const originTop = chatRect.top - chat.scrollTop;
    const originLeft = chatRect.left;
    const placed = [];
    for (const el of thread.children) {
      const r = el.getBoundingClientRect();
      if (!r.height) continue;
      const key = `${el.dataset.sig || el.textContent.length}|${Math.round(r.width)}x${Math.round(r.height)}`;
      let entry = elementCache.get(el);
      if (fresh && el.getAnimations?.({ subtree: true }).length) {
        // Mid-animation: measured for this frame only, never kept.
        placed.push({ x: r.left - originLeft, y: r.top - originTop, h: r.height, items: measureElement(el, r) });
        continue;
      }
      if (!entry || entry.key !== key) {
        entry = { key, items: measureElement(el, r) };
        elementCache.set(el, entry);
      }
      placed.push({ x: r.left - originLeft, y: r.top - originTop, h: r.height, items: entry.items });
    }
    return { width: chat.clientWidth, placed };
  }

  function bubblePath(c, x, y, w, h, r, tail) {
    r = Math.min(r, h / 2, w / 2);
    c.beginPath();
    c.moveTo(x + r, y);
    c.lineTo(x + w - r, y);
    c.arcTo(x + w, y, x + w, y + r, r);
    c.lineTo(x + w, y + h - r);
    c.arcTo(x + w, y + h, x + w - r, y + h, r);
    c.lineTo(x + r, y + h);
    c.arcTo(x, y + h, x, y + h - r, r);
    c.lineTo(x, y + r);
    c.arcTo(x, y, x + r, y, r);
    c.closePath();
    if (tail) {
      // Filled separately: mirrored tails wind the other way.
      c.fill();
      c.beginPath();
      // The same tail outline as the CSS mask, in a 24×24 box at the bottom corner.
      const s = tail === 'out' ? 1 : -1;
      const ox = tail === 'out' ? x + w - 24 : x + 24;
      const oy = y + h - 16;
      const P = (px, py) => [ox + s * px, oy + py];
      c.moveTo(...P(24, 0));
      c.bezierCurveTo(...P(24, 8), ...P(13.67, 10), ...P(13.67, 16.5));
      c.bezierCurveTo(...P(13.67, 19), ...P(14.7, 21.6), ...P(15.7, 22.7));
      c.quadraticCurveTo(...P(15.4, 23.2), ...P(13.8, 22.4));
      c.bezierCurveTo(...P(11, 20.9), ...P(6.5, 18.2), ...P(3, 16));
      c.lineTo(...P(0, 16));
      c.lineTo(...P(0, 0));
      c.closePath();
    }
  }

  function paint() {
    const W = innerWidth;
    const H = innerHeight;
    // Reduced resolution: the bar and sheet blur what is behind them.
    scale = Math.min(0.75, 1024 / Math.max(W, H, 1));
    const cw = Math.max(1, Math.round(W * scale));
    const ch = Math.max(1, Math.round(H * scale));
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    // While bubbles move, measure every frame; once they stop, once more at rest.
    const now = moving();
    if (now || wasMoving || !cache || cache.width !== chat.clientWidth) cache = measure(now);
    wasMoving = now;
    // Paint in the glass canvas' own coordinates: it is not always at the
    // viewport's top-left (an iOS keyboard pans the visual viewport), and the
    // sheet rect is relative to the stage, which follows the visible area.
    const origin = surface.canvas.getBoundingClientRect();
    const chatRect = chat.getBoundingClientRect();
    const dy = chatRect.top - chat.scrollTop - origin.top;
    const dx = chatRect.left - origin.left;
    const sheetTop = sheet ? sheet.top - origin.top : 0;
    const sheetLeft = sheet ? sheet.left - origin.left : 0;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, cw, ch);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.textBaseline = 'middle';
    // Only content near the glass can show through it (refraction and blur
    // reach a few dozen pixels past the edge).
    const reach = 64;
    const bandTop = sheet ? sheetTop - reach : -40;
    const bandBottom = sheet ? sheetTop + sheet.height + reach : H + 40;
    for (const p of cache.placed) {
      const ox = p.x + dx;
      const oy = p.y + dy;
      if (oy > Math.min(H + 40, bandBottom) || oy + p.h < Math.max(-40, bandTop)) continue;
      for (const it of p.items) {
        const top = oy + it.y;
        if (it.kind === 'bubble') {
          ctx.fillStyle = it.color;
          bubblePath(ctx, ox + it.x, top, it.w, it.h, it.radius, it.tail);
          ctx.fill();
          ctx.fillStyle = 'rgba(0,0,0,0.32)';
          for (const b of it.blocks) {
            bubblePath(ctx, ox + b.x, oy + b.y, b.w, b.h, 12, null);
            ctx.fill();
          }
        } else if (it.kind === 'image' && it.img.complete && it.img.naturalWidth) {
          ctx.save();
          bubblePath(ctx, ox + it.x, top, it.w, it.h, 18, null);
          ctx.clip();
          try {
            ctx.drawImage(it.img, ox + it.x, top, it.w, it.h);
          } catch {
            // undecodable image
          }
          ctx.restore();
        }
        for (const w of it.words || []) {
          const wy = oy + w.y;
          if (wy < bandTop - 20 || wy > bandBottom + 20) continue;
          ctx.font = w.font;
          ctx.fillStyle = w.color;
          ctx.fillText(w.t, ox + w.x, wy);
        }
      }
    }
    if (sheet && sheet.opaque > 0) {
      ctx.fillStyle = `rgba(${SHEET_RGB[0]},${SHEET_RGB[1]},${SHEET_RGB[2]},${sheet.opaque})`;
      const pad = 40;
      bubblePath(ctx, sheetLeft - pad, sheetTop - pad, sheet.width + pad * 2, sheet.height + pad * 2, sheet.radius + pad, null);
      ctx.fill();
    }
    revision++;
    dirty = false;
    painted = { scrollTop: chat.scrollTop, chatTop: chatRect.top, originTop: origin.top, width: W, height: H };
    // Keep frames coming until the motion has ended and been painted at rest.
    if (wasMoving) schedule();
  }

  addEventListener('resize', invalidateLayout);
  new ResizeObserver(invalidateLayout).observe(thread);
  new MutationObserver(invalidateLayout).observe(thread, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'src'] });
  thread.addEventListener('load', invalidateLayout, true);
  if (document.fonts) document.fonts.addEventListener('loadingdone', invalidateLayout);
  schedule();

  let bands = [];
  return {
    glass,
    surface,
    lens: (el, kind = 'control', extra = {}) => surface.lens(el, { ...materials()[kind], ...extra }),
    group: (name, els, kind = 'control', extra = {}) => {
      surface.syncGroup(name, els, { ...materials()[kind], ...extra });
      glass.invalidate(true);
    },
    /** The chrome's bands: the chat is painted around the sheet itself, so these only ask for a repaint. */
    setBands(next) {
      bands = next;
      schedule();
    },
    setBackground() {},
    setEdges() {},
    lensOf: (el) => surface.lenses.find((l) => l.el === el) ?? null,
    track() {
      glass.invalidate(true);
      schedule();
    },
    invalidate: () => glass.invalidate(true),
    /** Tells the backdrop where the sheet is and how opaque it should look. */
    setSheet(next) {
      const was = sheet;
      sheet = next;
      // The painted band follows the sheet; the opaque fill depends on it too.
      if (!was || !next || was.top !== next.top || was.height !== next.height || was.opaque !== next.opaque) schedule();
      else glass.requestRender();
    },
    repaint: invalidateLayout,
    tier: () => glass.tier().name,
    destroy() {
      unregister();
      try {
        glass.destroy();
      } catch {
        // already gone
      }
    },
  };
}
