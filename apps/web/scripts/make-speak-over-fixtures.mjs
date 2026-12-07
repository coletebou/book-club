#!/usr/bin/env node
/**
 * Writes the fixtures `src/cal/speak-over.test.ts` runs the hands-free speak-to-interrupt detector over (D361):
 * ten spoken replies of Cal's (`cal01..cal10`) and ten things a listener might say over one (`you01..you10`), as
 * 8 kHz mono WAV files (8-bit mu-law, which keeps the set near half a megabyte) plus `manifest.json`.
 *   node scripts/make-speak-over-fixtures.mjs [out-dir]
 *
 * The voices are eSpeak NG's synthetic voices, so no person's recording is in the repo and nothing is paid for.
 * The files hold only the speech, trimmed to where it is first and last louder than 1% of full scale. The test
 * builds each run's microphone signal (Cal's audio leaking in through a seeded room response, the room's noise,
 * the listener's voice at a known moment), so the truth of every run is known to the sample and is the same on
 * every machine. Needs `espeak-ng` and `sox` on the PATH; the committed files need neither.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RATE = 8000;
const EDGE = 0.01;
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] ?? path.join(here, '..', 'src', 'cal', 'speak-over-fixtures'));

// [voice, words per minute, pitch, level (rms of the voiced samples), text]. Cal's replies are about 6 s of three
// sentences at 0.15, a text-to-speech voice at the level a player sends it; the listener's phrases run from 0.05
// (a quiet voice after the browser's automatic gain control) to 0.16 (a loud one).
const CAL = [
  ['en-us+m3', 150, 45, 0.15, 'The narrator never says who wrote the letter. She only says it arrived on a Tuesday, in the rain. You are right that the stranger on the road feels familiar.'],
  ['en-gb', 155, 50, 0.15, 'Chapter four ends with the captain reading the map aloud. Nobody on the boat answers him. The silence is where the book turns.'],
  ['en-us+f3', 150, 55, 0.15, 'The lighthouse keeper is the only one who knew about the storm. He tells the girl to go home, and she does not. That choice is what the rest of the book follows.'],
  ['en-gb-x-rp', 145, 40, 0.15, 'So far the brothers have not met. Their paths cross twice, once at the market and once at the church, and neither of them notices.'],
  ['en-us', 155, 50, 0.15, 'The doctor is working for the family, not for the town. That is why he keeps visiting the house at the top of the hill. I will not say more than that, since you have not reached it.'],
  ['en-gb+f2', 150, 60, 0.15, 'The ship that sank is named in chapter two. Its name comes back at the very end, painted on a small wooden boat. It is a quiet echo and easy to miss.'],
  ['en-us+m3', 145, 35, 0.15, 'She leaves before the wedding because of what she read in the garden. The book lets you guess what it was. By chapter nine, you will not have to.'],
  ['en-gb-scotland', 155, 50, 0.15, 'The old man means that a promise made to a dead person cannot be released. It is a line about duty, and about how long a family can carry one.'],
  ['en-us+f4', 150, 65, 0.15, 'They were on the bridge when the bell started to ring. Everyone ran toward the sound except the two of them. That tells you what they already knew.'],
  ['en-gb+m7', 150, 40, 0.15, 'The book ends on forgiveness, but not an easy one. The girl with the red coat takes the key back and leaves the door open. What she does next is left to you.'],
];
const YOU = [
  ['en-us', 150, 50, 0.09, 'Wait'],
  ['en-gb', 160, 45, 0.07, 'Stop'],
  ['en-us+f3', 155, 55, 0.12, 'Hold on a second'],
  ['en-gb-x-rp', 145, 40, 0.08, 'Actually, who is the narrator'],
  ['en-us+m3', 150, 50, 0.14, 'No, I meant chapter two'],
  ['en-gb+f2', 165, 60, 0.06, 'Cal, stop talking'],
  ['en-us+f4', 150, 65, 0.05, 'Sorry, can you say that again'],
  ['en-gb-scotland', 155, 50, 0.09, 'That is not what I asked'],
  ['en-us', 145, 50, 0.16, 'Wait, go back'],
  ['en-gb', 150, 45, 0.10, 'Skip that, what happened next'],
];

function synth(text, voice, wpm, pitch) {
  const wav = execFileSync('espeak-ng', ['-v', voice, '-s', String(wpm), '-p', String(pitch), '--stdout', text], { maxBuffer: 1 << 26 });
  const raw = execFileSync('sox', ['-t', 'wav', '-', '-r', String(RATE), '-b', '16', '-c', '1', '-t', 'raw', '-e', 'signed-integer', '-'], { input: wav, maxBuffer: 1 << 26 });
  const samples = new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1);
  const edge = EDGE * 32768;
  let from = 0;
  let to = samples.length;
  while (from < to && Math.abs(samples[from]) < edge) from += 1;
  while (to > from && Math.abs(samples[to - 1]) < edge) to -= 1;
  return Float64Array.from(samples.subarray(from, to), (s) => s / 32768);
}

/** G.711 mu-law: 8 bits per sample, close to 13 bits of range at the loud end. */
function muLaw(sample) {
  let s = Math.max(-32767, Math.min(32767, Math.round(sample * 32768)));
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  s = Math.min(s, 32635) + 0x84;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent -= 1;
  return ~(sign | (exponent << 4) | ((s >> (exponent + 3)) & 0x0f)) & 0xff;
}

function wavBytes(samples) {
  const data = Buffer.from(Array.from(samples, muLaw));
  const head = Buffer.alloc(58);
  head.write('RIFF', 0);
  head.writeUInt32LE(50 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(18, 16);
  head.writeUInt16LE(7, 20); // mu-law
  head.writeUInt16LE(1, 22); // mono
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE, 28);
  head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34);
  head.writeUInt16LE(0, 36); // no extra format bytes
  head.write('fact', 38);
  head.writeUInt32LE(4, 42);
  head.writeUInt32LE(samples.length, 46);
  head.write('data', 50);
  head.writeUInt32LE(data.length, 54);
  return Buffer.concat([head, data]);
}

mkdirSync(out, { recursive: true });
const manifest = { rate: RATE, cal: [], listener: [] };
for (const [kind, rows, prefix] of [['cal', CAL, 'cal'], ['listener', YOU, 'you']]) {
  rows.forEach(([voice, wpm, pitch, level, text], index) => {
    const id = `${prefix}${String(index + 1).padStart(2, '0')}`;
    const samples = synth(text, voice, wpm, pitch);
    // Scale so the loudness of the speech itself (not the gaps between words) is the level named above.
    let energy = 0;
    let voiced = 0;
    for (const s of samples) if (Math.abs(s) > EDGE) { energy += s * s; voiced += 1; }
    const gain = level / Math.sqrt(energy / voiced);
    for (let i = 0; i < samples.length; i += 1) samples[i] *= gain;
    writeFileSync(path.join(out, `${id}.wav`), wavBytes(samples));
    manifest[kind].push({ id, voice, wordsPerMinute: wpm, pitch, level, text, durationMs: Math.round((samples.length * 1000) / RATE) });
  });
}
writeFileSync(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
