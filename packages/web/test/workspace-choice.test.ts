import type { AgentInfo } from '@starbayhq/pilot-core/contracts';
import { expect, it } from 'vitest';
import { defaultProject } from '../src/lib/workspace-choice';

it('starts a new chat in the scratch project, or the first one where Pilot can’t create projects', () => {
  const projects = ['first', 'second'];
  expect(defaultProject({ model: 'test', projects })).toBe('first');
  expect(defaultProject({ model: 'test', projects, canCreateProjects: true })).toBe('pilot-scratch');
  const managed: AgentInfo = { model: 'test', locations: [
    { id: 'local', projects, canCreateProjects: true }, { id: 'ssh', projects }, { id: 'docker' }
  ] };
  expect(defaultProject(managed, 'local')).toBe('pilot-scratch');
  expect(defaultProject(managed, 'ssh')).toBe('first');
  expect(defaultProject(managed, 'docker')).toBeUndefined();
  expect(defaultProject(managed, 'none')).toBeUndefined();
});
