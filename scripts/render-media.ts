import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestApp, type TestCell } from "tui";
import { createDemoStore } from "../src/demo-data.ts";
import { computeSessionAnalytics } from "../src/stats.ts";
import { createVrelUi } from "../src/ui/app.ts";

const COLS = 122;
const ROWS = 33;
const WIDTH = 1920;
const HEIGHT = 1080;

interface CellItem {
  x: number;
  y: number;
  w: number;
  text: string;
  fg: string;
  bg: string;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
}

interface CapturedFrame {
  kind: "intro" | "tui" | "outro";
  durationSec: number;
  accentMode: "cyan" | "coral" | "mint" | "paper";
  captionKey?: string;
  captionText?: string;
  titleLine?: string;
  typedCmd?: string;
  cursorVisible?: boolean;
  fadeAlpha?: number;
  cells?: CellItem[];
  termBg?: string;
  binaryMb?: string;
  startupMs?: string;
  saveStillAs?: string;
}

function resolveColor(c: TestCell["fg"], fallback: string): string {
  if (typeof c === "string") {
    return c === "default" ? fallback : c;
  }
  return fallback;
}

function snapshotCells(app: ReturnType<typeof createTestApp>, defaultFg: string, defaultBg: string): CellItem[] {
  const out: CellItem[] = [];
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const cell = app.cell(x, y);
      if (cell.text === "") continue;
      let fg = resolveColor(cell.fg, defaultFg);
      let bg = resolveColor(cell.bg, defaultBg);
      if (cell.inverse) {
        const tmp = fg;
        fg = bg;
        bg = tmp;
      }
      const next = x + 1 < COLS ? app.cell(x + 1, y) : null;
      const w = next && next.text === "" ? 2 : 1;
      if (cell.text === " " && bg === defaultBg && !cell.underline) continue;
      out.push({
        x,
        y,
        w,
        text: cell.text,
        fg,
        bg,
        bold: cell.bold,
        dim: cell.dim,
        italic: cell.italic,
        underline: cell.underline,
      });
    }
  }
  return out;
}

function measureBinary(): { binaryMb: string; startupMs: string } {
  const binPath = join(process.cwd(), "dist", "vrel");
  let binaryMb = "2.6";
  let startupMs = "3";
  try {
    const size = statSync(binPath).size;
    binaryMb = (size / 1_000_000).toFixed(1);
    const runs: number[] = [];
    for (let i = 0; i < 7; i++) {
      const t0 = performance.now();
      execFileSync(binPath, ["--version"], { stdio: "ignore" });
      runs.push(performance.now() - t0);
    }
    runs.sort((a, b) => a - b);
    const median = runs[Math.floor(runs.length / 2)] ?? 3;
    startupMs = median < 10 ? median.toFixed(1) : String(Math.round(median));
  } catch {
    // fallback if binary not built yet
  }
  return { binaryMb, startupMs };
}

