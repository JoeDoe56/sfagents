/**
 * Settings → MCP Servers: the servers of mcp.json with their state, and the
 * sheets that add, test, edit and remove one. A value marked secret is sent
 * apart from the definition and kept in the system keyring; mcp.json only
 * names it.
 */

import { getJson, postJson } from './api.js';
import { openSheet } from './modalsheet.js';
import { showMenu } from './menu.js';
import { confirmDialog, showError, toast } from './dialogs.js';
import { createRow, createSection } from './vendor/sfgl/src/ui/index.js';

const TINT = '#30b0c7';
const TRANSPORT = { stdio: 'Command', http: 'HTTP' };
const STATE = { connected: 'Running', connecting: 'Starting', error: 'Failed', closed: 'Stopped', not_connected: 'Stopped' };
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/;
const TEST_HINT = 'Starts the server and lists its tools.';
const inKeyring = (value) => value.includes('${keyring:');

function section(title, rows, note) {
  return createSection({ title: title ?? undefined, rows, note: note || undefined }).el;
}

function field(title, value, onInput, { placeholder = '', type = 'text', inputMode, subtitle } = {}) {
  return createRow({ title, subtitle, wrap: true, input: { value, type, placeholder, inputMode, autocomplete: type === 'password' ? 'new-password' : 'off', onInput } });
}

/** Fills `box` with the servers; call it again to refresh. */
export async function renderMcpServers(box, refresh) {
  const turn = (box.mcpTurn = (box.mcpTurn ?? 0) + 1);
  const reload = () => renderMcpServers(box, refresh);
  let data;
  try {
    if (!box.childElementCount) box.replaceChildren(section('MCP Servers', [createRow({ title: 'Connecting…' })]));
    data = await getJson('/api/mcp');
  } catch (error) {
    if (turn === box.mcpTurn) box.replaceChildren(section('MCP Servers', [createRow({ title: error.message, wrap: true })]));
    return;
  }
  if (turn !== box.mcpTurn) return; // a later refresh is on its way
  const rows = data.servers.map((s) => {
    const tools = `${s.tools.length} ${s.tools.length === 1 ? 'tool' : 'tools'}`;
    const row = createRow({
      icon: 'wrench.fill',
      iconTint: TINT,
      title: s.name,
      subtitle: (s.signIn === 'needed' ? ['Sign-in needed', TRANSPORT[s.transport]] : [STATE[s.status] ?? s.status, TRANSPORT[s.transport], s.error ?? tools, s.signIn === 'done' ? 'Signed in' : null]).filter(Boolean).join(' · '),
      wrap: true,
      accessory: 'ellipsis',
      onTap: () =>
        showMenu({
          anchor: row.el,
          align: 'end',
          groups: [
            [
              ...(s.signIn ? [{ label: s.signIn === 'done' ? 'Sign In Again' : 'Sign In', symbol: 'lock', action: () => signIn(s.name) }] : []),
              ...(s.signIn === 'done' ? [{ label: 'Sign Out', action: () => signOut(s.name, reload) }] : []),
            ],
            s.definition ? [{ label: 'Edit', symbol: 'pencil', action: () => openServer({ name: s.name, definition: s.definition, onSaved: reload }) }] : [],
            [{ label: 'Remove', symbol: 'trash', role: 'destructive', action: () => removeServer(s.name, s.agents, reload) }],
          ],
        }),
    });
    return row;
  });
  for (const s of data.skipped) {
    rows.push(createRow({ icon: 'wrench.fill', iconTint: '#8e8e93', title: s.server, subtitle: `Not usable: ${s.error}`, wrap: true }));
  }
  if (data.error) rows.push(createRow({ title: 'mcp.json has a problem', subtitle: data.error, wrap: true, destructive: true }));
  rows.push(createRow({ icon: 'plus.circle.fill', title: 'Add Server', tintTitle: true, onTap: () => openAddServer(data, reload) }));
  box.replaceChildren(section('MCP Servers', rows, 'Tools and data from other services. Attach a server to an agent in the agent sheet. Kept in mcp.json, which can also be edited by hand.'));
  refresh();
}

/** Opens a server's sign-in page; the list refreshes by itself when it is done. */
async function signIn(name) {
  let url;
  try {
    ({ url } = await postJson('/api/mcp', { action: 'signin', name }));
  } catch (error) {
    showError(error.message, "Couldn't start the sign-in");
    return;
  }
  // Asked with the address known: browsers only open a page right after a tap, and the person sees where it goes.
  if (await confirmDialog(`Sign in to “${name}”?`, `This opens ${new URL(url).host}. Come back here when you are done.`, 'Continue')) window.open(url, '_blank', 'noopener');
}

