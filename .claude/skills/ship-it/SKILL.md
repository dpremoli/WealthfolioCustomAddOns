---
name: ship-it
description: This repo's process for taking a change from idea to a green pull request. Use when the user says "ship it", or asks to build, fix or change something in an add-on, the kit or the tooling and have it pushed.
---
# Ship it

You are the main session. Do stages 0, 7, 8 and 9 yourself. Start every other stage with the Agent tool
(`subagent_type` = the agent's name); the agent file sets its model and effort, so don't override them.
Give an agent the request, the paths it needs and the previous stage's output, not your opinion.
Agents never commit. You commit after stages 3, 4 and 6 (`git add -A && git commit`), because "the diff" is
always `git diff origin/main...HEAD`: an uncommitted change is not in it. Give agents that command. An agent
that is given an empty diff says so and stops; commit and start it again.

**0. Look around.** `git fetch`, `git worktree list`, `gh pr list`, and `git status -s` in each worktree.
Work in your own worktree, branched from `origin/main`. If another session is changing a file you need,
agree it with that session or the user first.

**Choose the size.** Stage 0 always runs. Then:
- *No product change* (README, docs/, comments, new tests): stages 3, 7, 8. This does **not** include CLAUDE.md,
  DESIGN.md, `.claude/`, `tooling/`, workflows, `package.json` or the known-gap lists. If 7 or 8 sends you
  to stage 6 at this size, ship-code-reviewer checks the fix.
- *Small fix* (one add-on, about 50 lines): 3, 5, 6, 7, 8.
- *Anything else*: every stage. Always every stage for the kit, importing, reconciling, transfer links,
  deleting activities, storage keys or migrations, manifest permissions, and workflows.
- Stage 9 follows at any size, once a merge has released something.

| Stage | Agent (model) | Give it | You get | Stop and ask the user if |
| --- | --- | --- | --- | --- |
| 1 Plan | ship-planner (opus) | the request, relevant docs | tasks, files, a test for each | only the user can answer something |
| 2 Red-team | ship-red-team (sonnet) | the request, the plan | objections, each with a failure case and a severity | a blocker is still open after one revision: send the objections to ship-planner once, then ship-red-team rechecks once |
| 3 Code | ship-coder (sonnet) | the plan, or the bug | a failing test first where behaviour changes (not for a README edit), then code; for a user-facing add-on change, `pnpm bump <addon> <level>` once, here (level: patch, minor or major); the commands run | the same failure survives three attempts |
| 4 Simplify | ship-simplifier (sonnet) | the diff | a smaller diff, same tests | a test result changes: undo that change and go on |
| 5 Review | ship-code-reviewer (opus), and ship-design-reviewer (opus) if a page, component or its text changed; start them together | the diff, the plan | findings, each with a severity | — (no blockers or majors: skip 6) |
| 6 Fix | ship-coder (sonnet) | the blockers and majors | fixes; the reviewer who found them checks them | two rounds of 5 and 6 leave a blocker or major |

**7. Check what changed.** Only the tests for the files you changed (`pnpm --filter <package> exec vitest run
<file>`) and `pnpm --filter <package> type-check`. The full suite (`ci.yml`) and the host tests (`host.yml`) run
on GitHub in step 8: never run `pnpm check`, `pnpm test` or `pnpm test:host` on the NAS (no swap; parallel
full runs froze it on 2026-12-23). On a failure, go to 6 with the failure as the finding.

**8. Push and watch.** Merge `origin/main` in if it moved, and repeat 7. Push, open the PR, run
`gh pr checks <n> --watch`; right after the PR opens it may find no checks yet: wait a few seconds and try
again. On red, read `gh run view <id> --log-failed`, reproduce it, go to 6. Rerun a job only for a failure
outside the change, and say so.

**9. Install.** Only after the merge (the user merged, or told you to) and only if it released something. Watch
`release.yml` to success (`gh run list --workflow release.yml`, then `gh run watch <id>`). Check out the merged
`origin/main` first (`git fetch`, then a worktree or branch at `origin/main`): the script reads the versions from
the checkout. Then run `pnpm install:live --dry-run` and, if that is clean, `pnpm install:live` yourself; don't leave it
to the user. It installs each newly released add-on that is already in the user's Wealthfolio, through a throwaway container
of the same image, backs up the database and the old add-on folders, and swaps the folders on disk. Tell the user what was
installed, where the backup is, and every permission function it added by name: new permission functions do not stop the
install (the user asked for releases to be installed directly), but must be named. Open Wealthfolio tabs need a reload.
A new network host does stop it; tell the user to install that release from file in the UI, where they approve it.
Ask also if the script fails. Never uninstall through the API to update: that deletes the add-on's saved storage. Pass
`--container <name>` if the container is not called `Wealthfolio`.

**Limits.** Stages 7 and 8 may go back to 6 three times in total; then stop and ask the user. Anything changed
after a review goes back to the same reviewer, including how a merge conflict was resolved.

**Never**
- push to `main`, force-push a shared branch, or merge a red PR;
- skip, weaken or delete a test to get green. A new known-gap, known-issue or known-bug entry needs its reason
  in the PR text;
- put real financial data in anything public: code, tests, screenshots, commits, PR text;
- test against the live Wealthfolio container. `pnpm test:host` starts its own. The one allowed contact is
  `pnpm install:live` in stage 9, which reads the container's settings and the data folder, and writes only the
  add-on folders it updates and `backups/`.

**Finish at a green PR**, unless you were told to merge. Merging to `main` publishes every bumped add-on. Say what
`pnpm release:plan` would publish and let the user merge, unless they told you to merge in this task; if you merged, go on to
stage 9.
