import { test, expect } from '@playwright/test';

// The font template page: its reviewed copy renders with the copy's exact
// metadata and heading outline, the seven-row sheet is the copy's text line
// for line, it links to the grid, the prompt and the maker, and it is in the
// sitemap.

test('the font template page renders its copy and routes to the maker', async ({ page }) => {
  await page.goto('/font-template');
  await expect(page).toHaveTitle('Font Template: Printable Grid or AI Sheet · fonthead.dev');
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    'content',
    'Get a font template two ways: print the blank alphabet grid and fill it in by hand, or have AI draw the sheet from a prompt. Then turn it into a real font.',
  );
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', /\/font-template$/);

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('A font template you can print or generate');
  await expect(page.locator('#main h2')).toHaveText([
    'The printable font template',
    'The AI template: a prompt that draws the sheet',
    'What a finished font sheet looks like',
    'Which template to use',
    'Turn your template into a font',
    'Questions',
  ]);
  await expect(page.locator('#main h3')).toHaveText([
    'Does it cost anything?',
    'Which characters does the template cover?',
    'Do I have to fill in the grid by hand?',
    "Can I use an image that isn't an alphabet sheet?",
    'Does my sheet get uploaded?',
  ]);

  // the seven-row sheet is the copy's code block, line for line
  const sheet = (await page.locator('.ftp-sheet--full').textContent())!.split('\n');
  expect(sheet).toHaveLength(7);
  expect(sheet[0]).toBe('A B C D E F G H I J K L M');
  expect(sheet[6]).toBe('{ } ; : \' " , . < > / \\ |');

  // step numbers are drawn by CSS, never part of the text
  await expect(page.locator('.ftp-steps li').first()).toHaveText(/^Pick a sheet style/);
  await expect(page.locator('#main figure[role="img"][aria-label]')).toHaveCount(4);

  // the BreadcrumbList + FAQPage JSON-LD; the FAQ mirrors the visible questions
  const ld = await page.locator('script[type="application/ld+json"]').allTextContents();
  const nodes = ld.flatMap((t) => [JSON.parse(t)].flat()) as { '@type'?: string; mainEntity?: { name: string }[] }[];
  expect(nodes.map((n) => n['@type'])).toEqual(expect.arrayContaining(['BreadcrumbList', 'FAQPage']));
  const faq = nodes.find((n) => n['@type'] === 'FAQPage')!;
  expect(faq.mainEntity!.map((q) => q.name)).toEqual(await page.locator('#main h3').allTextContents());

  // the copy's links, with their exact text
  const main = page.locator('#main');
  const grid = main.getByRole('link', { name: 'Download the blank grid', exact: true });
  await expect(grid).toHaveAttribute('href', '/grid.png');
  expect((await page.request.get('/grid.png')).headers()['content-type']).toContain('image/png');
  const links: [string, string][] = [
    ['See the handwriting steps →', '/handwriting'],
    ['Get the prompt →', '/ai-font-generator'],
    ['image to font', '/image-to-font'],
  ];
  for (const [name, href] of links) {
    await expect(main.getByRole('link', { name, exact: true }).first()).toHaveAttribute('href', href);
  }
  const makers = main.getByRole('link', { name: 'Open the font maker →', exact: true });
  await expect(makers).toHaveCount(2);
  await makers.first().click();
  await page.waitForURL('**/make');
});

test('the font template page is in the sitemap', async ({ page }) => {
  const sitemap = await (await page.request.get('/sitemap.xml')).text();
  expect(sitemap).toContain('/font-template</loc>');
});

test('the font-template page is linked from the home footer and the other landing pages', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('footer').getByRole('link', { name: 'a font template', exact: true })).toHaveAttribute('href', '/font-template');
  for (const from of ['/handwriting', '/image-to-font', '/ai-font-generator', '/how-to-make-a-font']) {
    await page.goto(from);
    await expect(page.locator('footer').locator('a[href="/font-template"]'), from).toHaveCount(1);
  }
});
