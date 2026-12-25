import type { AnatomyProps, CompareProps, ExplorerProps, Lane, QuizProps, Step, TreeNode, WalkthroughProps } from '../../components/interactive/types';
import type { StreamFrame } from '../../components/interactive/StreamPlayer.svelte';

export const lanes: Lane[] = [
  { id: 'tab', label: 'Browser', sub: 'Composer.svelte', layer: 'browser' },
  { id: 'host', label: 'Hono', sub: 'app.ts', layer: 'server' },
  { id: 'core', label: 'Core', sub: 'index.ts', layer: 'core' },
  { id: 'pi', label: 'Pi Durable', layer: 'pi' },
  { id: 'db', label: 'SQLite', sub: 'durable.sqlite', layer: 'store' },
];

export const send: Step[] = [
  {
    from: 'tab', to: 'host', label: 'POST …/messages', title: 'The browser sends your text',
    body: 'The composer posts text, a **request ID**, and its time zone when available to `/api/v1/conversations/:id/messages`. Retries keep the ID and captured zone. With workspace choices enabled, each send also carries the revision the tab sees.',
  },
  {
    from: 'host', to: 'core', label: 'runtime.submit()', title: 'Hono hands the message to Core',
    body: 'The route reads the message body and passes its fields into the runtime. For a text-only send there are no uploads to prepare.',
    code: { lang: 'ts', file: 'packages/server/src/app.ts', text: 'return c.json(await runtime.submit(\n  c.req.param(\'id\'), text, requestId, files, textFiles, timezone?.trim(),\n  workspaceRevision, steerId), 202);' },
  },
  {
    from: 'core', to: 'core', label: 'exclusive()', kind: 'self', title: 'Core takes its turn in the admission queue',
    body: 'A promise chain gives each admission attempt its turn. An attempt can fail without breaking the chain for the next one.',
    code: { lang: 'ts', file: 'packages/core/src/index.ts', text: 'function exclusive<T>(operation: () => Promise<T>) {\n  const result = line.then(operation);\n  line = result.catch(() => {});\n  return result;\n}' },
  },
  {
    from: 'core', to: 'pi', label: 'conv.commit()', title: 'Core opens a transaction',
    body: 'Core looks for a previous receipt first. For fresh work it checks the chat, model and host capacity, then rejects a stale workspace revision with 409.',
  },
  {
    from: 'core', to: 'pi', label: 'conv.admit()', title: 'Pi places the input and task',
    body: 'Core calls `conv.admit(tx, draft)` to place the user entry and its generation task. The same transaction records the run deadline.',
  },
  {
    from: 'pi', to: 'db', label: 'Commit', kind: 'store', title: 'The submission reaches SQLite',
    body: 'The committed submission and its receipt live in `durable.sqlite`. Core then arms the deadline timer for this submission.',
  },
  {
    from: 'core', to: 'host', label: 'Submission receipt', kind: 'reply', title: 'Core returns the receipt',
    body: 'The receipt identifies the submission and request. The message ID lets the browser match the saved entry to its preview. Hono uses it as the response body.',
  },
  {
    from: 'host', to: 'tab', label: '202 Accepted', kind: 'reply', title: 'The browser clears the sent draft',
    body: 'The POST acknowledges admission. The browser clears the draft if it is still the one it sent. The transcript gets its updates from the separate event stream.',
    note: 'The stream can update the transcript independently of the POST response.',
  },
];

