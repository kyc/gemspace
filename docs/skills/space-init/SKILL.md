---
name: space-init
description: Initialize a local coding session with the gemspace MCP server (open_workspace) and enforce low-RTT batching, verification, and safety discipline across subsequent search, read, edit, and shell workflows. Use whenever the user asks to inspect, debug, review, or modify local repositories or run local builds/tests via gemspace.
---

# GemSpace Session & Workflow

Operate local repositories through the `gemspace` MCP server with minimal remote round trips.

## 1. Bootstrap Workspace (`open_workspace`)

- If the user gives a short repository name instead of a full path, default to `~/Work/<repo>` (adjust if the user specifies another root).
- Call `open_workspace` **strictly once** per repository in a conversation and reuse its `workspace_id` for all subsequent tool calls without re-opening.
- Default to `mode="checkout"`. Use `mode="worktree"` only when the user requests isolated changes, a clean branch/experiment, or parallel edits.
- Consume the returned directory listing, Git/manifest snapshot, and project `AGENTS.md` / `CLAUDE.md` immediately—do not issue redundant `git status` or manifest reads that duplicate the cold-start snapshot.

## 2. Remote RTT & Batching Discipline

- **Search**: Combine related `grep`, `glob`, and read-only `git` lookups into a single `batch_search` call instead of serial queries.
- **Read**: Batch all target files (up to 16) into a single `read_files` call. Read regular files directly without pre-paginating (default window is 700 lines with exact `next_offset` on budget truncation). Use `mode="outline"` only for very large or truncated files before slicing specific line ranges.
- **Edit + Verify**: Always read the target region before editing. Combine all related edits/creations and the post-edit build/typecheck/test command into one `apply_edits(verify=...)` call. Never copy `123: ` line-number prefixes from `read_files` into `old_text`.
- **Run Commands**: Use `exec_run` with `compact=true` for standalone checks, and pass `cmds=[...]` for independent sequential checks that should not short-circuit on non-zero exit. Pass `yield_ms=55000` for slow builds/test suites.
- **Inspect Truncated Output**: When `exec_run` or `apply_edits(verify)` truncates failure output, use the returned `session_id` with `exec_poll(offset_bytes=...)` or `exec_poll(tail_bytes=...)` to inspect the archived output instead of re-running the command. Use `exec_kill` to clean up stuck or abandoned background processes.

## 3. Safety & Wrap-Up

- Follow the repository's loaded `AGENTS.md` / `CLAUDE.md` constraints as project-level ground truth.
- Never run remote-mutating or irreversible operations (`git push`, `git reset --hard`, destructive file deletion, force-closing dirty worktrees) without explicit user confirmation.
- Verify code changes with the repository's typecheck/build/test commands before reporting completion.
- Close finished `mode="worktree"` sessions with `close_workspace` once the user confirms cleanup, or report the worktree path/branch clearly for review.
- Keep responses concise: summarize concrete edits, key paths, and actual verification outcomes.
