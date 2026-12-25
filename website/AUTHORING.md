# Writing Pilot’s Handbook

Read this before you write or change a chapter, whether you are a person or a coding agent.

## Who reads it

- **People who use Pilot.** They want to know what it does and how to get it to do something. They may not know what a harness, a server-sent event or a Docker volume is.
- **People who run or change Pilot.** They want limits, orders of events, failure cases and file names.

Every chapter serves both. The main text, called the tour, is for the first group and never depends on a deep dive. The deep dives are for the second.

## Check every fact

The handbook describes one version of Pilot. Its commit is in `src/data/handbook.ts`, and `pnpm source:sync` copies that commit from this repository to `.source/`:

- `.source/pilot/` is Pilot’s repository. **It is the only source for what Pilot does.**
- `.source/pi/` has the documentation and type declarations of the six Pi packages Pilot uses. Pilot patches some of them, so read `.source/pilot/patches/` too.

Run `pnpm install --frozen-lockfile` in the folder above this one first, so that the Pi documentation can be copied too. To copy from another checkout of Pilot, set `PILOT_REPO`. The code in `../packages/` can be newer than the version the handbook describes, so don’t check facts against it.

Never read the folder where Pilot runs. Its `data/` folder and `config.toml` are private.

1. **Find the line before you write the sentence.** That goes for every default, limit, order of steps, path, status code, label on the screen and result of a failure. If you can’t find it, leave it out.
2. **When Pilot’s own guides and its code disagree, follow the code** and report the difference.
3. **Copy numbers and names from the code,** not from memory and not from another chapter.
4. **Quote code exactly.** The build compares every quote with the snapshot and fails if they differ.
5. **Cite what matters.** A `<Source>` beside a sentence names the file to open first. One per paragraph is enough in the tour, and a paragraph that only sets the scene needs none. Never give line numbers. Name the function, constant or route, so that a reader can search for it.
6. **Describe Pi by its documentation** and by how Pilot calls it. The rest of its code is not in the snapshot.
7. **Only read.** Don’t start Pilot, run its tests or connect to any machine while you research.
8. **Keep private things out.** No real people, usernames, server names, tokens, email addresses or home folders. The checkout is `~/projects/pilot`, and example projects are made up.

## Write like Starbay

Write like an engineer describing software they enjoy using every day. Plain, concrete, honest, personal and understated.

- **Start where the reader is.** “You press Send in a new chat.” Then explain what happens.
- **Say what something does before you say why it is good.** Better, let the reader decide whether it is good.
- **Use ordinary words and short sentences.** One idea per paragraph, three to five sentences.
- **Give the plain word first, then the term.** “Pilot saves your message before it answers. That step is called *admission*.” Then keep to that term.
- **Use real names.** `data/durable.sqlite`, not “the database file”. Use the words on Pilot’s screen: chat, reply, workspace, routine, starter, extension, palette, note.
- **Say why.** If you describe a check, say what would go wrong without it.
- **Talk to one reader** as *you*. The one who answers is *Pilot* or *the agent*. Write *assistant* only for the message role with that name.

And avoid these:

- **Praise and filler.** Powerful, seamless, effortless, robust, elegant, simply, of course, under the hood. `pnpm check:handbook` has the list.
- **Dashes as punctuation.** Use a comma, a colon or two sentences.
- **Straight quotes in text.** Write “these” and ’this one’. Code keeps its straight quotes.
- **Space talk.** No missions, launches or crews. One metaphor per chapter is enough, in a `plain` callout, and the real mechanism follows it.
- **Saying what something is not,** unless a reader is likely to think so.
- **Groups of three for the rhythm.** List what there is.
- **Paragraphs that repeat the one before,** and sentences copied from Pilot’s guides.
- **History.** Describe Pilot as it is. Don’t write about earlier versions, what is new or what changed.

Use sentence case for headings and American spelling. *Sign in* and *set up* are verbs, *sign-in* and *setup* nouns.

## A chapter

A chapter is one file, `src/content/chapters/<slug>.mdx`. Its title, part, level, one-line summary and list of source files are in `src/data/handbook.ts`, so don’t repeat them.

```mdx
---
terms:
  - id: admission
    term: Admission
    definition: The step in which Pilot accepts a message and saves it together with the work that will answer it.
---

<Lede>
You type a question and press Send. Before the first word comes back, your question is on disk.
</Lede>

<Learn>
- What Pilot checks before it accepts a message
- Why the reply survives a closed tab
</Learn>

## A heading that says something

Text, figures and callouts.

<DeepDive title="Why admission runs again when you attach a file">
The mechanism, with file names and quoted code.
</DeepDive>

<Recap>
- One sentence for each idea to keep.
</Recap>

<Quiz questions={[ … ]} />
```

