/// <reference lib="esnext.temporal" />
import type { Context, Hono } from 'hono';
import { every } from 'hono/combine';
import { compress } from 'hono/compress';
import { nextOccurrence, RuntimeError, type PilotRuntime } from '@starbayhq/pilot-core';
import { listedRoutineGroups, messageLimit, serviceNamePattern, type Routine, type RoutineSchedule } from '@starbayhq/pilot-core/contracts';
import { bool, int, lit, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import { body, boundedText, compileRequest, expectedModel, jsonBody, offline, uuid, workspaceRevision } from './request.ts';

const timezone = boundedText(1, 128, true);
const scheduleFields = union([
  obj({ kind: lit('once'), localTime: boundedText(0, 32), timezone }),
  obj({ kind: lit('cron'), expression: boundedText(0, 128, true), timezone })
]);
const positive = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const preview = compileRequest(union([scheduleFields, obj({
  schedule: scheduleFields, routine: opt(obj({ conversationId: str({ pattern: '^[1-9][0-9]{0,15}$' }), id: uuid, revision: positive }))
})]));
const routine = {
  name: boundedText(1, 160, true), prompt: boundedText(1, messageLimit), schedule: scheduleFields,
  expectedNextRunAt: opt(positive),
  condition: opt(obj({ kind: lit('service'), name: str({ pattern: serviceNamePattern.source }), scope: opt(oneOf(['system', 'user'])) }))
};
const createRoutine = compileRequest(obj({ ...routine, id: opt(uuid), workspaceRevision, expectedModel, offline }));
const revision = opt(positive);
const replaceRoutine = compileRequest(obj({ ...routine, revision, offline }));
const pause = compileRequest(obj({ paused: bool(), revision, offline }));
const runNow = compileRequest(obj({ revision, offline, requestId: opt(uuid) }));

function trimSchedule(input: RoutineSchedule): RoutineSchedule {
  const timezone = input.timezone.trim();
  return input.kind === 'cron' ? { ...input, timezone, expression: input.expression.trim() } : { ...input, timezone };
}

/** The scheduler's UTC offset in minutes at each time. A browser's timezone data can be older or newer. */
function utcOffsets(timezone: string, times: (number | undefined | null)[]) {
  const offsets: Record<number, number> = {};
  try {
    for (const at of times) {
      if (at != null) offsets[at] = Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(timezone).offsetNanoseconds / 60_000_000_000;
    }
  } catch (error) {
    // Keep saved times available in both the list and the editor if this host lost the timezone.
    if (error instanceof RangeError) return undefined;
    throw error;
  }
  return offsets;
}

function withOffsets(item: Routine): Routine {
  const runs = [item.lastRun, ...(item.previousRuns ?? [])].map(run => run?.scheduledAt);
  return { ...item, utcOffsets: utcOffsets(item.schedule.timezone, [item.nextRunAt, item.lastCheck?.checkedAt, ...runs]) };
}

function routineList(c: Context, items: object[]) {
  // The scheduler's clock can differ from both the browser's and a proxy's Date header.
  c.header('X-Pilot-Now', String(Date.now()));
  return jsonBody(c, items);
}

export function mountRoutines(api: Hono, runtime: PilotRuntime) {
  // Keep onError outside compression. Its small JSON replies have no Content-Length.
  api.get('/routines', every(compress(), async (c: Context) => {
    const groups = await runtime.routines.listAll(c.req.raw.signal);
    const shown = c.req.query('listed') === '1' ? listedRoutineGroups(groups) : groups;
    return routineList(c, shown.map(group => ({ ...group, routines: group.routines.map(withOffsets) })));
  }));
  api.post('/routines/preview', async c => {
    const request = await body(c, preview);
    const input = trimSchedule('kind' in request ? request : request.schedule);
    const ref = 'kind' in request ? undefined : request.routine;
    const now = Date.now();
    const { nextRunAt, serverNow, stored } = ref
      ? await runtime.routines.preview(ref.conversationId, ref.id, ref.revision, input)
      : { nextRunAt: nextOccurrence(input, now), serverNow: now, stored: false };
    const following: number[] = [];
    if (input.kind === 'cron' && !stored) {
      following.push(nextOccurrence(input, nextRunAt));
      following.push(nextOccurrence(input, following[0]));
    }
    return c.json({ nextRunAt, ...(following.length && { following }),
      ...(!('kind' in request) && { serverNow, utcOffsets: utcOffsets(input.timezone, [nextRunAt, ...following]) }) });
  });
  const routines = api.basePath('/conversations/:id/routines');
  routines.get('/', every(compress(), async (c: Context) => routineList(c, (await runtime.routines.list(c.req.param('id')!)).map(withOffsets))));
  routines.post('/', async c => {
    const { id, schedule, workspaceRevision, expectedModel, offline, expectedNextRunAt, ...input } = await body(c, createRoutine);
    return c.json(withOffsets(await runtime.routines.create(c.req.param('id'), { ...input, schedule: trimSchedule(schedule) }, id, workspaceRevision,
      { expectedModel, offline, expectedNextRunAt })), 201);
  });
  routines.put('/:routine', async c => {
    const { revision, offline, schedule, expectedNextRunAt, ...input } = await body(c, replaceRoutine);
    return c.json(withOffsets(await runtime.routines.edit(c.req.param('id'), c.req.param('routine'), { ...input, schedule: trimSchedule(schedule) },
      revision, { offline, expectedNextRunAt })));
  });
  routines.patch('/:routine', async c => {
    const { paused, revision, offline } = await body(c, pause);
    return c.json(withOffsets(await runtime.routines.setPaused(c.req.param('id'), c.req.param('routine'), paused, revision, { offline })));
  });
  routines.post('/:routine/run', async c => {
    const { revision, offline, requestId } = await body(c, runNow);
    return c.json(withOffsets(await runtime.routines.run(c.req.param('id'), c.req.param('routine'), revision, { offline, requestId })), 202);
  });
  routines.delete('/:routine', async c => {
    const value = c.req.query('revision');
    if (value !== undefined && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      throw new RuntimeError(400, 'Invalid routine revision.');
    }
    await runtime.routines.remove(c.req.param('id'), c.req.param('routine'), value === undefined ? undefined : Number(value));
    return c.json({ ok: true });
  });
}