export const scenarios: NonNullable<WalkthroughProps['scenarios']> = [
  { id: 'first', label: 'First send', steps: [...send, {
    from: 'host', to: 'tab', label: 'delta', kind: 'event', title: 'The watch updates the transcript',
    body: 'On a connection that requested deltas, the host sends the changes since its previous projection. The browser applies those edits to its copy.',
    note: 'This event is on a separate connection from the 202 response.',
  }] },
  {
    id: 'retry', label: 'Retry after a lost response',
    steps: [
      {
        from: 'tab', to: 'host', label: 'POST with the same request ID', title: 'The browser retries the same send',
        body: 'For the same draft payload, the browser reuses the saved request ID.',
      },
      send[1], send[2],
      {
        from: 'core', to: 'pi', label: 'tx.submissionByRequest()', title: 'Core finds the earlier submission',
        body: '`previousSubmission()` looks up the request ID and compares the text, ordered upload IDs and text files. A match returns the stored submission ID.',
      },
      {
        from: 'core', to: 'host', label: 'Original receipt', kind: 'reply', title: 'Core reuses the original receipt',
        body: 'The existing submission accounts for the retry. Core returns before placing a generation task or arming a deadline.',
      },
      send[7],
    ],
  },
];

export const places: ExplorerProps['root'] = {
  id: 'computer', kind: 'machine', label: 'Pilot host', body: 'The host runs the server and owns the data directory.', row: true,
  children: [
    {
      id: 'node', label: 'Node.js', tag: 'Host process', kind: 'process', layer: 'server',
      body: 'The host starts Core and serves the browser build through Hono.',
      children: [
        { id: 'hono', label: 'Hono', kind: 'service', layer: 'server', body: 'Hono serves the API and opens a watch for each conversation stream.' },
        { id: 'core', label: 'Core', kind: 'service', layer: 'core', body: 'Core applies admission rules before placing work in Pi Durable.' },
        { id: 'pi', label: 'Pi Durable', kind: 'service', layer: 'pi', body: 'The harness stores conversation entries and schedules tasks.' },
      ],
    },
    {
      id: 'data', label: 'data/', tag: 'Default storage path', kind: 'folder', layer: 'store',
      path: '~/projects/pilot/data', body: 'The host takes the store lock here before opening its writable stores.',
      children: [
        { id: 'durable', label: 'durable.sqlite', kind: 'file', layer: 'store', body: 'Pi Durable keeps chat entries, tasks and submission receipts here.' },
        { id: 'uploads', label: 'uploads/', kind: 'folder', layer: 'store', body: 'The host saves the uploaded bytes and their metadata in a directory for each upload.' },
        { id: 'owner', label: 'owner.sqlite', kind: 'file', layer: 'store', body: 'An exclusive transaction keeps a second host from opening this data directory.' },
      ],
    },
  ],
};

export const relations: NonNullable<ExplorerProps['relations']> = [
  { from: 'hono', to: 'core', label: 'Submits messages and watches chats' },
  { from: 'core', to: 'pi', label: 'Commits admissions' },
  { from: 'pi', to: 'durable', label: 'Reads and writes conversation state' },
  { from: 'node', to: 'owner', label: 'Holds the store lock' },
];

export const deepPlaces: ExplorerProps['root'] = {
  ...places,
  children: [
    places.children![0],
    { ...places.children![1], children: [
      ...places.children![1].children!,
      {
        id: 'passkeys', label: 'passkeys/', tag: 'Passkey mode', kind: 'folder', layer: 'store',
        body: 'The host creates this directory when passkey authentication is configured.',
        children: [{
          id: 'auth', label: 'Authentication database', kind: 'file', path: 'passkeys/auth.sqlite', layer: 'store',
          body: 'This SQLite file stores public credentials and the relying-party hostname.',
        }],
      },
    ] },
  ],
};

const stored = (name: string, note: string, body?: string): TreeNode => ({ name, note, body, layer: 'store' });

const uploadFolder: TreeNode = {
  name: 'uploads/', layer: 'store', open: false, note: 'One directory per upload',
  body: 'The host saves the original bytes before writing the metadata.',
  children: [{
    name: '<id>/', open: true, layer: 'store', note: 'Upload UUID',
    children: [stored('original', 'Uploaded bytes'), stored('metadata.json', 'Written after the original')],
  }],
};