- **Order.** `<Lede>`, `<Learn>`, the text, `<Recap>`, `<Quiz>`. Reference pages have only the lede, the text and the recap.
- **Length.** 700 to 1,700 words in the tour and at most 1,300 in deep dives. When it is done at 800, it is done.
- **Lede.** Start with a moment or a place. Not with a definition, and not with “in this chapter”.
- **Headings.** `##` for sections, `###` rarely. State a fact or name a thing: “The receipt says Pilot has accepted the question”, not “Overview”.
- **Figures.** Choose one that shows what text can’t: an order of events, what is inside what, a choice and its results. Two is common, and none is better than a decorative one. If a table does the job, use a table.
- **Callouts.** One or two `key` ideas per chapter. `<Aside>` for a definition or a number that would interrupt a sentence.
- **Last paragraph.** Say which question is left open and link to the chapter that answers it.
- **Links.** `[admission](/handbook/the-core-runtime/#admission)`, with a slash at the end. Link a chapter the first time you lean on it.
- **Terms.** Define a term once, in the `terms` of the chapter that explains it best. Mark its first use in any chapter with `<Term id="admission">`.
- **Quiz.** Three questions about consequences, not about memory. “Your laptop sleeps for an hour in the middle of a reply. What do you see when you open it?” Each has three or four options, one of them right, and a `why` that teaches.

| In the tour | In a deep dive |
| --- | --- |
| What happens, and why | How, and in which function |
| The usual way | Edge cases, races and failures |
| Defaults | Ranges, limits and how to change them |
| One sentence about a trade-off | The alternatives and what each would cost |

## Text components

All of these work without an import. Text marked *rich* can contain `` `code` ``, `**strong**`, `*emphasis*` and `[links](/handbook/slug/)`, and nothing else.

| Component | Use |
| --- | --- |
| `<Lede>`, `<Learn>`, `<Recap>` | The opening, what the reader will learn, and the summary |
| `<Callout type="key" title="…">` | *Key idea.* The sentence to remember |
| `<Callout type="plain">` | *In plain words.* A comparison, then the real mechanism |
| `<Callout type="gotcha">` | *Watch out.* A surprise that costs people time |
| `<Callout type="try">` | *Try it.* A safe command or something to look at |
| `<Callout type="history">` | *Why it is this way.* A decision and its cost |
| `<Callout type="note">` | Anything else that has to stand apart. Rare |
| `<DeepDive title="…">` | A deep dive. The title tells a reader whether to open it |
| `<Aside>` | A short remark in the margin |
| `<Figure caption="…" wide>` | Gives a figure its number and caption. The caption says what to notice. `wide` uses the space beside the text |
| `<Source file="packages/core/src/index.ts" />` | A citation. For Pi, add `repo="pi"` and cite a `README.md`, a `CHANGELOG.md` or a file in `docs/` by its path in Pi’s repository, such as `packages/durable/README.md` |
| `<Term id="admission">` | The first use of a glossary term |
| `<Layer name="pi">` | A name in the color of its place, when the text refers to a box in a figure |
| `<Kbd>` | A key |

### Code

````mdx
```ts title="packages/core/src/index.ts" source
function exclusive<T>(operation: () => Promise<T>) {
  // …
}
```
````

- `title` is the path in Pilot’s repository, and `source` says that the block quotes it. Only spaces and line breaks may differ. A line with only `// …` or `# …` stands for what you left out.
- Keep a quote under 25 lines, about 88 characters wide.
- Code that isn’t a quote needs no `source`. Give it a title that says what it is, such as `title="An example routine"`, and never let it look like Pilot’s own code.

## Figures

Each takes an `id` that is unique in the chapter and a `title`. Every figure also has a plain version for print, search and browsers without JavaScript.

A `layer` is the place where something runs or is stored, and gives it its color: `browser`, `server`, `core`, `pi`, `store` for files on Pilot’s disk, `outside` for model providers and the internet, `sandbox` for Docker and `devbox` for a machine reached over SSH.

### Walkthrough: who does what, and when

