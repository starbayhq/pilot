function create(tag, properties, ...children) {
  const element = Object.assign(document.createElement(tag), properties);
  element.append(...children);
  return element;
}
const link = (href, text, className = '') => create('a', { href, className, target: '_blank', rel: 'noopener noreferrer', referrerPolicy: 'no-referrer' }, text);
const note = (...text) => create('p', {}, ...text);

function settings(element, context) {
  let timer, gone = false;
  /** The link to the bot, which only the answer to this page's own request has. */
  let started;
  const problem = create('p', { className: 'error', role: 'alert', id: 'telegram-problem' });

  async function request(method, path, value) {
    const response = await context.request(path, { method, ...value !== undefined && { body: JSON.stringify({ value }), headers: { 'Content-Type': 'application/json' } } });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(answer.error ?? 'Could not reach Pilot.');
    return answer;
  }
  /** Runs one change at a time and shows its outcome. */
  async function change(button, method, path, value) {
    problem.textContent = '';
    button.disabled = true;
    try {
      if (value !== undefined) await context.confirm();
      const answer = await request(method, path, value);
      if (gone) return;
      if (path === '/connection') started = answer.attempt;
      show(answer, true);
    } catch (error) { problem.textContent = error.message; }
    finally { button.disabled = false; }
  }
  const action = (text, method, path, properties) => create('button', { type: 'button', onclick: event => void change(event.currentTarget, method, path), ...properties }, text);
  function form(label, properties, button, path, hint) {
    const input = create('input', { autocomplete: 'off', spellcheck: false, ...properties }), save = create('button', { className: 'primary' }, button);
    hint.id = 'telegram-hint';
    input.setAttribute('aria-describedby', 'telegram-problem telegram-hint');
    return create('form', { onsubmit(event) { event.preventDefault(); void change(save, 'PUT', path, input.value); } },
      create('label', {}, label, input), hint, save, problem);
  }

  const setup = error => {
    problem.textContent = error ?? '';
    return [
      note('Leave a task running and close the tab. Pilot tells you in Telegram when it has ended, or when it needs you.'),
      note('1. Send /newbot to ', link('https://t.me/BotFather?text=/newbot', 'BotFather'), ', Telegram’s own bot. Give yours a name, and a username that ends in “bot”.'),
      form('2. Paste the token from BotFather’s answer', { type: 'password', autocomplete: 'new-password', required: true }, 'Continue', '/connection', note('You can paste the whole message.')),
      note('Messages go through Telegram’s servers. They give the chat’s title, which can be the start of what you asked, and leave out the reply. If you ask a question there, the answer goes the same way.')
    ];
  };
  const waiting = ({ bot, url }) => [
    note('Open your bot with your own Telegram account and press ', create('strong', {}, 'Start'), '. Whoever uses the link first can give Pilot tasks, so do not share it.'),
    note(link(url, `Open @${bot}`)),
    create('details', {}, create('summary', {}, 'Telegram is on another device'),
      note(`Find @${bot} there and send it this message: `, create('code', {}, '/start ' + new URL(url).searchParams.get('start')))),
    create('p', { role: 'status' }, 'Waiting for you in Telegram…'),
    action('Use another bot', 'DELETE', '/attempt'), problem
  ];
  const connected = ({ bot, account, channel, problem: trouble }) => [
    create('p', { role: 'status' }, account ? `Connected to ${account}. ` : 'Connected. ', 'Pilot writes to you as ', link('https://t.me/' + bot, '@' + bot), '.'),
    ...trouble ? [create('p', { className: 'error' }, trouble)] : [],
    note('You get a message when a chat has waited a minute for you, and when a reply that you left has ended. You can also send the bot a question. Approve actions here in Pilot.'),
    form('Channel for the results of routines', { value: channel ?? '', placeholder: '@my_channel' }, 'Save', '/channel',
      note('Optional. Add your bot there as an administrator who can post messages.')),
    action('Disconnect', 'DELETE', '/connection')
  ];

  function show(status, focus = false) {
    clearTimeout(timer);
    const { attempt } = status, open = !status.connected && started && attempt?.id === started.id && !attempt.error;
    if (!open) started = undefined;
    element.replaceChildren(...status.connected ? connected(status) : open ? waiting(started) : setup(attempt?.error));
    if (focus) element.querySelector('a, input')?.focus();
    if (open) watch(1000);
  }
  /** Look again until the owner has opened the bot. */
  function watch(ms) {
    timer = setTimeout(async () => {
      let status;
      try { status = await request('GET', '/status'); } catch {}
      if (gone || !started) return;
      if (!status || !status.connected && status.attempt?.id === started.id && !status.attempt.error) watch(status ? 1000 : 3000);
      else show(status, true);
    }, ms);
  }
  request('GET', '/status').then(status => { if (!gone) show(status); }, error => {
    problem.textContent = error.message;
    element.replaceChildren(problem);
  });
  return {
    update(next) { context = next; },
    destroy() {
      gone = true;
      clearTimeout(timer);
      // The link must not go on working once nobody looks at it.
      if (started) void request('DELETE', '/attempt').catch(() => {});
    }
  };
}

export default { settings };