export const dataTree: TreeNode[] = [{
  name: 'data/', open: true, layer: 'store', note: 'Default storage directory', children: [
    stored('durable.sqlite', 'Conversations and tasks', 'Pi Durable stores chat entries, tasks, submissions and receipts here.'),
    stored('owner.sqlite', 'Exclusive store lock', 'The OS releases the lock when the process exits. The file stays on disk.'),
    uploadFolder,
    stored('access-token', 'Token mode'),
    {
      name: 'passkeys/', layer: 'store', note: 'Passkey mode', children: [
        stored('auth.sqlite', 'Public credentials'),
        stored('setup-code', 'Present during first enrollment'),
        stored('recovery-code', 'Present during recovery enrollment'),
      ],
    },
    stored('chatgpt-auth.json', 'OAuth mode', 'This file holds the device ID, OAuth credential and discovered model list.'),
    stored('workspace-settings.json', 'Workspace preferences', 'Stores enabled locations, the default location and whether new workspace chats start in YOLO mode.'),
    { name: 'projects/', kind: 'dir', layer: 'store', note: 'Project folders for This machine' },
  ],
}];

export const uploadTree: TreeNode[] = [{
  ...dataTree[0],
  children: [
    { ...uploadFolder, open: true },
    { name: 'extensions/', open: true, layer: 'store', note: '', children: [
      { name: '<name>/', kind: 'dir', layer: 'store', note: 'Private state for a host module that exports a factory' },
    ] },
  ],
}];

export const dockerArgs: AnatomyProps['parts'] = [
  { text: "'--rm'", id: 'rm', label: 'Remove the container on exit', body: 'Docker removes the container when it stops. The named workspace volume persists.' },
  { text: ", '--pull=never', '--init',\n" },
  { text: "cloneStage ? '--network=bridge' :\n  " },
  { text: "'--network=none'", id: 'network', label: 'Networking depends on the call', body: 'Bash and file calls run with `--network=none`. The optional Git clone fetch stage gets a bridge network.' },
  { text: ',\n' },
  { text: "'--read-only'", id: 'root', label: 'Read-only root filesystem', body: 'The container root is read-only. A separate temporary filesystem and the workspace volume provide writable locations.' },
  { text: ",\n'--user=1000:1000', '--cap-drop=ALL',\n" },
  { text: "'--security-opt=no-new-privileges'", id: 'privileges', label: 'Keep the process from gaining privileges', body: 'The container is created with Docker’s `no-new-privileges` setting.' },
  { text: ",\n'--no-healthcheck'," },
];

export const mountArgs: AnatomyProps['parts'] = [
  { text: "'--tmpfs',\n" },
  { text: "'/tmp:rw,nosuid,nodev,size=256m'", id: 'tmp', label: 'Writable temporary filesystem', body: 'The tool has a writable `/tmp` inside this container.' },
  { text: ",\n'--mount',\n" },
  { text: '`type=volume,source=${volume},target=${workspace},volume-nocopy`', id: 'mount', label: 'Mount the project volume at the workspace path', body: 'Bash and file calls share the named volume. The networked clone stage mounts only its staging subdirectory.' },
  { text: ' +\n  (cloneStage ? `,volume-subpath=${cloneStage}` : \'\'),' },
];

export const columns: CompareProps['columns'] = [
  { id: 'read', label: 'Host reader', sub: 'pilot.project-read', layer: 'server' },
  { id: 'docker', label: 'Docker', sub: 'Docker project', layer: 'sandbox' },
  { id: 'dev', label: 'Development workspace', sub: 'This machine or SSH machine' },
];

export const rows: CompareProps['rows'] = [
  {
    group: 'Files', label: 'Where files live', tags: ['files'],
    cells: { read: 'A host directory at `extensions.coding_root`', docker: 'A named Docker volume', dev: 'A project folder under the Pilot data directory or in the SSH account' },
  },
  {
    label: 'Can it write files?', tags: ['files'],
    cells: {
      read: { text: 'Read and search only', tone: 'no' },
      docker: { text: 'Yes, through the workspace tools', tone: 'yes' },
      dev: { text: 'Yes, through the workspace tools', tone: 'yes' },
    },
  },
  {
    group: 'Execution', label: 'Where commands run', tags: ['execution'],
    cells: { read: { text: 'No shell tool', tone: 'no' }, docker: 'A fresh project container per Bash or file call', dev: 'As the Pilot service user on This machine or the configured development user over SSH' },
  },
  {
    label: 'Network access', tags: ['execution'],
    cells: {
      read: { text: 'No shell tool', tone: 'no' },
      docker: { text: 'Bash and file calls run offline. Opt-in `git_clone` uses a networked stage. A provider can search during generation. The Pilot host can call Exa or Jina Reader when granted.', tone: 'partial' },
      dev: { text: 'Bash uses the selected account’s network access.', tone: 'warn' },
    },
  },
];

