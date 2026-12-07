import { type Frame, type Rect, setCell } from "tui";

const UPPER = 0x2580;
const SMOOTH = 0x1000000;
const RGB_MASK = 0xffffff;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const EIGHTHS = [0x258f, 0x258e, 0x258d, 0x258c, 0x258b, 0x258a, 0x2589];
const FULL_BLOCK = 0x2588;

// 3x5 crisp pixel font for hero KPI numbers (0-9, ., %, $, k, s, m, -, +)
const PIXEL_FONT: Record<string, number[]> = {
  "0": [7, 5, 5, 5, 7],
  "1": [2, 6, 2, 2, 7],
  "2": [7, 1, 7, 4, 7],
  "3": [7, 1, 7, 1, 7],
  "4": [5, 5, 7, 1, 1],
  "5": [7, 4, 7, 1, 7],
  "6": [7, 4, 7, 5, 7],
  "7": [7, 1, 1, 2, 2],
  "8": [7, 5, 7, 5, 7],
  "9": [7, 5, 7, 1, 7],
  "-": [0, 0, 7, 0, 0],
  "+": [0, 2, 7, 2, 0],
  "k": [4, 5, 6, 5, 5],
  "s": [0, 3, 4, 1, 6],
  "m": [0, 7, 5, 5, 5],
  "%": [5, 1, 2, 4, 5],
  "$": [2, 7, 6, 3, 7],
};

export function hexCss(color: number): `#${string}` {
  return `#${(color & RGB_MASK).toString(16).padStart(6, "0")}` as `#${string}`;
}

export function mixColor(from: number, to: number, share: number): number {
  const s = share <= 0 ? 0 : share >= 1 ? 1 : share;
  const r0 = (from >> 16) & 255;
  const g0 = (from >> 8) & 255;
  const b0 = from & 255;
  const r1 = (to >> 16) & 255;
  const g1 = (to >> 8) & 255;
  const b1 = to & 255;
  return (
    (Math.round(r0 + (r1 - r0) * s) << 16) |
    (Math.round(g0 + (g1 - g0) * s) << 8) |
    Math.round(b0 + (b1 - b0) * s)
  );
}

/**
 * Half-block 2x-vertical pixel surface inspired by vercel-labs/tui's dashboard renderer.
 * Draws chamfered cards, ambient glows, Bayer-dithered area curves, 1px gradient bars,
 * and pixel-drawn hero digits with zero ASCII box-drawing borders.
 */
export class PixelSurface {
  across = 0;
  down = 0;
  pixels = new Uint32Array(0);
  private edgeX = new Int32Array(2048);
  private edgeY = new Float32Array(2048);
  private edgeColor = new Uint32Array(2048);
  private edgeAbove = new Uint32Array(2048);
  private edgeCount = 0;

  begin(columns: number, rows: number, bg: number): void {
    this.across = columns;
    this.down = rows * 2;
    const needed = this.across * this.down;
    if (this.pixels.length < needed) {
      this.pixels = new Uint32Array(needed);
    }
    this.pixels.fill(bg & RGB_MASK, 0, needed);
    this.edgeCount = 0;
  }

  dot(x: number, y: number, color: number, alpha: number): void {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (ix < 0 || iy < 0 || ix >= this.across || iy >= this.down || alpha <= 0) return;
    const at = iy * this.across + ix;
    if (alpha >= 1) {
      this.pixels[at] = color & RGB_MASK;
    } else {
      const under = (this.pixels[at] ?? 0) & RGB_MASK;
      this.pixels[at] = SMOOTH | mixColor(under, color & RGB_MASK, alpha);
    }
  }

  block(left: number, top: number, right: number, bottom: number, color: number): void {
    const x0 = Math.max(0, Math.floor(left));
    const y0 = Math.max(0, Math.floor(top));
    const x1 = Math.min(this.across, Math.floor(right));
    const y1 = Math.min(this.down, Math.floor(bottom));
    const c = color & RGB_MASK;
    for (let y = y0; y < y1; y++) {
      const rowOff = y * this.across;
      for (let x = x0; x < x1; x++) {
        this.pixels[rowOff + x] = c;
      }
    }
  }

