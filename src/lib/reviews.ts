export const REVIEW_PROMPT_KEY = 'fh-maker-review-prompted-v1';
export const REVIEW_PUBLIC_PERMISSION = 'You may show my rating and review publicly on Fonthead, without my name.';

export const REVIEW_PURPOSES = [
  { value: 'personal', label: 'Personal project' },
  { value: 'brand', label: 'Logo or brand' },
  { value: 'gift', label: 'Gift' },
  { value: 'school', label: 'School' },
  { value: 'other', label: 'Something else' },
] as const;

export const REVIEW_PURPOSE_VALUES = ['personal', 'brand', 'gift', 'school', 'other'] as const;
export type ReviewPurpose = (typeof REVIEW_PURPOSE_VALUES)[number];

export const REVIEW_PURPOSE_LABELS: Record<ReviewPurpose, string> = {
  personal: 'Personal project',
  brand: 'Logo or brand',
  gift: 'Gift',
  school: 'School',
  other: 'Something else',
};

export function reviewPurposeLabel(purpose: string | null | undefined): string | null {
  if (!purpose) return null;
  return purpose in REVIEW_PURPOSE_LABELS ? REVIEW_PURPOSE_LABELS[purpose as ReviewPurpose] : null;
}

export function summarizeReviewPurposes(rows: { purpose: string | null; count: number }[]) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.purpose && row.purpose in REVIEW_PURPOSE_LABELS) {
      counts.set(row.purpose, (counts.get(row.purpose) ?? 0) + row.count);
    }
  }
  return REVIEW_PURPOSES.map(({ value, label }) => ({
    value,
    label,
    count: counts.get(value) ?? 0,
  }));
}

// Storage is best-effort: private browsing must never block a font download.
// The module guard also prevents repeated prompts if localStorage is unavailable.
let promptedThisVisit = false;
export function claimReviewPrompt(): boolean {
  if (promptedThisVisit) return false;
  promptedThisVisit = true;
  try {
    if (localStorage.getItem(REVIEW_PROMPT_KEY)) return false;
    localStorage.setItem(REVIEW_PROMPT_KEY, '1');
  } catch {
    // Keep the in-memory guard when the browser refuses persistent storage.
  }
  return true;
}
