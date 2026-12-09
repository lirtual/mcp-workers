# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for all operations.

## Project settings

**PRs as a request surface: no.** If enabled, discovery includes only PRs with author association `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, or `NONE`.

## Shared operations

For generic GitHub issue/PR operations, including complete reads, comments before closure, sub-issues, dependencies and Wayfinder, read `setup-matt-pocock-skills/issue-tracker-github.md` through the current installed Skill reference reader. The [maintained reference](https://github.com/lirtual/matt-skills-for-chatgpt/blob/main/skills/setup-matt-pocock-skills/issue-tracker-github.md) is also available with authorized repository access. Without either, consult the current [GitHub CLI manual](https://cli.github.com/manual/) and [GitHub REST documentation](https://docs.github.com/en/rest). The project's tool choice, settings, permissions and any project-specific rules remain authoritative.

## Main merge admission

Main is protected by the repository Ruleset `main CI merge gate` (#1095). Merge through a PR only after the GitHub Actions `Required checks gate` passes for the latest base; update the branch and revalidate when main advances. The gate requires every applicable CI result without requiring human approval, and is separate from production release authorization.

If the gate itself prevents a necessary recovery, record the failed check, impact and recovery plan in the issue. Only the Owner's explicit authorization permits temporarily disabling the Ruleset; restore it and verify the active branch rules before ending recovery.