  /** Draws a borderless surface card with 1-pixel chamfered corners. */
  card(rect: Rect, fill: number, voidBg: number, accentEdge?: number): void {
    const x0 = rect.x;
    const y0 = rect.y * 2;
    const x1 = rect.x + rect.columns;
    const y1 = (rect.y + rect.rows) * 2;
    this.block(x0, y0, x1, y1, fill);
    // Subtle 1px top accent hairline if requested (e.g. coral on cache bust)
    if (accentEdge !== undefined && rect.columns > 4) {
      this.block(x0 + 1, y0, x1 - 1, y0 + 1, mixColor(fill, accentEdge, 0.55));
    }
    // Cut 4 chamfered corners back to voidBg
    this.block(x0, y0, x0 + 1, y0 + 1, voidBg);
    this.block(x1 - 1, y0, x1, y0 + 1, voidBg);
    this.block(x0, y1 - 1, x0 + 1, y1, voidBg);
    this.block(x1 - 1, y1 - 1, x1, y1, voidBg);
  }

  /** Soft radial ambient glow blended smoothly into the surface. */
  glow(cx: number, cy: number, radiusX: number, radiusY: number, color: number, strength: number, clip?: Rect): void {
    const minX = Math.max(clip ? clip.x : 0, Math.floor(cx - radiusX));
    const maxX = Math.min(clip ? clip.x + clip.columns : this.across, Math.ceil(cx + radiusX));
    const minY = Math.max(clip ? clip.y * 2 : 0, Math.floor(cy - radiusY));
    const maxY = Math.min(clip ? (clip.y + clip.rows) * 2 : this.down, Math.ceil(cy + radiusY));
    for (let py = minY; py < maxY; py++) {
      for (let px = minX; px < maxX; px++) {
        const dx = (px - cx) / Math.max(1, radiusX);
        const dy = (py + 0.5 - cy) / Math.max(1, radiusY);
        const d = Math.hypot(dx, dy);
        if (d < 1) {
          const share = 1 - d;
          this.dot(px, py, color, strength * share * share);
        }
      }
    }
  }

  /** 1-pixel tall sleek gradient bar in pixel-Y coordinates. */
  bar(left: number, py: number, width: number, share: number, color: number, track: number): void {
    this.block(left, py, left + width, py + 1, track);
    const filled = Math.max(0, Math.min(1, share)) * width;
    if (filled <= 0) return;
    const base = mixColor(track, color, 0.45);
    for (let x = 0; x < filled; x++) {
      const tone = mixColor(base, color, (x + 1) / Math.max(1, filled));
      this.dot(left + x, py, tone, Math.min(0.999, filled - x));
    }
  }

  /**
   * A bar whose fill is split into segments: each `share` is a fraction of the whole width, so the segments together
   * fill `sum(share)` of it and the rest stays track. Edges between segments blend over one pixel.
   */
  stack(left: number, py: number, width: number, heightPx: number, segments: Array<{ share: number; color: number }>, track: number): void {
    this.block(left, py, left + width, py + heightPx, track);
    let cursor = 0;
    for (const seg of segments) {
      const w = Math.max(0, Math.min(width - cursor, seg.share * width));
      if (w <= 0) continue;
      const end = cursor + w;
      for (let x = Math.floor(cursor); x < Math.ceil(end); x++) {
        const cover = Math.min(end, x + 1) - Math.max(cursor, x);
        for (let y = 0; y < heightPx; y++) this.dot(left + x, py + y, seg.color, cover >= 0.999 ? 1 : cover);
      }
      cursor = end;
    }
  }

