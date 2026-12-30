import { defaultDevelopmentProject, workspaceName, type AgentInfo, type WorkspaceChoice } from '@starbayhq/pilot-core/contracts';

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

/** The project a new chat starts in, whatever earlier chats used. */
export function defaultProject(agent: AgentInfo | undefined, location?: WorkspaceChoice) {
  const access = projectAccess(agent, location);
  return access?.projects && (access.canCreateProjects ? defaultDevelopmentProject : access.projects[0]);
}
