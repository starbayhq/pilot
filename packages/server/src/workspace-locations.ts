import { readFile, realpath } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, isAbsolute, join, posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withAbortSignal } from '@earendil-works/chord/context';
import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';
import { developmentProject, executionLocation, RuntimeError, type WorkspaceBinding, type WorkspaceLocations } from '@starbayhq/pilot-core';
import { developmentProjectName, sameWorkspaceSelection, workspaceKey, workspaceLocations, type WorkspaceLocation, type WorkspacePreferences, type WorkspaceSettings } from '@starbayhq/pilot-core/contracts';
import { createDevelopmentTools, createLocalTools, localWorkspaceAccount, type DevelopmentConfig } from './development-workspace.ts';
import { projectCodingName, projectReadExtensionName, projectShellName } from './extension-names.ts';
import { replacePrivateFile } from './private-file.ts';
import { localBackgroundJobs } from './local-background-jobs.ts';
import { addProjectCopy, moveProjectCopy, removeProjectCopy } from './project-copies.ts';
import { browseFolders, folderName, overlaps, resolveFolder, type SavedFolder } from './project-folders.ts';
import { projectFileTools } from './project-coding.ts';
import type { ProjectShellConfig } from './project-shell.ts';
import { backgroundJobsDefinition, bashBackgroundDefinition, bashDefinition, cloneDefinition, stopBackgroundJobDefinition } from './project-tool-definitions.ts';

type Config = { dataDir: string; enabledExtensions: readonly string[]; developmentWorkspace?: DevelopmentConfig; projectShell?: ProjectShellConfig;
  /** Names of the owner's skills and those of add-ons. Without it, chats don't get the skills of a project either. */
  skillNames?(): string[] };
type LocalBackend = Awaited<ReturnType<typeof createLocalTools>>;
type OpenLocation = { binding: WorkspaceBinding; local?: LocalBackend; tools: Map<string, ToolRegistration>; lifetime: AbortController };

type Preferences = WorkspacePreferences & { assistantName?: string; folders?: SavedFolder[] };
function validName(name: string) {
  return typeof name === 'string' && name.trim().length <= 40 && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name);
}

function valid(input: Preferences) {
  return input && Number.isSafeInteger(input.revision) && input.revision >= 0 && Array.isArray(input.enabled)
    && input.enabled.every(id => workspaceLocations.includes(id)) && new Set(input.enabled).size === input.enabled.length
    && (input.defaultLocation === null ? input.enabled.length === 0 : input.enabled.includes(input.defaultLocation))
    && (input.defaultYolo === undefined || typeof input.defaultYolo === 'boolean')
    && (input.assistantName === undefined || validName(input.assistantName))
    && (input.offline === undefined || (Array.isArray(input.offline) && input.offline.every(key => typeof key === 'string')))
    && (input.folders === undefined || (Array.isArray(input.folders) && input.folders.every(folder =>
      typeof folder?.directory === 'string' && isAbsolute(folder.directory) && developmentProjectName.test(folder.name)
      && (folder.setup === undefined || typeof folder.setup === 'string')
      && (!folder.copy || (typeof folder.copy.source === 'string' && typeof folder.copy.branch === 'string'
        && (folder.copy.setup === undefined || typeof folder.copy.setup === 'string'))))));
}

