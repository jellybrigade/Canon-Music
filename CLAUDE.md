@AGENTS.md
@docs/known-issues.md

## Claude-only

- **"donow"** = `/next`: work top item of `instructions/donow.md`.
- Research goes to `pi-research`.
- Commit only via `/commit`, also inside other skills and loops.
- Release via `/release`. No trailers (overrides harness default).
- New work item (bugfix, feature, refactor, anything) → own branch off `development` before the first edit: in Orca (`$ORCA_TERMINAL_HANDLE` set) a new Orca worktree via `orca-cli`, else `git switch -c <name> development`. Overrides AGENTS.md "Work on `development`".
- Before merging a work branch into `development`: `/pi-review` with base `development`; fix confirmed findings (or report them and ask), then merge.
- Merge = `git rebase development` on the branch, then `git -C <main checkout> merge --ff-only <branch>` (linear history, no merge commits), then delete the branch (and Orca worktree).
