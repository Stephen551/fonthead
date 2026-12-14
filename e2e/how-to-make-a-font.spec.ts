import { test, expect } from '@playwright/test';

// The "how to make a font" page: its reviewed copy renders with the copy's
// exact metadata and heading outline, the drawings and structured data are in
// place, it links to the three ways and the maker, and it is in the sitemap.

test('the how-to-make-a-font page renders its copy and routes to the maker', async ({ page }) => {
  await page.goto('/how-to-make-a-font');
  await expect(page).toHaveTitle('How to Make a Font: 3 Free Ways · fonthead.dev');
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    'content',
    'How to make a font from an alphabet sheet: have AI draw it, write it by hand, or bring your own image. Free in your browser, no account needed.',
  );
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', /\/how-to-make-a-font$/);

  // the copy's outline: one H1, its H2s in order, the questions as H3s
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('How to make a font');
  await expect(page.locator('#main h2')).toHaveText([
    'What an alphabet sheet is',
    '1. Have AI draw the alphabet',
    '2. Write the alphabet by hand',
    '3. Use an alphabet image you already have',
    'Drop, build, download',
    'The files you get',
    'Your font, your license',
    'Questions',
  ]);
  await expect(page.locator('#main h3')).toHaveText([
    'Is it free to make a font?',
    'Do I need to know how to draw?',
    'Can I make a font on my phone?',
    'Can I make a font from a logo or a single word?',
    'Does my image leave my computer?',
  ]);

  // step numbers are drawn by CSS, never part of the text
  const firstStep = page.locator('.htm-steps li').first();
  await expect(firstStep).toHaveText(/^Pick a sheet style/);

  // every drawing has an accessible description
  await expect(page.locator('#main figure[role="img"][aria-label]')).toHaveCount(6);

  // the BreadcrumbList + FAQPage JSON-LD; the FAQ mirrors the visible questions
  const ld = await page.locator('script[type="application/ld+json"]').allTextContents();
  const nodes = ld.flatMap((t) => [JSON.parse(t)].flat()) as { '@type'?: string; mainEntity?: { name: string }[] }[];
  expect(nodes.map((n) => n['@type'])).toEqual(expect.arrayContaining(['BreadcrumbList', 'FAQPage']));
  const faq = nodes.find((n) => n['@type'] === 'FAQPage')!;
  expect(faq.mainEntity!.map((q) => q.name)).toEqual(await page.locator('#main h3').allTextContents());

  // the copy's links, with their exact text
  const main = page.locator('#main');
  const links: [string, string][] = [
    ['See the AI font generator →', '/ai-font-generator'],
    ['See the handwriting steps →', '/handwriting'],
    ['See image to font →', '/image-to-font'],
    ['font maker', '/make'],
    ['Read about font licensing →', '/licenses'],
    ['Browse the font library →', '/'],
    ['blank alphabet grid', '/grid.png'],
  ];
  for (const [name, href] of links) {
    await expect(main.getByRole('link', { name, exact: true })).toHaveAttribute('href', href);
  }
  await expect(main.getByRole('link', { name: 'Make your font →', exact: true })).toHaveAttribute('href', '/make');

  await main.getByRole('link', { name: 'Open the font maker →', exact: true }).click();
  await page.waitForURL('**/make');
});

test('the how-to-make-a-font page is in the sitemap', async ({ page }) => {
  const sitemap = await (await page.request.get('/sitemap.xml')).text();
  expect(sitemap).toContain('/how-to-make-a-font</loc>');
});

test('the how-to-make-a-font page is linked from the home footer and the other landing pages', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('footer').getByRole('link', { name: 'how to make a font', exact: true })).toHaveAttribute('href', '/how-to-make-a-font');
  for (const from of ['/handwriting', '/image-to-font', '/ai-font-generator', '/font-template']) {
    await page.goto(from);
    await expect(page.locator('footer').locator('a[href="/how-to-make-a-font"]'), from).toHaveCount(1);
  }
});
