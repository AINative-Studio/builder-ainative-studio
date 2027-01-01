import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// public/ad-pixels.js is a plain script, so run its source against a fake window.
const source = readFileSync(join(process.cwd(), 'public/ad-pixels.js'), 'utf8');

type Call = unknown[];
function run(hostname: string, nav: Record<string, unknown> = {}, zone = 'America/Los_Angeles') {
  const scripts: string[] = [];
  const win = {
    location: { hostname, pathname: '/' },
    history: { pushState: () => undefined, replaceState: () => undefined },
    addEventListener: () => undefined,
  } as Record<string, any>;
  const doc = { createElement: () => ({}), head: { appendChild: (s: { src: string }) => scripts.push(s.src) } };
  vi.spyOn(Intl, 'DateTimeFormat').mockReturnValue({ resolvedOptions: () => ({ timeZone: zone }) } as never);
  new Function('window', 'document', 'navigator', source)(win, doc, nav);
  const calls = {
    meta: () => Array.from(win.fbq.queue as ArrayLike<Call>, (a) => Array.from(a)),
    roku: () => Array.from(win.rkp.queue as ArrayLike<Call>, (a) => Array.from(a)),
    openai: () => Array.from(win.oaiq.q as ArrayLike<Call>, (a) => Array.from(a)),
    reddit: () => Array.from(win.rdt.callQueue as ArrayLike<Call>, (a) => Array.from(a)),
  };
  return { win, scripts, calls };
}

describe('ad-pixels.js', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('loads all four pixels and one page view each on the live site', () => {
    const { scripts, calls } = run('builder.ainative.studio');
    expect(scripts).toHaveLength(4);
    expect(calls.meta()).toContainEqual(['track', 'PageView']);
    expect(calls.roku().some((c) => c[1] === 'PAGE_VIEW')).toBe(true);
    expect(calls.openai().some((c) => c[1] === 'page_viewed')).toBe(true);
    expect(calls.reddit()).toContainEqual(['track', 'PageVisit']);
  });

  it('reports a signup to every platform with one shared event ID', () => {
    const { win, calls } = run('builder.ainative.studio');
    win.adConvert('signup', { eventId: 'e1' });
    const names = { lead: ['Lead', 'LEAD', 'lead_created', 'Lead'], signup: ['CompleteRegistration', 'SIGN_UP', 'registration_completed', 'SignUp'] }['signup'];
    expect(calls.meta()).toContainEqual(['track', names[0], {}, { eventID: 'e1' }]);
    expect(calls.roku().some((c) => c[1] === names[1])).toBe(true);
    expect(calls.openai()).toContainEqual(['measure', names[2], { type: 'customer_action' }, { event_id: 'e1' }]);
    expect(calls.reddit()).toContainEqual(['track', names[3], { conversionId: 'e1' }]);
  });

  it('leaves Meta out when the page already reported to it', () => {
    const { win, calls } = run('builder.ainative.studio');
    win.adConvert('signup', { skipMeta: true });
    expect(calls.meta().some((c) => c[1] === 'CompleteRegistration')).toBe(false);
    expect(calls.reddit().some((c) => c[1] === 'SignUp')).toBe(true);
  });

  it.each([
    ['another host', 'localhost', {}, 'America/Los_Angeles'],
    ['an automated browser', 'builder.ainative.studio', { webdriver: true }, 'America/Los_Angeles'],
    ['Global Privacy Control', 'builder.ainative.studio', { globalPrivacyControl: true }, 'America/Los_Angeles'],
    ['a European time zone', 'builder.ainative.studio', {}, 'Europe/Berlin'],
  ])('loads nothing for %s', (_name, host, nav, zone) => {
    const { win, scripts } = run(host, nav, zone);
    expect(scripts).toHaveLength(0);
    expect(win.adConvert).toBeUndefined();
  });
});