```mdx
export const send = {
  lanes: [
    { id: 'tab', label: 'Browser', layer: 'browser', sub: 'App.svelte' },
    { id: 'hono', label: 'Hono', layer: 'server', sub: 'app.ts' }
  ],
  steps: [
    { from: 'tab', to: 'hono', label: 'POST …/messages',
      title: 'The browser sends your text',
      body: 'The **request ID** lets a retry be told apart from a second message.' }
  ]
};

<Walkthrough id="send" title="Sending a message" {...send} />
```

- `lanes`: three to seven, each with a label of one or two words. Six or more need `<Figure wide>`.
- `steps`: eight to fourteen is a good length. `label` is the few words on the arrow, `title` and `body` (*rich*) explain it. `kind` is `call` (the default), `reply`, `event` for something sent without being asked, `self` when `from` and `to` are the same, or `store` for a write to disk. `code: { file, text, lang }` adds a quote, and the build checks it.
- `scenarios: [{ id, label, steps }]` instead of `steps` tells more than one story with the same lanes, for example with and without a failure.

### Explorer: what is inside what

```mdx
<Explorer id="places" title="Where things run" root={{
  id: 'machine', label: 'Your computer', kind: 'machine', body: '…',
  children: [{ id: 'node', label: 'Pilot', tag: 'one process', kind: 'process', layer: 'server', body: '…' }]
}} relations={[{ from: 'node', to: 'data', label: 'reads and writes' }]} />
```

A box is `{ id, label, tag?, kind?, layer?, path?, body?, children?, row? }`. `kind` is `machine`, `process`, `folder`, `file`, `service`, `network`, `container` or `person`. `row` puts the children side by side. Use at most four levels and 25 boxes. `start` is the box that is open first.

### FileTree: folders and files

```mdx
<FileTree id="data" title="The data folder" root={[
  { name: 'data/', open: true, note: 'private to Pilot', children: [
    { name: 'durable.sqlite', layer: 'store', note: 'every chat', body: '…' }
  ] }
]} />
```

`note` always shows. `body` (*rich*) shows when someone selects the line.

### Anatomy: a command, a file or a message, piece by piece

```mdx
<Anatomy id="create" title="The container for one command" lang="sh" parts={[
  { text: 'docker create ' },
  { text: '--network=none', id: 'net', label: 'No network', body: '…' }
]} />
```

The parts form the whole text, so include the spaces and line breaks. `source={{ file: '…' }}` marks it as a quote.

### Compare: alternatives side by side

```mdx
<Compare id="places" title="Three ways to reach a project"
  columns={[{ id: 'read', label: 'Host reader', layer: 'server' }]}
  rows={[{ label: 'Can it write files?', cells: { read: { text: 'No', tone: 'no' } } }]} />
```

A cell is text (*rich*) or `{ text, tone }` with `yes`, `no`, `partial` or `warn`. `group` on a row starts a group. `filters: [{ id, label }]` and `tags: [id]` on the rows let people narrow it down. Three or more columns need `<Figure wide>`.

### StreamPlayer: events and the screen they produce

It belongs to the chapter about live streams. Its props are documented in the component.

### A drawing of your own

When nothing fits, draw an SVG inside `<Figure>` with the colors in `src/styles/tokens.css`, `font-family: var(--interface)`, `role="img"` and an `aria-label` that describes it. It has to be readable at 360 px and in both themes.

## Before you publish a chapter

```sh
pnpm check:handbook <slug>   # links, quotes, terms, structure and wording
pnpm check                   # the same for all chapters, and the types
pnpm build && pnpm test
pnpm shoot /handbook/<slug>/ # pictures in light and dark, on a desktop and on a phone
```

Then have somebody check it who didn’t write it. They assume that nothing is true until they have seen it in `.source/`:

1. **Text.** Every default, limit, unit, path, name and status code. Every “first” and “then”. Every “always”, “never” and “only”. Everything about failures and restarts.
2. **Figures.** Most mistakes hide here: who calls whom, in which order, and every note and cell.
3. **Quiz.** The marked answer is right, the others are wrong and the explanation is true.
4. **Citations.** The file supports the sentence.

Fix a mistake with the smallest change that makes the sentence true.

## When Pilot changes

1. Put the new commit, version and date in `src/data/handbook.ts` and run `pnpm source:sync`.
2. Run `pnpm check`. It lists every quote and citation that no longer matches.
3. Read the difference between the two commits, and look for what no script can find: a new default, another order of steps, a feature without a chapter.
4. Check [the command reference](src/lib/cli.ts) against the same checkout.
