import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { locks } from 'node:worker_threads';
import type { Context } from '@earendil-works/chord/context';
import { defineTool } from '@earendil-works/pi-durable';
import { bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import type { CodingEnvironment } from './coding-environment.ts';

export const searchWorker = new URL('../src/project-search.mjs', import.meta.url);
/** The worker stops by itself after 10 seconds. A pattern that blocks it ends here. */
export const searchTimeout = 15;
export type SearchRequest = {
  mode: 'ls' | 'find' | 'grep' | 'names'; path?: string; pattern?: string; glob?: string; ignoreCase?: boolean;
  filesOnly?: boolean; context?: number; skip?: string; visibleOnly?: true;
};

const path = opt(str({ maxLength: 4096, description: 'File or directory, relative to the project or absolute. Defaults to the project root.' }));
const outputLimits = { maxLines: 200 };
const replay = 'safe' as const;

/**
 * `run` starts the search worker in the project and returns what it printed. Searches take turns, because a script can ask
 * for any number of them at once.
 */
export function projectSearch(run: (request: SearchRequest, ctx: Context) => Promise<{ stdout: string; stderr: string }>) {
  const queue = randomUUID();
  async function search(request: SearchRequest, ctx: Context) {
    const { stdout, stderr } = await locks.request(queue, { signal: ctx.abortSignal }, () => run(request, ctx));
    let result;
    try { result = JSON.parse(stdout); }
    catch { throw new Error(`The project search returned no result: ${stderr.trim().slice(0, 1000) || 'no error output'}`); }
    if (typeof result.error === 'string') throw new Error(result.error);
    return { output: [{ type: 'text' as const, text: result.text as string }] };
  }
  return [
    defineTool({
      name: 'ls',
      description: 'List a project directory.',
      parameters: obj({ path }), replay, outputLimits,
      execute: (args, _api, ctx) => search({ mode: 'ls', path: args.path }, ctx)
    }),
    defineTool({
      name: 'find',
      description: 'Find project files by name. A directory search skips hidden and ignored files.',
      parameters: obj({
        pattern: str({ minLength: 1, maxLength: 256, description: 'Glob for the file name, or for the path below the searched directory if it has a slash. For example *.ts or src/**/*.{ts,js}.' }), path
      }), replay, outputLimits,
      execute: (args, _api, ctx) => search({ mode: 'find', path: args.path, glob: args.pattern }, ctx)
    }),
    defineTool({
      name: 'grep',
      description: 'Search the lines of project files and return path:line:text. A directory search skips hidden, ignored and binary files and files over 2 MiB. Name an ignored file or directory to search it.',
      parameters: obj({
        pattern: str({ minLength: 1, maxLength: 4096, description: 'JavaScript regular expression.' }), path,
        glob: opt(str({ minLength: 1, maxLength: 256, description: 'Search only these files, for example *.ts.' })),
        ignore_case: opt(bool()),
        context_lines: opt(num({ minimum: 0, maximum: 10, multipleOf: 1, description: 'Lines before and after each match, marked with - instead of :.' })),
        files_with_matches: opt(bool({ description: 'Return only paths, once per matching file.' }))
      }), replay, outputLimits,
      execute: (args, _api, ctx) => search({
        mode: 'grep', path: args.path, pattern: args.pattern, glob: args.glob, ignoreCase: args.ignore_case,
        filesOnly: args.files_with_matches, context: args.context_lines
      }, ctx)
    })
  ];
}

export function codingSearch({ cwd, dataDir, projectPath }: CodingEnvironment) {
  const projectRelative = (path: string) => relative(cwd, path).split(sep).join('/');
  return projectSearch(async ({ path = '.', ...request }, ctx) => {
    const input = JSON.stringify({ ...request, path: projectRelative(await projectPath(path)), skip: projectRelative(dataDir), visibleOnly: true });
    try {
      return await promisify(execFile)(process.execPath, ['--max-old-space-size=96', fileURLToPath(searchWorker), input],
        { cwd, env: {}, timeout: searchTimeout * 1000, signal: ctx.abortSignal, maxBuffer: 1024 * 1024, windowsHide: true });
    } catch {
      ctx.abortSignal?.throwIfAborted();
      throw new Error('Project search failed or timed out.');
    }
  });
}
