import { extname } from "node:path";

export type OutlineLanguage =
  | "typescript"
  | "javascript"
  | "go"
  | "python"
  | "rust"
  | "markdown"
  | "unknown";

export interface OutlineSymbol {
  name: string;
  kind: string;
  start_line: number;
  end_line: number;
  depth: number;
  signature?: string;
}

export interface FileOutline {
  language: OutlineLanguage;
  total_lines: number;
  symbols: OutlineSymbol[];
}

const JS_CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "throw",
  "new",
  "typeof",
  "await",
  "else",
  "try",
  "super",
  "import",
  "export",
  "case",
  "default",
  "delete",
  "void",
  "yield",
]);

const JS_REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "yield",
  "await",
  "else",
  "do",
  "new",
]);

const JS_REGEX_PREFIX_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
]);

export function detectOutlineLanguage(filePath: string): OutlineLanguage {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".go":
      return "go";
    case ".py":
    case ".pyi":
      return "python";
    case ".rs":
      return "rust";
    case ".md":
    case ".mdx":
    case ".markdown":
      return "markdown";
    default:
      return "unknown";
  }
}

export function extractFileOutline(filePath: string, lines: string[]): FileOutline {
  const language = detectOutlineLanguage(filePath);
  const total_lines = lines.length;
  if (total_lines === 0 || language === "unknown") {
    return { language, total_lines, symbols: [] };
  }

  let symbols: OutlineSymbol[];
  switch (language) {
    case "typescript":
    case "javascript":
      symbols = extractTsJsOutline(lines);
      break;
    case "go":
      symbols = extractGoOutline(lines);
      break;
    case "rust":
      symbols = extractRustOutline(lines);
      break;
    case "python":
      symbols = extractPythonOutline(lines);
      break;
    case "markdown":
      symbols = extractMarkdownOutline(lines);
      break;
  }

  return { language, total_lines, symbols };
}

export function formatOutlineSymbols(symbols: OutlineSymbol[]): string {
  if (symbols.length === 0) {
    return "(no outline symbols found)";
  }
  return symbols
    .map((sym) => {
      const indent = "  ".repeat(sym.depth);
      return `${indent}[L${sym.start_line}-L${sym.end_line}] ${sym.kind} ${sym.name}`;
    })
    .join("\n");
}

interface ScannedBraceLine {
  stripped: string;
  depthBefore: number;
  depthAfter: number;
  hadOpenBrace: boolean;
}

type BraceLang = "js" | "go" | "rust";

function scanJsRegexLiteral(line: string, start: number): number {
  let k = start + 1;
  let inCharClass = false;
  while (k < line.length) {
    const c = line[k]!;
    if (c === "\\") {
      if (k + 1 >= line.length) return -1;
      k += 2;
      continue;
    }
    if (c === "[" && !inCharClass) {
      inCharClass = true;
      k += 1;
      continue;
    }
    if (c === "]" && inCharClass) {
      inCharClass = false;
      k += 1;
      continue;
    }
    if (c === "/" && !inCharClass) {
      k += 1;
      while (k < line.length && /[a-zA-Z]/.test(line[k]!)) {
        k += 1;
      }
      return k;
    }
    k += 1;
  }
  return -1;
}

