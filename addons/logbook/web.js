const connected = context => context.hostExtensions?.includes('mcp.logbook') ?? false;
const open = path => context => { window.open(context.address(path), '_blank', 'noreferrer'); };

function create(tag, properties, ...children) {
  const element = Object.assign(document.createElement(tag), properties);
  element.append(...children);
  return element;
}

async function ask(context, path, options) {
  const response = await context.request(path, options), data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

/** Pilot talks to /mcp at the address where the user opens Logbook, also if they paste the address of a note. */
function logbookAddress(input) {
  const text = input.trim(), url = URL.parse(/^https?:\/\//i.test(text) ? text : 'https://' + text);
  if (url && !url.username && !url.password && (url.hostname.includes('.') || url.hostname === 'localhost')) return url.origin + '/mcp';
}

function settings(element, context) {
  let timer;

  function form() {
    const address = create('input', { required: true, inputMode: 'url', placeholder: 'https://notes.example.com', autocomplete: 'off', autocapitalize: 'off', spellcheck: false });
    // Browsers ignore "off" for passwords and could fill in Pilot's own access token.
    const key = create('input', { type: 'password', required: true, autocomplete: 'new-password' });
    const hint = create('p', { id: 'logbook-address' }), problem = create('p', { className: 'error', role: 'alert' });
    const button = create('button', { className: 'primary' }, 'Connect');
    address.setAttribute('aria-describedby', hint.id);
    (address.oninput = () => {
      const url = logbookAddress(address.value);
      hint.replaceChildren(...url ? ['Pilot connects to ', create('strong', {}, url)] : ['Use the address where you open Logbook.']);
    })();
    return create('form', {
      async onsubmit(event) {
        event.preventDefault();
        const url = logbookAddress(address.value);
        if (!url) { problem.textContent = 'Enter a web address like https://notes.example.com.'; return address.focus(); }
        problem.textContent = '';
        button.disabled = true;
        try {
          await context.connect({ url, headers: { Authorization: 'Bearer ' + key.value.trim() } });
          await show();
        } catch (error) { problem.textContent = error.message; }
        finally { button.disabled = false; }
      }
    }, create('label', {}, 'Logbook address', address), hint, create('label', {}, 'Agent key', key),
    create('p', {}, 'Make a key in Logbook under ', create('strong', {}, 'Settings → Agents'), '. Pilot needs search, read and write access. Your model provider sees the notes that Pilot reads.'), button, problem);
  }

  function status({ address, state, message, folders }) {
    const fine = state === 'ready' || state === 'starting';
    const line = create('p', { role: 'status', className: fine ? '' : 'error' }, state === 'starting' ? 'Connecting to ' : state === 'ready' ? 'Connected to ' : 'Not connected to ',
      create('a', { href: address, target: '_blank', rel: 'noreferrer' }, address), '.', message ? ' ' + message : '');
    const change = create('button', { type: 'button', onclick() { clearTimeout(timer); element.replaceChildren(form()); element.querySelector('input').focus(); } }, 'Use another address or key');
    return [line, change, ...folders.length ? [
      create('p', {}, 'Pilot adds notes to these folders without asking, and corrects those in the same chat:'),
      create('ul', {}, ...folders.map(folder => create('li', {}, create('code', {}, folder), ' ', create('button', {
        type: 'button', ariaLabel: 'Ask again in ' + folder,
        async onclick() { await ask(context, '/folders?folder=' + encodeURIComponent(folder), { method: 'DELETE' }); await show(); }
      }, 'Ask again'))))
    ] : []];
  }

  async function show() {
    clearTimeout(timer);
    const now = await ask(context, '/status');
    element.replaceChildren(...now.address ? status(now) : [form()]);
    if (now.state === 'starting') timer = setTimeout(show, 1000);
  }
  show().catch(error => { element.replaceChildren(create('p', { className: 'error', role: 'alert' }, error.message)); });
  return { update(next) { context = next; }, destroy() { clearTimeout(timer); } };
}

export default {
  settings,
  commands: [
    { command: '/logbook', label: 'Open Logbook', available: connected, run: open('/open') },
    { command: '/logbook-new', label: 'New note in Logbook', available: connected, run: open('/new') }
  ],
  selectionActions: [{
    label: 'Save to Logbook',
    available: connected,
    run: async (passage, context) => ({ ...await ask(context, '/notes', { method: 'POST', body: JSON.stringify(passage) }), label: 'Saved. Open in Logbook' })
  }]
};
