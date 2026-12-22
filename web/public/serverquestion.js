/**
 * The card for a question an MCP server asks during an agent's call: a form
 * to fill in, or an address to open. The server checks the answer; when it
 * does not fit, the card stays and says why.
 */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** One field: its node, and `value()` (undefined when left empty). */
function field(f) {
  const node = el('fieldset', 'ask-q');
  node.append(el('legend', '', `${f.label}${f.required ? '' : ' (optional)'}`));
  if (f.description) node.append(el('div', 'ask-hint', f.description));
  if (f.type === 'text' || f.type === 'number') {
    const input = el('textarea', 'ask-other');
    input.rows = 1;
    input.value = f.default === undefined ? '' : String(f.default);
    input.setAttribute('aria-label', f.label);
    if (f.type === 'number') input.inputMode = 'decimal';
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight}px`;
    });
    node.append(input);
    return { node, value: () => (input.value.trim() === '' ? undefined : f.type === 'number' ? input.value.trim() : input.value) };
  }
  const many = f.type === 'choices';
  const options = f.type === 'boolean' ? [{ value: true, label: 'Yes' }, { value: false, label: 'No' }] : (f.options ?? []);
  const picked = new Set(f.default === undefined ? [] : [f.default].flat());
  const choices = el('div', 'ask-options');
  const syncs = [];
  for (const o of options) {
    const b = el('button', '', o.label);
    b.type = 'button';
    b.setAttribute('role', many ? 'checkbox' : 'radio');
    const sync = () => b.setAttribute('aria-checked', String(picked.has(o.value)));
    syncs.push(sync);
    sync();
    b.addEventListener('click', () => {
      const had = picked.has(o.value);
      if (!many) picked.clear();
      if (had) picked.delete(o.value);
      else picked.add(o.value);
      for (const s of syncs) s();
    });
    choices.append(b);
  }
  node.append(choices);
  return { node, value: () => (many ? (picked.size ? [...picked] : undefined) : [...picked][0]) };
}

/**
 * @param {{submit: (content: object) => Promise<unknown>, decline: () => void}} actions
 */
export function buildServerQuestion(a, decision, { submit, decline }) {
  const card = el('div', `approval${decision ? ' done' : ''}`);
  card.append(el('h3', '', decision ? `${a.title} — ${decision === 'deny' ? 'not answered' : 'answered'}` : a.title));
  card.append(el('div', 'who', `During a call by ${a.agent}`));
  if (a.detail) card.append(el('p', 'server-question', a.detail));
  if (decision) return card;
  const { url, fields } = a.question;
  if (url) card.append(el('pre', '', url));
  const parts = url ? [] : fields.map((f) => ({ f, ...field(f) }));
  card.append(...parts.map((p) => p.node));
  const problem = el('div', 'ask-hint question-problem');
  problem.setAttribute('role', 'alert');
  problem.hidden = true;
  const actions = el('div', 'actions');
  const no = el('button', '', 'Decline');
  const yes = el('button', 'primary', url ? 'Open' : 'Send');
  no.type = yes.type = 'button';
  no.addEventListener('click', decline);
  yes.addEventListener('click', async () => {
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
    const content = Object.fromEntries(parts.map((p) => [p.f.name, p.value()]).filter(([, v]) => v !== undefined));
    yes.disabled = no.disabled = true;
    problem.hidden = true;
    try {
      await submit(content);
    } catch (error) {
      problem.textContent = error.message;
      problem.hidden = false;
      yes.disabled = no.disabled = false;
    }
  });
  actions.append(no, yes);
  card.append(problem, actions);
  return card;
}