function scanBraceLines(lines: string[], lang: BraceLang): ScannedBraceLine[] {
  const result: ScannedBraceLine[] = [];
  let depth = 0;
  let blockCommentDepth = 0;
  let inBacktick = false;
  let canStartRegex = true;

  for (const line of lines) {
    const depthBefore = depth;
    let hadOpenBrace = false;
    let stripped = "";
    let i = 0;

    while (i < line.length) {
      const ch = line[i]!;
      const next = line[i + 1];

      if (blockCommentDepth > 0) {
        if (lang === "rust" && ch === "/" && next === "*") {
          blockCommentDepth += 1;
          stripped += "  ";
          i += 2;
          continue;
        }
        if (ch === "*" && next === "/") {
          blockCommentDepth -= 1;
          stripped += "  ";
          i += 2;
          continue;
        }
        stripped += " ";
        i += 1;
        continue;
      }

      if (inBacktick) {
        if (lang === "js" && ch === "\\" && next !== undefined) {
          stripped += "  ";
          i += 2;
          continue;
        }
        if (ch === "`") {
          inBacktick = false;
          canStartRegex = false;
        }
        stripped += " ";
        i += 1;
        continue;
      }

      // Line comment
      if (ch === "/" && next === "/") {
        break;
      }

      // Block comment start
      if (ch === "/" && next === "*") {
        blockCommentDepth = 1;
        stripped += "  ";
        i += 2;
        continue;
      }

      // JS/TS regex literal (prevents braces like \{ or {1,6} inside /.../ from skewing brace depth)
      if (lang === "js" && ch === "/" && canStartRegex) {
        const regexEnd = scanJsRegexLiteral(line, i);
        if (regexEnd !== -1) {
          stripped += " ".repeat(regexEnd - i);
          i = regexEnd;
          canStartRegex = false;
          continue;
        }
      }

      // Backtick string (JS template literal or Go raw string)
      if ((lang === "js" || lang === "go") && ch === "`") {
        inBacktick = true;
        stripped += " ";
        i += 1;
        continue;
      }

      // Double-quoted string
      if (ch === '"') {
        stripped += " ";
        i += 1;
        while (i < line.length) {
          const sc = line[i]!;
          if (sc === "\\" && i + 1 < line.length) {
            stripped += "  ";
            i += 2;
            continue;
          }
          stripped += " ";
          i += 1;
          if (sc === '"') break;
        }
        canStartRegex = false;
        continue;
      }

      // Single-quoted string (JS/Go) or Rust char literal (ignoring lifetimes like 'a / 'static)
      if (ch === "'") {
        if (lang === "rust") {
          // Match char literal like 'a' or '\n' or '\x7f'
          const charMatch = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/.exec(
            line.slice(i),
          );
          if (charMatch) {
            stripped += " ".repeat(charMatch[0].length);
            i += charMatch[0].length;
            continue;
          }
          stripped += ch;
          i += 1;
          continue;
        }
        stripped += " ";
        i += 1;
        while (i < line.length) {
          const sc = line[i]!;
          if (sc === "\\" && i + 1 < line.length) {
            stripped += "  ";
            i += 2;
            continue;
          }
          stripped += " ";
          i += 1;
          if (sc === "'") break;
        }
        canStartRegex = false;
        continue;
      }

      // Rust raw strings r"..." or r#"..."#
      if (lang === "rust" && ch === "r" && (next === '"' || next === "#")) {
        let hashes = 0;
        let k = i + 1;
        while (k < line.length && line[k] === "#") {
          hashes += 1;
          k += 1;
        }
        if (line[k] === '"') {
          const closer = '"' + "#".repeat(hashes);
          const closeIdx = line.indexOf(closer, k + 1);
          if (closeIdx !== -1) {
            const len = closeIdx + closer.length - i;
            stripped += " ".repeat(len);
            i += len;
            continue;
          }
          // Unclosed raw string on same line: skip remainder of line
          break;
        }
      }

      // Track identifier tokens for JS/TS regex-literal disambiguation
      if (lang === "js" && /[A-Za-z_$]/.test(ch)) {
        let end = i + 1;
        while (end < line.length && /[\w$]/.test(line[end]!)) {
          end += 1;
        }
        const word = line.slice(i, end);
        stripped += word;
        canStartRegex = JS_REGEX_PREFIX_KEYWORDS.has(word);
        i = end;
        continue;
      }

      if (ch === "{") {
        depth += 1;
        hadOpenBrace = true;
      } else if (ch === "}") {
        depth = Math.max(0, depth - 1);
      }

      if (lang === "js" && !/\s/.test(ch)) {
        if (ch === "+" && next === "+") {
          canStartRegex = false;
        } else if (ch === "-" && next === "-") {
          canStartRegex = false;
        } else if (JS_REGEX_PREFIX_PUNCT.has(ch)) {
          canStartRegex = true;
        } else {
          canStartRegex = false;
        }
      }

      stripped += ch;
      i += 1;
    }

    result.push({
      stripped,
      depthBefore,
      depthAfter: depth,
      hadOpenBrace,
    });
  }

  return result;
}