export async function loadWorkspaceLocations(config: Config) {
  if (config.enabledExtensions.includes(projectCodingName) && config.enabledExtensions.includes(projectReadExtensionName)) {
    throw new Error('Enable either the workspace project reader or the host project reader, not both.');
  }
  const names = [projectShellName, projectCodingName].filter(name => config.enabledExtensions.includes(name));
  const data = await realpath(config.dataDir);
  const path = join(data, 'workspace-settings.json');
  const directory = join(data, 'projects');
  const backgroundJobs = localBackgroundJobs(join(data, 'workspace-jobs'));
  const local = { ...localWorkspaceAccount(), host: hostname(), directory };
  const ssh = config.developmentWorkspace;
  const docker = config.projectShell;
  let prefs: Preferences;
  const persist = (next: Preferences) => replacePrivateFile(path, JSON.stringify(next) + '\n');
  try {
    prefs = JSON.parse(await readFile(path, 'utf8'));
    if (!valid(prefs)) throw new Error('Invalid saved workspace preferences.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Pilot can’t read workspace-settings.json. Check the file and its permissions or restore it from a backup.', { cause: error });
    }
    prefs = { enabled: [], defaultLocation: null, revision: 0 };
    await persist(prefs);
  }

  const open = new Map<WorkspaceLocation, OpenLocation>();
  const failures = new Map<WorkspaceLocation, string>();
  const usable = (folder: SavedFolder) => !folder.removed && !overlaps(folder.directory, data);
  const listeners = new Set<() => void>();
  function notify() { for (const listener of listeners) listener(); }

  function info(id: WorkspaceLocation): WorkspaceSettings['locations'][number] {
    const detail: WorkspaceSettings['locations'][number] = { id };
    if (id === 'local') {
      Object.assign(detail, local);
    } else if (id === 'ssh') {
      if (ssh) Object.assign(detail, { account: ssh.user, host: ssh.host,
        directory: ssh.projects_root ?? posix.join(Object.values(ssh.projects!)[0], '.pilot-projects') });
      else detail.setup = 'In config.toml, set host, user, projects_root and ssh_config under [extensions.development_workspace]. Use a separate account that can write to the projects folder. Configure its SSH key and pin the verified host key in known_hosts. Restart Pilot, then enable SSH machine.';
    } else if (docker) detail.directory = '/workspace';
    else detail.setup = 'Configure extensions.project_shell with a Docker project image and volume, then restart Pilot.';
    if (!names.length) detail.setup = 'Enable pilot.coding or pilot.bash in config.toml: remove it from extensions.disabled, or include it in your strict extensions.enabled list. Restart Pilot.';
    if (failures.has(id)) detail.error = failures.get(id);
    return detail;
  }

  function openLocalProject(local: LocalBackend) {
    return async (name: string) => {
      const folder = prefs.folders?.find(item => item.name === name);
      if (folder && !usable(folder)) {
        throw new RuntimeError(409, `“${folder.name}” is no longer open in Pilot. Choose Open folder to use ${folder.directory} again, or pick another project.`);
      }
      return local.openProject(name);
    };
  }
  async function probe(id: WorkspaceLocation): Promise<OpenLocation> {
    const setup = info(id).setup;
    if (setup) throw new RuntimeError(400, setup);
    const lifetime = new AbortController();
    const lifecycle = {
      signal: lifetime.signal,
      unavailable(error: Error) {
        if (open.get(id)?.lifetime !== lifetime) return;
        open.delete(id);
        failures.set(id, error.message);
        lifetime.abort(error);
        notify();
      },
      projectsChanged() { if (open.get(id)?.lifetime === lifetime) notify(); }
    };
    try {
      const local = id === 'local' ? await createLocalTools(directory, data, lifecycle,
        Object.fromEntries((prefs.folders ?? []).filter(usable).map(folder => [folder.name, folder.directory])), backgroundJobs) : undefined;
      const backend = local ? { ...local, openProject: openLocalProject(local) }
        : id === 'ssh' ? await createDevelopmentTools(ssh!, lifecycle)
        : await (await import('./project-shell.ts')).createProjectTools(docker!, lifecycle);
      const { coding, shell, ...binding } = backend;
      const tools = new Map<string, ToolRegistration>();
      for (const ext of [shell, coding]) {
        if (names.includes(ext.name)) for (const tool of ext.tools ?? []) tools.set(tool.name, tool);
      }
      return { binding: { ...binding, toolNames: [...tools.keys()],
        ...(tools.has('find') && { files: (query, ctx) => coding.files(query, withAbortSignal(lifetime.signal, ctx)) }),
        ...(tools.has('read') && { openFile: (path, ctx) => coding.open(path, withAbortSignal(lifetime.signal, ctx)), projectRules: ctx => coding.projectRules(withAbortSignal(lifetime.signal, ctx), config.skillNames?.()) }),
        changes: async (ctx, probe) => JSON.parse((await backend.changes(withAbortSignal(lifetime.signal, ctx), probe)).stdout),
        fileState: (path, ctx) => coding.fileState(path, withAbortSignal(lifetime.signal, ctx)) }, tools, lifetime, local };
    } catch (error) {
      lifetime.abort();
      const message = error instanceof Error ? error.message : String(error);
      failures.set(id, message);
      throw new RuntimeError(503, message);
    }
  }

  // Load identities before the harness may resume an interrupted call. An unreachable machine stays selected.
  await Promise.all(prefs.enabled.map(async id => {
    try { open.set(id, await probe(id)); }
    catch (error) { console.warn(`Workspace ${id} unavailable: ${(error as Error).message}`); }
  }));

  function projectFolders() {
    if (!prefs.folders?.length) return [];
    const local = open.get('local')?.local;
    const available = local && new Set(local.projects.map(project => project.id));
    return prefs.folders.filter(folder => !folder.removed).map(({ name, directory, setup, copy }) => ({ name, directory, ...(setup && { setup }), ...(copy && { copy }),
      ...(available && !available.has(name) && { unavailable: true as const }) }));
  }
  function settings(): WorkspaceSettings {
    const ids = workspaceLocations.filter(id => id !== 'docker' || docker || prefs.enabled.includes(id));
    return { revision: prefs.revision, defaultLocation: prefs.defaultLocation, enabled: [...prefs.enabled],
      defaultYolo: prefs.defaultYolo ?? false, offline: [...prefs.offline ?? []], locations: ids.map(info), folders: projectFolders() };
  }
  async function save(input: WorkspacePreferences) {
    if (!valid(input)) throw new RuntimeError(400, 'Select enabled workspace locations and their default.');
    if (input.revision !== prefs.revision) throw new RuntimeError(409, 'Workspace settings changed. Reload the settings and try again.');
    const pending = new Map<WorkspaceLocation, OpenLocation>();
    try {
      const defaultYolo = input.defaultYolo ?? prefs.defaultYolo ?? false;
      const offline = [...input.offline ?? prefs.offline ?? []];
      // Saving without a change asks an unavailable machine again.
      const retry = sameWorkspaceSelection(prefs, input) && defaultYolo === (prefs.defaultYolo ?? false)
        && isDeepStrictEqual(offline, prefs.offline ?? []);
      for (const id of input.enabled) {
        if (open.has(id)) continue;
        const becameDefault = id === input.defaultLocation && id !== prefs.defaultLocation;
        if (retry || becameDefault || !prefs.enabled.includes(id)) pending.set(id, await probe(id));
      }
      const next = { ...prefs, revision: prefs.revision + 1, defaultLocation: input.defaultLocation, defaultYolo, offline, enabled: [...input.enabled] };
      await persist(next);
      prefs = next;
    } catch (error) {
      for (const location of pending.values()) location.lifetime.abort();
      throw error;
    }
    for (const [id, location] of open) {
      if (prefs.enabled.includes(id)) continue;
      open.delete(id);
      location.lifetime.abort(new Error('The workspace location was disabled.'));
    }
    for (const [id, location] of pending) { failures.delete(id); open.set(id, location); }
    return settings();
  }
  function openLocal() {
    const local = open.get('local')?.local;
    if (!local) throw new RuntimeError(409, 'Enable This machine in Settings → Workspace first.');
    return local;
  }
  /** A folder that is open now. A copy also needs its original. */
  function openedFolder(name: string) {
    const folder = prefs.folders?.find(item => item.name === name && !item.removed);
    if (!folder) throw new RuntimeError(404, `“${name}” isn’t a folder that you opened in Pilot.`);
    return folder;
  }
  function openedCopy(name: string) {
    const { copy, ...folder } = openedFolder(name);
    if (!copy) throw new RuntimeError(400, `“${name}” isn’t a copy of another project.`);
    return { ...folder, ...copy, source: openedFolder(copy.source).name };
  }
  async function updateFolder(name: string, change: Partial<SavedFolder>) {
    const next = { ...prefs, folders: prefs.folders!.map(folder => folder.name === name ? { ...folder, ...change } : folder) };
    await persist(next);
    prefs = next;
  }
  async function addFolder(local: LocalBackend, folder: SavedFolder, change: Partial<Preferences> = {}) {
    await local.addProject(folder.name, folder.directory);
    try {
      const next = { ...prefs, ...change, folders: [...(prefs.folders ?? []).filter(item => item.name !== folder.name), folder] };
      await persist(next);
      prefs = next;
    } catch (error) {
      local.removeProject(folder.name);
      throw error;
    }
  }
  const locations: WorkspaceLocations = {
    backgroundJobs,
    get assistantName() { return prefs.assistantName; },
    async setAssistantName(name) {
      if (!validName(name)) throw new RuntimeError(400, 'Use one line of up to 40 characters without control or direction marks.');
      const next = { ...prefs, assistantName: name.trim() || undefined };
      await persist(next);
      prefs = next;
    },
    folders: {
      browse: path => browseFolders(path, prefs.folders ?? []),
      async open(path) {
        const local = openLocal();
        const folder = await resolveFolder(path, data);
        const saved = prefs.folders?.find(item => item.directory === folder);
        // The same name brings back earlier chats in this folder.
        const name = saved?.name ?? folderName(folder, prefs.folders ?? [], directory);
        if (!saved || saved.removed) await addFolder(local, { name, directory: folder, ...(saved?.setup && { setup: saved.setup }) });
        else await local.addProject(name, folder);
        return { name, directory: folder };
      },
      async copy(name, title) {
        const local = openLocal(), source = openedFolder(name), known = prefs.folders ?? [];
        const copy = await addProjectCopy(local.script, source, title, path => known.some(item => item.directory === path));
        const folder = { name: folderName(source.name + '-' + basename(copy.directory), known, directory), directory: copy.directory,
          copy: { source: source.name, branch: copy.branch } };
        const offline = prefs.offline ?? [];
        // What starts without web access in the original does so here too.
        await addFolder(local, folder, offline.includes(workspaceKey('local', source.name)) ? { offline: [...offline, workspaceKey('local', folder.name)] } : {});
        if (!source.setup || !names.includes(projectShellName)) return folder;
        try {
          const ready = { ...folder.copy, setup: (await local.startSetup(folder.name, source.directory, source.setup)).id };
          await updateFolder(folder.name, { copy: ready });
          return { ...folder, copy: ready };
        } catch (error) {
          // The model can still install what it needs.
          console.warn(`Could not set up ${folder.name}: ${(error as Error).message}`);
          return folder;
        }
      },
      async setup(name, command) {
        if (openedFolder(name).copy) throw new RuntimeError(400, `“${name}” is a copy. Set this for the original.`);
        await updateFolder(name, { setup: command.trim() || undefined });
      },
      move(name) {
        const { source } = openedCopy(name);
        return moveProjectCopy(openLocal().script, name, source);
      },
      async remove(name) {
        const removed = prefs.folders?.find(folder => folder.name === name && !folder.removed);
        if (!removed) return;
        if (removed.copy) {
          const local = openLocal(), { source } = openedCopy(name);
          await local.stopJobs(name);
          await removeProjectCopy(local.script, source, { directory: removed.directory, branch: removed.copy.branch });
        }
        await updateFolder(name, { removed: true });
        open.get('local')?.local?.removeProject(name);
      }
    },
    settings, save, binding: id => open.get(id)?.binding,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }
  };

  function route(definition: Omit<ToolRegistration, 'execute'>): ToolRegistration {
    return { ...definition, async execute(args, api, ctx) {
      const id = ctx.value(executionLocation);
      const location = id && open.get(id);
      if (!location) throw new Error('The selected workspace is unavailable.');
      const { scope, projects } = location.binding;
      const selected = ctx.value(developmentProject);
      if (projects ? !projects.some(project => project.scope === selected) : scope !== selected) throw new Error('The selected project has changed.');
      const tool = location.tools.get(definition.name);
      if (!tool) throw new Error('This tool is unavailable in the selected workspace.');
      return tool.execute(args, api, withAbortSignal(location.lifetime.signal, ctx));
    } };
  }
  const extensions: Extension[] = [
    { name: projectShellName, tools: [route(bashDefinition), route(bashBackgroundDefinition),
      route(backgroundJobsDefinition), route(stopBackgroundJobDefinition), ...(docker?.allow_git_clone ? [route(cloneDefinition)] : [])] },
    { name: projectCodingName, tools: projectFileTools.map(route) }
  ].filter(ext => names.includes(ext.name));
  return { extensions, workspaceApproval: { scope: 'workspace-locations', extensions: names, locations } };
}
