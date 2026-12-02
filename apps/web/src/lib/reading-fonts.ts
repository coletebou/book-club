/**
 * The reading faces a reader can choose beside the book's serif (D371): a sans made to be told
 * apart letter by letter, and a face drawn for dyslexic readers. Self-hosted like every other face
 * (D117), SIL OFL 1.1 (public/fonts/LICENSE.md). One list of their files, read by the reader's
 * stylesheet (each section is its own document, D122), by the service worker, which keeps a chosen
 * face for reading offline instead of installing all of them for everyone (D247), and by the
 * setting that fetches them. No imports: the service worker loads this.
 */

const LATIN = 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';
const LATIN_EXT = 'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF';

interface Face {
  readonly file: string;
  readonly style: 'normal' | 'italic';
  readonly weight: string;
  readonly format: 'woff2' | 'woff2-variations';
  readonly range?: string;
}

export const READING_FACES = {
  sans: {
    family: 'Atkinson Hyperlegible Next Variable',
    faces: [
      { file: 'atkinson-hyperlegible-next-latin-ext-wght-normal.woff2', style: 'normal', weight: '200 800', format: 'woff2-variations', range: LATIN_EXT },
      { file: 'atkinson-hyperlegible-next-latin-wght-normal.woff2', style: 'normal', weight: '200 800', format: 'woff2-variations', range: LATIN },
      { file: 'atkinson-hyperlegible-next-latin-ext-wght-italic.woff2', style: 'italic', weight: '200 800', format: 'woff2-variations', range: LATIN_EXT },
      { file: 'atkinson-hyperlegible-next-latin-wght-italic.woff2', style: 'italic', weight: '200 800', format: 'woff2-variations', range: LATIN },
    ],
  },
  dyslexic: {
    family: 'OpenDyslexic',
    faces: [
      { file: 'opendyslexic-latin-400-normal.woff2', style: 'normal', weight: '400', format: 'woff2' },
      { file: 'opendyslexic-latin-400-italic.woff2', style: 'italic', weight: '400', format: 'woff2' },
      { file: 'opendyslexic-latin-700-normal.woff2', style: 'normal', weight: '700', format: 'woff2' },
      { file: 'opendyslexic-latin-700-italic.woff2', style: 'italic', weight: '700', format: 'woff2' },
    ],
  },
} as const satisfies Record<string, { family: string; faces: readonly Face[] }>;

/** A reading face kept on first use, not installed with the app. */
export type KeptFont = keyof typeof READING_FACES;

export function isKeptFont(font: string): font is KeptFont {
  return Object.hasOwn(READING_FACES, font);
}

/** The addresses of a face's files, every weight and style a book's text can ask for. */
export function readingFontFiles(font: KeptFont): string[] {
  return READING_FACES[font].faces.map((face) => `/fonts/${face.file}`);
}

/** The `@font-face` rules of a face, for a document that does not have the app's stylesheet. */
export function readingFontFaceCss(font: KeptFont): string {
  const { family, faces } = READING_FACES[font];
  return faces
    .map((face: Face) => `@font-face { font-family: '${family}'; font-style: ${face.style}; font-display: swap; font-weight: ${face.weight}; src: url(/fonts/${face.file}) format('${face.format}');${face.range ? ` unicode-range: ${face.range};` : ''} }`)
    .join('\n');
}

const KEPT_PATHS: ReadonlySet<string> = new Set((Object.keys(READING_FACES) as KeptFont[]).flatMap(readingFontFiles));

/** Whether a request's path is one of these files: the service worker keeps it from its first fetch. */
export function isReadingFontPath(pathname: string): boolean {
  return KEPT_PATHS.has(pathname);
}

/**
 * Fetch every file of a chosen face, so the service worker has all of it for reading offline: a
 * page asks only for the styles on it, and the first bold word on a train would otherwise be drawn
 * in another face, moving the lines and the page numbers with them. Quiet with no network: the
 * faces already kept still draw.
 */
export function keepReadingFont(font: KeptFont): void {
  if (typeof fetch !== 'function') return;
  for (const url of readingFontFiles(font)) void fetch(url).catch(() => undefined);
}