  /** Multi-segment 2px-tall smooth proportional ribbon (e.g. Context DNA / Prefix Bar). */
  ribbon(
    left: number,
    py: number,
    width: number,
    heightPx: number,
    segments: Array<{ value: number; color: number }>,
    track: number,
  ): void {
    this.block(left, py, left + width, py + heightPx, track);
    const total = segments.reduce((acc, s) => acc + Math.max(0, s.value), 0);
    if (total <= 0 || width <= 0) return;
    let cursor = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (seg.value <= 0) continue;
      const isLast = segments.slice(i + 1).every((s) => s.value <= 0);
      let segW = isLast ? width - cursor : Math.max(1, Math.round((seg.value / total) * width));
      if (cursor + segW > width) segW = width - cursor;
      if (segW <= 0) continue;
      // Slight glossy highlight along top pixel row of the ribbon
      const bright = mixColor(seg.color, 0xffffff, 0.16);
      this.block(left + cursor, py, left + cursor + segW, py + 1, bright);
      if (heightPx > 1) {
        this.block(left + cursor, py + 1, left + cursor + segW, py + heightPx, seg.color);
      }
      cursor += segW;
    }
  }

  /** Smooth Bayer-dithered area curve with eighth-cell antialiased upper edge. */
  areaCurve(
    left: number,
    topPx: number,
    width: number,
    heightPx: number,
    values: readonly number[],
    maxVal: number,
    color: number,
    fillStrength = 0.55,
  ): void {
    if (values.length === 0 || width < 2 || heightPx < 2) return;
    const bottom = topPx + heightPx;
    const safeMax = Math.max(1e-6, maxVal);
    const bright = mixColor(color, 0xffffff, 0.35);

    for (let x = 0; x < width; x++) {
      const t = values.length === 1 ? 0 : (x / (width - 1)) * (values.length - 1);
      const i0 = Math.floor(t);
      const i1 = Math.min(values.length - 1, i0 + 1);
      const frac = t - i0;
      // Smoothstep interpolation so sparse turn counts look fluid and organic
      const smooth = frac * frac * (3 - 2 * frac);
      const v0 = values[i0] ?? 0;
      const v1 = values[i1] ?? v0;
      const val = v0 + (v1 - v0) * smooth;
      const norm = Math.max(0, Math.min(1, val / safeMax));
      const lineY = Math.max(topPx + 0.2, Math.min(bottom - 0.35, bottom - norm * (heightPx - 0.8)));

      const abovePx = Math.max(0, Math.min(this.down - 1, Math.floor(lineY)));
      const above = (this.pixels[abovePx * this.across + left + x] ?? 0) & RGB_MASK;

      for (let y = Math.floor(lineY); y < bottom; y++) {
        const under = y + 0.5 - lineY;
        if (under > 0) {
          const depth = under / Math.max(1, bottom - lineY);
          const alpha = fillStrength * Math.pow(1 - depth, 1.75) + 0.65 * Math.exp(-under / 1.2);
          this.dot(left + x, y, color, Math.min(0.95, alpha));
        }
      }

      if (this.edgeCount < this.edgeX.length) {
        this.edgeX[this.edgeCount] = left + x;
        this.edgeY[this.edgeCount] = lineY;
        this.edgeColor[this.edgeCount] = bright;
        this.edgeAbove[this.edgeCount] = above;
        this.edgeCount++;
      }
    }
  }

  /** Crisp 3x5 pixel-drawn hero digits (returns total pixel columns used). */
  digits(left: number, topPx: number, value: string, color: number): number {
    let x = left;
    for (let i = 0; i < value.length; i++) {
      const ch = value[i]!;
      if (ch === "." || ch === ",") {
        this.block(x, topPx + 4, x + 1, topPx + (ch === "," ? 6 : 5), color);
        x += 2;
        continue;
      }
      if (ch === " ") {
        x += 2;
        continue;
      }
      const glyph = PIXEL_FONT[ch];
      if (glyph) {
        for (let row = 0; row < 5; row++) {
          const bits = glyph[row] ?? 0;
          for (let col = 0; col < 3; col++) {
            if (bits & (4 >> col)) {
              this.block(x + col, topPx + row, x + col + 1, topPx + row + 1, color);
            }
          }
        }
        x += 4;
      }
    }
    return Math.max(0, x - left - 1);
  }

  /** Flushes the entire pixel surface and antialiased curve edges into frame cells. */
  flush(frame: Frame, rect: Rect): void {
    for (let row = rect.y; row < rect.y + rect.rows; row++) {
      const topRow = row * 2 * this.across;
      const botRow = topRow + this.across;
      for (let col = rect.x; col < rect.x + rect.columns; col++) {
        const upper = this.pixels[topRow + col] ?? 0;
        const lower = this.pixels[botRow + col] ?? 0;
        const cell = ((row & 1) << 3) | (col & 3);
        const style = frame.styles.rgb(
          upper & RGB_MASK,
          lower & RGB_MASK,
          upper & SMOOTH ? ((BAYER[cell] ?? 0) + 0.5) / 16 : 0.5,
          lower & SMOOTH ? ((BAYER[cell + 4] ?? 0) + 0.5) / 16 : 0.5,
        );
        setCell(frame.cells, col, row, UPPER, style);
      }
    }
    // Draw eighth-cell smooth edges on top of the area curves
    for (let i = 0; i < this.edgeCount; i++) {
      const x = this.edgeX[i] ?? 0;
      const y = (this.edgeY[i] ?? 0) / 2;
      const cellRow = Math.floor(y);
      const filled = Math.round((1 - (y - cellRow)) * 8);
      const row = filled > 0 ? cellRow : cellRow + 1;
      if (row < rect.y || row >= rect.y + rect.rows || x < rect.x || x >= rect.x + rect.columns) continue;
      const style = frame.styles.rgb(this.edgeColor[i] ?? 0, this.edgeAbove[i] ?? 0);
      setCell(frame.cells, x, row, UPPER + (filled > 0 ? filled : 8), style);
    }
  }
}

