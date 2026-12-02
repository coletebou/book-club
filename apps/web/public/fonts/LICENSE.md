# Self-hosted fonts

All six faces are SIL Open Font License 1.1, Latin and Latin Extended subsets only (no
Cyrillic, Greek or Vietnamese glyph files are shipped), vendored from the `@fontsource`
packages named in `apps/web/package.json` so the app serves them from its own origin:

- `eb-garamond-latin*.woff2` — EB Garamond (The EB Garamond Project Authors).
- `cinzel-latin-*.woff2` — Cinzel (Natanael Gama).
- `italianno-latin-400-normal.woff2` — Italianno (Sabrina Mariela Lopez).
- `jetbrains-mono-latin-wght-normal.woff2` — JetBrains Mono (JetBrains s.r.o.).
- `atkinson-hyperlegible-next-latin*.woff2` — Atkinson Hyperlegible Next (The Atkinson Hyperlegible
  Next Project Authors, for the Braille Institute), the reader's sans (D371).
- `opendyslexic-latin-*.woff2` — OpenDyslexic (Abbie Gonzalez; "OpenDyslexic" is a Reserved Font
  Name), the reader's dyslexia-friendly face (D371). Its package has a Latin subset only.

The files are the packages' own, unmodified. The OFL lets them be bundled with software under any
licence (this app's is AGPL-3.0); the fonts themselves stay under the OFL.

See `apps/web/src/styles/fonts.css` for the `@font-face` rules. Full OFL text:
http://scripts.sil.org/OFL
