import type { AgentAction } from "tui/agent";

/**
 * Read-only navigation an agent may drive over MCP: tabs, filters, selection and scrolling. No copy, export,
 * theme, quit or refresh, and nothing that opens the command palette, the session switcher or a search field:
 * "/", "s", "ctrl+k", "c", "y", "E", "t", "q" and "r" are left out on purpose, so no allowed key can put the
 * UI into a state where later keys type text or run a palette command.
 */
export const AGENT_NAVIGATION_KEYS: ReadonlySet<string> = new Set([
  "1", "2", "3", "a", "b", "e", "f", "j", "k", "m", "p", "d", "w", "x", "B", "T", "[", "]", "$",
  "up", "down", "left", "right", "pageup", "pagedown", "home", "end", "enter", "tab", "shift+tab", "escape",
]);

/**
 * The MCP `allow` policy. `capturingInput` reports whether a modal or text field has the keys (the TUI's
 * `capturingInput()`); while one does, letters would type into it and `enter` could run a palette command, so
 * only `escape`, which closes it, is allowed. The `vrel mcp` side has no UI and passes no check: the TUI
 * that runs each step applies the same policy with its own state.
 */
export function agentAllows(action: Pick<AgentAction, "action" | "args">, capturingInput: () => boolean = () => false): boolean {
  if (action.action === "focus") return !capturingInput();
  if (action.action !== "press") return false;
  if (capturingInput()) return action.args.length > 0 && action.args.every((key) => key === "escape");
  return action.args.every((key) => AGENT_NAVIGATION_KEYS.has(key));
}
