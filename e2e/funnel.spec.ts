import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';

// Reads the local D1 the dev server writes to (as admin-analytics.spec does).
function localQuery<T>(sql: string): T[] {
  const out = execFileSync(
    process.execPath,
    ['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', 'DB', '--local', '--json', '--command', sql],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(out) as [{ results: T[] }];
  return parsed[0]?.results ?? [];
}

type Payload = { event?: string; sessionId?: string; clientBuild?: string; sessionReason?: string };

// Collect every trackFunnel payload the page sends.
function collectPayloads(page: Page): Payload[] {
  const payloads: Payload[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/_actions/trackFunnel')) payloads.push(req.postDataJSON() as Payload);
  });
  return payloads;
}

// Sample sheet -> build -> download otf, the shortest full maker visit.
async function sampleBuildDownload(page: Page) {
  await page.getByRole('button', { name: 'try a sample sheet', exact: true }).click();
  await expect(page.getByRole('button', { name: 'download otf' })).toBeVisible({ timeout: 60_000 });
  await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'download otf' }).click()]);
}

// Skip the maker onboarding modal so it does not block the flow.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('fh-maker-tour-seen', '1');
    } catch {
      /* private mode */
    }
  });
});

// The funnel instrument panel. Asserts at the wire: the maker fires the
// anonymous counters for view, sample, build, and download, and the action
// rejects junk events (so the table can only ever hold the known enum).

test('the maker fires funnel events through its happy path', async ({ page }) => {
  test.setTimeout(120_000);
  const events: string[] = [];
  const sources: { event?: string; source?: string }[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/_actions/trackFunnel')) {
      try {
        const body = req.postDataJSON() as { event?: string; meta?: string };
        sources.push(req.postDataJSON());
        events.push(`${body.event}${body.meta ? ':' + body.meta : ''}`);
      } catch {
        /* non-JSON */
      }
    }
  });

  await page.goto('/make');
  await page.getByRole('button', { name: 'try a sample sheet', exact: true }).click();
  await expect(page.getByRole('button', { name: 'download otf' })).toBeVisible({ timeout: 60_000 });
  await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'download otf' }).click()]);
  await expect.poll(() => events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(4);

  expect(events).toContain('make_view');
  expect(events).toContain('sample_try');
  expect(events.some((e) => e.startsWith('build_ok:mono'))).toBe(true);
  expect(events).toContain('download:otf');
  expect(sources).toContainEqual(expect.objectContaining({ event: 'build_ok', source: 'sample' }));
  expect(sources).toContainEqual(expect.objectContaining({ event: 'download', source: 'sample' }));
});

test('the funnel action rejects unknown events', async ({ page }) => {
  await page.goto('/');
  const res = await page.request.post('/_actions/trackFunnel', {
    data: { event: 'made_up_event' },
  });
  expect(res.status()).toBe(400);
  const invalidSource = await page.request.post('/_actions/trackFunnel', {
    data: { event: 'build_ok', source: 'arbitrary-private-filename' },
  });
  expect(invalidSource.status()).toBe(400);
  const ok = await page.request.post('/_actions/trackFunnel', {
    data: { event: 'make_view' },
  });
  expect(ok.status()).toBe(200);
});

test('an uploaded sheet marks its build and download as upload activity', async ({ page }) => {
  test.setTimeout(120_000);
  const payloads: Record<string, unknown>[] = [];
  page.on('request', req => {
    if (req.url().includes('/_actions/trackFunnel')) payloads.push(req.postDataJSON());
  });
  await page.goto('/make');
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/graffiti-variation-1.png');
  await expect(page.getByRole('button', { name: 'download woff2', exact: true })).toBeVisible({ timeout: 90_000 });
  await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'download woff2', exact: true }).click()]);
  await expect.poll(() => payloads.some(p => p.event === 'download')).toBe(true);
  expect(payloads).toContainEqual(expect.objectContaining({ event: 'build_ok', source: 'upload' }));
  expect(payloads).toContainEqual(expect.objectContaining({ event: 'download', source: 'upload', meta: 'woff2' }));
  for (const payload of payloads) expect(Object.keys(payload).every(key => ['event', 'source', 'meta', 'sessionId', 'firstPage', 'referrer', 'clientBuild', 'sessionReason'].includes(key))).toBe(true);
});

// ADR 0088 (a): track() works out the session as each event is sent, so the
// maker never depends on app.ts having started it, nor on a value from mount.
test('every maker event carries a session ID even after the stored session is gone', async ({ page }) => {
  test.setTimeout(120_000);
  const payloads = collectPayloads(page);
  await page.goto('/make');
  await expect.poll(() => payloads.some((p) => p.event === 'make_view')).toBe(true);
  // Wipe the stored session after the maker has mounted.
  await page.evaluate(() => sessionStorage.removeItem('fh-analytics-session-v1'));
  const fromMount = payloads.length;
  await sampleBuildDownload(page);
  await expect.poll(() => payloads.some((p) => p.event === 'download')).toBe(true);
  for (const p of payloads) {
    expect(p.sessionId, `${p.event} has a session ID`).toMatch(/^[0-9a-f-]{36}$/);
    expect(p.clientBuild, `${p.event} has a clientBuild`).toBeTruthy();
    expect(p.sessionReason).toBeUndefined();
  }
  // After the wipe, the events share the one new session the maker created itself.
  const after = new Set(payloads.slice(fromMount).map((p) => p.sessionId));
  expect(after.size).toBe(1);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('fh-analytics-session-v1')!).id)).toBe([...after][0]);
});

