import { ProtocolError } from "@modelcontextprotocol/server";
import { DEFAULT_OUTPUT_BUDGET_BYTES } from "../config.js";
import { ProcessSessionError } from "../runtime/process-sessions.js";
import { WorkspaceNotFoundError } from "../workspace/registry.js";
import { AccessDeniedError } from "../workspace/roots.js";

const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_REGEX, "");
}

/**
 * Strips ANSI escape sequences and collapses carriage-return (`\r`) progress bar
 * overwrites so only the final frame of each line remains.
 */
export function normalizeTerminalOutput(raw: string): string {
  const clean = stripAnsi(raw).replace(/\r\n/g, "\n");
  return clean
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r").filter((part) => part.length > 0);
      return parts[parts.length - 1] ?? "";
    })
    .join("\n");
}

export interface BoundedTextResult {
  text: string;
  truncated: boolean;
  originalBytes: number;
}

/**
 * Truncates UTF-8 text safely at a byte budget, keeping both head and tail context
 * so error summaries and trailing lines remain visible to the model.
 */
export function applyOutputBudget(
  text: string,
  budgetBytes: number = DEFAULT_OUTPUT_BUDGET_BYTES,
): BoundedTextResult {
  const buf = Buffer.from(text, "utf8");
  const originalBytes = buf.length;
  if (originalBytes <= budgetBytes) {
    return { text, truncated: false, originalBytes };
  }

  const markerReserve = 96;
  const usable = Math.max(256, budgetBytes - markerReserve);
  const headBudget = Math.floor(usable * 0.65);
  const tailBudget = usable - headBudget;

  const head = sliceUtf8Start(buf, headBudget);
  const tail = sliceUtf8End(buf, tailBudget);
  const omittedBytes = Math.max(0, originalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"));

  return {
    text: `${head}\n... [truncated ${omittedBytes} bytes; narrow range or increase limit] ...\n${tail}`,
    truncated: true,
    originalBytes,
  };
}

export function toolTextSuccess<T extends Record<string, unknown>>(
  text: string,
  structuredContent: T,
  budgetBytes: number = DEFAULT_OUTPUT_BUDGET_BYTES,
): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: T;
} {
  const bounded = applyOutputBudget(text, budgetBytes);
  return {
    content: [{ type: "text", text: bounded.text }],
    structuredContent,
  };
}

export function formatActionableErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);

  if (error instanceof WorkspaceNotFoundError) {
    return `${message} Pass the project path to open_workspace(path=...) to obtain a valid workspace_id.`;
  }
  if (error instanceof AccessDeniedError) {
    return `${message} Ensure the path stays inside the active workspace or configured allowedRoots.`;
  }
  if (error instanceof ProcessSessionError) {
    return `${message} Inspect or clean up active sessions with exec_poll or exec_kill.`;
  }
  return message;
}

export function toolErrorResult(error: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  // Let MCP protocol-level errors (e.g., InvalidParamsError -> -32602) propagate to the SDK layer.
  if (error instanceof ProtocolError) {
    throw error;
  }
  return {
    isError: true,
    content: [{ type: "text", text: formatActionableErrorMessage(error) }],
  };
}

export function sliceUtf8Start(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = maxBytes;
  // Walk back if we landed in the middle of a multi-byte UTF-8 sequence (10xxxxxx).
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

export function sliceUtf8End(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let start = buf.length - maxBytes;
  // Advance past continuation bytes (10xxxxxx) to reach a valid UTF-8 codepoint start.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf8");
}

/**
 * Water-filling budget allocation across batch items: short/empty items consume only
 * their actual byte length so unused budget flows to larger items instead of being wasted.
 */
export function allocateWaterFillingBudgets(
  sizes: readonly number[],
  totalBudget: number,
): number[] {
  const count = sizes.length;
  if (count === 0) return [];
  const budgets = new Array<number>(count).fill(0);
  const indexed = sizes
    .map((size, idx) => ({ size: Math.max(0, size), idx }))
    .sort((a, b) => a.size - b.size);

  let remainingBudget = Math.max(0, totalBudget);
  let remainingCount = count;

  for (const item of indexed) {
    const fairShare = remainingCount > 0 ? Math.floor(remainingBudget / remainingCount) : 0;
    const granted = Math.min(item.size, remainingBudget, fairShare);
    budgets[item.idx] = granted;
    remainingBudget = Math.max(0, remainingBudget - granted);
    remainingCount -= 1;
  }

  return budgets;
}
