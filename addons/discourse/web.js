// Reads that only staff can do can show email addresses, moderation records and server settings, so they belong to admin.
const read = ['mcp:profile:read', 'mcp:content:read', 'mcp:groups:read', 'discourse-calendar:read', 'discourse-doc-categories:read_index'];
const write = ['mcp:content:write', 'discourse-reactions:write', 'discourse-solved:write', 'discourse-topic-voting:write'];
const admin = ['mcp:profile:write', 'mcp:groups:write', 'mcp:reports:read', 'mcp:repository:read', 'discourse-doc-categories:write_index',
  ...['categories', 'data-explorer', 'moderation', 'site-settings', 'tag-groups', 'themes', 'users', 'webhooks']
    .flatMap(key => [`mcp:${key}:read`, `mcp:${key}:write`])];
const personal = ['mcp:drafts', 'mcp:private-messages', 'chat'];

/** Pilot leaves out what a forum does not offer, such as chat where that plugin is off. */
const scopeOf = access => [...read, ...access.write ? write : [], ...access.admin ? admin : [],
  ...access.personal ? personal.flatMap(key => access.write ? [key + ':read', key + ':write'] : [key + ':read']) : []].join(' ');
function accessOf(scope = '') {
  const scopes = scope.split(' ');
  return { write: scopes.includes(write[0]), admin: scopes.includes(admin[0]), personal: scopes.includes(personal[0] + ':read') };
}

