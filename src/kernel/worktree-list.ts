export type PorcelainWorktree = { path: string; branch?: string };

/**
 * Parse `git worktree list --porcelain` output. Git 2.36+ escapes paths in
 * `-z` mode (NUL separated fields and records); older Git only supports the
 * newline form. Both forms produce the same records.
 */
export function parseWorktreePorcelain(
  output: string,
  nul: boolean,
): PorcelainWorktree[] {
  return (nul ? output.split("\0\0") : output.split(/\n\n+/))
    .filter((record) => record.trim() !== "")
    .map((record) => {
      const fields = nul ? record.split("\0") : record.split("\n");
      const path = fields
        .find((field) => field.startsWith("worktree "))
        ?.slice(9);
      if (!path) throw new Error("Invalid Git worktree registration");
      const branch = fields
        .find((field) => field.startsWith("branch refs/heads/"))
        ?.slice(18);
      return { path, ...(branch === undefined ? {} : { branch }) };
    });
}