function findBraceBlockEnd(
  scanned: ScannedBraceLine[],
  startIdx: number,
  options: {
    allowSemicolonEnd?: boolean;
    goSingleLineType?: boolean;
    skipParenBraces?: boolean;
  } = {},
): number {
  const baseDepth = scanned[startIdx]!.depthBefore;
  let opened = false;
  let parenDepth = 0;
  let braceDepth = baseDepth;
  const maxHeaderLookahead = 20;

  for (let j = startIdx; j < scanned.length; j += 1) {
    const cur = scanned[j]!;

    if (options.skipParenBraces) {
      for (const ch of cur.stripped) {
        if (!opened) {
          if (ch === "(") {
            parenDepth += 1;
          } else if (ch === ")") {
            parenDepth = Math.max(0, parenDepth - 1);
          }
        }
        if (ch === "{") {
          braceDepth += 1;
          if (parenDepth === 0) {
            opened = true;
          }
        } else if (ch === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
        }
      }
      if (opened && braceDepth <= baseDepth) {
        return j + 1;
      }
    } else {
      if (cur.hadOpenBrace || cur.depthAfter > baseDepth) {
        opened = true;
      }
      if (opened && cur.depthAfter <= baseDepth) {
        return j + 1;
      }
      braceDepth = cur.depthAfter;
    }

    if (!opened) {
      const trimmed = cur.stripped.trim();
      if (
        options.allowSemicolonEnd &&
        parenDepth === 0 &&
        trimmed.endsWith(";") &&
        braceDepth === baseDepth
      ) {
        return j + 1;
      }
      if (
        options.goSingleLineType &&
        j === startIdx &&
        !trimmed.endsWith("(") &&
        !trimmed.endsWith("{")
      ) {
        return j + 1;
      }
      if (j - startIdx >= maxHeaderLookahead) {
        return startIdx + 1;
      }
    }
  }

  return opened ? scanned.length : startIdx + 1;
}

function makeSignature(rawLine: string): string {
  const compact = rawLine.trim().replace(/\s+/g, " ");
  return compact.length > 120 ? `${compact.slice(0, 117)}...` : compact;
}

