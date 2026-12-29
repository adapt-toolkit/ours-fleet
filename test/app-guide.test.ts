import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.doUnmock('../src/version.js'); vi.resetModules(); });

it.each([
  ['3.0.0-nightly.66', 'https://app.ours.network/nightly/llms.txt'],
  ['3.0.0', 'https://app.ours.network/llms.txt'],
])('uses the %s release channel for both agent help and CLI documentation', async (version, expected) => {
  vi.resetModules();
  vi.doMock('../src/version.js', () => ({ VERSION: version }));
  const { APP_GUIDE_URL } = await import('../src/app-guide.js');
  const { AI_DOCS } = await import('../src/docs.js');
  expect(APP_GUIDE_URL).toBe(expected);
  expect(AI_DOCS).toContain(`Source of truth: ${expected}.`);
  if (version.includes('-nightly.')) expect(AI_DOCS).not.toContain('https://app.ours.network/llms.txt');
});