function buildChoreography(binaryMb: string, startupMs: string): CapturedFrame[] {
  const fullDemo = createDemoStore();
  // The first Fleet row is the session the video opens, so its numbers come from that session.
  const demoStats = computeSessionAnalytics(fullDemo);
  const lastError = demoStats.errorSamples.at(-1);
  const demoIssue = lastError ? `✕ T${lastError.turnNumber} ${lastError.toolName}: ${lastError.snippet}` : "";
  const now = Date.now();
  // A window is shown as a percentage only where it is known, as in the real Fleet: Codex records one (475k for
  // gpt-6.2-sol) and current Claude models have 1M; Antigravity records none, so that row shows the prompt size.
  const demoFleet = [
    {
      id: "s1", kind: "claude" as const, label: "claude · acme-billing", summary: "PR #482 made /api/v2/checkout slow. The handler is in src/checkout.ts. Find out why.",
      mtimeMs: now - 15_000, turns: demoStats.totalTurns, truncatedTurns: 0, costUsd: demoStats.totalCostUsd, savedUsd: demoStats.cacheSavedUsd, unpricedTurns: 0,
      inputTokens: demoStats.totalInputTokens, cachedTokens: demoStats.totalCachedTokens, outputTokens: demoStats.totalOutputTokens, wastedTokens: demoStats.wastedTokens,
      hitRatio: demoStats.avgCacheHitRatio, contextFillRatio: demoStats.contextFillRatio, contextWindow: demoStats.contextWindow, latestContextTokens: demoStats.latestContextTokens,
      bustCount: demoStats.bustCount, toolErrors: demoStats.errorCount, model: "claude-opus-5-5",
      latestIssue: demoIssue,
    },
    {
      id: "s2", kind: "gemini" as const, label: "antigravity · api-gateway", summary: "Audit OAuth token refresh middleware and rate limits",
      mtimeMs: now - 45_000, turns: 68, truncatedTurns: 0, costUsd: 11.20, savedUsd: 98.4, unpricedTurns: 0,
      inputTokens: 9_420_000, cachedTokens: 9_231_600, outputTokens: 88_000, wastedTokens: 154_000,
      hitRatio: 0.98, contextFillRatio: 0, contextWindow: 0, latestContextTokens: 172_000, bustCount: 1, toolErrors: 1, model: "gemini-4-neon-high",
    },
    {
      id: "s3", kind: "codex" as const, label: "codex · checkout-worker", summary: "Add Postgres skip-locked queue test suite",
      mtimeMs: now - 600_000, turns: 31, truncatedTurns: 0, costUsd: 1.84, savedUsd: 19.2, unpricedTurns: 0,
      inputTokens: 2_180_000, cachedTokens: 2_071_000, outputTokens: 31_000, wastedTokens: 0,
      hitRatio: 0.95, contextFillRatio: 136_000 / 475_000, contextWindow: 475_000, latestContextTokens: 136_000, bustCount: 0, toolErrors: 3, model: "gpt-6.2-sol",
    },
    {
      id: "s4", kind: "claude" as const, label: "claude · design-system", summary: "Refactor button contrast tokens for light theme",
      mtimeMs: now - 3_600_000, turns: 19, truncatedTurns: 0, costUsd: 1.15, savedUsd: 12.6, unpricedTurns: 0,
      inputTokens: 1_140_000, cachedTokens: 1_105_800, outputTokens: 14_000, wastedTokens: 0,
      hitRatio: 0.97, contextFillRatio: 56_000 / 1_000_000, contextWindow: 1_000_000, latestContextTokens: 56_000, bustCount: 0, toolErrors: 0, model: "claude-sonnet-5-5",
    },
  ];

  const demoSessions = [
    { id: "demo", label: "demo · claude-code · acme-billing", meta: "built-in" },
    { id: "s1", label: "claude · acme-billing", meta: "just now · 1.8 MB" },
    { id: "s2", label: "antigravity · api-gateway", meta: "just now · 4.2 MB" },
    { id: "s3", label: "codex · checkout-worker", meta: "10m ago · 920 KB" },
    { id: "s4", label: "claude · design-system", meta: "1h ago · 2.4 MB" },
  ];

  const ui = createVrelUi({
    store: fullDemo,
    initialTab: "overview",
    initialTurnIndex: 4,
    fleet: () => demoFleet,
    sessions: () => demoSessions,
    onSelectSession: () => fullDemo,
  });
  const app = createTestApp({ ...ui.options, columns: COLS, rows: ROWS });
  const frames: CapturedFrame[] = [];

  const snap = (
    durationSec: number,
    accentMode: CapturedFrame["accentMode"],
    captionKey: string,
    captionText: string,
    saveStillAs?: string,
  ): void => {
    const isPaper = accentMode === "paper";
    frames.push({
      kind: "tui",
      durationSec,
      accentMode,
      captionKey,
      captionText,
      termBg: isPaper ? "#eef1f6" : "#000000",
      cells: snapshotCells(app, isPaper ? "#334155" : "#d8dee9", isPaper ? "#eef1f6" : "#000000"),
      saveStillAs,
    });
  };

  // --- INTRO CARD: title + typing `$ npx vreldev` ---
  const cmd = "npx vreldev";
  frames.push({ kind: "intro", durationSec: 0.3, accentMode: "cyan", typedCmd: "", cursorVisible: true });
  for (let i = 1; i <= cmd.length; i++) {
    frames.push({
      kind: "intro",
      durationSec: 0.07,
      accentMode: "cyan",
      typedCmd: cmd.slice(0, i),
      cursorVisible: true,
    });
  }
  frames.push({ kind: "intro", durationSec: 0.65, accentMode: "cyan", typedCmd: cmd, cursorVisible: false });
  frames.push({ kind: "intro", durationSec: 0.45, accentMode: "cyan", typedCmd: cmd, cursorVisible: true });

  // --- SCENE 1: Fleet, with the red CACHE BUSTS card ---
  snap(3.0, "cyan", "1", "Every coding agent session on this machine. Two broke their cache.", "hero-fleet.png");

  // --- SCENE 2: b isolates busted sessions, Enter opens the worst turn ---
  app.press("b");
  app.settle();
  snap(1.6, "coral", "b", "Press b to isolate the sessions with cache busts");

  app.press("enter");
  app.advance(3500);
  app.press("d");
  app.settle();
  const bustTok = fullDemo.turns[4]!.autopsy
    ? `${(fullDemo.turns[4]!.autopsy.wastedTokens / 1000).toFixed(1)}k`
    : "103.0k";
  snap(3.6, "coral", "⚡ BUST", `Turn 5 re-sent ${bustTok} tokens that were already cached, then failed`, "hero-session.png");

  // --- SCENE 3: p shows why the prefix broke ---
  app.press("p");
  for (let i = 0; i < 6; i++) app.press("j");
  app.settle();
  snap(4.4, "coral", "p", "Why: 7 minutes idle. API-key sessions cache for 5 minutes, subscriptions for an hour.", "hero-cache-diff.png");

  // --- SCENE 4: Audit: diagnosis with fixes, and the event stream ---
  app.press("3");
  app.settle();
  snap(4.2, "mint", "3", "Audit: what broke, what to do about it, and where the context went", "hero-audit.png");

  app.press("e");
  app.settle();
  snap(1.6, "coral", "e", "Filter to errors. Enter jumps to the failing call and its output.");
  app.press("a");
  app.settle();

  // --- OUTRO CARD (2.5s, short so a looping player gets back to the opening quickly) ---
  frames.push({
    kind: "outro",
    durationSec: 2.5,
    accentMode: "cyan",
    binaryMb,
    startupMs,
  });

  return frames;
}

