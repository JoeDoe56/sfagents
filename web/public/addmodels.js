/**
 * Add Model: pick a provider, then one of its models. The list is searched on
 * the server (q=) and paged as you scroll (cursor=). A provider with no list
 * SF Agents can reach takes a typed model name instead. Tapping a model hands
 * it to onAdd and closes the sheet; a model already listed is greyed out.
 */

import { getJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { createField, createRow, createSection, icon as sfIcon } from './vendor/sfgl/src/ui/index.js';

const PAGE = 50;
const KIND_LABELS = { openrouter: 'OpenRouter', openai: 'ChatGPT', anthropic: 'Claude', custom: 'Custom endpoint' };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const contextText = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k context` : `${n} context`);

let current = null;

/**
 * @param {{providers: {name: string, kind: string}[], has: (provider: string, model: string) => boolean, onAdd: (provider: string, model: string) => void}} o
 */
export function openAddModel(o) {
  if (current) return current;
  let view = null;
  let stopLoading = () => {};
  const ctx = openSheet({
    title: 'Add Model',
    detents: ['large'],
    className: 'st-sheet am-sheet',
    build(v) {
      view = v;
      showProviders();
    },
    onClose: () => {
      stopLoading();
      current = null;
    },
  });
  current = ctx;

  function showProviders() {
    stopLoading();
    stopLoading = () => {};
    view.setTitle('Add Model');
    const rows = o.providers.map((p) => createRow({ title: p.name, subtitle: KIND_LABELS[p.kind] ?? p.kind, accessory: 'chevron', onTap: () => showProvider(p) }));
    view.body.replaceChildren(
      rows.length
        ? createSection({ rows, note: 'Pick a provider, then one of its models.' }).el
        : createSection({ rows: [createRow({ title: 'No providers yet', subtitle: 'Add one in Settings first.', wrap: true, disabled: true })] }).el,
    );
    view.refresh();
  }

  function showProvider(p) {
    stopLoading();
    let seq = 0;
    let next = 0;
    let query = '';
    let busy = false;
    let loaded = [];
    let typed = '';
    let timer = 0;

    const status = el('p', 'sf-section-note');
    const listHost = el('div');
    const manualHost = el('div');
    manualHost.hidden = true;
    const sentinel = el('div');
    const field = createField({
      placeholder: 'Search models',
      look: 'card',
      multiline: false,
      maxRows: 1,
      inputMode: 'search',
      autocapitalize: 'off',
      aria: 'Search models',
      leading: [sfIcon('magnifyingglass', 15)],
      onInput: () => {
        clearTimeout(timer);
        timer = setTimeout(() => restart(field.input.value.trim()), 250);
      },
      onSubmit: () => {
        clearTimeout(timer);
        restart(field.input.value.trim());
      },
    });
    field.input.setAttribute('enterkeyhint', 'search');
    field.input.autocomplete = 'off';
    const back = createSection({ rows: [createRow({ title: 'Providers', icon: 'chevron.left', onTap: () => showProviders() })] }).el;

    // Pages load as the end of the list comes into view.
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) load();
    });
    observer.observe(sentinel);
    stopLoading = () => {
      observer.disconnect();
      clearTimeout(timer);
      seq++;
    };

    view.setTitle(p.name);
    view.body.replaceChildren(back, field.el, status, listHost, manualHost, sentinel);
    load();

    function restart(q) {
      if (q === query) return;
      query = q;
      seq++;
      loaded = [];
      next = 0;
      busy = false;
      listHost.replaceChildren();
      status.textContent = '';
      load();
    }

    async function load() {
      if (busy || next === null || manualHost.hidden === false) return;
      busy = true;
      const mine = seq;
      status.textContent = loaded.length ? '' : 'Loading…';
      let page;
      try {
        page = await getJson('/api/models', { provider: p.name, q: query, cursor: next, limit: PAGE });
      } catch (failure) {
        if (mine !== seq) return;
        busy = false;
        status.textContent = failure.message;
        return;
      }
      if (mine !== seq) return;
      busy = false;
      if (page.manual) {
        showManual(page.error);
        return;
      }
      loaded = loaded.concat(page.models);
      next = page.next;
      renderList();
      status.textContent = page.error ?? (loaded.length ? '' : query ? 'No models match.' : 'This provider lists no models.');
      // Still at the end of the sheet after a short page: fetch the next one.
      if (next !== null && sentinel.getBoundingClientRect().top < window.innerHeight + 200) load();
    }

    function renderList() {
      const rows = loaded.map((m) => {
        const has = o.has(p.name, m.id);
        const sub = [m.name && m.name !== m.id ? m.name : '', m.contextLength ? contextText(m.contextLength) : '', has ? 'Already added' : ''].filter(Boolean).join(' · ');
        return createRow({ title: m.id, wrap: true, subtitle: sub || undefined, disabled: has, onTap: has ? undefined : () => add(p.name, m.id) });
      });
      listHost.replaceChildren(...(rows.length ? [createSection({ rows }).el] : []), typedSection('Or type a model id.'));
      view.refresh();
    }

    /** A typed model id, for a provider whose list is shown or missing. */
    function typedSection(note) {
      return createSection({
        rows: [
          createRow({ title: 'Model', wrap: true, input: { value: '', placeholder: 'model id', autocomplete: 'off', onInput: (v) => (typed = v) } }),
          createRow({ title: 'Add Model', icon: 'plus.circle.fill', tintTitle: true, onTap: () => add(p.name, typed.trim()) }),
        ],
        note,
      }).el;
    }

    function showManual(error) {
      field.el.hidden = true;
      listHost.replaceChildren();
      status.textContent = error ?? '';
      manualHost.replaceChildren(typedSection(`${p.name} has no model list SF Agents can reach, so type the model’s name.`));
      manualHost.hidden = false;
      view.refresh();
    }

    function add(provider, model) {
      if (!model) return;
      if (o.has(provider, model)) {
        status.textContent = `${model} is already listed.`;
        return;
      }
      o.onAdd(provider, model);
      view.close();
    }
  }
}
