import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type {
  HunkAudit,
  HunkExplainerMeta,
  HunkRecord,
  HunkStatus,
  HunkWhat,
  HunkWhy,
  RiskLevel,
} from "../schema/types.ts";

/** Semantic group the hunk belonged to when explained, so cache hits keep their grouping. */
export interface CachedGroupInfo {
  title: string;
  intent: string;
  order_rationale?: string;
  risk: RiskLevel;
}

export interface CachedJudgeVerdict {
  model: string;
  verdict: "judge_passed" | "judge_failed";
  note?: string;
}

export interface CachedHunkEntry {
  cache_key: string;
  hunk_id: string;
  saved_at: string;
  status: HunkStatus;
  what?: HunkWhat;
  why?: HunkWhy;
  explainer_meta?: HunkExplainerMeta;
  audit?: HunkAudit;
  group?: CachedGroupInfo;
  /** Semantic-grounding judge verdict, reused when the same judge model runs again. */
  judge?: CachedJudgeVerdict;
}

export function computeHunkCacheKey(params: {
  hunk: Pick<HunkRecord, "id" | "patch">;
  declaredIntent?: string;
  explainerKey: string;
  auditorKey?: string;
}): string {
  return createHash("sha256")
    .update(
      [
        params.hunk.id,
        params.hunk.patch,
        params.declaredIntent ?? "",
        params.explainerKey,
        params.auditorKey ?? "",
      ].join("\0"),
    )
    .digest("hex")
    .slice(0, 24);
}

export class HunkResultCache {
  private readonly dir: string;

  constructor(cwd: string, relDir = ".diffgloss/cache") {
    this.dir = path.isAbsolute(relDir) ? relDir : path.join(cwd, relDir);
  }

  get(cacheKey: string): CachedHunkEntry | null {
    const file = path.join(this.dir, `${cacheKey}.json`);
    if (!existsSync(file)) return null;
    try {
      const entry = JSON.parse(readFileSync(file, "utf8")) as CachedHunkEntry;
      // Touch on hit so prune() evicts least-recently-used entries first
      try {
        const now = new Date();
        utimesSync(file, now, now);
      } catch {
        // Read-only workspace: still a valid hit
      }
      return entry;
    } catch {
      return null;
    }
  }

  /**
   * Evicts entries unused for `maxAgeDays`, then the least-recently-used beyond `maxEntries`.
   * Returns the number of files removed. Never throws.
   */
  prune(options: { maxEntries?: number; maxAgeDays?: number; now?: number } = {}): number {
    const maxEntries = options.maxEntries ?? 5000;
    const maxAgeMs = (options.maxAgeDays ?? 30) * 86_400_000;
    const now = options.now ?? Date.now();
    let removed = 0;
    let files: Array<{ file: string; mtime: number }>;
    try {
      files = readdirSync(this.dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => {
          const file = path.join(this.dir, f);
          return { file, mtime: statSync(file).mtimeMs };
        });
    } catch {
      return 0;
    }
    files.sort((a, b) => b.mtime - a.mtime);
    files.forEach(({ file, mtime }, i) => {
      if (i >= maxEntries || now - mtime > maxAgeMs) {
        try {
          unlinkSync(file);
          removed += 1;
        } catch {
          // Ignore races with concurrent runs
        }
      }
    });
    return removed;
  }

  set(entry: CachedHunkEntry): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      const file = path.join(this.dir, `${entry.cache_key}.json`);
      writeFileSync(file, JSON.stringify(entry, null, 2), "utf8");
    } catch {
      // Non-fatal in read-only workspaces
    }
  }
}