const RENDERER_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 1920px; height: 1080px; overflow: hidden; background: #06080d; }
  canvas { display: block; width: 1920px; height: 1080px; }
</style>
</head>
<body>
<canvas id="c" width="1920" height="1080"></canvas>
<script>
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
const W = 1920, H = 1080;
const COLS = ${COLS}, ROWS = ${ROWS};

// Measure exact JetBrainsMono cell geometry once fonts are loaded (sized for mobile + desktop legibility)
const FONT_SIZE = 22.0;
let CELL_W = 13.25;
const CELL_H = 25.0;
const PAD_X = 24;
const PAD_Y = 16;
const TITLE_H = 44;
let WIN_W = Math.round(COLS * CELL_W + PAD_X * 2);
const WIN_H = Math.round(ROWS * CELL_H + TITLE_H + PAD_Y * 2);
let WIN_X = Math.round((W - WIN_W) / 2);
const WIN_Y = 46;

window.calibrateFont = function() {
  ctx.font = '400 ' + FONT_SIZE + 'px "JetBrainsMono Nerd Font", monospace';
  CELL_W = ctx.measureText('─').width;
  WIN_W = Math.round(COLS * CELL_W + PAD_X * 2);
  WIN_X = Math.round((W - WIN_W) / 2);
  return { CELL_W, WIN_W, WIN_X };
};

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawBackdrop(mode) {
  const isPaper = mode === 'paper';
  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  if (isPaper) {
    bgGrad.addColorStop(0, '#dde6f0');
    bgGrad.addColorStop(1, '#c8d5e5');
  } else {
    bgGrad.addColorStop(0, '#05070c');
    bgGrad.addColorStop(1, '#0b101b');
  }
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  // Subtle ambient glow shifted by scene state
  const glowColor =
    mode === 'coral' ? 'rgba(255, 93, 93, 0.22)' :
    mode === 'mint' ? 'rgba(52, 211, 153, 0.18)' :
    mode === 'paper' ? 'rgba(2, 132, 199, 0.14)' :
    'rgba(92, 200, 236, 0.18)';

  const r1 = ctx.createRadialGradient(W * 0.5, H * 0.42, 40, W * 0.5, H * 0.42, 780);
  r1.addColorStop(0, glowColor);
  r1.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = r1;
  ctx.fillRect(0, 0, W, H);

  // Subtle crisp dot grid
  ctx.fillStyle = isPaper ? 'rgba(15, 23, 42, 0.06)' : 'rgba(148, 163, 184, 0.06)';
  for (let gx = 48; gx < W; gx += 48) {
    for (let gy = 48; gy < H; gy += 48) {
      ctx.fillRect(gx, gy, 2, 2);
    }
  }
}

