import webConfig from '../../apps/web/vite.config.ts';

// D315, D319 and D321. Count commits only in the separate performance build.
const readers = new Map([
  ['/src/reader/EpubReader.tsx', 'EpubReader'],
  ['/src/reader/PdfReader.tsx', 'PdfReader'],
  ['/src/pages/BookPage.tsx', 'BookPage'],
]);

export default {
  ...webConfig,
  plugins: [
    ...(webConfig.plugins ?? []),
    {
      name: 'profile-reader-commits',
      enforce: 'pre',
      transform(source, id) {
        if (id.endsWith('/src/player/ListenPage.tsx')) {
          const comments = source.includes('  const placed = (comments ?? [])') ? 'comments' : 'comments.data';
          const placement = `  const placed = (${comments} ?? [])`;
          if (source.split(placement).length !== 2) throw new Error('Cannot instrument the scrubber marks');
          return source.replace(placement, `  globalThis.__recordScrubberMarks?.((${comments} ?? []).length);
${placement}`);
        }
        for (const [file, name] of readers) {
          if (!id.endsWith(file)) continue;
          const declaration = new RegExp(`^export (?:default )?function ${name}\\([^\\n]*\\) \\{$`, 'm');
          if (!declaration.test(source)) throw new Error(`Cannot instrument the ${name} declaration`);
          const instrumented = source.replace(declaration, (signature) =>
            signature + `\n  useReaderProbeEffect(() => { globalThis.__recordPlaybackViewCommit?.(${JSON.stringify(name)}); });`);
          return "import { useLayoutEffect as useReaderProbeEffect } from 'react';\n" + instrumented;
        }
      },
    },
  ],
};
