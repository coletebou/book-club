#!/usr/bin/env node
/**
 * Writes the fixtures `src/cal/speech-end.test.ts` runs the hands-free end-of-speech detector over (D273):
 * 20 spoken questions to Cal with pauses inside them, as 8 kHz mono WAV files (8-bit mu-law, which keeps the set near half a megabyte) plus `manifest.json`.
 *   node scripts/make-speech-end-fixtures.mjs [out-dir]
 *
 * The voices are eSpeak NG's synthetic voices, so no person's recording is in the repo and nothing is
 * paid for. Each clause is synthesised alone, trimmed to where it is louder than 1% of full scale, and the
 * clauses are joined with digital silence of exactly the pause the table below names. The files hold only the
 * speech and its inner pauses: the test adds the room before and after (seeded noise), so the pauses are the
 * known truth and the room is the same on every run. Needs `espeak-ng` and `sox` on the PATH; the committed
 * files need neither.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RATE = 8000;
const EDGE = 0.01; // a clause starts and ends where it is first and last louder than this
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] ?? path.join(here, '..', 'src', 'cal', 'speech-end-fixtures'));

// [voice, words per minute, pitch, speech level (rms of the voiced samples; 0.1 is a normal voice once the browser's
// automatic gain control has acted, 0.05 a quiet one), clauses and the pause (ms) after each].
// Pauses run from 300 to 900 ms and each longest pause is spread across that range: six fixtures pause
// at most 500 ms, six at most 700, four up to 900 and four do not pause at all.
const UTTERANCES = [
  ['en-us', 150, 50, 0.09, [['Who is the narrator talking to']]],
  ['en-gb', 160, 45, 0.07, [['Stop']]],
  ['en-us+f3', 155, 55, 0.12, [['What does the letter in chapter four say']]],
  ['en-gb-x-rp', 145, 40, 0.08, [['Is the stranger on the road the same man as before']]],
  ['en-us', 150, 50, 0.10, [['What happened at the lighthouse', 300], ['when the storm came in']]],
  ['en-gb+f2', 165, 60, 0.06, [['Remind me who owns the house', 350], ['at the top of the hill']]],
  ['en-us+m3', 140, 35, 0.14, [['Why did she leave', 400], ['before the wedding']]],
  ['en-gb-scotland', 155, 50, 0.09, [['Can you tell me', 450], ['what the old man meant', 300], ['by that last line']]],
  ['en-us+f4', 150, 65, 0.05, [['Where were they', 500], ['when the bell started to ring']]],
  ['en-gb-x-rp+m2', 160, 45, 0.16, [['Does the captain know', 350], ['about the letter', 500], ['hidden in the boat']]],
  ['en-us', 145, 50, 0.10, [['Who gave her the key', 550], ['at the start of the story']]],
  ['en-gb', 170, 55, 0.08, [['What was the name', 600], ['of the ship that sank']]],
  ['en-us+f3', 150, 60, 0.12, [['Why does he keep going back', 650], ['to the garden behind the church']]],
  ['en-gb+m7', 155, 40, 0.07, [['Is it true that she lied', 400], ['to her sister', 700], ['about the money']]],
  ['en-us+m3', 150, 45, 0.11, [['Tell me again', 700], ['who the doctor was working for']]],
  ['en-gb-x-rp', 150, 50, 0.13, [['So the two brothers', 500], ['never met', 650], ['before the fire']]],
  ['en-us', 155, 55, 0.09, [['What is the book trying to say', 750], ['about forgiveness']]],
  ['en-gb-scotland+f2', 150, 50, 0.06, [['How does the story end', 800], ['for the girl with the red coat']]],
  ['en-us+f4', 145, 60, 0.12, [['Wait', 850], ['who was at the door']]],
  ['en-gb', 150, 45, 0.08, [['I think I missed something', 600], ['in the part with the river', 900], ['can you go over it']]],
];

function synth(text, voice, wpm, pitch) {
  const wav = execFileSync('espeak-ng', ['-v', voice, '-s', String(wpm), '-p', String(pitch), '--stdout', `${text}.`], { maxBuffer: 1 << 26 });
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
const manifest = [];
UTTERANCES.forEach(([voice, wpm, pitch, level, clauses], index) => {
  const id = `u${String(index + 1).padStart(2, '0')}`;
  const parts = clauses.map(([text]) => synth(text, voice, wpm, pitch));
  const gaps = clauses.map(([, gap]) => gap ?? 0);
  const total = parts.reduce((sum, p) => sum + p.length, 0) + gaps.reduce((sum, g) => sum + Math.round((g * RATE) / 1000), 0);
  const samples = new Float64Array(total);
  const speech = [];
  let at = 0;
  parts.forEach((part, i) => {
    samples.set(part, at);
    speech.push({ startMs: Math.round((at * 1000) / RATE), endMs: Math.round(((at + part.length) * 1000) / RATE) });
    at += part.length + Math.round((gaps[i] * RATE) / 1000);
  });
  // Scale so the loudness of the speech itself (not the pauses) is the level named above.
  let energy = 0;
  let voiced = 0;
  for (const s of samples) if (s !== 0) { energy += s * s; voiced += 1; }
  const gain = level / Math.sqrt(energy / voiced);
  for (let i = 0; i < samples.length; i += 1) samples[i] *= gain;
  writeFileSync(path.join(out, `${id}.wav`), wavBytes(samples));
  manifest.push({ id, voice, wordsPerMinute: wpm, pitch, level, text: clauses.map(([t]) => t).join(' / '), speech, pausesMs: gaps.slice(0, -1) });
});
writeFileSync(path.join(out, 'manifest.json'), `${JSON.stringify({ rate: RATE, utterances: manifest }, null, 1)}\n`);
