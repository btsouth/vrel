import { type Color, defaultTheme, type Theme } from "tui";

export interface VrelPalette {
  name: "obsidian" | "paper";
  bg: Color;
  surface: Color;
  surfaceAlt: Color;
  border: Color;
  borderActive: Color;
  fg: Color;
  fgBright: Color;
  muted: Color;
  faint: Color;
  accent: Color;
  accentBg: Color;
  accentFg: Color;
  mint: Color;
  amber: Color;
  coral: Color;
  coralBg: Color;
  indigo: Color;
  violet: Color;
  // Numeric hex values for PixelSurface rendering
  hexBg: number;
  hexSurface: number;
  hexSurfaceAlt: number;
  hexTrack: number;
  hexFg: number;
  hexBright: number;
  hexMuted: number;
  hexAccent: number;
  hexMint: number;
  hexAmber: number;
  hexCoral: number;
  hexIndigo: number;
  hexViolet: number;
  /**
   * Categorical colours for context sources, in CONTEXT_GROUPS order (src/ui/audit.ts): tool output, tool calls,
   * system prompt + tools, injected, thinking, prompts + replies, compaction, not attributed. None is coral (error)
   * or amber (bust).
   */
  hexContext: number[];
  tuiTheme: Theme;
}

export const OBSIDIAN: VrelPalette = {
  name: "obsidian",
  bg: "#000000",
  surface: "#0c0e13",
  surfaceAlt: "#161a24",
  border: "#1f2533",
  borderActive: "#52a8ff",
  fg: "#d8dee9",
  fgBright: "#ffffff",
  muted: "#8b95a7",
  faint: "#4d5669",
  accent: "#52a8ff",
  accentBg: "#1a3658",
  accentFg: "#eaf5ff",
  mint: "#34d399",
  amber: "#ffb224",
  coral: "#ff6166",
  coralBg: "#2e1216",
  indigo: "#818cf8",
  violet: "#b388ff",
  hexBg: 0x000000,
  hexSurface: 0x0c0e13,
  hexSurfaceAlt: 0x161a24,
  hexTrack: 0x1c212e,
  hexFg: 0xd8dee9,
  hexBright: 0xffffff,
  hexMuted: 0x8b95a7,
  hexAccent: 0x52a8ff,
  hexMint: 0x34d399,
  hexAmber: 0xffb224,
  hexCoral: 0xff6166,
  hexIndigo: 0x818cf8,
  hexViolet: 0xb388ff,
  hexContext: [0x52a8ff, 0x2dd4bf, 0xb388ff, 0xe879f9, 0x818cf8, 0x34d399, 0xcbd5e1, 0x4d5669],
  tuiTheme: {
    ...defaultTheme,
    primary: { fg: "#52a8ff", bold: true },
    success: { fg: "#34d399" },
    destructive: { fg: "#ff6166", bold: true },
    muted: { fg: "#8b95a7" },
    highlight: { fg: "#ffffff", bg: "#161a24", bold: true },
    selected: { fg: "#52a8ff", bold: true },
    code: { fg: "#b388ff", bg: "#161a24" },
    link: { fg: "#52a8ff", underline: true },
    heading: { fg: "#ffffff", bold: true },
    border: { fg: "#1f2533" },
    match: { fg: "#000000", bg: "#ffb224", bold: true },
  },
};

export const PAPER: VrelPalette = {
  name: "paper",
  bg: "#eef1f6",
  surface: "#ffffff",
  surfaceAlt: "#e6ecf4",
  border: "#cbd5e1",
  borderActive: "#0284c7",
  fg: "#334155",
  fgBright: "#090d16",
  muted: "#64748b",
  faint: "#94a3b8",
  accent: "#0284c7",
  accentBg: "#dbeafe",
  accentFg: "#0369a1",
  mint: "#059669",
  amber: "#d97706",
  coral: "#dc2626",
  coralBg: "#fee2e2",
  indigo: "#4f46e5",
  violet: "#7c3aed",
  hexBg: 0xeef1f6,
  hexSurface: 0xffffff,
  hexSurfaceAlt: 0xe6ecf4,
  hexTrack: 0xdbe2ec,
  hexFg: 0x334155,
  hexBright: 0x090d16,
  hexMuted: 0x64748b,
  hexAccent: 0x0284c7,
  hexMint: 0x059669,
  hexAmber: 0xd97706,
  hexCoral: 0xdc2626,
  hexIndigo: 0x4f46e5,
  hexViolet: 0x7c3aed,
  hexContext: [0x0284c7, 0x0d9488, 0x7c3aed, 0xc026d3, 0x4f46e5, 0x059669, 0x475569, 0x94a3b8],
  tuiTheme: {
    ...defaultTheme,
    primary: { fg: "#0284c7", bold: true },
    success: { fg: "#059669" },
    destructive: { fg: "#dc2626", bold: true },
    muted: { fg: "#64748b" },
    highlight: { fg: "#090d16", bg: "#e6ecf4", bold: true },
    selected: { fg: "#0284c7", bold: true },
    code: { fg: "#6d28d9", bg: "#e6ecf4" },
    link: { fg: "#0284c7", underline: true },
    heading: { fg: "#090d16", bold: true },
    border: { fg: "#cbd5e1" },
    match: { fg: "#ffffff", bg: "#d97706", bold: true },
  },
};
