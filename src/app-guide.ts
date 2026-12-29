import { VERSION } from './version.js';

/** Help must describe the same app channel as the installed Fleet release. */
export function appGuideUrl(version: string): string {
  return `https://app.ours.network/${version.includes('-nightly.') ? 'nightly/' : ''}llms.txt`;
}

export const APP_GUIDE_URL = appGuideUrl(VERSION);
