import assert from "node:assert/strict";
import test from "node:test";
import { epochTimestampsIn, isoTimestampsIn } from "../src/sessions.ts";

// The scanners replace these two patterns. The tests hold them to the patterns' own results.
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g;
const EPOCH = /"(?:timestamp|startedAt|startTime|ts)"\s*:\s*(\d{13})\b/g;

function isoByPattern(text: string): string[] {
  return [...text.matchAll(ISO)].map((m) => m[0]);
}

function epochByPattern(text: string): number[] {
  return [...text.matchAll(EPOCH)].map((m) => Number(m[1]));
}

// A small fixed-seed generator, so a failure repeats.
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const PIECES = [
  "2026-12-06", "2025-01-31", "T", "T", "10:20:30", "23:59:59", ".123", ".4", ".", "Z", "+05:30", "-0530", "+05", "-08:00",
  ":", "-", "0", "7", "12", "2026", " ", "\n", "\t", " ", "x", "_", "e", "\"", ",", "{", "}",
  "\"timestamp\"", "\"startedAt\"", "\"startTime\"", "\"ts\"", "\"tsx\"", "timestamp",
  "1765000000000", "17650000000001", "176500000000", "1765000000000Z", "1765000000000_",
];

function pick(next: () => number, from: string[]): string {
  return from[Math.floor(next() * from.length)]!;
}

// Mostly near-timestamps: each part is usually right and sometimes wrong, then noise around them.
function randomText(next: () => number): string {
  const count = 1 + Math.floor(next() * 6);
  let text = "";
  for (let i = 0; i < count; i++) {
    const kind = next();
    if (kind < 0.4) {
      text += pick(next, ["", "1", "x", "\"", "-"]) +
        pick(next, ["2026-12-06", "2026-12-06", "2026-12-06", "2026-1-06", "2026_12-06", "026-12-06"]) +
        pick(next, ["T", "T", "T", "T", "t", " ", "TT"]) +
        pick(next, ["10:20:30", "10:20:30", "10:20:30", "10:20:3", "10-20-30", "10:20:30:40"]) +
        pick(next, ["", "", ".123", ".4", ".", ".x"]) +
        pick(next, ["Z", "Z", "+05:30", "-0530", "-08:00", "+05", "", "z", "+5:30", "-2026-12-06T11:22:33Z"]);
    } else if (kind < 0.7) {
      text += pick(next, ["\"timestamp\"", "\"startedAt\"", "\"startTime\"", "\"ts\"", "\"tsx\"", "timestamp", "\"Timestamp\""]) +
        pick(next, ["", "", " ", "\n\t", "\u00a0", "x"]) +
        pick(next, [":", ":", ":", "=", "::"]) +
        pick(next, ["", "", " ", "\n", "\""]) +
        pick(next, ["1765000000000", "1765000000000", "17650000000001", "176500000000", "17650000x0000"]) +
        pick(next, ["", ",", "}", " ", "Z", "_", "e3", ".5", "-"]);
    } else {
      text += pick(next, PIECES);
    }
  }
  return text;
}

test("ISO timestamps: plain cases", () => {
  assert.deepEqual(isoTimestampsIn('{"timestamp":"2026-12-06T10:20:30.123Z","x":"2026-12-06T10:20:30+05:30"}'),
    ["2026-12-06T10:20:30.123Z", "2026-12-06T10:20:30+05:30"]);
  assert.deepEqual(isoTimestampsIn("2026-12-06T10:20:30-0800 and 2026-12-06T10:20:30"), ["2026-12-06T10:20:30-0800"]);
  // A zone is required, a fraction needs a digit, and a longer digit run still holds a timestamp.
  assert.deepEqual(isoTimestampsIn("2026-12-06T10:20:30.Z 12026-12-06T10:20:30Z"), ["2026-12-06T10:20:30Z"]);
  assert.deepEqual(isoTimestampsIn("T"), []);
  assert.deepEqual(isoTimestampsIn(""), []);
});

test("millisecond timestamps: plain cases", () => {
  // Found key by key, so the order is not the order in the text.
  assert.deepEqual(epochTimestampsIn('{"timestamp": 1765000000000, "ts":1765000000001,"startTime" :\n1765000000002}').sort(),
    [1765000000000, 1765000000001, 1765000000002]);
  // 14 digits, 12 digits, a string value and another key are not millisecond times.
  assert.deepEqual(epochTimestampsIn('{"ts":17650000000001,"ts":176500000000,"ts":"1765000000000","tsx":1765000000000}'), []);
  assert.deepEqual(epochTimestampsIn('"startedAt":1765000000000'), [1765000000000]);
});

test("both scanners find exactly what the patterns find, on 40,000 generated texts", () => {
  const next = generator(20261206);
  let withIso = 0;
  let withEpoch = 0;
  for (let i = 0; i < 40_000; i++) {
    const text = randomText(next);
    const iso = isoByPattern(text);
    const epoch = epochByPattern(text);
    if (iso.length > 0) withIso++;
    if (epoch.length > 0) withEpoch++;
    assert.deepEqual(isoTimestampsIn(text), iso, JSON.stringify(text));
    assert.deepEqual([...epochTimestampsIn(text)].sort(), [...epoch].sort(), JSON.stringify(text));
  }
  // The generator must actually produce both kinds, or the comparison proves nothing.
  assert.ok(withIso > 1_000, `only ${withIso} texts held an ISO timestamp`);
  assert.ok(withEpoch > 1_000, `only ${withEpoch} texts held a millisecond timestamp`);
});
