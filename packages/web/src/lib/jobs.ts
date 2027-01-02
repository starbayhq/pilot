import type { ChatJob, JobInput } from '@starbayhq/pilot-core/contracts';
import type { Draft } from './attachments';

export const jobLimits = [[60, '1 hour'], [240, '4 hours'], [720, '12 hours'], [1440, '24 hours']] as const;
export const costLimits = [1, 5, 20, 50] as const;
const storageKey = (project: string) => 'pilot.job:' + import.meta.env.BASE_URL + ':' + project;

/** A new job starts with what the last one in its project had. Trust is a choice for each job. */
export function newJob(project: string, canCopy: boolean): Pick<Draft, 'job' | 'copy'> {
  try {
    const { check, minutes, dollars, copy } = JSON.parse(localStorage.getItem(storageKey(project)) ?? '{}');
    if (typeof check === 'string' && jobLimits.some(([limit]) => limit === minutes)) return { job: { check, minutes, ...(costLimits.includes(dollars) && { dollars }) }, ...(canCopy && copy && { copy: true }) };
  } catch { /* Storage is optional. */ }
  return { job: { check: '', minutes: 240 } };
}

export function rememberJob(project: string, { check, minutes, dollars }: JobInput, copy?: true) {
  try { localStorage.setItem(storageKey(project), JSON.stringify({ check: check.trim(), minutes, dollars, copy })); } catch { /* The next job starts empty. */ }
}

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const dollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
/** How long a job took and what it cost. A plan or a model without a known price costs nothing here. */
function spent({ ms, cost }: ChatJob) {
  const minutes = Math.round((ms ?? 0) / 60_000), hours = Math.floor(minutes / 60);
  return (ms === undefined ? '' : ' · ' + (hours ? `${hours} h ${minutes % 60} min` : minutes ? minutes + ' min' : 'under a minute'))
    + (cost && cost >= .005 ? ' · ' + dollars.format(cost) : '');
}

/** How the job of the newest reply stands, for one line. */
export function describeJob(job: ChatJob, running: boolean, asking: boolean) {
  const time = (at: number) => (new Date(at).toDateString() === new Date().toDateString() ? clock : day).format(at);
  if (running) return 'Job · ends by ' + time(job.until);
  if (job.retryAt) return 'Job paused · tries again at ' + time(job.retryAt);
  if (job.result === 'passed') return 'Job done · check passed' + spent(job);
  if (job.result === 'waiting') return 'Job waits for a background command';
  if (asking) return 'Job waits for your answer';
  return (job.overBudget ? 'Job ended at its cost limit' : job.result ? 'Job not done' : 'Job stopped') + ' · check not passed' + spent(job);
}
