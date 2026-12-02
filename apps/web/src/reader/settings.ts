import { isKeptFont, keepReadingFont } from '../lib/reading-fonts';
import { DEFAULT_SETTINGS, FONTS, FONT_SCALES, type ReaderSettings, THEMES } from './epub/layout';

const KEY = 'bookclub:reader-settings';

/** Reader settings live on the device (they depend on the screen and the reader's eyes). */
export function loadSettings(): ReaderSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<ReaderSettings>;
    return {
      fontScale: FONT_SCALES.includes(parsed.fontScale as (typeof FONT_SCALES)[number]) ? parsed.fontScale! : DEFAULT_SETTINGS.fontScale,
      theme: typeof parsed.theme === 'string' && Object.hasOwn(THEMES, parsed.theme) ? parsed.theme : DEFAULT_SETTINGS.theme,
      lineHeight: [1.4, 1.6, 1.8].includes(parsed.lineHeight ?? 0) ? parsed.lineHeight! : DEFAULT_SETTINGS.lineHeight,
      font: typeof parsed.font === 'string' && Object.hasOwn(FONTS, parsed.font) ? parsed.font : DEFAULT_SETTINGS.font,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: ReaderSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // storage full or disabled: settings last for this visit
  }
}

/**
 * The reading face outside the book's pages (D371): the read-along lines, in the player and in Now
 * in this book, are the book's words too, and are drawn in the face its reader chose
 * (`--font-read`, app.css). The publisher's faces are in the book's own files and not here, so
 * that choice leaves the lines in the app's serif. A chosen face that is not installed with the app
 * is fetched whole, to be there offline. Called as the app starts and whenever the choice changes.
 */
export function applyReadingFont(settings: Pick<ReaderSettings, 'font'>, root: HTMLElement = document.documentElement): void {
  const stack = FONTS[settings.font].stack;
  if (stack) root.style.setProperty('--font-read', stack);
  else root.style.removeProperty('--font-read');
  if (isKeptFont(settings.font)) keepReadingFont(settings.font);
}
