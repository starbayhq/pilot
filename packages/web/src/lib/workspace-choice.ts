import { defaultDevelopmentProject, developmentProjectName, workspaceName, type AgentInfo, type WorkspaceChoice } from '@starbayhq/pilot-core/contracts';

export const workspaceSettingsKey = 'pilot.workspace:' + import.meta.env.BASE_URL;
export const dockerShellHint = 'Shell commands run without network access.';
export const localShellHint = 'Local commands run as the Pilot service user and can read its files, including chats, the saved model login, API keys and tokens.';

export const workspaceLabel = workspaceName;

export function shortPath(path: string, home: string) {
  return path === home || path.startsWith(home + '/') ? '~' + path.slice(home.length) : path;
}

export function locationOptions(locations: AgentInfo['locations'] = [], current?: WorkspaceChoice) {
  const hasAlternative = locations.length ? locations.some(item => !item.unavailable && item.id !== current) : current !== 'none';
  if (!current || !hasAlternative) return [];
  const options: { id: WorkspaceChoice; name: string; disabled?: boolean }[] = locations.map(({ id, unavailable }) => ({
    id, name: workspaceLabel(id) + (unavailable ? ' (unavailable)' : ''), disabled: unavailable
  }));
  options.push({ id: 'none', name: workspaceLabel('none') });
  if (!options.some(option => option.id === current)) options.unshift({ id: current, name: workspaceLabel(current) + ' (disabled)', disabled: true });
  return options;
}

export function projectAccess(agent: AgentInfo | undefined, location?: WorkspaceChoice) {
  if (agent?.locations) return agent.locations.find(item => item.id === location);
  return location ? undefined : agent;
}

function projectKey(location?: WorkspaceChoice) {
  return 'pilot.project:' + import.meta.env.BASE_URL + (location ? ':' + location : '');
}

export function rememberProject(value: string, location?: WorkspaceChoice) {
  try { localStorage.setItem(projectKey(location), value); } catch { /* Storage is optional. */ }
}

export function forgetProject(value: string, location?: WorkspaceChoice) {
  try {
    if (localStorage.getItem(projectKey(location)) === value) localStorage.removeItem(projectKey(location));
  } catch { /* Storage is optional. */ }
}

export function preferredProject(agent: AgentInfo | undefined, location?: WorkspaceChoice) {
  const access = projectAccess(agent, location);
  if (!access?.projects) return;
  try {
    const saved = localStorage.getItem(projectKey(location));
    if (saved && location && access.canCreateProjects && developmentProjectName.test(saved)) return saved;
    if (saved && access.projects.includes(saved)) return saved;
  } catch { /* Storage is optional. */ }
  return access.canCreateProjects ? defaultDevelopmentProject : access.projects[0];
}
