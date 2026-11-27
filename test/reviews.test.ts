import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('first-download review prompt', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    localStorage.clear();
  });

  it('claims the prompt once, including after a page reload', async () => {
    const first = await import('../src/lib/reviews');
    expect(first.claimReviewPrompt()).toBe(true);
    expect(first.claimReviewPrompt()).toBe(false);
    vi.resetModules();
    const reloaded = await import('../src/lib/reviews');
    expect(reloaded.claimReviewPrompt()).toBe(false);
  });

  it('does not ask again when a previous visit already showed it', async () => {
    const reviews = await import('../src/lib/reviews');
    localStorage.setItem(reviews.REVIEW_PROMPT_KEY, '1');
    expect(reviews.claimReviewPrompt()).toBe(false);
  });

  it('does not break downloads or repeat in-session when storage is blocked', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const reviews = await import('../src/lib/reviews');
    expect(reviews.claimReviewPrompt()).toBe(true);
    expect(reviews.claimReviewPrompt()).toBe(false);
  });

  it('keeps the visit guard if writing storage fails', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    const reviews = await import('../src/lib/reviews');
    expect(reviews.claimReviewPrompt()).toBe(true);
    expect(reviews.claimReviewPrompt()).toBe(false);
  });

  it('maps review purpose values to labels and summarizes counts in canonical order', async () => {
    const reviews = await import('../src/lib/reviews');
    expect(reviews.reviewPurposeLabel('personal')).toBe('Personal project');
    expect(reviews.reviewPurposeLabel('brand')).toBe('Logo or brand');
    expect(reviews.reviewPurposeLabel('gift')).toBe('Gift');
    expect(reviews.reviewPurposeLabel('school')).toBe('School');
    expect(reviews.reviewPurposeLabel('other')).toBe('Something else');
    expect(reviews.reviewPurposeLabel(null)).toBeNull();
    expect(reviews.reviewPurposeLabel('invalid')).toBeNull();

    expect(reviews.summarizeReviewPurposes([
      { purpose: 'gift', count: 3 },
      { purpose: 'school', count: 1 },
      { purpose: null, count: 5 },
      { purpose: 'unknown', count: 2 },
    ])).toEqual([
      { value: 'personal', label: 'Personal project', count: 0 },
      { value: 'brand', label: 'Logo or brand', count: 0 },
      { value: 'gift', label: 'Gift', count: 3 },
      { value: 'school', label: 'School', count: 1 },
      { value: 'other', label: 'Something else', count: 0 },
    ]);
  });
});
