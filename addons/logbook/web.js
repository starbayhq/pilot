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
  const text = input.trim(), typed = /^https?:\/\//i.test(text), url = URL.parse(typed ? text : 'https://' + text);
  // A single word is more likely a mistake than the name of a computer.
  if (url && !url.username && !url.password && (typed || url.hostname.includes('.') || url.hostname === 'localhost')) return url.origin + '/mcp';
}

function settings(element, context) {
  let timer, shown = 0;
  /** An answer that arrives after the view has changed is for nobody. */
  function change(...content) {
    clearTimeout(timer);
    shown++;
    element.replaceChildren(...content);
  }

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
    const other = create('button', { type: 'button', onclick() { change(form()); element.querySelector('input').focus(); } }, 'Use another address or key');
    const problem = create('p', { className: 'error', role: 'alert' });
    return [line, other, ...folders.length ? [
      create('p', {}, 'Pilot adds notes to these folders without asking, and corrects those in the same chat:'),
      create('ul', {}, ...folders.map(folder => create('li', {}, create('code', {}, folder), ' ', create('button', {
        type: 'button', ariaLabel: 'Ask again in ' + folder,
        async onclick() {
          problem.textContent = '';
          try { await ask(context, '/folders?folder=' + encodeURIComponent(folder), { method: 'DELETE' }); if (!element.querySelector('form')) await show(); }
          catch (error) { problem.textContent = error.message; }
        }
      }, 'Ask again')))), problem
    ] : []];
  }

  async function show() {
    clearTimeout(timer);
    const asked = ++shown;
    let content, again;
    try {
      const now = await ask(context, '/status');
      content = now.address ? status(now) : [form()];
      again = now.state === 'starting' && 1000;
    } catch (error) {
      content = [create('p', { className: 'error', role: 'alert' }, 'Could not check the connection to Logbook. ' + error.message)];
      again = 5000;
    }
    if (asked !== shown) return;
    change(...content);
    if (again) timer = setTimeout(show, again);
  }
  void show();
  return { update(next) { context = next; }, destroy() { change(); } };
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
