import type { Context } from '@earendil-works/chord/context';
import { RuntimeError, type WorkspaceBinding } from '@starbayhq/pilot-core';
import type { ProjectCommit } from '@starbayhq/pilot-core/contracts';

/** Runs a script in the project that `ctx` selects, with its identity checked first. */
type Run = (ctx: Context, script: string, ...args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
const maxFiles = 500;

// The owner asks for each draft, commit and push, so Git reads its usual configuration and runs the hooks of the repository, as in
// a terminal. Nobody can answer a question there. `git` passes its options on to hooks, so a command that runs them goes without.
const git = `export LC_ALL=C GIT_TERMINAL_PROMPT=0 SSH_ASKPASS_REQUIRE=never
git() { command git --no-optional-locks --literal-pathspecs -c core.fsmonitor=false "$@"; }
[ "$(git rev-parse --show-toplevel 2> /dev/null)" = "$(pwd -P)" ] || exit 3
`;
// A branch goes to the one of the same name. What it follows can be another one, such as main.
const target = `branch=$(git symbolic-ref --quiet --short HEAD)
remote=$(git config "branch.$branch.pushRemote" || git config remote.pushDefault || git config "branch.$branch.remote")
[ -n "$remote" ] && [ "$remote" != . ] || remote=$( (git remote | grep -Fx origin || git remote) | head -n 1)
`;
// The page asks for the status by itself, so nothing that the repository configures may run: filters, hooks or a transport that
// fetches missing objects. Git takes those from the folder that linked worktrees share. It gets one with the same content here, but
// with a configuration of only what tells how to read the repository and its files. Commands before this may only read settings.
const isolate = `
shared=$(git rev-parse --git-common-dir) own=$(git rev-parse --absolute-git-dir) plain=$(mktemp -d) || exit 1
trap 'rm -rf "$plain"' EXIT
shared=$(cd "$shared" && pwd -P) || exit 1
for name in "$shared"/*; do
  case \${name##*/} in config* | hooks) ;; *) ln -s "$name" "$plain/" || exit 1 ;; esac
done
for name in core.repositoryFormatVersion extensions.objectFormat extensions.refStorage core.fileMode core.symlinks core.ignoreCase core.precomposeUnicode core.autocrlf core.eol core.excludesFile; do
  ! value=$(git config "$name") || git config --file "$plain/config" "$name" "$value" || exit 1
done
export GIT_DIR="$own" GIT_COMMON_DIR="$plain" GIT_WORK_TREE="$PWD" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
`;
const readStatus = git + target + `
url= base= commits=0 open=
[ -z "$branch" ] || [ -z "$remote" ] || url=$(git remote get-url --push "$remote" 2> /dev/null)
` + isolate + `
if [ -n "$branch" ] && [ -n "$remote" ] && git rev-parse --verify --quiet HEAD > /dev/null; then
  base=$(git symbolic-ref --quiet --short "refs/remotes/$remote/HEAD")
  base=\${base#"$remote/"}
  [ -n "$base" ] || for name in main master; do
    git show-ref --verify --quiet "refs/remotes/$remote/$name" && { base=$name; break; }
  done
  pushed="refs/remotes/$remote/$branch"
  if git show-ref --verify --quiet "$pushed"; then
    commits=$(git rev-list --count "$pushed..HEAD")
    [ "$branch" = "$base" ] || [ -z "$base" ] || [ "$(git rev-list --count "refs/remotes/$remote/$base..$pushed")" = 0 ] || open=1
  else commits=$(git rev-list --count HEAD --not "--remotes=$remote"); fi
fi
printf '%s\\n' "$branch" "$remote" "$url" "$base" "$commits" "$open"
git status --porcelain -z --no-renames --untracked-files=all --ignore-submodules=dirty | head -c 200000`;
// Puts the last commit and the chosen files into an index of its own, so a commit that is refused or stopped leaves the real one
// alone. A file that left the real index is a removal: what is on disk under its name is not for Git. It takes exact names only,
// because a folder that took the place of a file can hold files that nobody chose.
const chooseFiles = `
base=$(git rev-parse --verify --quiet HEAD || git hash-object -t tree /dev/null)
index=$(mktemp) || exit 1
trap 'rm -f "$index" "$index.lock"' EXIT
git diff --cached --name-only --no-renames --diff-filter=D -z "$base" -- "$@" > "$index" || exit 1
left=//
while IFS= read -r -d '' path; do left+="$path//"; done < "$index"
gone=() kept=() missing=()
for path; do
  if [[ $left == *"//$path//"* ]]; then gone+=("$path"); continue; fi
  kept+=("$path")
  [ -e "$path" ] || [ -L "$path" ] || missing+=("$path")
done
rm "$index"
cp -p "$(git rev-parse --git-path index)" "$index" 2> /dev/null
export GIT_INDEX_FILE="$index"
git read-tree --reset "$base" || exit 1
[ \${#missing[@]} = 0 ] || git ls-files --error-unmatch -- "\${missing[@]}" > /dev/null || exit 1
[ \${#gone[@]} = 0 ] || printf '%s\\0' "\${gone[@]}" | git update-index --force-remove -z --stdin || exit 1
[ \${#kept[@]} = 0 ] || printf '%s\\0' "\${kept[@]}" | git update-index --add --remove --replace -z --stdin || exit 1
`;
// A deleted file goes without its text: the one that left the index can still be on disk, unchanged and private.
const describeChanges = git + chooseFiles + `
echo '<recent_subjects>'
git log -12 --format=%s 2> /dev/null
echo '</recent_subjects>'
echo '<changes>'
git diff --cached --no-ext-diff --no-textconv --stat=100 "$base"
git diff --cached --no-ext-diff --no-textconv --irreversible-delete "$base" | head -c 60000
echo
echo '</changes>'`;
// The real index gets what was committed afterwards, with files that a hook added. Otherwise it would take them for removed, and the
// next commit would do so. That needs the lock of the index. Git allows no commit of chosen files in the middle of a merge.
const commitFiles = git + `
message=$1; shift
for name in MERGE_HEAD CHERRY_PICK_HEAD; do
  ! git rev-parse --verify --quiet "$name" > /dev/null || { echo 'Git is in the middle of a merge or a cherry-pick. Finish or abort that first.' >&2; exit 1; }
done
lock=$(git rev-parse --git-path index.lock)
[ ! -e "$lock" ] || { echo "$lock exists, so another Git command is running here or was stopped halfway. If none is running, delete that file." >&2; exit 1; }
(` + chooseFiles + `command git commit --quiet --message="$message" >&2) || exit 1
files=("$@")
while IFS= read -r -d '' path; do files+=("$path"); done < <(git diff-tree --root --no-commit-id --name-only --no-renames -r -z HEAD)
for try in 1 2 3 4 5 6 7 8 9 10; do
  if git reset --quiet -- "\${files[@]}" 2> /dev/null; then git rev-parse --short HEAD; exit; fi
  sleep 0.5
done
exit 5`;
const pushBranch = git + target + `
[ -n "$branch" ] && [ -n "$remote" ] || exit 4
follow=--set-upstream
git config "branch.$branch.merge" > /dev/null && [ "$(git config "branch.$branch.remote")" != . ] && follow=
command git push --quiet $follow "$remote" "HEAD:refs/heads/$branch" >&2`;

/** What Git or a hook said last. */
const reason = (stderr: string) => stderr.trim().replace(/^(?:fatal|error): /gm, '').slice(-600).trim() || 'Git gave no reason.';
const status = { '?': 'new', A: 'new', D: 'deleted' } as const;

/** The page that opens a pull request, if the address tells how its host makes them. It never keeps a user or a password from the address. */
export function pullRequestPage(remote: string, base: string, branch: string) {
  const [, host, path] = /^(?:https?|ssh):\/\/(?:[^@/]*@)?([\w.-]+)(?::\d+)?\/(.+)$/.exec(remote) ?? /^(?:[^@/:]+@)?([\w.-]+):(?!\/)(.+)$/.exec(remote) ?? [];
  if (!host) return;
  const part = (text: string) => text.split('/').map(encodeURIComponent).join('/');
  const page = `https://${host}/${part(path.replace(/\/$/, '').replace(/\.git$/, ''))}`;
  if (/^gitlab\./.test(host)) {
    return page + '/-/merge_requests/new?' + new URLSearchParams({ 'merge_request[source_branch]': branch, 'merge_request[target_branch]': base });
  }
  if (/^(?:github\.|codeberg\.org$)/.test(host)) return `${page}/compare/${part(base)}...${part(branch)}?expand=1`;
}

export function projectGit(run: Run): NonNullable<WorkspaceBinding['git']> {
  return {
    async status(ctx) {
      const { code, stdout, stderr } = await run(ctx, readStatus);
      if (code === 3) throw new RuntimeError(409, 'This project needs a Git repository of its own.');
      if (code) throw new RuntimeError(503, 'Pilot could not read the state of the repository. ' + reason(stderr));
      const lines = stdout.split('\n', 6), [branch, remote, url, base, commits, open] = lines;
      const entries = stdout.slice(lines.join('\n').length + 1).split('\0');
      // The last one is empty, or cut off.
      const omitted = !!entries.pop() || entries.length > maxFiles;
      const files: ProjectCommit['files'] = [], seen = new Set<string>();
      for (const entry of entries.slice(0, maxFiles)) {
        const state = entry.slice(0, 2), path = entry.slice(3);
        // Git lists a repository inside this one as a folder. A staged file that is gone again leaves nothing to commit.
        // One that left the index but not the disk comes twice, as deleted and then as new.
        if (!path || path.endsWith('/') || path.includes('\uFFFD') || state === 'AD' || seen.has(path)) continue;
        seen.add(path);
        files.push({ path, change: /U|AA|DD/.test(state) ? 'conflict' : status[(state[1] === ' ' ? state[0] : state[1]) as keyof typeof status] ?? 'changed' });
      }
      const page = open && pullRequestPage(url, base, branch);
      return { ...(branch && { branch }), files, ...(omitted && { omitted }), ...(Number(commits) && { push: { to: `${remote}/${branch}`, commits: Number(commits) } }),
        ...(page && { pullRequest: page }) };
    },
    async describe(files, ctx) {
      const { code, stdout, stderr } = await run(ctx, describeChanges, ...files);
      if (code) throw new RuntimeError(503, 'Pilot could not read these changes. ' + reason(stderr));
      return stdout;
    },
    async commit(files, message, ctx) {
      const { code, stdout, stderr } = await run(ctx, commitFiles, message, ...files);
      if (!code) return { id: stdout.trim() };
      if (code === 5) throw new RuntimeError(409, 'The commit was made, but another Git command kept the index locked. Ask Pilot to run “git reset” here before you commit again, or these files can show as deleted.');
      if (/Author identity unknown|Please tell me who you are/.test(stderr)) {
        throw new RuntimeError(409, 'Git doesn’t know who you are yet. Ask Pilot in this chat to set your name and email for Git, then commit again.');
      }
      throw new RuntimeError(409, 'Nothing was committed. ' + reason(stderr));
    },
    async push(ctx) {
      const { code, stderr } = await run(ctx, pushBranch);
      if (code === 4) throw new RuntimeError(409, 'There is no branch or no remote repository to push to.');
      if (/non-fast-forward|fetch first/.test(stderr)) throw new RuntimeError(409, 'The branch there has commits that this project doesn’t have. Ask Pilot to bring them in, then push again.');
      if (/Permission denied \(publickey|could not read Username|Authentication failed|Host key verification failed/.test(stderr)) {
        throw new RuntimeError(409, 'Git couldn’t sign in there. Pilot uses the Git credentials and SSH configuration of this account, but not SSH_AUTH_SOCK. ' + reason(stderr));
      }
      if (code) throw new RuntimeError(409, 'Nothing was pushed. ' + reason(stderr));
    }
  };
}
