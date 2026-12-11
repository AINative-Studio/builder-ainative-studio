# CLAUDE.md

Repo-specific notes for an automated Claude Code session (including the
unattended overnight hourly loop) working in this repository.

## Commits, branches, PRs

- Commit messages and PR descriptions carry no AI attribution (no
  "Co-Authored-By: Claude", no session links). Style: `type(scope): summary (#issue)`,
  e.g. `fix(build): checkRenderHealth now flags the no-entrypoint placeholder as broken, not clean (#2416)`.
- Branch names: `feature/issue-{number}-{slug}` or `bug/issue-{number}-{slug}`.
- Package manager is pnpm (`pnpm-lock.yaml`) — use `pnpm install --frozen-lockfile`, not `npm ci`/`npm install`.
- Run `npx tsc --noEmit` and `npx vitest run` clean before any commit.

## `gh api` gotcha: body from a file

`gh api ... -f body=@/path/to/file` does **not** read the file — `-f`/`--raw-field`
only accepts a literal string, so it posts the literal text `@/path/to/file` as the
issue/PR body. This has silently destroyed the body of several issues and PRs across
past hourly runs (e.g. #2320, #2322, #2402's original comment, #2417, #2452, #2492,
#2500, #2504 all had to be reconstructed from their titles).

Use `-F`/`--field` instead, which does expand `@path`:

```sh
gh api repos/OWNER/REPO/issues -F body=@/path/to/body.md -f title="..."
gh api repos/OWNER/REPO/issues/NUMBER -X PATCH -F body=@/path/to/body.md
```

Always spot-check the created/updated body (`--jq '.body'`) starts with real content,
not a bare `@/...` path, before moving on.
