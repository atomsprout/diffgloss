import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { LedgerSource } from "../schema/types.ts";

/**
 * Where the "new" side of a diff lives. AST scopes, surrounding context and call-site greps
 * must read this snapshot; reading the working tree while reviewing a commit or range makes
 * symbol names and line numbers drift as soon as the checkout has moved on.
 */
export type NewSide =
  | { kind: "worktree" }
  | { kind: "index" }
  | { kind: "rev"; rev: string };

const MAX_FILE_BYTES = 50 * 1024 * 1024;

function isCommitish(cwd: string | undefined, token: string): boolean {
  if (!cwd) return false;
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${token}^{commit}`], {
      cwd,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Infers the new-side snapshot from ledger source metadata (`head_ref` wins) or from the
 * `git diff` arguments that produced the diff.
 */
export function inferNewSide(
  cwd: string | undefined,
  source?: Pick<LedgerSource, "head_ref" | "diff_args">,
): NewSide {
  if (source?.head_ref) return { kind: "rev", rev: source.head_ref };

  const args = source?.diff_args ?? [];
  if (args[0] === "show" && args[1] && !args[1].startsWith("-")) {
    return { kind: "rev", rev: args[1] };
  }

  const dashDash = args.indexOf("--");
  const revArgs = dashDash >= 0 ? args.slice(0, dashDash) : args;
  const cached = revArgs.includes("--cached") || revArgs.includes("--staged");
  const positional = revArgs.filter((a) => !a.startsWith("-"));

  for (const tok of positional) {
    const range = /^(.*?)\.{2,3}(.*)$/.exec(tok);
    if (range) return { kind: "rev", rev: range[2] || "HEAD" };
  }

  // Without a `--` separator, positional args may be paths; only count real commits.
  const revs =
    dashDash >= 0 || !cwd ? positional : positional.filter((t) => isCommitish(cwd, t));
  if (revs.length >= 2) return { kind: "rev", rev: revs[1]! };
  if (cached) return { kind: "index" };
  return { kind: "worktree" };
}

/** Memoized reader for file contents at the diff's new-side snapshot. */
export class RevisionFileReader {
  readonly cwd: string;
  readonly side: NewSide;
  private readonly memo = new Map<string, string | null>();

  constructor(cwd: string, side: NewSide = { kind: "worktree" }) {
    this.cwd = cwd;
    this.side = side;
  }

  read(relPath: string): string | null {
    const hit = this.memo.get(relPath);
    if (hit !== undefined) return hit;
    const content = this.load(relPath);
    this.memo.set(relPath, content);
    return content;
  }

  /** Extra `git grep` arguments that search the same snapshot. */
  grepTargetArgs(): string[] {
    if (this.side.kind === "rev") return [this.side.rev];
    if (this.side.kind === "index") return ["--cached"];
    return [];
  }

  /** Prefix `git grep <rev>` prepends to each match line (`<rev>:`), or "" otherwise. */
  grepLinePrefix(): string {
    return this.side.kind === "rev" ? `${this.side.rev}:` : "";
  }

  private load(relPath: string): string | null {
    if (this.side.kind === "worktree") {
      try {
        return readFileSync(path.join(this.cwd, relPath), "utf8");
      } catch {
        return null;
      }
    }
    const spec =
      this.side.kind === "index" ? `:${relPath}` : `${this.side.rev}:${relPath}`;
    try {
      return execFileSync("git", ["show", spec], {
        cwd: this.cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: MAX_FILE_BYTES,
      });
    } catch {
      // Deleted on the new side, or not a git repo
      return null;
    }
  }
}

export function createNewSideReader(
  cwd: string,
  source?: Pick<LedgerSource, "head_ref" | "diff_args">,
): RevisionFileReader {
  return new RevisionFileReader(cwd, inferNewSide(cwd, source));
}