async function signOut(name, reload) {
  if (!(await confirmDialog(`Sign out of “${name}”?`, 'Agents can’t use it until you sign in again.', 'Sign Out', true))) return;
  try {
    await postJson('/api/mcp', { action: 'signout', name });
  } catch (error) {
    showError(error.message, "Couldn't sign out");
  }
  reload();
}

async function removeServer(name, agents, reload) {
  const message = agents.length
    ? `Used by ${agents.join(', ')}. It will be removed from ${agents.length === 1 ? 'that agent' : 'those agents'} too, and the keys saved for it are deleted.`
    : 'No agent uses it. The keys saved for it are deleted too.';
  if (!(await confirmDialog(`Remove “${name}”?`, message, 'Remove', true))) return;
  try {
    await postJson('/api/mcp', { action: 'remove', name, agents });
  } catch (error) {
    showError(error.message, "Couldn't remove the server");
  }
  reload();
}

function openAddServer(data, onSaved) {
  const have = new Set(data.servers.map((s) => s.name));
  let ctx = null;
  const pick = (options) => {
    ctx.close();
    openServer({ ...options, isNew: true, onSaved });
  };
  ctx = openSheet({
    title: 'Add Server',
    detents: ['medium', 'large'],
    className: 'st-sheet',
    z: 1200,
    build(sheet) {
      const presets = data.presets.map((p) =>
        createRow({
          icon: 'globe',
          iconTint: '#0a84ff',
          title: p.label,
          subtitle: have.has(p.id) ? 'Already added' : p.server.description,
          wrap: true,
          accessory: 'chevron',
          disabled: have.has(p.id),
          onTap: () => !have.has(p.id) && pick({ name: p.id, definition: { ...p.server, network: p.network } }),
        }),
      );
      const custom = createRow({ icon: 'wrench.fill', iconTint: TINT, title: 'Custom', subtitle: 'A command on this computer, or an HTTP address.', wrap: true, accessory: 'chevron', onTap: () => pick({ name: '', definition: null }) });
      sheet.body.append(section(null, [...presets, custom], 'Bright Data uses the key under Web Access: add that first.'));
    },
  });
}

