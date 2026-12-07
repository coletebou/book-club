import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, FONTS, FONT_SCALES, type ReaderSettings, THEMES } from './epub/layout';
import { applyReadingFont, loadSettings, saveSettings } from './settings';

const KEY = 'bookclub:reader-settings';
const store = (value: unknown) => localStorage.setItem(KEY, typeof value === 'string' ? value : JSON.stringify(value));

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('reader settings', () => {
  it('are the defaults on a device that never saved any', () => {
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    // 'night' renamed to 'lucerna' (D121): the reading theme now carries the same name as the
    // app's own dark theme.
    expect(DEFAULT_SETTINGS).toEqual({ fontScale: 100, theme: 'lucerna', lineHeight: 1.6, font: 'serif' });
  });

  it('round-trip every combination the settings panel offers', () => {
    for (const fontScale of FONT_SCALES)
      for (const theme of Object.keys(THEMES) as ReaderSettings['theme'][])
        for (const lineHeight of [1.4, 1.6, 1.8])
          for (const font of Object.keys(FONTS) as ReaderSettings['font'][]) {
            const s = { fontScale, theme, lineHeight, font };
            saveSettings(s);
            expect(loadSettings()).toEqual(s);
          }
  });

  it.each([
    ['a font size the panel does not offer', { fontScale: 95 }, { fontScale: 100 }],
    ['a font size stored as text', { fontScale: '120' }, { fontScale: 100 }],
    ['a theme that no longer exists', { theme: 'dark' }, { theme: 'lucerna' }],
    ['a theme of the wrong type', { theme: 3 }, { theme: 'lucerna' }],
    ['a line height the panel does not offer', { lineHeight: 2 }, { lineHeight: 1.6 }],
    ['no line height', { lineHeight: null }, { lineHeight: 1.6 }],
    ['an unknown font', { font: 'comic-sans' }, { font: 'serif' }],
  ])('replace %s with its default and keep the rest', (_what, bad, fixed) => {
    const good: ReaderSettings = { fontScale: 150, theme: 'vellum', lineHeight: 1.4, font: 'publisher' };
    store({ ...good, ...bad });
    expect(loadSettings()).toEqual({ ...good, ...fixed });
  });

  it.each(['{not json', 'null', '42', '"night"', '[100, "night"]', '{}'])('are the defaults when what is stored is not settings (%s)', (raw) => {
    store(raw);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('are the defaults, and saving never fails, when storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Access denied', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(() => saveSettings({ ...DEFAULT_SETTINGS, fontScale: 120 })).not.toThrow();
  });

  // Regression (reader/settings.ts, loadSettings): themes and fonts were validated with `in`, which
  // also finds what every object inherits, so a stored "toString" came back as the theme and
  // readerCss wrote `background: undefined`. Fixed by validating with Object.hasOwn.
  it.each(['toString', 'constructor', '__proto__', 'hasOwnProperty'])('treat an inherited property name (%s) as an unknown theme or font', (name) => {
    store({ ...DEFAULT_SETTINGS, theme: name, font: name });
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it.each(['serif', 'sans', 'dyslexic', 'publisher'])('keep the %s face a reader chose, under the name it was stored by', (font) => {
    localStorage.setItem('bookclub:reader-settings', JSON.stringify({ fontScale: 110, theme: 'sepia', lineHeight: 1.8, font }));
    expect(loadSettings()).toEqual({ fontScale: 110, theme: 'sepia', lineHeight: 1.8, font });
  });
});

describe('the reading face outside the book’s pages (D371)', () => {
  const fetched = () => vi.mocked(fetch).mock.calls.map(([url]) => url);
  beforeEach(() => vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response()))));
  afterEach(() => vi.unstubAllGlobals());

  it('draws the read-along lines in the chosen face', () => {
    const root = document.createElement('div');
    applyReadingFont({ font: 'dyslexic' }, root);
    expect(root.style.getPropertyValue('--font-read')).toMatch(/^'OpenDyslexic', /);
    applyReadingFont({ font: 'sans' }, root);
    expect(root.style.getPropertyValue('--font-read')).toMatch(/^'Atkinson Hyperlegible Next Variable', /);
    applyReadingFont({ font: 'serif' }, root);
    expect(root.style.getPropertyValue('--font-read')).toMatch(/^'EB Garamond Variable', /);
  });

  it('leaves them in the app’s serif for the publisher’s faces, which are in the book’s files alone', () => {
    const root = document.createElement('div');
    applyReadingFont({ font: 'dyslexic' }, root);
    applyReadingFont({ font: 'publisher' }, root);
    expect(root.style.getPropertyValue('--font-read')).toBe('');
  });

  it('fetches every file of a face that is not installed with the app, so it is there offline', () => {
    applyReadingFont({ font: 'dyslexic' }, document.createElement('div'));
    expect(fetched()).toEqual(['/fonts/opendyslexic-latin-400-normal.woff2', '/fonts/opendyslexic-latin-400-italic.woff2', '/fonts/opendyslexic-latin-700-normal.woff2', '/fonts/opendyslexic-latin-700-italic.woff2']);
  });

  it('fetches nothing for the serif, which is installed, nor for the publisher’s', () => {
    applyReadingFont({ font: 'serif' }, document.createElement('div'));
    applyReadingFont({ font: 'publisher' }, document.createElement('div'));
    expect(fetched()).toEqual([]);
  });

  it('is quiet with no network: the choice is still made', () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
    const root = document.createElement('div');
    expect(() => applyReadingFont({ font: 'sans' }, root)).not.toThrow();
    expect(root.style.getPropertyValue('--font-read')).toMatch(/^'Atkinson Hyperlegible Next Variable', /);
  });
});
