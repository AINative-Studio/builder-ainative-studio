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

## Do not post an hourly "still broken" comment on an already-diagnosed, human-blocked issue

The same log-spam failure mode from the section above recurred on a single
long-lived *issue*'s comment thread instead of as separate issues: #2745
(the Bedrock "Access to Anthropic models is not allowed for this account"
account-wide 400) collected ~100+ near-duplicate "Re-checked ~1 hour later:
still live, unchanged (Nth confirmation)" comments over 7+ days, because each
hourly run re-verified the live symptom (correctly, per the "real verification"
rule) and then, by default, posted that reconfirmation as a new comment every
single time — even though the root cause was fully diagnosed in the original
report on day one, the fix needs a human with Railway/AWS Bedrock console
access (reverting or re-granting `BEDROCK_MODEL_ID`), and nothing in the repo
can confirm or change that from here.

Going forward: once an issue's root cause is fully diagnosed and the only
remaining step is a human taking an action this session cannot take (an infra/
secret change, a merge, an account-level grant), re-verify the live symptom
each run as normal, but only add a new comment when the status actually
*changes* (it starts passing, the error signature changes, or new quantified
downstream damage worth recording appears) or roughly once every 24 hours as a
single rolled-up heartbeat, not every hour. Still surface a still-open,
human-blocked issue like this prominently in the run's own summary/push
notification every time it remains unresolved — silence is for when a check
comes back clean, not for a known blocker still waiting on a human.

### The 24-hour heartbeat check must use the real comment timestamp, not a feel

This rule kept getting violated anyway, on #2745 itself: runs posted 8
heartbeat comments between 2026-12-31T18:57Z and 2027-01-01T09:02Z, several
under 2 hours apart, each one individually *claiming* in its own text to be a
"24h heartbeat" or "N days since last check-in" (see #2789). The rule's
wording was never the problem — each run was estimating elapsed time from
something other than the actual GitHub comment timestamp (the issue's filing
date, a rough "feels like a day" guess, sustained-reproduction duration,
etc.), so the 24h check was never actually being enforced against real data.

Before posting *any* comment on #2745 (or any other issue under this rule),
run this first and use its answer, not a guess:

```sh
gh api "repos/OWNER/REPO/issues/NNNN/comments?per_page=100" --paginate \
  --jq '.[].created_at' | tail -1
```

`-f per_page=1` with no `page` looks like it asks for the single most recent
comment, but GitHub's issue-comments endpoint has no sort/direction
parameter and returns comments oldest-first — so `per_page=1` on its own
fetches only page 1's one comment, i.e. the very *first* comment ever
posted, not the latest. That version was caught on #2745 itself: it
returned the issue's original 2026-12-24T08:49:36Z comment as "the real
last-comment timestamp" even though the issue had 124 comments and the
actual latest one was from 2027-01-02T13:57:08Z — always >20h "old" by
construction, so the check could never have blocked a single post. Fetching
every page and taking the true last entry (or computing the last page from
the issue's `comments` count) is the only way to get the real value.

Hard rule: if that real last-comment timestamp is under ~20 hours old, do not
post, regardless of how long it "feels" like since the issue was filed, since
the underlying symptom started, or since some other milestone — only the
actual last-*comment* timestamp counts toward the 24h window.
