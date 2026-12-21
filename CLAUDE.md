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

## Git identity gotcha: the sandbox's default is an AI-tool identity

This repo's `coding-standards.yml` workflow has a REQUIRED "Check commit author/committer
identities for AI attribution" step that fails the PR if any commit's author/committer
email is `noreply@anthropic.com` (or another known AI-tool identity) — because GitHub's
squash-merge synthesizes a `Co-authored-by:` trailer from it even when the commit
*message* itself is clean. The cloud sandbox's own default `git config user.name`/
`user.email` for this kind of session IS exactly that disallowed identity (`Claude
<noreply@anthropic.com>`), so a commit made without first overriding it will pass the
message-text attribution check and then fail this one. This bit an actual hourly-run PR
(#2709, caught and fixed-forward by amending the commit's author before this note
existed — see #2710's run).

Before committing anything in this repo, set:

```sh
git config --global user.name "Toby Morning"
git config --global user.email "utventures@gmail.com"
```

(This matches every real commit already on `main`, including squash-merges — `gh api user`
confirms the authenticated account's real name.) If a commit somehow still lands with the
`noreply@anthropic.com` identity, fix it forward on that branch with
`git commit --amend --author="Toby Morning <utventures@gmail.com>"` (and matching
`GIT_COMMITTER_*`), then push the corrected branch — a normal, non-force push to a *new*
branch name if the bad commit was already pushed and a force-push isn't available in this
session's permission mode.

## Do not file a GitHub issue for the hourly loop's own run summary

The hourly loop's end-of-run summary ("what was checked / fixed / filed / still
needs human attention") goes in the session transcript and, when something
needs attention, a push notification. It does **not** get filed as its own
GitHub issue (e.g. a title starting `process(build): hourly run ...`).

This was tried for a while and buried the real issue backlog under ~300
auto-closed status-log issues before `.github/workflows/auto-close-hourly-logs.yml`
was added as a tripwire (see #2670). #2685 already diagnosed the root cause and
said future runs should stop — but that fix lived only in a closed issue, which a
fresh run reading `gh issue list` (open issues) never sees, so the habit kept
recurring (#2686 onward). Putting the instruction here, in a file every run
loads, is the actual fix.

A run that finds something genuinely new and actionable still files a real
issue for it, with a normal (non-`process(build): hourly run`-prefixed) title,
same as any other bug.