/** The form for one server. Fields it does not show (trust, tool filters) are kept as they are. */
function openServer({ name, definition, isNew = false, onSaved }) {
  const d = definition ?? {};
  const pairs = (record) => Object.entries(record ?? {}).map(([key, value]) => ({ key, value, secret: inKeyring(value) }));
  const form = {
    name,
    transport: d.command !== undefined ? 'stdio' : 'http',
    command: d.command ?? '',
    args: (d.args ?? []).join('\n'),
    cwd: d.cwd ?? '',
    env: pairs(d.env),
    url: d.httpUrl ?? '',
    headers: pairs(d.headers),
    clientId: d.oauth?.clientId ?? '',
    clientSecret: '', // typed now; a stored one is never shown again
    timeout: d.timeout ? String(d.timeout / 1000) : '',
    callLimit: d.callLimit ? String(d.callLimit) : '',
    network: d.network ?? '',
  };
  const originalArgs = form.args;

  /** What the server is sent: the definition, and typed secrets by name. */
  function request() {
    const server = { ...d };
    for (const k of ['command', 'args', 'cwd', 'env', 'httpUrl', 'headers', 'oauth', 'timeout', 'callLimit', 'network']) delete server[k];
    const secrets = {};
    const record = (list) =>
      Object.fromEntries(
        list.map((p) => {
          if (p.typed === undefined) return [p.key, p.value];
          secrets[p.key] = p.typed;
          return [p.key, `\${secret:${p.key}}`];
        }),
      );
    if (form.transport === 'stdio') {
      server.command = form.command.trim();
      // Untouched arguments stay exactly as they were, even with a line break in one.
      const args = form.args === originalArgs ? (d.args ?? []) : form.args.split('\n').filter((a) => a.trim());
      if (args.length) server.args = args;
      if (form.cwd.trim()) server.cwd = form.cwd.trim();
      if (form.env.length) server.env = record(form.env);
    } else {
      server.httpUrl = form.url.trim();
      if (form.headers.length) server.headers = record(form.headers);
      if (form.clientId.trim()) {
        server.oauth = { clientId: form.clientId.trim() };
        if (form.clientSecret) {
          // With spaces, so no header can have the same name.
          secrets['oauth client secret'] = form.clientSecret;
          server.oauth.clientSecret = '${secret:oauth client secret}';
        } else if (d.oauth?.clientSecret) server.oauth.clientSecret = d.oauth.clientSecret;
      }
    }
    if (form.timeout.trim()) server.timeout = Math.round(Number(form.timeout) * 1000);
    if (form.callLimit.trim()) server.callLimit = Number(form.callLimit);
    if (form.network) server.network = form.network;
    return { name: form.name.trim(), server, secrets };
  }

  const initial = JSON.stringify(request());
  let tested = null; // the request that last connected
  let testing = null; // the test in progress
  let testRow = null;

  const problem = () => {
    if (!NAME.test(form.name.trim()) || form.name.includes('__')) return 'Give the server a name: up to 24 letters, digits, “-” or “_”, without “__”.';
    if (!(form.transport === 'stdio' ? form.command : form.url).trim()) return form.transport === 'stdio' ? 'Enter the command.' : 'Enter the address.';
    for (const [label, value] of [['timeout', form.timeout], ['call limit', form.callLimit]]) {
      if (value.trim() && !(Number(value) > 0)) return `The ${label} must be a number above 0, or empty.`;
    }
    return null;
  };

  const ctx = openSheet({
    title: isNew ? 'Add Server' : name,
    detents: ['large'],
    className: 'st-sheet',
    z: 1200,
    build() {},
    onConfirm: async () => {
      const wrong = problem();
      if (wrong) {
        showError(wrong, 'Not finished yet');
        return false;
      }
      const wanted = request();
      if (tested !== JSON.stringify(wanted)) {
        const result = await test();
        if (JSON.stringify(request()) !== JSON.stringify(wanted)) return false; // edited meanwhile
        const [title, text, label] = result.signIn === 'needed' ? ['This server needs a sign-in', 'Save it, then tap it in the list and choose Sign In.', 'Save'] : ["The server didn't connect", `${result.error ?? 'No reason was given.'}\n\nYou can save it and fix it later.`, 'Save Anyway'];
        if (!result.ok && !(await confirmDialog(title, text, label))) return false;
      }
      try {
        await postJson('/api/mcp', { action: 'save', isNew, ...wanted });
      } catch (error) {
        showError(error.message, "Couldn't save the server");
        return false;
      }
      toast(isNew ? `Added “${wanted.name}”` : `Saved “${wanted.name}”`, { symbol: 'checkmark', timeout: 2200 });
      onSaved();
      return true;
    },
  });

  function changed() {
    const now = JSON.stringify(request());
    ctx.setDirty(isNew ? !problem() : now !== initial);
    if (!testing && now !== tested) testRow?.update({ subtitle: TEST_HINT });
  }

  function test() {
    // A second tap, or saving during a test, waits for the one that runs if it is for the same values.
    const wanted = JSON.stringify(request());
    if (testing?.wanted === wanted) return testing.result;
    const run = { wanted };
    testing = run;
    testRow.update({ subtitle: 'Connecting…' });
    run.result = postJson('/api/mcp', { action: 'test', ...JSON.parse(wanted) })
      .catch((error) => ({ ok: false, error: error.message }))
      .then((result) => {
        if (testing !== run) return result;
        testing = null;
        if (JSON.stringify(request()) !== wanted) {
          testRow.update({ subtitle: 'Changed since the test. Test again.' });
          return result;
        }
        tested = result.ok ? wanted : null;
        const found = result.tools?.length ? `Tools: ${result.tools.map((t) => t.name).join(', ')}` : 'It has no tools.';
        testRow.update({ subtitle: result.ok ? `Connected. ${found}` : `Failed: ${result.error ?? 'no reason given'}` });
        ctx.refresh();
        return result;
      });
    return run.result;
  }

  const set = (key) => (value) => {
    form[key] = value;
    changed();
  };

  function pairRows(list, what) {
    const rows = list.map((p) =>
      createRow({ title: p.key, subtitle: p.secret ? (p.typed === undefined ? 'Secret, in the keyring' : 'Secret, saved with the server') : p.value, wrap: true, accessory: 'chevron', onTap: () => openPair(list, p, what, render) }),
    );
    rows.push(createRow({ icon: 'plus.circle.fill', title: `Add ${what}`, tintTitle: true, onTap: () => openPair(list, null, what, render) }));
    return rows;
  }

  function render() {
    const nodes = [];
    const first = [];
    if (isNew) first.push(field('Name', form.name, set('name'), { placeholder: 'my-server' }));
    first.push(
      createRow({
        title: 'Connection',
        choices: [{ value: 'http', label: 'HTTP' }, { value: 'stdio', label: 'Command' }],
        selected: form.transport,
        onChange: (v) => {
          form.transport = v;
          render();
        },
      }),
    );
    if (form.transport === 'stdio') {
      first.push(field('Command', form.command, set('command'), { placeholder: 'npx' }));
      first.push(field('Working Folder', form.cwd, set('cwd'), { placeholder: 'Optional' }));
      nodes.push(section(null, first, 'The command runs on this computer, outside the agents’ containers. Only add servers you trust.'));
      const area = document.createElement('textarea');
      area.className = 'ae-instructions';
      area.rows = 4;
      area.spellcheck = false;
      area.value = form.args;
      area.setAttribute('aria-label', 'Arguments');
      area.addEventListener('input', () => set('args')(area.value));
      const holder = document.createElement('div');
      holder.className = 'sf-row ae-area';
      holder.append(area);
      nodes.push(section('Arguments', [holder], 'One on each line, without quotes.'));
      nodes.push(section('Environment Variables', pairRows(form.env, 'Variable')));
    } else {
      first.push(field('Address', form.url, set('url'), { placeholder: 'https://example.com/mcp', inputMode: 'url' }));
      nodes.push(section(null, first, 'The address is saved in mcp.json as typed, so put a key in a secret header instead.'));
      nodes.push(section('Headers', pairRows(form.headers, 'Header')));
      nodes.push(
        section(
          'Sign-In App',
          [
            field('Client ID', form.clientId, set('clientId'), { placeholder: 'Optional' }),
            field('Client Secret', form.clientSecret, set('clientSecret'), { type: 'password', placeholder: d.oauth?.clientSecret ? 'Unchanged' : 'Optional' }),
          ],
          `Only for services where you register an app yourself first. Give them this return address: ${location.origin}/mcp/callback`,
        ),
      );
    }
    testRow = createRow({
      title: 'Test Connection',
      subtitle: TEST_HINT,
      tintTitle: true,
      wrap: true,
      onTap: () => {
        const wrong = problem();
        if (wrong) showError(wrong, 'Not finished yet');
        else test();
      },
    });
    nodes.push(section(null, [testRow]));
    nodes.push(
      section(
        'Limits',
        [
          field('Timeout', form.timeout, set('timeout'), { placeholder: 'Default', inputMode: 'decimal', subtitle: 'Seconds' }),
          field('Calls per Run', form.callLimit, set('callLimit'), { placeholder: 'No limit', inputMode: 'numeric' }),
          createRow({
            title: 'Network Level Needed',
            choices: [{ value: '', label: 'Any' }, { value: 'pkg', label: 'pkg' }, { value: 'on', label: 'on' }, ...(form.network === 'off' ? [{ value: 'off', label: 'off' }] : [])],
            selected: form.network,
            onChange: set('network'),
          }),
        ],
        'An agent below the network level can’t use the server.',
      ),
    );
    ctx.body.replaceChildren(...nodes);
    changed();
    ctx.refresh();
  }
  render();
}