function extractTsJsOutline(lines: string[]): OutlineSymbol[] {
  const scanned = scanBraceLines(lines, "js");
  const symbols: OutlineSymbol[] = [];
  const classRanges: Array<{ start: number; end: number }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const info = scanned[i]!;
    const trimmed = info.stripped.trim();
    if (!trimmed) continue;

    const lineNum = i + 1;

    if (info.depthBefore === 0) {
      let match: RegExpExecArray | null;

      if (
        (match =
          /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(
            trimmed,
          ))
      ) {
        symbols.push({
          name: match[1]!,
          kind: "function",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, {
            allowSemicolonEnd: true,
            skipParenBraces: true,
          }),
          depth: 0,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if (
        (match =
          /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(
            trimmed,
          ))
      ) {
        const endLine = findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true });
        classRanges.push({ start: lineNum, end: endLine });
        symbols.push({
          name: match[1]!,
          kind: "class",
          start_line: lineNum,
          end_line: endLine,
          depth: 0,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if (
        (match =
          /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(
            trimmed,
          ))
      ) {
        symbols.push({
          name: match[1]!,
          kind: "interface",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true }),
          depth: 0,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if (
        (match =
          /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\b/.exec(
            trimmed,
          ))
      ) {
        symbols.push({
          name: match[1]!,
          kind: "type",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true }),
          depth: 0,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if (
        (match =
          /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(
            trimmed,
          ))
      ) {
        symbols.push({
          name: match[1]!,
          kind: "enum",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true }),
          depth: 0,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if (
        (match =
          /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$.]*)/.exec(
            trimmed,
          ))
      ) {
        symbols.push({
          name: match[1]!,
          kind: "namespace",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true }),
          depth: 0,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if (
        (match =
          /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/.exec(
            trimmed,
          ))
      ) {
        symbols.push({
          name: match[1]!,
          kind: "function",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, {
            allowSemicolonEnd: true,
            skipParenBraces: true,
          }),
          depth: 0,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if ((match = /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/.exec(trimmed))) {
        symbols.push({
          name: match[1]!,
          kind: "const",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true }),
          depth: 0,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }
    } else if (info.depthBefore === 1) {
      const insideClass = classRanges.some((r) => lineNum > r.start && lineNum < r.end);
      if (!insideClass) continue;

      const methodMatch =
        /^(?:(?:public|private|protected|static|readonly|override|abstract|declare|async|get|set)\s+)*([A-Za-z_$#][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(
          trimmed,
        );
      if (methodMatch) {
        const name = methodMatch[1]!;
        if (JS_CONTROL_KEYWORDS.has(name)) continue;
        symbols.push({
          name,
          kind: name === "constructor" ? "constructor" : "method",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, {
            allowSemicolonEnd: true,
            skipParenBraces: true,
          }),
          depth: 1,
          signature: makeSignature(lines[i]!),
        });
      }
    }
  }

  return symbols;
}

function extractGoOutline(lines: string[]): OutlineSymbol[] {
  const scanned = scanBraceLines(lines, "go");
  const symbols: OutlineSymbol[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const info = scanned[i]!;
    if (info.depthBefore !== 0) continue;
    const trimmed = info.stripped.trim();
    if (!trimmed) continue;

    const lineNum = i + 1;
    let match: RegExpExecArray | null;

    // Method with receiver: func (r *Server) Start(...)
    if ((match = /^func\s+\(([^)]+)\)\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(trimmed))) {
      const recvParts = match[1]!.trim().split(/\s+/);
      const recvType = (recvParts[recvParts.length - 1] ?? "").replace(/^\*/, "");
      const methodName = recvType ? `${recvType}.${match[2]!}` : match[2]!;
      symbols.push({
        name: methodName,
        kind: "method",
        start_line: lineNum,
        end_line: findBraceBlockEnd(scanned, i, { skipParenBraces: true }),
        depth: 0,
        signature: makeSignature(lines[i]!),
      });
      continue;
    }

    // Function: func Name(...)
    if ((match = /^func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(trimmed))) {
      symbols.push({
        name: match[1]!,
        kind: "function",
        start_line: lineNum,
        end_line: findBraceBlockEnd(scanned, i, { skipParenBraces: true }),
        depth: 0,
        signature: makeSignature(lines[i]!),
      });
      continue;
    }

    // Type declarations
    if ((match = /^type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s+struct\b/.exec(trimmed))) {
      symbols.push({
        name: match[1]!,
        kind: "struct",
        start_line: lineNum,
        end_line: findBraceBlockEnd(scanned, i, { goSingleLineType: true }),
        depth: 0,
        signature: makeSignature(lines[i]!),
      });
      continue;
    }

    if ((match = /^type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s+interface\b/.exec(trimmed))) {
      symbols.push({
        name: match[1]!,
        kind: "interface",
        start_line: lineNum,
        end_line: findBraceBlockEnd(scanned, i, { goSingleLineType: true }),
        depth: 0,
        signature: makeSignature(lines[i]!),
      });
      continue;
    }

    if ((match = /^type\s+([A-Za-z_]\w*)\b/.exec(trimmed))) {
      symbols.push({
        name: match[1]!,
        kind: "type",
        start_line: lineNum,
        end_line: findBraceBlockEnd(scanned, i, { goSingleLineType: true }),
        depth: 0,
        signature: makeSignature(lines[i]!),
      });
    }
  }

  return symbols;
}

function extractRustOutline(lines: string[]): OutlineSymbol[] {
  const scanned = scanBraceLines(lines, "rust");
  const symbols: OutlineSymbol[] = [];
  const containerRanges: Array<{ start: number; end: number; kind: "impl" | "trait" | "mod" }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const info = scanned[i]!;
    if (info.depthBefore > 1) continue;
    const trimmed = info.stripped.trim();
    if (!trimmed) continue;

    const lineNum = i + 1;
    const depth = info.depthBefore;
    const parentContainer =
      depth === 1
        ? containerRanges.find((r) => lineNum > r.start && lineNum < r.end)
        : undefined;
    if (depth === 1 && !parentContainer) continue;

    let match: RegExpExecArray | null;

    if (
      (match =
        /^(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)/.exec(
          trimmed,
        ))
    ) {
      symbols.push({
        name: match[1]!,
        kind:
          depth === 1 && (parentContainer?.kind === "impl" || parentContainer?.kind === "trait")
            ? "method"
            : "function",
        start_line: lineNum,
        end_line: findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true }),
        depth,
        signature: makeSignature(lines[i]!),
      });
      continue;
    }

    if (depth === 0 || parentContainer?.kind === "mod") {
      if ((match = /^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/.exec(trimmed))) {
        symbols.push({
          name: match[1]!,
          kind: "struct",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true }),
          depth,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if ((match = /^(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/.exec(trimmed))) {
        symbols.push({
          name: match[1]!,
          kind: "enum",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true }),
          depth,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if ((match = /^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)/.exec(trimmed))) {
        const endLine = findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true });
        if (depth === 0) containerRanges.push({ start: lineNum, end: endLine, kind: "trait" });
        symbols.push({
          name: match[1]!,
          kind: "trait",
          start_line: lineNum,
          end_line: endLine,
          depth,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if ((match = /^(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(.+?)(?:\s+where\b|\s*\{|$)/.exec(trimmed))) {
        const endLine = findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true });
        if (depth === 0) containerRanges.push({ start: lineNum, end: endLine, kind: "impl" });
        symbols.push({
          name: match[1]!.trim(),
          kind: "impl",
          start_line: lineNum,
          end_line: endLine,
          depth,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if ((match = /^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)/.exec(trimmed))) {
        const endLine = findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true });
        if (depth === 0) containerRanges.push({ start: lineNum, end: endLine, kind: "mod" });
        symbols.push({
          name: match[1]!,
          kind: "mod",
          start_line: lineNum,
          end_line: endLine,
          depth,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if ((match = /^(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/.exec(trimmed))) {
        symbols.push({
          name: match[1]!,
          kind: "type",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true }),
          depth,
          signature: makeSignature(lines[i]!),
        });
        continue;
      }

      if ((match = /^macro_rules!\s+([A-Za-z_]\w*)/.exec(trimmed))) {
        symbols.push({
          name: match[1]!,
          kind: "macro",
          start_line: lineNum,
          end_line: findBraceBlockEnd(scanned, i, { allowSemicolonEnd: true }),
          depth,
          signature: makeSignature(lines[i]!),
        });
      }
    }
  }

  return symbols;
}

function measureIndent(line: string): number {
  let indent = 0;
  for (const ch of line) {
    if (ch === " ") indent += 1;
    else if (ch === "\t") indent += 4;
    else break;
  }
  return indent;
}

function computePythonTripleQuoteMask(lines: string[]): boolean[] {
  const insideTriple: boolean[] = [];
  let activeQuote: '"""' | "'''" | null = null;

  for (const line of lines) {
    insideTriple.push(activeQuote !== null);
    let i = 0;
    while (i < line.length) {
      if (activeQuote !== null) {
        if (line.startsWith(activeQuote, i)) {
          activeQuote = null;
          i += 3;
          continue;
        }
        if (line[i] === "\\") {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }

      const ch = line[i]!;
      if (ch === "#") break;
      if (line.startsWith('"""', i)) {
        activeQuote = '"""';
        i += 3;
        continue;
      }
      if (line.startsWith("'''", i)) {
        activeQuote = "'''";
        i += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = ch;
        i += 1;
        while (i < line.length) {
          if (line[i] === "\\") {
            i += 2;
            continue;
          }
          if (line[i] === q) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      i += 1;
    }
  }

  return insideTriple;
}

function extractPythonOutline(lines: string[]): OutlineSymbol[] {
  const insideTriple = computePythonTripleQuoteMask(lines);
  const symbols: OutlineSymbol[] = [];
  const stack: Array<{ kind: "class" | "function"; indent: number }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    if (insideTriple[i]) continue;
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = measureIndent(raw);
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) {
      stack.pop();
    }

    let match: RegExpExecArray | null;
    let kind: "class" | "function" | "method" | null = null;
    let name: string | null = null;

    if ((match = /^class\s+([A-Za-z_]\w*)\b/.exec(trimmed))) {
      kind = "class";
      name = match[1]!;
    } else if ((match = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed))) {
      const parent = stack[stack.length - 1];
      kind = parent?.kind === "class" ? "method" : "function";
      name = match[1]!;
    }

    if (!kind || !name) continue;

    // Find end_line by scanning forward until indentation drops to <= indent
    let endLine = i + 1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (insideTriple[j]) {
        endLine = j + 1;
        continue;
      }
      const nextRaw = lines[j]!;
      const nextTrimmed = nextRaw.trim();
      if (!nextTrimmed || nextTrimmed.startsWith("#")) {
        continue;
      }
      const nextIndent = measureIndent(nextRaw);
      if (nextIndent <= indent) {
        break;
      }
      endLine = j + 1;
    }

    symbols.push({
      name,
      kind,
      start_line: i + 1,
      end_line: endLine,
      depth: stack.length,
      signature: makeSignature(raw),
    });

    stack.push({ kind: kind === "class" ? "class" : "function", indent });
  }

  return symbols;
}

function extractMarkdownOutline(lines: string[]): OutlineSymbol[] {
  const headings: Array<{ level: number; name: string; start_line: number }> = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();

    if (fenceChar !== null) {
      const closeMatch = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`).exec(trimmed);
      if (closeMatch) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (openMatch) {
      fenceChar = openMatch[1]![0] as "`" | "~";
      fenceLen = openMatch[1]!.length;
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/.exec(trimmed);
    if (headingMatch) {
      headings.push({
        level: headingMatch[1]!.length,
        name: headingMatch[2]!.trim(),
        start_line: i + 1,
      });
    }
  }

  return headings.map((h, idx) => {
    let rawEnd = lines.length;
    for (let k = idx + 1; k < headings.length; k += 1) {
      if (headings[k]!.level <= h.level) {
        rawEnd = headings[k]!.start_line - 1;
        break;
      }
    }
    // Trim trailing blank lines from the section range
    while (rawEnd > h.start_line && lines[rawEnd - 1]!.trim() === "") {
      rawEnd -= 1;
    }
    return {
      name: h.name,
      kind: `h${h.level}`,
      start_line: h.start_line,
      end_line: Math.max(h.start_line, rawEnd),
      depth: h.level - 1,
    };
  });
}