/** The forum behind an address, or behind a link to one of its pages. It can live in a folder of a site. */
function forumAddress(input) {
  const text = input.trim(), url = URL.parse(/^https?:\/\//i.test(text) ? text : 'https://' + text);
  if (!url || url.username || url.password || !url.hostname.includes('.') && url.hostname !== 'localhost') return;
  // A sign-in needs HTTPS, and an old link can lack it.
  if (!/^(?:localhost|127\.0\.0\.1)$/.test(url.hostname)) url.protocol = 'https:';
  const pages = /\/(?:p\/[1-9]\d*|(?:t|c|u|g|tags?|latest|top|new|unread|categories|search|about|login|mcp)(?:\/.*)?)$/;
  return url.origin + url.pathname.replace(/\/+$/, '').replace(pages, '');
}

function create(tag, properties, ...children) {
  const element = Object.assign(document.createElement(tag), properties);
  element.append(...children);
  return element;
}
const link = address => create('a', { href: address, target: '_blank', rel: 'noreferrer' }, address);

function settings(element, context) {
  let timer, shown = 0;
  /** An answer that arrives after the view has changed is for nobody. */
  function change(...content) {
    clearTimeout(timer);
    shown++;
    element.replaceChildren(...content);
  }

  function option(id, label, hint, checked) {
    const box = create('input', { type: 'checkbox', checked }), text = create('p', { id: 'discourse-' + id }, hint);
    box.setAttribute('aria-describedby', text.id);
    return { box, parts: [create('label', {}, box, label), text] };
  }

  /** The servers that this add-on can have connected. One that was added by hand has no `scope`. */
  async function connections() {
    const servers = (await context.servers()).filter(({ url }) => /^https?:/.test(url)).map(server => ({ ...server, site: server.url.replace(/\/mcp$/, '') }));
    return { servers, forums: servers.filter(server => server.scope) };
  }

  /** `forum`: the connection to change. */
  function form({ servers }, forum) {
    const access = accessOf(forum?.scope);
    const address = create('input', { value: forum?.site ?? '', required: true, inputMode: 'url', placeholder: 'https://forum.example.com', autocomplete: 'off', autocapitalize: 'off', spellcheck: false });
    const hint = create('p', { id: 'discourse-address' }), problem = create('p', { className: 'error', role: 'alert' });
    const mail = option('personal', 'Include private messages, drafts and chat', 'Pilot can read these and, if you let it write, write them too. Your model provider sees what Pilot reads, and a web search can contain parts of it.', access.personal);
    const posts = option('write', 'Let Pilot write posts', 'Also react, vote and mark solutions. Pilot asks before each change.', access.write);
    const manage = option('admin', 'Let Pilot manage the forum', 'Also moderate, edit your profile, members, groups, categories, tags, themes, webhooks and site settings, use Data Explorer and read reports. Your account needs the same rights.', access.admin);
    const button = create('button', { className: 'primary' }, 'Connect');
    address.setAttribute('aria-describedby', hint.id);
    (address.oninput = () => {
      const site = forumAddress(address.value);
      hint.replaceChildren(...site ? ['Pilot connects to ', create('strong', {}, site)] : ['The address where you open your forum, or a link to one of its topics.']);
    })();
    (posts.box.onchange = () => {
      manage.box.disabled = !posts.box.checked;
      if (manage.box.disabled) manage.box.checked = false;
    })();
    return create('form', {
      async onsubmit(event) {
        event.preventDefault();
        const site = forumAddress(address.value);
        if (!site) { problem.textContent = 'Enter a web address like https://forum.example.com.'; return address.focus(); }
        problem.textContent = '';
        button.disabled = true;
        // Connecting a forum again changes what Pilot may do there.
        let name = (servers.find(other => other.site === site) ?? forum)?.name ?? 'discourse';
        for (let i = 2; servers.some(other => other.name === name && other.site !== site && other !== forum); i++) name = 'discourse-' + i;
        const scope = scopeOf({ write: posts.box.checked, admin: manage.box.checked, personal: mail.box.checked });
        try {
          await context.connect({ name, url: site + '/mcp', protocol: '2026-07-28', scope });
          await show(true);
        } catch (error) {
          // The change is in place even if the forum did not confirm that the earlier access has ended.
          const now = await connections().catch(() => undefined);
          if (now?.forums.some(other => other.name === name && other.site === site && other.scope === scope && other.scope !== forum?.scope)) await show(true, error.message);
          else problem.textContent = error.message;
        }
        finally { button.disabled = false; }
      }
    }, create('label', {}, 'Forum address', address), hint, create('p', {}, 'You sign in on the forum. Pilot asks there for the right to read topics, posts, profiles, groups and calendars.'),
    ...mail.parts, ...posts.parts, ...manage.parts, button, problem);
  }

  function status(forum, known) {
    const { name, site, state, message } = forum, access = accessOf(forum.scope), problem = create('p', { className: 'error', role: 'alert' });
    const button = (text, label, properties) => create('button', { type: 'button', ariaLabel: label, ...properties }, text);
    const rights = (access.admin ? 'It can read, write and manage the forum' : access.write ? 'It can read and write posts' : 'It can read') + (access.personal ? ', also private messages.' : '.');
    const line = { ready: ['Connected to ', '. ' + rights], starting: ['Connecting to ', '.'], signin: ['Sign in to finish connecting ', '.'], off: ['Turned off: ', '.'] }[state] ?? ['Not connected to ', '.'];
    const note = text => create('p', {}, text);
    return create('div', { role: 'group', ariaLabel: site },
      create('p', { role: 'status', className: state in { down: 1, failed: 1, denied: 1 } ? 'error' : '' }, line[0], link(site), line[1]),
      ...message && state !== 'signin' && state !== 'starting' ? [note(message)] : [],
      ...state === 'signin' ? [button('Sign in', 'Sign in to ' + site, { className: 'primary', async onclick(event) {
        const { currentTarget: pressed } = event;
        problem.textContent = '';
        pressed.disabled = true;
        try { await context.signIn(name); }
        catch (error) { problem.textContent = error.message; }
        finally { pressed.disabled = false; }
      } }), ' '] : [],
      button('Change access', 'Change access to ' + site, { onclick() { change(form(known, forum)); element.querySelector('input').focus(); } }), problem,
      ...state === 'signin' ? [create('p', {}, 'If the forum says “That page is private”, ask an admin to allow your group at ', link(site + '/admin/config/mcp/access'), '.')]
        : state === 'failed' ? [create('p', {}, 'An admin can turn on the forum’s MCP server at ', link(site + '/admin/config/mcp/settings'), '.')] : []);
  }

  async function show(focus = false, trouble = '') {
    clearTimeout(timer);
    const asked = ++shown;
    let content, again;
    try {
      const known = await connections(), { forums } = known;
      content = !forums.length ? [form(known)] : [...trouble && [create('p', { className: 'error', role: 'alert' }, trouble)], ...forums.map(forum => status(forum, known)),
        create('button', { type: 'button', onclick() { change(form(known)); element.querySelector('input').focus(); } }, 'Connect another forum'),
        create('p', {}, 'To disconnect a forum, remove it in Settings → MCP.')];
      again = forums.some(({ state }) => state === 'starting') && 1000;
    } catch (error) {
      content = [create('p', { className: 'error', role: 'alert' }, 'Could not check your forums. ' + error.message)];
      again = 5000;
    }
    if (asked !== shown) return;
    const active = element.contains(document.activeElement);
    change(...content);
    // The button that had the focus is gone.
    if (focus || active) element.querySelector('button')?.focus();
    if (again) timer = setTimeout(() => void show(false, trouble), again);
  }
  void show();
  return { update(next) { context = next; }, destroy() { change(); } };
}

export default { settings };