/**
 * Eighth-cell precision horizontal span bar (ported from vercel-labs/tui/examples/shared/span.ts).
 */
export function drawPrecisionSpan(
  frame: Frame,
  rect: Rect,
  startCol: number,
  endCol: number,
  fgHex: `#${string}`,
  bgHex: `#${string}`,
): void {
  if (rect.columns <= 0 || !(endCol > startCol) || endCol <= 0 || startCol >= rect.columns) return;
  const from = Math.max(0, Math.round(startCol * 8));
  const to = Math.min(rect.columns * 8, Math.round(endCol * 8));
  const plain = frame.styles.style({ fg: fgHex, bg: bgHex });
  const inverse = frame.styles.style({ fg: fgHex, bg: bgHex, inverse: true });

  const left = Math.min(from, rect.columns * 8 - 1);
  const right = Math.max(to, left + 1);
  const first = left >> 3;
  const last = (right - 1) >> 3;
  const before = left & 7;
  const after = right - last * 8;

  for (let row = 0; row < rect.rows; row++) {
    const y = rect.y + row;
    if (first === last) {
      if (!before) {
        setCell(frame.cells, rect.x + first, y, after === 8 ? FULL_BLOCK : (EIGHTHS[after - 1] ?? FULL_BLOCK), plain);
      } else if (after === 8) {
        setCell(frame.cells, rect.x + first, y, EIGHTHS[before - 1] ?? FULL_BLOCK, inverse);
      } else if (before <= 8 - after) {
        setCell(frame.cells, rect.x + first, y, EIGHTHS[after - before - 1] ?? FULL_BLOCK, plain);
      } else {
        setCell(frame.cells, rect.x + first, y, EIGHTHS[7 - (after - before)] ?? FULL_BLOCK, inverse);
      }
      continue;
    }
    setCell(
      frame.cells,
      rect.x + first,
      y,
      before ? (EIGHTHS[before - 1] ?? FULL_BLOCK) : FULL_BLOCK,
      before ? inverse : plain,
    );
    for (let c = first + 1; c < last; c++) {
      setCell(frame.cells, rect.x + c, y, FULL_BLOCK, plain);
    }
    setCell(frame.cells, rect.x + last, y, after === 8 ? FULL_BLOCK : (EIGHTHS[after - 1] ?? FULL_BLOCK), plain);
  }
}