/** One header or environment variable. */
function openPair(list, pair, what, done) {
  let key = pair?.key ?? '';
  let value = pair && !pair.secret ? pair.value : '';
  let secret = pair ? pair.secret : true;
  const stored = !!pair?.secret; // a secret is never shown again: empty keeps it
  let ctx = null;
  const ready = () => ctx?.setDirty(!!key.trim() && (!!value || (stored && secret)));
  const valueRow = field('Value', value, (v) => ((value = v), ready()), { type: secret ? 'password' : 'text', placeholder: stored ? 'Unchanged' : '' });
  const keyRow = field('Name', key, (v) => ((key = v), ready()), { placeholder: what === 'Header' ? 'Authorization' : 'API_KEY' });
  const secretRow = createRow({
    title: 'Secret',
    subtitle: 'Kept in the system keyring, not in mcp.json.',
    wrap: true,
    toggle: {
      checked: secret,
      onChange: (on) => {
        secret = on;
        valueRow.input.type = on ? 'password' : 'text';
        ready();
      },
    },
  });
  ctx = openSheet({
    title: pair ? pair.key : `Add ${what}`,
    detents: ['medium'],
    className: 'st-sheet',
    z: 1300,
    build(sheet) {
      sheet.body.append(section(null, [keyRow, valueRow, secretRow], what === 'Header' ? 'For a token, the value is usually “Bearer ” and then the token.' : ''));
      if (!pair) return;
      const remove = createRow({
        title: 'Remove',
        destructive: true,
        center: true,
        onTap: () => {
          list.splice(list.indexOf(pair), 1);
          done();
          ctx.setDirty(false); // nothing left to discard
          ctx.close();
        },
      });
      sheet.body.append(section(null, [remove]));
    },
    onConfirm: () => {
      const name = key.trim();
      if (!name || (!value && !(stored && secret))) {
        showError('Enter a name and a value.', 'Not finished yet');
        return false;
      }
      if (list.some((p) => p !== pair && p.key.toLowerCase() === name.toLowerCase())) {
        showError(`There is already a value named “${name}”.`, 'Name in use');
        return false;
      }
      const next = !secret ? { key: name, value, secret } : value ? { key: name, value: '', typed: value, secret } : { ...pair, key: name };
      if (pair) list.splice(list.indexOf(pair), 1, next);
      else list.push(next);
      done();
      return true;
    },
  });
}
