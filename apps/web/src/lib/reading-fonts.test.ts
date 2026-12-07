import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isReadingFontPath, readingFontFaceCss, readingFontFiles } from './reading-fonts';

const WEB = path.resolve(__dirname, '..', '..');

describe('the reading faces a reader can choose (D371)', () => {
  // The files as they are named on disk: a rename that left the list behind would send every
  // reader of that face to a 404, and the page to another font.
  const SANS = [
    '/fonts/atkinson-hyperlegible-next-latin-ext-wght-normal.woff2',
    '/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2',
    '/fonts/atkinson-hyperlegible-next-latin-ext-wght-italic.woff2',
    '/fonts/atkinson-hyperlegible-next-latin-wght-italic.woff2',
  ];
  const DYSLEXIC = ['/fonts/opendyslexic-latin-400-normal.woff2', '/fonts/opendyslexic-latin-400-italic.woff2', '/fonts/opendyslexic-latin-700-normal.woff2', '/fonts/opendyslexic-latin-700-italic.woff2'];

  it('lists every weight and style of each face, and each file is served from this origin', () => {
    expect(readingFontFiles('sans')).toEqual(SANS);
    expect(readingFontFiles('dyslexic')).toEqual(DYSLEXIC);
    for (const url of [...SANS, ...DYSLEXIC]) expect(existsSync(path.join(WEB, 'public', url)), url).toBe(true);
  });

  it('declares the same files inside a section of the book as the app’s own stylesheet does outside it', () => {
    const shell = readFileSync(path.join(WEB, 'src/styles/fonts.css'), 'utf8');
    for (const url of [...SANS, ...DYSLEXIC]) expect(shell, url).toContain(`url(${url})`);
    expect(readingFontFaceCss('dyslexic')).toContain("font-family: 'OpenDyslexic'; font-style: italic; font-display: swap; font-weight: 700; src: url(/fonts/opendyslexic-latin-700-italic.woff2) format('woff2');");
    expect(readingFontFaceCss('sans')).toContain("font-family: 'Atkinson Hyperlegible Next Variable'; font-style: normal; font-display: swap; font-weight: 200 800; src: url(/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2) format('woff2-variations');");
    // No address on another origin: the faces are self-hosted (D117).
    expect(readingFontFaceCss('sans') + readingFontFaceCss('dyslexic')).not.toMatch(/url\((?!\/fonts\/)/);
  });

  it('are kept by the service worker on first use, and no other font is', () => {
    for (const url of [...SANS, ...DYSLEXIC]) expect(isReadingFontPath(url), url).toBe(true);
    // The faces every screen uses are installed with the app instead (D247).
    expect(isReadingFontPath('/fonts/eb-garamond-latin-wght-normal.woff2')).toBe(false);
    expect(isReadingFontPath('/fonts/cinzel-latin-400-normal.woff2')).toBe(false);
    expect(isReadingFontPath('/media/editions/x/file')).toBe(false);
    expect(isReadingFontPath('/fonts/opendyslexic-latin-400-normal.woff2/../../api/session')).toBe(false);
  });

  it('are left out of the install, which every device downloads', () => {
    const config = readFileSync(path.join(WEB, 'vite.config.ts'), 'utf8');
    expect(config).toContain("'fonts/atkinson-hyperlegible-next-*.woff2'");
    expect(config).toContain("'fonts/opendyslexic-*.woff2'");
    // Half a megabyte of faces most readers never choose, against an install budget of one (D247).
    expect(existsSync(path.join(WEB, 'public/fonts/opendyslexic-latin-400-normal.woff2'))).toBe(true);
  });
});