function drawIntro(frame) {
  drawBackdrop('cyan');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Crisp brand mark
  ctx.fillStyle = '#5cc8ec';
  roundRect(W / 2 - 64, 275, 128, 44, 10);
  ctx.fill();
  ctx.font = '700 26px "JetBrainsMono Nerd Font", monospace';
  ctx.fillStyle = '#06080d';
  ctx.fillText('vrel', W / 2, 298);

  // Headline
  ctx.font = '700 62px "Inter", "Noto Sans", system-ui, sans-serif';
  ctx.fillStyle = '#f8fafc';
  ctx.fillText('Your agent’s cache broke. Find out why.', W / 2, 405);

  ctx.font = '400 28px "Inter", "Noto Sans", system-ui, sans-serif';
  ctx.fillStyle = '#94a3b8';
  ctx.fillText('The debugger for Claude Code, Codex, Antigravity and Gemini CLI sessions.', W / 2, 472);

  // Command pill
  const pillW = 540, pillH = 76;
  const px = W / 2 - pillW / 2, py = 560;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 40;
  ctx.shadowOffsetY = 16;
  roundRect(px, py, pillW, pillH, 16);
  ctx.fillStyle = '#0f1623';
  ctx.fill();
  ctx.restore();
  roundRect(px, py, pillW, pillH, 16);
  ctx.strokeStyle = 'rgba(92, 200, 236, 0.45)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.font = '600 32px "JetBrainsMono Nerd Font", monospace';
  ctx.fillStyle = '#5cc8ec';
  ctx.fillText('$', px + 34, py + 39);
  ctx.fillStyle = '#f8fafc';
  const typed = frame.typedCmd || '';
  ctx.fillText(typed, px + 72, py + 39);
  if (frame.cursorVisible) {
    const tw = ctx.measureText(typed).width;
    ctx.fillStyle = '#5cc8ec';
    ctx.fillRect(px + 76 + tw, py + 20, 16, 36);
  }
}

function drawOutro(frame) {
  drawBackdrop('cyan');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  ctx.fillStyle = '#5cc8ec';
  roundRect(W / 2 - 72, 240, 144, 52, 12);
  ctx.fill();
  ctx.font = '700 32px "JetBrainsMono Nerd Font", monospace';
  ctx.fillStyle = '#06080d';
  ctx.fillText('vrel', W / 2, 267);

  ctx.font = '700 64px "JetBrainsMono Nerd Font", monospace';
  ctx.fillStyle = '#f8fafc';
  ctx.fillText('$ npx vreldev', W / 2, 380);

  // 3 crisp stat pills (real facts, no synthetic startup benchmark)
  const stats = [
    { val: (frame.binaryMb || '8.5') + ' MB', lbl: 'Native binary at vrel.dev' },
    { val: '--json', lbl: 'Built for your agent to run' },
    { val: '100% local', lbl: 'No account, nothing uploaded' },
  ];
  const cardW = 340, cardH = 128, gap = 36;
  const totalW = cardW * 3 + gap * 2;
  const sx = W / 2 - totalW / 2;
  for (let i = 0; i < stats.length; i++) {
    const cx = sx + i * (cardW + gap);
    const cy = 468;
    roundRect(cx, cy, cardW, cardH, 16);
    ctx.fillStyle = '#101725';
    ctx.fill();
    ctx.strokeStyle = 'rgba(92, 200, 236, 0.25)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.font = '700 38px "JetBrainsMono Nerd Font", monospace';
    ctx.fillStyle = i === 0 ? '#5cc8ec' : i === 1 ? '#34d399' : '#f8fafc';
    ctx.fillText(stats[i].val, cx + cardW / 2, cy + 48);

    ctx.font = '500 20px "Inter", "Noto Sans", system-ui, sans-serif';
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(stats[i].lbl, cx + cardW / 2, cy + 92);
  }

  ctx.font = '600 28px "JetBrainsMono Nerd Font", monospace';
  ctx.fillStyle = '#e2e8f0';
  ctx.fillText('vrel.dev  ·  github.com/btsouth/vrel', W / 2, 700);
}

