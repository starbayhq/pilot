import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { authenticate } from './actions.ts';
import { test } from './harness.ts';

test.use({ extensions: 'add = ["probe"]\nmodules.probe = ' + JSON.stringify(resolve('tests/browser/fixtures/shared-runtime.ts')) });

test('the production launcher shares Pi with configured host modules', async ({ request, harness }) => {
  const api = await authenticate(request, harness);
  const response = await request.get(api + '/extensions/probe/count', { headers: { Origin: harness.origin } });
  await expect(response).toBeOK();
  expect(await response.json()).toBe(1);
});
