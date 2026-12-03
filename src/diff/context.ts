import { execFileSync } from "node:child_process";
import type { HunkRecord } from "../schema/types.ts";
import { RevisionFileReader } from "./revision.ts";

export interface HunkContextSnippet {
  hunk_id: string;
  surrounding_code?: string;
  call_sites: string[];
}

export interface HunkContextOptions {
  windowLines?: number;
  /** Include numbered surrounding lines (costs prompt tokens; off by default). */
  includeSurrounding?: boolean;
}

type ContextHunk = Pick<HunkRecord, "id" | "path" | "new_range" | "enclosing_symbol">;

function extractLikelySymbolName(symbolHeader: string | undefined): string | null {
  if (!symbolHeader) return null;
  const match =
    /\b(?:function|class|def|fn|func|const|let|var)\s+([A-Za-z_][A-Za-z0-9_]{2,})/.exec(
      symbolHeader,
    ) ??
    /\b([A-Za-z_][A-Za-z0-9_]{3,})\s*\(/.exec(symbolHeader) ??
    // AST-qualified names such as `AuthService.verifyToken`
    /(?:^|\.)([A-Za-z_][A-Za-z0-9_]{2,})$/.exec(symbolHeader.trim());
  return match?.[1] ?? null;
}

/**
 * Collects bounded, targeted context for hunks: lightweight repo call-sites via `git grep`
 * and (optionally) surrounding lines. Reads the diff's new-side snapshot through `reader`
 * and memoizes greps per symbol, so many hunks inside one symbol cost a single grep.
 */
export class HunkContextCollector {
  private readonly reader: RevisionFileReader;
  private readonly grepMemo = new Map<string, string[]>();

  constructor(cwd: string, reader?: RevisionFileReader) {
    this.reader = reader ?? new RevisionFileReader(cwd);
  }

  collect(hunk: ContextHunk, options: HunkContextOptions = {}): HunkContextSnippet {
    const windowLines = options.windowLines ?? 12;
    let surrounding_code: string | undefined;

    if (options.includeSurrounding && hunk.new_range[0] > 0) {
      const text = this.reader.read(hunk.path);
      if (text !== null) {
        const fileLines = text.split(/\r?\n/);
        const start = Math.max(1, hunk.new_range[0] - windowLines);
        const end = Math.min(fileLines.length, hunk.new_range[1] + windowLines);
        const numbered: string[] = [];
        for (let ln = start; ln <= end; ln += 1) {
          numbered.push(`${ln}: ${fileLines[ln - 1] ?? ""}`);
        }
        surrounding_code = numbered.join("\n");
      }
    }

    const sym = extractLikelySymbolName(hunk.enclosing_symbol);
    const call_sites = sym
      ? this.grepSymbol(sym)
          .filter((line) => !line.startsWith(`${hunk.path}:`))
          .slice(0, 5)
      : [];

    return { hunk_id: hunk.id, surrounding_code, call_sites };
  }

  private grepSymbol(sym: string): string[] {
    const hit = this.grepMemo.get(sym);
    if (hit) return hit;

    const lines: string[] = [];
    try {
      const raw = execFileSync(
        "git",
        ["grep", "-n", "-F", "-w", "--max-count=3", sym, ...this.reader.grepTargetArgs()],
        {
          cwd: this.reader.cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          maxBuffer: 1024 * 1024,
        },
      );
      const prefix = this.reader.grepLinePrefix();
      for (const line of raw.split("\n")) {
        let trimmed = line.trim();
        if (!trimmed) continue;
        if (prefix && trimmed.startsWith(prefix)) trimmed = trimmed.slice(prefix.length);
        lines.push(trimmed.slice(0, 140));
        // Keep extra so per-hunk filtering of the hunk's own file still leaves 5
        if (lines.length >= 40) break;
      }
    } catch {
      // git grep exits 1 when there are no matches
    }
    this.grepMemo.set(sym, lines);
    return lines;
  }
}

/**
 * One-shot helper kept for API compatibility. Prefer a shared HunkContextCollector when
 * processing many hunks.
 */
export function extractHunkContext(
  cwd: string,
  hunk: ContextHunk,
  windowLines = 12,
  reader?: RevisionFileReader,
): HunkContextSnippet {
  return new HunkContextCollector(cwd, reader).collect(hunk, {
    windowLines,
    includeSurrounding: true,
  });
}