function drawTui(frame) {
  const isPaper = frame.accentMode === 'paper';
  drawBackdrop(frame.accentMode);

  // Terminal window shadow + body
  ctx.save();
  ctx.shadowColor = isPaper ? 'rgba(15, 23, 42, 0.22)' : 'rgba(0, 0, 0, 0.72)';
  ctx.shadowBlur = 64;
  ctx.shadowOffsetY = 26;
  roundRect(WIN_X, WIN_Y, WIN_W, WIN_H, 16);
  ctx.fillStyle = frame.termBg || '#0b0e14';
  ctx.fill();
  ctx.restore();

  // Clip window contents cleanly
  ctx.save();
  roundRect(WIN_X, WIN_Y, WIN_W, WIN_H, 16);
  ctx.clip();

  // Title bar
  ctx.fillStyle = isPaper ? '#e8eef5' : '#111622';
  ctx.fillRect(WIN_X, WIN_Y, WIN_W, TITLE_H);
  ctx.fillStyle = isPaper ? '#cbd5e1' : '#1f293d';
  ctx.fillRect(WIN_X, WIN_Y + TITLE_H - 1, WIN_W, 1);

  // Subtle window controls
  const dots = ['#ff5f57', '#febc2e', '#28c840'];
  for (let i = 0; i < 3; i++) {
    ctx.beginPath();
    ctx.arc(WIN_X + 24 + i * 22, WIN_Y + TITLE_H / 2, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = dots[i];
    ctx.fill();
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '600 15px "JetBrainsMono Nerd Font", monospace';
  ctx.fillStyle = isPaper ? '#475569' : '#64748b';
  ctx.fillText('vrel  ·  claude-code · acme-billing', WIN_X + WIN_W / 2, WIN_Y + TITLE_H / 2);

  // Terminal grid background
  const ox = WIN_X + PAD_X;
  const oy = WIN_Y + TITLE_H + PAD_Y;
  ctx.fillStyle = frame.termBg || '#0b0e14';
  ctx.fillRect(WIN_X, WIN_Y + TITLE_H, WIN_W, WIN_H - TITLE_H);

  // Pass 1: exact per-cell background fills
  const cells = frame.cells || [];
  for (let i = 0; i < cells.length; i++) {
    const r = cells[i];
    if (r.bg && r.bg !== frame.termBg) {
      const px = ox + r.x * CELL_W;
      const py = oy + r.y * CELL_H;
      ctx.fillStyle = r.bg;
      ctx.fillRect(px, py, r.w * CELL_W + 0.6, CELL_H + 0.6);
    }
  }

  // Pass 2: Native Ghostty-style exact sub-pixel quads for block elements (U+2580..U+258F),
  // plus crisp JetBrainsMono glyphs anchored to the exact monospace grid.
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  let lastFont = '';
  for (let i = 0; i < cells.length; i++) {
    const r = cells[i];
    if (!r.text || r.text === ' ') continue;
    const px = ox + r.x * CELL_W;
    const py = oy + r.y * CELL_H;
    const cw = r.w * CELL_W;
    const code = r.text.length === 1 ? r.text.charCodeAt(0) : 0;

    if (code >= 0x2580 && code <= 0x258f) {
      ctx.fillStyle = r.fg;
      ctx.globalAlpha = r.dim ? 0.6 : 1;
      if (code === 0x2580) {
        // Upper half block ▀
        ctx.fillRect(px, py, cw + 0.5, CELL_H * 0.5 + 0.4);
      } else if (code >= 0x2581 && code <= 0x2588) {
        // Lower 1/8..8/8 blocks ▁▂▃▄▅▆▇█
        const frac = (code - 0x2580) / 8;
        const bh = CELL_H * frac;
        ctx.fillRect(px, py + CELL_H - bh, cw + 0.5, bh + 0.5);
      } else {
        // Left 7/8..1/8 blocks ▉▊▋▌▍▎▏
        const frac = (0x2590 - code) / 8;
        ctx.fillRect(px, py, cw * frac + 0.4, CELL_H + 0.5);
      }
      ctx.globalAlpha = 1;
      continue;
    }

    const f = (r.italic ? 'italic ' : '') + (r.bold ? '700 ' : '400 ') + FONT_SIZE + 'px "JetBrainsMono Nerd Font", monospace';
    if (f !== lastFont) {
      ctx.font = f;
      lastFont = f;
    }
    ctx.fillStyle = r.fg;
    ctx.globalAlpha = r.dim ? 0.6 : 1;
    ctx.fillText(r.text, px, py + 2);
    if (r.underline) {
      ctx.fillRect(px, py + CELL_H - 3, cw, 1.5);
    }
    ctx.globalAlpha = 1;
  }
  ctx.restore();

  // Crisp 1px window border
  roundRect(WIN_X, WIN_Y, WIN_W, WIN_H, 16);
  ctx.strokeStyle =
    frame.accentMode === 'coral' ? 'rgba(255, 93, 93, 0.5)' :
    isPaper ? 'rgba(15, 23, 42, 0.16)' :
    'rgba(92, 200, 236, 0.28)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Floating bottom caption pill
  if (frame.captionText) {
    const pillY = WIN_Y + WIN_H + 26;
    ctx.font = '500 22px "Inter", "Noto Sans", system-ui, sans-serif';
    const textW = ctx.measureText(frame.captionText).width;
    const keyText = frame.captionKey || '';
    ctx.font = '700 18px "JetBrainsMono Nerd Font", monospace';
    const keyW = keyText ? ctx.measureText(keyText).width + 26 : 0;
    const pillW = Math.round(textW + keyW + (keyW ? 64 : 48));
    const pillH = 52;
    const pillX = Math.round((W - pillW) / 2);

    roundRect(pillX, pillY, pillW, pillH, 26);
    ctx.fillStyle = isPaper ? 'rgba(15, 23, 42, 0.88)' : 'rgba(15, 22, 35, 0.92)';
    ctx.fill();
    ctx.strokeStyle = frame.accentMode === 'coral' ? 'rgba(255, 93, 93, 0.55)' : 'rgba(92, 200, 236, 0.35)';
    ctx.lineWidth = 1.2;
    ctx.stroke();

    let cx = pillX + 20;
    if (keyW > 0) {
      roundRect(cx, pillY + 11, keyW, 30, 8);
      ctx.fillStyle = frame.accentMode === 'coral' ? '#3b151c' : '#13293d';
      ctx.fill();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '700 17px "JetBrainsMono Nerd Font", monospace';
      ctx.fillStyle = frame.accentMode === 'coral' ? '#ff5d5d' : frame.accentMode === 'mint' ? '#34d399' : '#5cc8ec';
      ctx.fillText(keyText, cx + keyW / 2, pillY + 26);
      cx += keyW + 16;
    }
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = '500 22px "Inter", "Noto Sans", system-ui, sans-serif';
    ctx.fillStyle = '#f1f5f9';
    ctx.fillText(frame.captionText, cx, pillY + 26);
  }
}

window.renderFrame = function(frame) {
  if (frame.kind === 'intro') drawIntro(frame);
  else if (frame.kind === 'outro') drawOutro(frame);
  else drawTui(frame);
  return canvas.toDataURL('image/png').slice('data:image/png;base64,'.length);
};
</script>
</body>
</html>`;

async function waitForDevToolsWs(port: number): Promise<string> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = (await res.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
      const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for headless Chromium CDP");
}

class SimpleCdp {
  private ws: WebSocket;
  private id = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"));
          else p.resolve(msg.result);
        }
      }
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

async function main(): Promise<void> {
  const mediaDir = join(process.cwd(), "media");
  const tmpDir = join(process.cwd(), ".vrel-media-tmp");
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  const htmlPath = join(tmpDir, "renderer.html");
  writeFileSync(htmlPath, RENDERER_HTML, "utf8");

  const { binaryMb, startupMs } = measureBinary();
  console.log(`[media] measured binary=${binaryMb} MB startup=${startupMs} ms`);
  const frames = buildChoreography(binaryMb, startupMs);
  console.log(`[media] built choreography: ${frames.length} keyframes`);

  const debugPort = 19222 + Math.floor(Math.random() * 1000);
  const chrome = spawn(
    "/usr/bin/chromium",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      `--remote-debugging-port=${debugPort}`,
      `--window-size=${WIDTH},${HEIGHT}`,
      `file://${htmlPath}`,
    ],
    { stdio: "ignore" },
  );

  try {
    const wsUrl = await waitForDevToolsWs(debugPort);
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("CDP WS open failed")));
    });
    const cdp = new SimpleCdp(ws);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    // Wait briefly for fonts to finish loading, then calibrate exact glyph advance
    await cdp.send("Runtime.evaluate", {
      expression: "document.fonts.ready.then(() => window.calibrateFont())",
      awaitPromise: true,
    });

    const concatLines: string[] = [];
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i]!;
      const evalRes = (await cdp.send("Runtime.evaluate", {
        expression: `window.renderFrame(${JSON.stringify(f)})`,
        returnByValue: true,
      })) as { result?: { value?: string } };
      const b64 = evalRes.result?.value;
      if (!b64) throw new Error(`Frame ${i} render returned empty`);
      const buf = Buffer.from(b64, "base64");
      const framePath = join(tmpDir, `frame-${String(i).padStart(4, "0")}.png`);
      writeFileSync(framePath, buf);
      concatLines.push(`file '${framePath}'`);
      concatLines.push(`duration ${f.durationSec.toFixed(4)}`);

      if (f.saveStillAs) {
        writeFileSync(join(mediaDir, f.saveStillAs), buf);
        console.log(`[media] saved still media/${f.saveStillAs}`);
      }
    }
    // ffmpeg concat demuxer requires repeating the final file. The repeat is shown for the
    // last duration a second time, so the output is cut to the planned length with -t below.
    const totalSec = frames.reduce((sum, f) => sum + f.durationSec, 0);
    const lastFramePath = join(tmpDir, `frame-${String(frames.length - 1).padStart(4, "0")}.png`);
    concatLines.push(`file '${lastFramePath}'`);

    const concatPath = join(tmpDir, "timeline.txt");
    writeFileSync(concatPath, concatLines.join("\n") + "\n", "utf8");
    cdp.close();

    // 1. Render 1080p60 H.264 MP4 optimized for X video upload
    const mp4Path = join(mediaDir, "vrel-launch.mp4");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        concatPath,
        "-vf",
        "fps=60,format=yuv420p",
        "-c:v",
        "libx264",
        "-profile:v",
        "high",
        "-preset",
        "slow",
        "-crf",
        "17",
        "-movflags",
        "+faststart",
        "-t",
        totalSec.toFixed(3),
        mp4Path,
      ],
      { stdio: "inherit" },
    );

    // 2. Render crisp optimized GIF for README.md (1120px wide, 20fps, high-quality 2-pass palette)
    const gifPath = join(mediaDir, "vrel-demo.gif");
    const palettePath = join(tmpDir, "palette.png");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-i",
        mp4Path,
        "-vf",
        "fps=18,scale=1120:-1:flags=lanczos,palettegen=stats_mode=diff",
        palettePath,
      ],
      { stdio: "inherit" },
    );
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-i",
        mp4Path,
        "-i",
        palettePath,
        "-lavfi",
        "fps=18,scale=1120:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3",
        gifPath,
      ],
      { stdio: "inherit" },
    );

    console.log(`[media] rendered ${mp4Path} (${(statSync(mp4Path).size / 1e6).toFixed(2)} MB)`);
    console.log(`[media] rendered ${gifPath} (${(statSync(gifPath).size / 1e6).toFixed(2)} MB)`);
  } finally {
    chrome.kill("SIGTERM");
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

void main();
