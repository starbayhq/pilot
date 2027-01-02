import type { ChatJob, JobInput } from '@starbayhq/pilot-core/contracts';
import type { Draft } from './attachments';

export const jobLimits = [[60, '1 hour'], [240, '4 hours'], [720, '12 hours'], [1440, '24 hours']] as const;
const storageKey = (project: string) => 'pilot.job:' + import.meta.env.BASE_URL + ':' + project;

/** A new job starts with what the last one in its project had. Trust is a choice for each job. */
export function newJob(project: string, canCopy: boolean): Pick<Draft, 'job' | 'copy'> {
  try {
    const { check, minutes, copy } = JSON.parse(localStorage.getItem(storageKey(project)) ?? '{}');
    if (typeof check === 'string' && jobLimits.some(([limit]) => limit === minutes)) return { job: { check, minutes }, ...(canCopy && copy && { copy: true }) };
  } catch { /* Storage is optional. */ }
  return { job: { check: '', minutes: 240 } };
}

export function rememberJob(project: string, { check, minutes }: JobInput, copy?: true) {
  try { localStorage.setItem(storageKey(project), JSON.stringify({ check: check.trim(), minutes, copy })); } catch { /* The next job starts empty. */ }
}

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** How the job of the newest reply stands, for one line. */
export function describeJob(job: ChatJob, running: boolean, asking: boolean) {
  const time = (at: number) => (new Date(at).toDateString() === new Date().toDateString() ? clock : day).format(at);
  if (running) return 'Job · ends by ' + time(job.until);
  if (job.retryAt) return 'Job paused · tries again at ' + time(job.retryAt);
  if (job.result === 'passed') return 'Job done · check passed';
  if (job.result === 'waiting') return 'Job waits for a background command';
  if (asking) return 'Job waits for your answer';
  return (job.result ? 'Job not done' : 'Job stopped') + ' · check not passed';
}
