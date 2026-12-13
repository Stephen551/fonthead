import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';

function localQuery<T>(sql: string): T[] {
  const out = execFileSync(
    process.execPath,
    ['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', 'DB', '--local', '--json', '--command', sql],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(out) as [{ results: T[] }];
  return parsed[0]?.results ?? [];
}

function sqlEscape(value: string): string {
  return value.replace(/'/g, "''");
}

// Requires a disposable local database and ADMIN_EMAILS containing this test
// address. Never create a test admin or collect synthetic activity on production.
test('admin analytics separate member uploads, samples and admin testing', async ({ browser, baseURL }) => {
  const adminEmail = process.env.FH_TEST_ADMIN_EMAIL;
  test.skip(!adminEmail || !baseURL?.startsWith('http://localhost:'), 'Needs a local synthetic admin allowlist');
  const admin = await browser.newContext({ baseURL });
  const member = await browser.newContext({ baseURL });
  const anon = await browser.newContext({ baseURL });
  const suffix = crypto.randomUUID().slice(0, 8);
  const memberName = `Analytics member ${suffix}`;
  const headers = { origin: baseURL!, 'cf-connecting-ip': `analytics-${suffix}` };
  const password = `Synthetic-only-${suffix}-2026!`;
  const memberEmail = `analytics-${suffix}@example.test`;
  let memberCreated = false;
  let adminCreated = false;
  try {
    expect((await anon.request.get('/admin')).status()).toBe(404);
    const create = async (context: typeof admin, email: string, name: string) => {
      const response = await context.request.post('/api/auth/sign-up/email', { headers, data: { email, password, name } });
      expect(response.ok(), await response.text()).toBe(true);
    };
    await create(admin, adminEmail!, 'Analytics test admin'); adminCreated = true;
    await create(member, memberEmail, memberName); memberCreated = true;
    expect((await member.request.get('/admin')).status()).toBe(404);
    const event = async (context: typeof admin, name: string, source: string) => {
      const response = await context.request.post('/_actions/trackFunnel', { headers, data: { event: name, source } });
      expect(response.ok()).toBe(true);
    };
    await event(anon, 'build_ok', 'upload');
    await event(admin, 'build_ok', 'upload');
    await event(member, 'build_ok', 'sample');
    await event(member, 'build_ok', 'unknown'); // Old clients must not become upload builds.
    await event(member, 'build_ok', 'upload');
    await event(member, 'build_fail', 'upload');
    await event(member, 'download', 'upload');
    // A current client that could keep no session at all (ADR 0088). The bare
    // events above send no clientBuild, so they are filed as old_client.
    const gap = await anon.request.post('/_actions/trackFunnel', {
      headers, data: { event: 'download', source: 'upload', clientBuild: 'e2e', sessionReason: 'storage_unavailable' },
    });
    expect(gap.ok()).toBe(true);
    // Exercise both sources anonymously, from the actual maker through D1.
    const maker = await anon.newPage();
    await maker.addInitScript(() => localStorage.setItem('fh-maker-tour-seen', '1'));
    await maker.goto('/make');
    await maker.evaluate(() => { HTMLCanvasElement.prototype.toBlob = callback => callback(null); });
    await maker.getByRole('button', { name: 'color · flat', exact: true }).click();
    const waitForFailure = () => maker.waitForResponse(response =>
      response.url().includes('/_actions/trackFunnel') && response.request().postDataJSON()?.event === 'build_fail');
    const [sampleFailure] = await Promise.all([waitForFailure(), maker.getByRole('button', { name: 'try a sample sheet' }).click()]);
    expect(sampleFailure.ok()).toBe(true);
    await maker.getByRole('button', { name: 'monochrome', exact: true }).click();
    const [uploadFailure] = await Promise.all([waitForFailure(), maker.locator('#sheet-file').setInputFiles({
      name: 'private-sheet.png', mimeType: 'image/png', buffer: Buffer.from('invalid image'),
    })]);
    expect(uploadFailure.ok()).toBe(true);
    const page = await admin.newPage();
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    const dashboard = await page.goto('/admin?days=7');
    expect(dashboard?.headers()['cache-control']).toBe('private, no-store');
    await expect(page.getByRole('heading', { name: 'Is the maker working for people?' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Analytics & moderation', exact: true })).toBeVisible();
    await expect(page.getByText(/^Maker reviews · latest/)).toBeVisible();
    await expect(page.getByText(/^Bug reports · \d+ open/)).toBeVisible();
    const failures = page.locator('.failure-list li');
    await expect(failures.nth(0)).toContainText('Monochrome · Own sheet');
    await expect(failures.nth(0)).toContainText('could not read that image');
    await expect(failures.nth(1)).toContainText('Flat color · Sample sheet');
    await expect(failures.nth(1)).toContainText('sample sheet render failed');
    // The no-session count is broken down by reason, and the parts add up to it.
    const total = Number((await page.locator('[data-sessionless-count]').textContent())!.replace(/,/g, ''));
    const parts = Object.fromEntries(await page.locator('[data-sessionless-reason]').evaluateAll(els =>
      els.map(e => [e.getAttribute('data-sessionless-reason')!, Number(e.textContent!.replace(/,/g, ''))]))) as Record<string, number>;
    expect(parts.old_client).toBeGreaterThanOrEqual(1);
    expect(parts.storage_unavailable).toBeGreaterThanOrEqual(1);
    expect(Object.values(parts).reduce((n, c) => n + c, 0)).toBe(total);
    await expect(page.locator('[data-sessionless-reasons]')).toContainText('old client:');
    await expect(page.locator('[data-memory-fallback-count]')).toBeVisible();
    const activity = page.getByRole('region', { name: 'Member activity table', exact: true });
    const row = activity.getByRole('row').filter({ hasText: memberName });
    await expect(row).toBeVisible();
    expect(await row.getByRole('cell').allTextContents()).toEqual([new Date().toISOString().slice(0, 10), '1', '1', '1', '1', '—', '—']);
    await expect(page.locator('.member-panel')).toContainText(/Source recorded since \d{4}-\d{2}-\d{2}\. Earlier members show —\./);
    await expect(activity).not.toContainText('Analytics test admin');
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.locator('.analytics').screenshot({ path: test.info().outputPath(`analytics-${width}.png`) });
    }
    const period = page.getByRole('navigation', { name: 'Analytics period' });
    await period.getByRole('link', { name: '90 days' }).focus();
    await expect(period.getByRole('link', { name: '90 days' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(period.getByRole('link', { name: '90 days' })).toHaveAttribute('aria-current', 'page');
    await page.getByText('Daily events · 90 days', { exact: true }).click();
    await expect(page.getByRole('region', { name: 'Daily analytics table' }).locator('tbody tr')).toHaveCount(90);
    expect(errors).toEqual([]);
    const removed = await member.request.post('/_actions/deleteAccount', { headers, data: { confirm: 'DELETE' } });
    expect(removed.ok()).toBe(true); memberCreated = false;
    await page.reload();
    await expect(page.locator('.member-panel')).not.toContainText(memberName);
  } finally {
    if (memberCreated) await member.request.post('/_actions/deleteAccount', { headers, data: { confirm: 'DELETE' } });
    if (adminCreated) await admin.request.post('/_actions/deleteAccount', { headers, data: { confirm: 'DELETE' } });
    await Promise.all([admin.close(), member.close(), anon.close()]);
  }
});

test('first-touch member source tracking and admin review purpose counts', async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const adminEmail = process.env.FH_TEST_ADMIN_EMAIL;
  test.skip(!adminEmail || !baseURL?.startsWith('http://localhost:'), 'Needs a local synthetic admin allowlist');

  const suffix = crypto.randomUUID().slice(0, 8);
  const password = `Synthetic-source-${suffix}-2026!`;
  const headers = { origin: baseURL!, 'cf-connecting-ip': `source-${suffix}` };
  const createdContexts: { ctx: Awaited<ReturnType<typeof browser.newContext>>; email: string }[] = [];
  const reviewIds: string[] = [];

  type UserSourceRow = {
    email: string;
    referrer_host: string | null;
    landing_path: string | null;
    utm_source: string | null;
    utm_medium: string | null;
    utm_campaign: string | null;
    source_recorded_at: string | null;
  };
  const queryUserSource = (email: string) =>
    localQuery<UserSourceRow>(
      `SELECT email, referrer_host, landing_path, utm_source, utm_medium, utm_campaign, source_recorded_at
         FROM "user" WHERE email = '${sqlEscape(email)}'`,
    )[0];

  const signUpUi = async (
    page: Awaited<ReturnType<Awaited<ReturnType<typeof browser.newContext>>['newPage']>>,
    name: string,
    handle: string,
    email: string,
  ) => {
    await page.locator('#name').fill(name);
    await page.locator('#handle').fill(handle);
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(password);
    await page.locator('#create').click();
    await page.waitForURL('**/account', { timeout: 30_000 });
  };

  const trackMakeView = async (ctx: Awaited<ReturnType<typeof browser.newContext>>) => {
    const res = await ctx.request.post('/_actions/trackFunnel', {
      headers,
      data: { event: 'make_view', source: 'unknown' },
    });
    expect(res.ok()).toBe(true);
  };

  const cspViolations: string[] = [];
  const attachCspWatch = (page: Awaited<ReturnType<Awaited<ReturnType<typeof browser.newContext>>['newPage']>>) => {
    page.on('console', (msg) => {
      if (msg.text().toLowerCase().includes('content security policy')) cspViolations.push(msg.text());
    });
    page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`);
      });
    });
  };

  const adminCtx = await browser.newContext({ baseURL });
  try {
    // Check 5a: Admin account creation with a first-touch cookie must NOT record source.
    const adminPage = await adminCtx.newPage();
    attachCspWatch(adminPage);
    await adminPage.goto('/ai-font-generator?utm_source=admin-should-skip&x=1', {
      referer: 'https://external.example/admin-ref?q=1',
    });
    const adminSignUpRes = await adminCtx.request.post('/api/auth/sign-up/email', {
      headers,
      data: { email: adminEmail!, password, name: `Admin ${suffix}` },
    });
    expect(adminSignUpRes.ok(), await adminSignUpRes.text()).toBe(true);
    createdContexts.push({ ctx: adminCtx, email: adminEmail! });
    const adminRow = queryUserSource(adminEmail!);
    expect(adminRow).toMatchObject({
      referrer_host: null,
      landing_path: null,
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      source_recorded_at: null,
    });

    // Check 5b: Existing admin signing in from a fresh browser carrying UTM still records no source and clears browser storage.
    const adminFreshCtx = await browser.newContext({ baseURL });
    try {
      const afPage = await adminFreshCtx.newPage();
      attachCspWatch(afPage);
      await afPage.goto('/?utm_source=admin-signin-skip', { referer: 'https://external.example/from-blog' });
      await afPage.goto('/sign-in');
      await afPage.locator('#email').fill(adminEmail!);
      await afPage.locator('#password').fill(password);
      await afPage.locator('#signin').click();
      await afPage.waitForURL('**/account', { timeout: 30_000 });
      expect(await afPage.evaluate(() => localStorage.getItem('fh-first-touch-v1'))).toBeNull();
      expect(await afPage.evaluate(() => document.cookie.includes('fh_ft='))).toBe(false);
      expect(queryUserSource(adminEmail!)).toMatchObject({
        referrer_host: null,
        landing_path: null,
        utm_source: null,
        source_recorded_at: null,
      });
    } finally {
      await adminFreshCtx.close();
    }

    // Check 1: Fresh browser, land on /ai-font-generator?utm_source=test&x=1 with external referrer -> sign up.
    const ctx1 = await browser.newContext({ baseURL });
    const email1 = `src-first-${suffix}@example.test`;
    const handle1 = `src-first-${suffix}`;
    const p1 = await ctx1.newPage();
    attachCspWatch(p1);
    await p1.goto('/ai-font-generator?utm_source=test&x=1', { referer: 'https://external.example/article?secret=1' });
    await p1.goto('/sign-up');
    await signUpUi(p1, `First Touch ${suffix}`, handle1, email1);
    createdContexts.push({ ctx: ctx1, email: email1 });
    await trackMakeView(ctx1);
    const row1 = queryUserSource(email1);
    expect(row1).toMatchObject({
      referrer_host: 'external.example',
      landing_path: '/ai-font-generator',
      utm_source: 'test',
      utm_medium: '',
      utm_campaign: '',
    });
    expect(row1.source_recorded_at).toBeTruthy();

    // Check 2: Same flow, visit two more pages (/make, /faq) before sign-up -> stored values do not change.
    const ctx2 = await browser.newContext({ baseURL });
    const email2 = `src-multi-${suffix}@example.test`;
    const handle2 = `src-multi-${suffix}`;
    const p2 = await ctx2.newPage();
    attachCspWatch(p2);
    await p2.goto('/ai-font-generator?utm_source=test&x=1', { referer: 'https://external.example/post?q=2' });
    await p2.goto('/make');
    await p2.goto('/faq');
    await p2.goto('/sign-up');
    await signUpUi(p2, `Multi Page ${suffix}`, handle2, email2);
    createdContexts.push({ ctx: ctx2, email: email2 });
    await trackMakeView(ctx2);
    const row2 = queryUserSource(email2);
    expect(row2).toMatchObject({
      referrer_host: 'external.example',
      landing_path: '/ai-font-generator',
      utm_source: 'test',
      utm_medium: '',
      utm_campaign: '',
    });
    expect(row2.source_recorded_at).toBeTruthy();

    // Check 3: Land with no referrer and no UTM, sign up -> table renders 'direct'.
    const ctx3 = await browser.newContext({ baseURL });
    const email3 = `src-direct-${suffix}@example.test`;
    const handle3 = `src-direct-${suffix}`;
    const p3 = await ctx3.newPage();
    attachCspWatch(p3);
    await p3.goto('/');
    await p3.goto('/sign-up');
    await signUpUi(p3, `Direct Member ${suffix}`, handle3, email3);
    createdContexts.push({ ctx: ctx3, email: email3 });
    await trackMakeView(ctx3);
    const row3 = queryUserSource(email3);
    expect(row3).toMatchObject({
      referrer_host: '',
      landing_path: '/',
      utm_source: '',
      utm_medium: '',
      utm_campaign: '',
    });
    expect(row3.source_recorded_at).toBeTruthy();

    // Check 4 + 8a: Pre-existing member (null source fields) renders '—', and signing in from a fresh browser with utm_source leaves source null.
    const ctxPre = await browser.newContext({ baseURL });
    const emailPre = `src-pre-${suffix}@example.test`;
    const preName = `Preexisting ${suffix}`;
    const preRes = await ctxPre.request.post('/api/auth/sign-up/email', {
      headers,
      data: { email: emailPre, password, name: preName },
    });
    expect(preRes.ok(), await preRes.text()).toBe(true);
    createdContexts.push({ ctx: ctxPre, email: emailPre });
    await trackMakeView(ctxPre);
    expect(queryUserSource(emailPre)).toMatchObject({
      referrer_host: null,
      landing_path: null,
      utm_source: null,
      source_recorded_at: null,
    });

    // 8a: Existing member signs in from a fresh browser carrying utm_source -> source fields stay null.
    const ctxReturn = await browser.newContext({ baseURL });
    try {
      const pr = await ctxReturn.newPage();
      attachCspWatch(pr);
      await pr.goto('/?utm_source=should-not-overwrite', { referer: 'https://external.example/later' });
      await pr.goto('/sign-in');
      await pr.locator('#email').fill(emailPre);
      await pr.locator('#password').fill(password);
      await pr.locator('#signin').click();
      await pr.waitForURL('**/account', { timeout: 30_000 });
      expect(queryUserSource(emailPre)).toMatchObject({
        referrer_host: null,
        landing_path: null,
        utm_source: null,
        utm_medium: null,
        utm_campaign: null,
        source_recorded_at: null,
      });
    } finally {
      await ctxReturn.close();
    }

    // Check 8b: Sign-up with a malformed first-touch value succeeds and leaves source fields null.
    const ctxBad = await browser.newContext({ baseURL });
    const emailBad = `src-bad-${suffix}@example.test`;
    const handleBad = `src-bad-${suffix}`;
    await ctxBad.addCookies([{ name: 'fh_ft', value: '%7Bmalformed-json', url: baseURL! }]);
    const pBad = await ctxBad.newPage();
    attachCspWatch(pBad);
    await pBad.goto('/sign-up');
    await signUpUi(pBad, `Malformed Cookie ${suffix}`, handleBad, emailBad);
    createdContexts.push({ ctx: ctxBad, email: emailBad });
    await trackMakeView(ctxBad);
    expect(queryUserSource(emailBad)).toMatchObject({
      referrer_host: null,
      landing_path: null,
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      source_recorded_at: null,
    });

    // Check 7 (admin side): submit a review + set purpose='gift', verify admin shows Gift next to review and increments count.
    await adminPage.goto('/admin?days=7');
    const beforeGiftCount = Number(
      (await adminPage.locator('[data-purpose-count="gift"] dd').textContent())?.trim() || '0',
    );
    const giftReviewId = crypto.randomUUID();
    reviewIds.push(giftReviewId);
    const reviewHeaders = { origin: baseURL!, 'cf-connecting-ip': `admin-rev-${suffix}` };
    expect(
      (
        await ctx1.request.post('/_actions/submitMakerReview', {
          headers: reviewHeaders,
          data: { id: giftReviewId, rating: 5, message: `e2e gift review ${suffix}`, allowPublic: false },
        })
      ).ok(),
    ).toBe(true);
    expect(
      (
        await ctx1.request.post('/_actions/setMakerReviewPurpose', {
          headers: reviewHeaders,
          data: { id: giftReviewId, purpose: 'gift' },
        })
      ).ok(),
    ).toBe(true);

    // Reload /admin and verify every row in the Member adoption table + review purpose display + caveat.
    await adminPage.reload();
    const activity = adminPage.getByRole('region', { name: 'Member activity table', exact: true });
    const checkSourceCells = async (label: string, expectedCameFrom: string, expectedFirstPage: string) => {
      const cells = await activity.getByRole('row').filter({ hasText: label }).getByRole('cell').allTextContents();
      expect(cells.slice(-2)).toEqual([expectedCameFrom, expectedFirstPage]);
    };
    await checkSourceCells(`@${handle1}`, 'test', '/ai-font-generator');
    await checkSourceCells(`@${handle2}`, 'test', '/ai-font-generator');
    await checkSourceCells(`@${handle3}`, 'direct', '/');
    await checkSourceCells(`@preexisting-${suffix}`, '—', '—');
    await checkSourceCells(`@${handleBad}`, '—', '—');
    await expect(adminPage.locator('.member-panel')).toContainText(
      /Source recorded since \d{4}-\d{2}-\d{2}\. Earlier members show —\./,
    );

    const reviewCard = adminPage.locator(`article[data-review-id="${giftReviewId}"]`);
    await expect(reviewCard).toContainText('5/5');
    await expect(reviewCard).toContainText('Gift');
    const afterGiftCount = Number(
      (await adminPage.locator('[data-purpose-count="gift"] dd').textContent())?.trim() || '0',
    );
    expect(afterGiftCount).toBe(beforeGiftCount + 1);
    expect(cspViolations).toEqual([]);
  } finally {
    for (const id of reviewIds) {
      localQuery(`DELETE FROM maker_reviews WHERE id = '${sqlEscape(id)}'`);
    }
    for (const entry of createdContexts.reverse()) {
      await entry.ctx.request.post('/_actions/deleteAccount', { headers, data: { confirm: 'DELETE' } }).catch(() => {});
      await entry.ctx.close();
    }
  }
});