// ADR 0088 (b): with sessionStorage unusable, the page keeps one in-memory ID,
// so the visit still groups into one session row.
test('a browser that blocks sessionStorage still groups its maker visit into one session', async ({ page, baseURL }) => {
  test.skip(!baseURL?.startsWith('http://localhost:'), 'Reads the local D1');
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const payloads = collectPayloads(page);
  await page.goto('/make');
  await sampleBuildDownload(page);
  await expect.poll(() => payloads.some((p) => p.event === 'download')).toBe(true);
  expect(errors).toEqual([]);

  const ids = new Set(payloads.map((p) => p.sessionId));
  expect(ids.size).toBe(1);
  const id = [...ids][0]!;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  for (const p of payloads) {
    expect(p.sessionReason, `${p.event} reason`).toBe('memory_fallback');
    expect(p.clientBuild).toBeTruthy();
  }
  // Wait for the last event to land, then read the session row from D1.
  await page.waitForTimeout(500);
  const rows = localQuery<Record<string, number | string>>(
    `SELECT make_view_count, sample_try_count, build_ok_count, download_count FROM analytics_sessions WHERE session_id = '${id}'`,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toEqual(expect.objectContaining({
    make_view_count: payloads.filter((p) => p.event === 'make_view').length,
    sample_try_count: 1,
    download_count: 1,
  }));
  expect(Number(rows[0].build_ok_count)).toBeGreaterThanOrEqual(1);
});

test('a session uploading accents-serif-georgia records Reader ran 1, Reader used 1 and Built with blanks 1', async ({ page, baseURL }) => {
  test.skip(!baseURL?.startsWith('http://localhost:'), 'Reads the local D1');
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    try {
      localStorage.removeItem('fh-analytics-exclude');
      localStorage.removeItem('fh-gen-charset');
      localStorage.removeItem('fh-gen-charset-supplement');
      localStorage.removeItem('fh-test-reader-shadow');
    } catch {
      /* private mode */
    }
  });
  const payloads = collectPayloads(page);
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/accents-serif-georgia.png');
  await expect(page.getByRole('button', { name: 'download otf', exact: true })).toBeVisible({ timeout: 150_000 });
  await expect.poll(() => payloads.some((p) => p.event === 'blank_build'), { timeout: 15_000 }).toBe(true);

  const ids = new Set(payloads.map((p) => p.sessionId).filter(Boolean));
  expect(ids.size).toBe(1);
  const id = [...ids][0]!;
  expect(payloads.filter((p) => p.event === 'reader_run')).toHaveLength(1);
  expect(payloads.filter((p) => p.event === 'reader_applied')).toHaveLength(1);
  expect(payloads.filter((p) => p.event === 'blank_build')).toHaveLength(1);
  // None of the four events carries meta or detail fields.
  for (const p of payloads.filter((x) => ['reader_run', 'reader_applied', 'blank_hold', 'blank_build'].includes(x.event ?? ''))) {
    expect((p as Record<string, unknown>).meta).toBeUndefined();
    expect((p as Record<string, unknown>).failure).toBeUndefined();
  }

  await page.waitForTimeout(500);
  const rows = localQuery<Record<string, number | string>>(
    `SELECT reader_run_count, reader_applied_count, blank_hold_count, blank_build_count FROM analytics_sessions WHERE session_id = '${id}'`,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toEqual({
    reader_run_count: 1,
    reader_applied_count: 1,
    blank_hold_count: 0,
    blank_build_count: 1,
  });
});

// ADR 0107: filling blanks is counted once per uploaded sheet, on the first build
// after it, by kind only.
test('filling blanks and building records one fill and its kinds, and nothing that was typed', async ({ page, baseURL }) => {
  test.skip(!baseURL?.startsWith('http://localhost:'), 'Reads the local D1');
  test.setTimeout(240_000);
  const payloads = collectPayloads(page) as (Payload & { meta?: string })[];
  const fills = () => payloads.filter((p) => p.event?.startsWith('blank_fill')).map((p) => `${p.event}:${p.meta}`);
  const built = () => payloads.filter((p) => p.event === 'build_ok').length;
  await page.goto('/make');
  await page.locator('#sheet-file').waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator('#sheet-file').setInputFiles('e2e/fixtures/corpus/accents-serif-georgia.png');
  await expect.poll(built, { timeout: 150_000 }).toBe(1);
  await page.getByRole('button', { name: 'name the blanks', exact: true }).click();
  await page.keyboard.type('ÁÀ?');
  for (const n of [2, 3]) {
    await page.getByRole('button', { name: 'build without the blank characters', exact: true }).click();
    await expect.poll(built, { timeout: 150_000 }).toBe(n);
  }
  await expect.poll(fills).toEqual(['blank_fill:some', 'blank_fill_kind:accent', 'blank_fill_kind:symbol']);
  for (const p of payloads.filter((x) => x.event?.startsWith('blank_fill'))) {
    expect(Object.keys(p).filter((k) => !['event', 'meta', 'source', 'sessionId', 'firstPage', 'referrer', 'clientBuild'].includes(k))).toEqual([]);
  }
  await page.waitForTimeout(500);
  const rows = localQuery<Record<string, number>>(
    `SELECT build_ok_count, blank_build_count, blank_fill_count FROM analytics_sessions WHERE session_id = '${payloads[0].sessionId}'`,
  );
  expect(rows).toEqual([{ build_ok_count: 3, blank_build_count: 3, blank_fill_count: 1 }]);
});
