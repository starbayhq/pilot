const leastContext = 8192;

function create(tag, properties, ...children) {
  const element = Object.assign(document.createElement(tag), properties);
  element.append(...children);
  return element;
}
const note = (...text) => create('p', {}, ...text);
const local = url => /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(new URL(url).hostname);

function settings(element, context) {
  let gone = false, hints = 0;
  const problem = create('p', { className: 'error', role: 'alert' });

  async function request(method, path, value) {
    const response = await context.request(path, { method, ...value && { body: JSON.stringify(value), headers: { 'Content-Type': 'application/json' } } });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(answer.error ?? 'Could not reach Pilot.');
    return answer;
  }
  /** Runs one change at a time and shows its outcome. */
  async function run(button, work, show) {
    problem.textContent = '';
    button.disabled = true;
    try {
      const answer = await work();
      if (!gone) show(answer);
    } catch (error) { problem.textContent = error.message; }
    finally { button.disabled = false; }
  }
  const button = (text, onclick, properties) => create('button', { type: 'button', onclick, ...properties }, text);
  function field(label, input, ...hint) {
    if (!hint.length) return [create('label', {}, label, input)];
    const text = note(...hint);
    text.id = 'model-servers-hint-' + hints++;
    input.setAttribute('aria-describedby', text.id);
    return [create('label', {}, label, input), text];
  }
  const input = properties => create('input', { autocomplete: 'off', autocapitalize: 'off', spellcheck: false, ...properties });
  function show(content, focus) {
    element.replaceChildren(...content);
    if (focus) element.querySelector(focus)?.focus();
  }

  /** Asks for the address of a server, or for a new key of one that is saved. */
  function find(server, first) {
    const url = input({ type: 'url', required: true, placeholder: 'http://127.0.0.1:11434', value: server?.url ?? '', readOnly: !!server });
    const key = input({ type: 'password', autocomplete: 'new-password' });
    const submit = create('button', { className: 'primary' }, 'Find models');
    return [create('form', { onsubmit(event) {
      event.preventDefault();
      const sent = { ...server && { id: server.id }, url: url.value, key: key.value };
      void run(submit, () => request('POST', '/look', sent), answer => show(choose(answer, sent, server), 'h5'));
    } },
    ...field('Address of the server', url, ...server ? ['To use another address, remove this server and add it again.'] : ['Ollama is usually at http://127.0.0.1:11434 and LM Studio at http://127.0.0.1:1234. This is the address as Pilot’s computer sees it.']),
    ...field('Key', key, server?.hasKey ? 'Leave it empty to keep the saved one.' : 'Leave it empty if the server needs none.'),
    create('div', {}, submit, ...first ? [] : [' ', button('Cancel', () => void list('button'))]), problem)];
  }

  function choose({ url, models, ollama, without }, sent, server) {
    const name = input({ required: true, maxLength: 60, value: ollama ? 'Ollama' : new URL(url).port === '1234' ? 'LM Studio' : new URL(url).hostname });
    const rows = models.map(model => {
      const saved = server?.models.find(({ id, from = id }) => from === model.id);
      const box = create('input', { type: 'checkbox', checked: !!saved || models.length === 1 });
      const size = input({ type: 'number', required: true, min: leastContext, step: 1, value: (ollama ? saved?.context ?? model.context : model.context ?? saved?.context) ?? '' });
      const pictures = create('input', { type: 'checkbox', checked: saved?.images ?? model.images });
      const thinks = create('input', { type: 'checkbox', checked: saved?.thinks ?? model.thinks });
      const more = create('div', { role: 'group', ariaLabel: model.id }, ...field('Context window in tokens', size), create('label', {}, pictures, 'It can look at pictures'), create('label', {}, thinks, 'It can think before it answers'));
      (box.onchange = () => { more.hidden = size.disabled = !box.checked; })();
      return { id: model.id, box, size, pictures, thinks, parts: [create('label', {}, box, model.id), more] };
    });
    const save = create('button', { className: 'primary' }, 'Save');
    return [create('h5', { tabIndex: -1 }, `Models at ${new URL(url).host}`), create('form', { onsubmit(event) {
      event.preventDefault();
      const chosen = rows.filter(({ box }) => box.checked).map(({ id, size, pictures, thinks }) => ({ id, context: size.valueAsNumber, images: pictures.checked, thinks: thinks.checked }));
      void run(save, async () => {
        await context.confirm();
        return request('PUT', '/servers', { ...sent, url, name: name.value, models: chosen });
      }, servers => show(overview(servers), 'button'));
    } },
    ...url.startsWith('http:') && !local(url) ? [create('p', { className: 'error' }, 'This address is not encrypted. Use it only in a network that you trust, such as your own Tailscale network.')] : [],
    ...server ? [] : field('Name', name),
    note('The context window is how much a model reads at once. Pilot needs at least 8,192 tokens, and 32,000 or more works much better. ', ollama
      ? 'Pilot sets it in Ollama, in a copy of the model that takes no space. A larger window needs more memory.'
      : models.some(model => !model.context) ? 'This server doesn’t say how large it is. Enter the number that is set there.' : 'The server sets how large it is.'),
    create('div', { style: 'width:100%;max-height:26rem;overflow-y:auto' }, ...rows.flatMap(({ parts }) => parts)),
    ...without?.length ? [note('Not listed, because they can’t use tools: ', without.join(', '))] : [],
    create('div', {}, save, ' ', button('Cancel', () => void list('button'))), problem)];
  }

  const overview = servers => servers.length ? [...servers.map(server => create('div', { role: 'group', ariaLabel: server.name },
    create('p', {}, create('strong', {}, server.name), ' at ', server.url, ' with ', server.models.map(({ id, from }) => from ?? id).join(', ')),
    button('Change', event => void run(event.currentTarget, () => request('POST', '/look', { id: server.id }),
      answer => show(choose(answer, { id: server.id }, server), 'h5')).then(() => { if (problem.textContent && !gone) show(find(server), 'input[type=password]'); }), { ariaLabel: 'Change ' + server.name }), ' ',
    button('Remove', event => {
      if (confirm(`Remove ${server.name}? Chats that use its models need another one.`)) void run(event.currentTarget, () => request('DELETE', '/servers', { id: server.id }), servers => show(overview(servers), 'input, button'));
    }, { ariaLabel: 'Remove ' + server.name }))),
  button('Add another server', () => show(find(), 'input')), problem] : find(undefined, true);

  async function list(focus) {
    problem.textContent = '';
    try {
      const servers = await request('GET', '/servers');
      if (!gone) show(overview(servers), focus);
    } catch (error) {
      problem.textContent = error.message;
      if (!gone) show([problem]);
    }
  }
  void list();
  return { update(next) { context = next; }, destroy() { gone = true; } };
}

export default { settings };