export const quiz: QuizProps['questions'] = [
  {
    q: 'You close the tab halfway through a reply. What happens to the run?',
    options: ['The host cancels it', 'The host keeps running it', 'The browser holds it until you return'],
    answer: 1,
    why: 'Closing the tab ends its watch. Pi Durable continues the run on the host.',
  },
  {
    q: 'The POST response was lost after admission. What does a retry with the same request ID and input get?',
    options: ['A second run', 'A new submission ID', 'The original receipt'],
    answer: 2,
    why: 'Core checks the request ID and input before it admits another run. Matching input returns the original submission ID.',
  },
  {
    q: 'You reconnect while the model is still writing. What does the first stream event carry?',
    options: [
      'A full snapshot of the current chat view, including the partial reply the model is writing',
      'Only the reply text produced since you disconnected, appended to the text already in your tab',
      'A cursor for the browser to request old frames',
    ],
    answer: 0,
    why: 'Each connection starts with a `snapshot`. The browser can show the current reply without replaying earlier deltas.',
  },
];

const user = { role: 'user', text: 'Where does Pilot store a conversation?' } as const;
const answer = 'Pi Durable stores the conversation in durable.sqlite.';
const partial = 'Pi Durable stores the conversation';
const running = { status: 'Running', messages: [user] };
const finished = { status: 'Idle', messages: [user, { role: 'assistant' as const, text: answer }] };
const clockQuestion = { role: 'user', text: 'What time is it in UTC?' } as const;
const clockRunning = { status: 'Running', messages: [clockQuestion], tools: [{ name: 'current_time', status: 'running' }] };
const clockFinished = {
  status: 'Idle', messages: [
    clockQuestion,
    { role: 'tool' as const, text: '2026-12-01T08:00:00.000Z' },
    { role: 'assistant' as const, text: 'It’s 08:00 UTC.' },
  ],
};
const initial: StreamFrame = { at: 0, kind: 'snapshot', wire: '{"version":1,"snapshot":{"status":"running","partial":"","messages":[…]}}', view: running };
const delta: StreamFrame = { at: 700, kind: 'delta', wire: JSON.stringify({ version: 1, revision: 1, edits: [['set', ['partial'], partial]] }), view: { ...running, partial } };
const final: StreamFrame = { at: 2800, kind: 'delta', wire: '{"version":1,"revision":1,"edits":[["slice",["messages"],0,1,[…]],["set",["partial"],""],["set",["status"],"idle"]]}', view: finished };
export const reconnect: StreamFrame[] = [
  initial, delta,
  { at: 1150, kind: 'drop', wire: 'Connection interrupted · browser marker', view: { ...running, partial } },
  { at: 2000, kind: 'reconnect', wire: '{"version":1,"snapshot":{"status":"running","partial":"Pi Durable stores the conversation in","messages":[…]}}', view: { ...running, partial: partial + ' in' } },
  final,
];

export const resync: StreamFrame[] = [
  { at: 0, kind: 'snapshot', wire: '{"version":1,"snapshot":{"status":"running","messages":[…],"liveTools":[…]}}', view: clockRunning },
  { at: 400, kind: 'ping', wire: '{}', view: clockRunning },
  { at: 850, kind: 'resync', wire: '{"version":1}', view: { ...clockRunning, status: 'Reconnecting…' } },
  { at: 1600, kind: 'reconnect', wire: '{"version":1,"snapshot":{"status":"idle","partial":"","messages":[…]}}', view: clockFinished },
];
