import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeError } from '@starbayhq/pilot-core';

/** Runs one of the scripts below in the folder of a project, with its identity checked first. */
export type ProjectScript = (project: string, script: string, ...args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

// The owner asks for each of these, so Git reads its usual configuration, such as the filters of Git LFS. A new copy has no
// installed packages yet, and a hook that needs them would fail.
const git = 'export LC_ALL=C\ngit() { command git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }\n';
const addCopy = git + `
[ "$(git rev-parse --show-toplevel 2> /dev/null)" = "$(pwd -P)" ] && git rev-parse --verify --quiet 'HEAD^{commit}' > /dev/null || exit 3
git show-ref --verify --quiet "refs/heads/$2" && exit 4
mkdir -p "$(dirname "$1")" && git worktree add --quiet -b "$2" "$1" HEAD`;
// A tree in this ref is what the original last got from the copy. Git keeps such refs for one worktree and drops them with it.
const movedRef = 'refs/worktree/pilot-moved';
const savePatches = git + `
set -eo pipefail
index=$(mktemp)
trap 'rm -f "$index"' EXIT
cp "$(git rev-parse --git-path index)" "$index"
export GIT_INDEX_FILE="$index"
git add --all
tree=$(git write-tree)
base=$(git merge-base HEAD "$1")
save() { git diff --binary --full-index --no-ext-diff --no-textconv --no-renames "$1" "$2" > "$3"; git diff --name-only --no-renames "$1" "$2" | wc -l; }
all=$(save "$base" "$tree" "$2/all")
new=0
if moved=$(git rev-parse --verify --quiet ${movedRef}); then
  save "$base" "$moved" "$2/moved" > /dev/null
  new=$(save "$moved" "$tree" "$2/new")
fi
echo "$tree" $all $new`;
// What was moved before and is still there stays. Otherwise everything is moved, or at least what is new.
const applyPatches = git + `
apply() { [ -s "$1" ] && git apply --whitespace=nowarn "$@"; }
if apply "$1/moved" --check --reverse 2> /dev/null; then
  [ -s "$1/new" ] || { echo new; exit 0; }
  apply "$1/new" && echo new
else
  apply "$1/all" && echo all || { apply "$1/new" 2> /dev/null && echo new; }
fi`;
const removeCopy = git + `
if [ -e "$1" ]; then git worktree remove --force "$1" || exit 1; else git worktree prune; fi
# Git keeps a branch with commits that are nowhere else.
git branch --quiet -d "$2" 2> /dev/null
exit 0`;

const reason = (stderr: string) => stderr.trim().split('\n').at(-1)?.replace(/^(?:fatal|error): /, '') || 'Git gave no reason.';

/** Adds a linked Git worktree beside the project, on a branch of its own that starts at the last commit. */
export async function addProjectCopy(run: ProjectScript, source: { name: string; directory: string }, title: string, taken: (directory: string) => boolean) {
  const base = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'copy';
  for (let count = 1; count < 100; count++) {
    const name = count === 1 ? base : base + '-' + count, branch = 'pilot/' + name;
    const directory = join(source.directory + '.worktrees', name);
    if (taken(directory) || existsSync(directory)) continue;
    const { code, stderr } = await run(source.name, addCopy, directory, branch);
    if (code === 3) throw new RuntimeError(409, `“${source.name}” needs its own Git repository with at least one commit before Pilot can work on a copy.`);
    if (code === 4) continue;
    if (code) throw new RuntimeError(503, 'Pilot could not copy the project. ' + reason(stderr));
    return { directory, branch };
  }
  throw new RuntimeError(409, `“${source.name}” has too many copies with this name. Delete some first.`);
}

/** Puts everything that changed in the copy, committed or not, into the original’s files. Changes all of them or none. */
export async function moveProjectCopy(run: ProjectScript, copy: string, source: string) {
  const head = await run(source, 'git rev-parse --verify HEAD');
  if (head.code) throw new RuntimeError(503, `Pilot could not read “${source}”. ` + reason(head.stderr));
  const scratch = await mkdtemp(join(tmpdir(), 'pilot-copy-'));
  try {
    const saved = await run(copy, savePatches, head.stdout.trim(), scratch);
    if (saved.code) throw new RuntimeError(503, 'Pilot could not collect the changes of this copy. ' + reason(saved.stderr));
    const [tree, all, added] = saved.stdout.trim().split(' ');
    if (all === '0') return { files: 0 };
    const applied = await run(source, applyPatches, scratch);
    if (applied.code) {
      const paths = new Set(applied.stderr.split('\n').flatMap(line => /^error: (?:patch failed: )?(.+?)(?::\d+|: .*)$/.exec(line)?.[1] ?? []));
      throw new RuntimeError(409, `“${source}” has other changes in the same places${paths.size ? ': ' + [...paths].slice(0, 3).join(', ') : ''}. `
        + `Nothing was moved. Commit them there, ask Pilot to merge that commit into this copy, and try again.`);
    }
    // The next move brings only what is new since.
    await run(copy, git + `git update-ref ${movedRef} "$1"`, tree);
    return { files: Number(applied.stdout.trim() === 'all' ? all : added) };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** Deletes the folder of a copy with all files that were not committed. */
export async function removeProjectCopy(run: ProjectScript, source: string, copy: { directory: string; branch: string }) {
  const { code, stderr } = await run(source, removeCopy, copy.directory, copy.branch);
  if (code) throw new RuntimeError(503, 'Pilot could not delete the copy. ' + reason(stderr));
}
