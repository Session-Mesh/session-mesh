# Contributing to session-mesh

Thank you for considering a contribution. session-mesh is an alpha project developed in public by
the maintainers listed in [CONTRIBUTORS.md](CONTRIBUTORS.md#maintainers). This page says what a pull request needs to be
merged: the technical rules, and the contributor license agreement (CLA) that every contributor
accepts once, by adding a line to [CLA-SIGNATORIES.md](CLA-SIGNATORIES.md) in a commit of their own.

For a vulnerability, do not open an issue or a pull request: follow [SECURITY.md](SECURITY.md).

## Before you start

For anything larger than a small fix, open an issue first and describe the problem and the change
you have in mind. The project has strong opinions about its trust boundaries
([SECURITY.md](SECURITY.md#threat-model)), and a short discussion avoids work that cannot be merged.

The text of each new issue opened by a non-maintainer is sent to a third-party model for classification
([how](docs/development.md#automatic-issue-triage)), whatever the answer; one of the labels `bug`,
`enhancement`, `documentation` or `question` is added only when the answer is confident. Do not paste
secrets in an issue. A maintainer can change the label.

## A pull request at a glance

1. Branch from `main` and open the pull request against `main`. For dependent changes, follow
   [Stacked pull requests](#stacked-pull-requests).
2. Run `scripts/test-local.sh` before pushing ([Tests](#tests)).
3. Accept the CLA once by adding your line to [CLA-SIGNATORIES.md](CLA-SIGNATORIES.md) in a commit
   of your own ([How to accept it](#how-to-accept-it)).
4. Say in the description whether the change is a fix for the released line (`semver: patch`) or
   not (`semver: minor`). A maintainer sets the label if you cannot set labels on the repository.
5. Describe a change users notice in one new file `changelog.d/<number>-<slug>.md`, never by
   editing `CHANGELOG.md` ([changelog.d/README.md](changelog.d/README.md)). A change no user sees
   (tests, CI, internal documentation) needs none: say `Changelog: none: <reason>` on a line of
   the description.
6. Keep the branch a straight line by rebasing on its base branch
   ([How a pull request is merged](#how-a-pull-request-is-merged)).
7. Wait for the required checks below, the automatic CodeRabbit review and a maintainer's review.
   A maintainer merges with "Rebase and merge", the only merge method the repository allows, through the
   [merge queue](#merge-queue) on `main` or by hand where the target branch permits it. A
   merged `semver: patch` pull request is then backported to `release/latest` automatically, and
   so are the changes of any other merged pull request to the CLA register files.

### Required checks

The rule of `main` and `release/**` requires these checks to pass. Each is the name shown on the
pull request.

| Check | Workflow | What it guards |
| --- | --- | --- |
| `semver label` | `branch-policy.yml` | A pull request to `main` carries exactly one `semver:` label. |
| `release branch guard` | `branch-policy.yml` | A pull request to `release/**` is a backport of a merged `semver: patch` pull request, or the CLA register changes of another merged pull request. |
| `cla` | `public-ci.yml` | Linear history (on the tip of `main` when it changes the register); every author and committer is a maintainer or a signatory ([details](#the-cla-check-blocks-the-merge)). |
| `leak check (public rules)` | `public-ci.yml` | No personal details or secrets in the files of the tree, and SPDX license headers. |
| `PR description (no personal details)` | `pr-description.yml` | Reports personal details in the description as warnings; it fails only if the tool itself fails ([Commits and identity](#commits-and-identity)). |
| `OCaml build, tests and native ptyhost gate` | `public-ci.yml` | The OCaml build and tests, and the native checks that need the built programs. |
| `frontend and Node tests` | `public-ci.yml` | Frontend type checks and builds, and the Node tests. |
| `browser tests (Chromium, shard N of 4)` | `public-ci.yml` | The browser tests, split over four jobs (`N` is 0 to 3). |

Three macOS checks run on every pull request and are **not** required: `macos (arm64, informational) / …`
(`public-ci-macos.yml`, a workflow of its own, so that the `public-ci` run never waits for the macOS
runner). The shards build and test the native programs on macOS arm64. The core shard also runs the
tests listed in `tests/macos-ci-tests.txt` (an allow-list of the Node test files known to
pass on macOS; add yours there when it passes), so that a macOS-only breakage shows on the pull
request. A macOS failure is visible on the PR. Read these checks when your change touches the installers,
the shell scripts, the OCaml code or anything platform-specific; scripts must keep working with
the bash 3.2 of macOS ([docs/development.md](docs/development.md#the-macos-job)).

No approving review is required by the rule; a maintainer reads every pull request before merging
it. CodeRabbit reviews pull requests to `main` and `release/**` (settings in
[.coderabbit.yaml](.coderabbit.yaml)); its comments are advisory.

## Technical rules

### No Python

The project has no Python. **Do not add Python files, modules or scripts.** Code and tests are
written in **OCaml** (under `ocaml/`, built with dune) or **TypeScript** (run by Node's type
stripping, for example the tests in `tests/*.test.ts`).

### Tests

- Add or update tests with every behaviour change. Node tests are found by name
  (`tests/**/*.test.{ts,mjs,cjs}`), so a new test file needs no registration.
- Before opening a pull request, run the complete local suite:

  ```sh
  scripts/test-local.sh --preflight-only   # prerequisites: Node 22.13+ or 24+, npm, git, opam, jq, bubblewrap
  scripts/test-local.sh
  ```

  [docs/development.md](docs/development.md) explains how it finds Chromium and the opam switch.
- The browser tests expect English interface text. Some of them open Chromium without setting a
  language, so Chromium takes it from your environment. On a desktop in another language, run the
  suite as CI does, in English:

  ```sh
  LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh
  ```
- The public CI (`.github/workflows/public-ci.yml`) runs the same suite on every pull request, plus a
  leak check of the tree and the [CLA check](#the-cla-check-blocks-the-merge). It must pass before a
  merge.
- Interface text goes through the catalogs in `static/i18n/`, never as a literal in the interface
  files. Tests check that every key used by the interface exists and that `en.json` and `fr.json`
  have the same keys: add each new key to both (ask in the pull request if you need help with the
  French text).

### Which PTY host the tests run

The tests that start the native PTY host (the Node tests and `scripts/preprod.sh`) read one
variable: `MESH_PTYHOST_CMD`, **the absolute path of the
`mesh-ptyhost` executable, and nothing else**. No arguments, no quotes, no shell: the value is used
as one path, so a directory name with spaces works. When it is unset they run `mesh-ptyhost` from
`PATH`; when neither exists they fail with a message naming the variable, they do not skip. To run
tests by hand against a build:

```sh
export MESH_PTYHOST_CMD="$PWD/ocaml/_build/default/bin/mesh_ptyhost_main.exe"
```

CI writes the plain path of the host its `native` job built.

### Commits and identity

- Your commit author name and e-mail address become public, permanently, in the repository history.
  Use an identity you are happy to publish; GitHub's `users.noreply.github.com` address is a good
  choice, and the CLA check expects the same address in [CLA-SIGNATORIES.md](CLA-SIGNATORIES.md).
  Do not put other e-mail addresses, machine names, personal paths, tokens or Tailscale host names
  in commits or files.
- The repository has a leak check you can run before pushing, with its public rules:

  ```sh
  node --experimental-strip-types tools/leak-guard/cli.ts worktree
  ```

  This is the check the public CI runs on the files of your pull request.
  `tools/leak-guard/cli.ts hooks install` also installs Git hooks (Git 2.54 or later,
  [tools/leak-guard/README.md](tools/leak-guard/README.md#hooks)) that check each commit message
  and identity. **The hooks are optional for contributors:** they refuse a commit that leaks
  something (the same content rules as above, agent session ids included) or whose author or
  committer address is not a GitHub noreply address. Neither is required of your pull request;
  the CI does not read commit messages.
- The description of your pull request is checked too, with the same content rules (no personal
  e-mail address, home path, tailnet address or name, token), and the CI warns on a finding: it
  shows warnings on the check and in its summary, and does not block the merge. The comment at the
  top of the pull request template says what to leave out. The check
  `PR description (no personal details)` is required, but in this warning mode it passes on a
  finding; it fails only when the tool itself cannot run. To check a description before you post
  it, save it to a file and run:

  ```sh
  node --experimental-strip-types tools/leak-guard/cli.ts pr-body description.md
  ```
- A `Signed-off-by` line (Developer Certificate of Origin) is **not required**: the CLA below already
  covers the origin of your contribution, and a sign-off would publish one more e-mail address.
- Write commit messages in English, describing what changed and why.
- You may use AI tools to prepare a contribution. By accepting the CLA you state that you have the
  right to submit everything in it, including what such a tool produced, and you answer for it as for
  any other contribution. AI attribution lines (for example "Generated with ...") are welcome in commit messages and pull
  request descriptions.

### Branches and versions

Standalone pull requests and the bottom of a [stack](#stacked-pull-requests) target `main`.
Releases of a series that is already published (0.1.x while `main` prepares 0.2) are cut from one
moving maintenance branch, `release/latest`, which points at the current minor line (today the tag
`v0.1.0`; the maintainers move it to the new tag at each minor release). It is filled by backports:
a contributor opens a pull request against it by hand only when the backport workflow reports a
conflict, as described below.

- **One label per pull request.** A pull request to `main` carries exactly one of
  `semver: patch` (a fix that the maintenance branch should also get) and `semver: minor`
  (everything else: features, changes, documentation and CI that belong to the next minor
  version). The check `semver label` fails without exactly one, and runs again when a label
  changes. A maintainer sets the label if you cannot.
- **Backport.** When a pull request labelled `semver: patch` is merged to `main` (or receives the
  label after it was merged), a workflow cherry-picks its commits onto a branch from `release/latest`
  and opens the pull request `[release/latest] <original title>`, labelled `semver: patch`, whose description
  says `Backport of #<number>`. It is reviewed and merged like any other pull request, with
  "Rebase and merge". When a cherry-pick conflicts, the workflow comments on the original pull
  request with the commands to do it by hand: open that pull request to `release/latest` yourself,
  keep the label and the line `Backport of #<number>`.
- **The CLA register always follows `main`.** The `cla` check of a pull request to
  `release/latest` reads the maintainers and the signatories on `release/latest`. So when a pull
  request without `semver: patch` is merged and changes `CONTRIBUTORS.md`, `CLA.md`,
  `CLA-SIGNATORIES.md`, `tools/cla-check/MAINTAINERS` or `.github/CODEOWNERS`, a second workflow
  backports these files alone: each commit that changes one of them is replayed onto
  `release/latest` without its other files, under its original author, and the pull request
  `[release/latest] CLA register changes of #<number>` is opened. The rest of a `semver: minor`
  pull request stays on `main`. Merge that pull request before any backport that relies on the
  new maintainer or signatory.
- **The guard.** A pull request whose base is `release/**` must carry `semver: patch` and
  reference, with `Backport of #<number>`, a pull request merged to `main` that carries
  `semver: patch` too. A pull request that changes only the five register files above may instead
  reference a merged pull request without that label that changed one of them. The check
  `release branch guard` fails otherwise. A fix that only concerns the maintenance branch is
  first made on `main` when the code exists there.
- **Tags.** A tag `v0.x.y` of the current line is pushed on a commit of `release/latest`; the release workflow accepts a
  tag on `main` or on `release/latest`, and publishes a version older than the
  current latest release without marking it "latest".
- **Security releases.** A release that fixes a vulnerability carries a line `Security: yes` in its
  release notes. Installations read it to announce the release at every notice level
  ([Update notice](docs/operations.md#update-notice)). The release workflow writes the notes
  without it: add the line right after publication, before owners are likely to see the release,
  for example with `gh release edit v0.1.4 --notes-file notes.md` after appending it to the
  published text. The marker is read from the published notes, nothing in the release process
  checks it, and an owner who already dismissed the routine banner for that tag does not see it
  again once the label changes.
- **Site and changelog.** The showcase site is deployed from `main` only: a release of a
  maintenance branch is added to `site/releases.json` by a pull request to `main` (label
  `semver: minor`, since the site is not backported), with its `CHANGELOG.md` heading.

The public CI runs on every push to `release/**` as it does on `main`, and CodeRabbit reviews
pull requests to `release/**`. The maintainers' setup of the backport workflow is in
[docs/development.md](docs/development.md#backports-to-the-maintenance-branch).

### Stacked pull requests

Use a [native GitHub stack](https://docs.github.com/en/pull-requests/how-tos/create-pull-requests/creating-stacked-pull-requests)
when a change depends on another open pull request and merits its own review. Start the bottom
branch from `main` and each subsequent branch from the one below it. Set each pull request's base
to that branch so the diff shows just its own change. Choose **Create stack** in GitHub or use the
official `gh stack` extension (`gh stack init`, `gh stack add`, `gh stack submit`). For existing
pull requests whose bases already line up, GitHub offers to link them into a stack.

- Keep all branches of a native stack in the same repository. For a dependency across forks, link
  the prerequisite in the dependent pull request and keep it in draft until it can be rebased on
  `main` after the prerequisite lands.
- Each layer gets its own description, validation steps, `semver:` label and changelog entry or
  exemption. Use `semver: patch` only if the change can be applied to `release/latest` after its
  prerequisites have landed there.
- Make review fixes in the branch that introduces the change, then rebase the branches above it.
  Use **Rebase stack** in GitHub, or `gh stack rebase` followed by `gh stack push`. If a rebase
  conflicts, resolve it locally and continue with `gh stack rebase --continue`.
- Merge or queue from the bottom of the stack, using **Rebase and merge**: either the lowest open
  pull request alone, or several consecutive layers that include it when each of them, the lowest
  included, carries `semver: minor` and changes no CLA register file. Every layer must be approved and have green checks first. After a merge GitHub
  rebases the remaining branches and retargets the next pull request to `main`: check its diff,
  label and fresh checks against `main` before merging or queueing it. Follow the
  [merge queue restrictions](#merge-queue) for changes that require an independent maintainer. If you track
  the stack locally with the extension, use `gh stack sync` after the merge.

Selecting a higher pull request to merge or auto-merge can include every open pull request below
it: check each of them before you do. A layer that carries `semver: patch` or changes a
CLA register file (see "Backport" under [Branches and versions](#branches-and-versions)) must target
`main` itself and land alone, without the layers above it, because the backport workflows only handle
pull requests whose own base is `main`. The queue's `semver label` check refuses a layer that still
targets the one below when either of the two holds such a change.

### How a pull request is merged

Pull requests are merged with **"Rebase and merge" only**: GitHub replays the commits of the pull
request, one by one (it drops the commits that are empty), on top of `main`. So a pull request is a
straight line of ordinary commits. It need not be rebased each time `main` moves, except when it
changes `CLA-SIGNATORIES.md` (for example to add your signature): the [`cla` check](#the-cla-check-blocks-the-merge)
then requires the branch to **contain the tip of `main`** when it runs.

- **No merge commits.** A rebase drops them, so what they change would not be what lands; the
  [CLA check](#the-cla-check-blocks-the-merge) refuses a pull request that contains one.
- **Update your branch by rebasing it**, never by merging `main` into it. On GitHub, use the
  **"Update with rebase"** choice of the "Update branch" button, not the plain "Update branch",
  which creates a merge commit. Locally:

  ```sh
  git fetch origin
  git rebase origin/main
  git push --force-with-lease
  ```

- **The merge rewrites your commits**: on `main` they have new ids, the maintainer who integrates
  the pull request is the committer (with the commit address of their account), and the new commits
  are not signed. Your author name and address stay. The "Verified" mark of a signed commit is
  therefore shown on the commits of the pull request, not on the ones that land on `main`. (The
  committer `GitHub <noreply@github.com>` comes from a squash merge or from an edit in the web
  interface, not from "Rebase and merge".)

### Merge queue

The rules for `main` require GitHub's merge queue. The
queue builds a temporary commit of the queued pull request on top of the current tip of `main`
(the ref `gh-readonly-queue/main/pr-<number>-<sha>`), waits for the required checks above on that
commit, and then lands the pull request with "Rebase and merge" itself. This holds with the queue
set to a maximum of one concurrent build and a group of one
([docs/development.md](docs/development.md#the-merge-queue)): with more concurrent builds an entry
is built on the entry ahead of it instead. A change that no longer passes on the tip of `main`
leaves the queue and the pull request stays open.

For a [stacked pull request](#stacked-pull-requests), queue the lowest open layer once it targets
`main` and its checks have run against `main`. Consecutive layers above it may be queued with
it when all of them, the lowest included, carry `semver: minor` and change no CLA register file.

For a contributor nothing changes: open the pull request, keep it a straight line of commits
and wait for the checks. On the queue's commit:

- `cla` runs again, with the same checker and the same rules, over the commits the queue would land
  (base = the commit the queue built on, which is the tip of `main` with a concurrency of one;
  head = the queue's commit). The maintainers' list is read on that base. A commit that is not
  linear, or by an address that is not covered, is refused there and the entry leaves the queue.
- `semver label` and `release branch guard` read the queued pull request again (its number is in the
  queue's branch name) and apply the same rule to its labels and base as they are when the queue
  runs them. A layer whose own base is the layer below it is accepted only if GitHub reports that
  its stack targets the queue's branch; the rule of that branch then applies to it, and on `main`
  neither it nor the layer directly below may carry `semver: patch` or change a CLA register file, and
  the layer below must carry `semver: minor`. The labels are read once, at that point: a label removed or added after the checks
  have read them does not rerun them and does not fail the queued entry. If GitHub's API cannot be
  read or the branch name does not parse, the check fails rather than passes.
- `PR description (no personal details)` reports a success without checking anything: the check is
  warning-only and the queue's commit has no description, so a description edited after queueing
  is not checked again.
- The other required checks (`leak check`, OCaml, frontend, browser shards) run unchanged.
- The macOS shards do not run (`public-ci-macos.yml` has no `merge_group` trigger),
  so a macOS run never holds a queue entry.

Pull requests that touch `.github/workflows/`, security-relevant code, the CLA files
(`CLA.md`, `CLA-SIGNATORIES.md`, `tools/cla-check/`, `CONTRIBUTORS.md`, `.github/CODEOWNERS`) or
licence files require explicit approval from a maintainer other than the author. That maintainer
reviews the exact head commit and checks that it is still current before acting. If the head
changes, the new commit needs a fresh review and approval.

GitHub does not enforce this independent approval. The approving maintainer makes the merge
decision. When the target branch requires the queue, that maintainer manually adds the
approved pull request to it. All required merge group checks still run
on the queue commit. Where direct merges are permitted, that maintainer merges by hand.
Do not enable auto-merge or let automation enqueue these changes. If the branch rules and the
review requirements cannot both be met, leave the pull request open for a repository owner
to resolve the conflict.

To remove a queued pull request, select "Remove from merge queue" on its page.
`gh pr merge --disable-auto` only cancels auto-merge before an entry reaches the queue.

## Contributor license agreement

Every contribution is accepted under the agreement in [CLA.md](CLA.md). You keep the copyright on
your work: the agreement grants licenses, it is not a transfer of ownership. The maintainers do not
sign it; its section 12 binds them among themselves.

What it does, in short (the text in [CLA.md](CLA.md) is what counts):

- You license your contribution to everyone who receives it under the project's license,
  AGPL-3.0-or-later, as with any contribution to an AGPL project.
- You also grant Atacama, and only Atacama, a broad copyright license with the right to
  sublicense, including under licenses other than the AGPL. This lets the project change its license
  later without finding and asking every past contributor. Distributing contributions under another
  license than the project's needs the agreement of every maintainer in office. In return, Atacama and the
  maintainers undertake that every distribution of your contribution is also made under the
  project's license in force when you contributed it.
- You grant a patent license to Atacama and to everyone who receives the project, under its
  license or under a license Atacama chose as the agreement allows.
- Your acceptance covers all your contributions to the project, including those you made before
  adding your line.

**The agreement was not reviewed by a lawyer**, and it does not choose a governing law. If you or
your employer need a reviewed agreement before contributing, say so in an issue.

### How to accept it

Add your line to the table in [CLA-SIGNATORIES.md](CLA-SIGNATORIES.md), **in a commit whose author
address is the one the line gives**:

```text
| Your public name | ID+login@users.noreply.github.com | 1.0 | 2026-11-20 |
```

The four fields are your public name, the e-mail address of your commits, the version of the
agreement you accept and the date. The line can go in the same commit as your contribution, or in
another commit of the same pull request, for example after the check has failed. The line and the
commit that added it, kept in the repository history, are the record of your acceptance; no external
service is involved.

- **Use your GitHub noreply address** (`ID+login@users.noreply.github.com`, shown in your GitHub
  e-mail settings) for both the commits and the line, so that no personal address is published. Set
  it with `git config user.email` in your clone before your first commit.
- **Sign your commits** (GPG or SSH, shown as "Verified" by GitHub on the pull request):
  recommended, not required. See the limit below.
- **Keep the table in alphabetical order** of public name: insert your line in its place rather than
  at the end. In a local rebase, `.gitattributes` merges this file by keeping both sides' lines, so
  a branch that adds a line does not conflict with another line added on `main`. GitHub is not
  guaranteed to do the same: if it reports a conflict on this file, rebase your branch locally as
  shown [above](#how-a-pull-request-is-merged), check that the other lines are as they are on
  `main`, and push again.
- **One line covers all your contributions** under the same version, from every pull request. Add
  one line for each address you commit with.
- **A new version of the agreement** gets a new number and a new dated section in [CLA.md](CLA.md);
  version 1.0 is never edited. Contributions made after a new version ask you to add a line naming
  it, the same way.
- **Contributions reach the project through pull requests.** If you propose code or text in an
  issue, open a pull request with it, with your line.

### The CLA check blocks the merge

The public CI runs the check `cla` on every pull request, and the branch rule of `main` requires it:
**a pull request that fails it cannot be merged.** The check judges what the pull request would
leave on `main`, and verifies three things. Its exact rules are in
[tools/cla-check/SPEC.md](tools/cla-check/SPEC.md).

1. **A straight line.** The pull request has no merge commit and no commit without a parent. If
   one of its commits changes `CLA-SIGNATORIES.md`, its branch must also contain the tip of `main`.
   Otherwise the check asks you to rebase your branch on `main` ([how](#how-a-pull-request-is-merged)).
   Only then is what the check judges what "Rebase and merge" lands: a branch behind `main` that
   leaves the register alone lands the register of `main`, which is the one the check reads.
2. **Identities.** For each commit of the pull request, the author address, and the committer
   address, must be a maintainer's or have a line in `CLA-SIGNATORIES.md` as the pull request would
   leave it.
3. **Integrity of the register.** A line the pull request adds to `main` must be added by one of its
   commits whose author address is the line's: each contributor adds their own line, and a line
   added for you by someone else is refused. A line it removes or changes must be removed by a
   commit of its holder or of a maintainer; a maintainer's correction keeps the line's address. If
   a rebase on `main` brought back or dropped another line, leave the other lines as they are on
   `main`.

- A line counts only as a table row outside code blocks and HTML comments, with your address (in
  printable ASCII), a published version of the agreement and a real date.
- Removing your own line does not revoke the licenses you granted: section 2 of the agreement makes
  them irrevocable for what you already contributed. It only makes the check refuse your later
  pull requests until you add a line again.
- The maintainers' commit addresses are in [tools/cla-check/MAINTAINERS](tools/cla-check/MAINTAINERS),
  and nowhere else; the check reads the copy on `main`. That file, the "Maintainers" list of
  [CONTRIBUTORS.md](CONTRIBUTORS.md) and [.github/CODEOWNERS](.github/CODEOWNERS) change together,
  in the same commit; a test compares them.

- The committer address counts too. If you rebase or amend with another address, sign it as well or
  rewrite the commits with your signed address.
- Commits made in GitHub's web interface have `GitHub <noreply@github.com>` as committer, which is
  accepted; their author is your account's address, which must be signed. With "Keep my email
  addresses private" on, that is your noreply address.
- When the check fails, it prints only the refused addresses and the commits at fault. Add the
  missing line, or fix the commit identities, and push again.

### What the check cannot see

- **`Co-authored-by` lines are not read.** The check judges the author and committer addresses of
  each commit only; an address named in a `Co-authored-by` trailer is neither checked nor required
  to have signed.
- **Git does not verify author addresses.** Anyone can write a commit with someone else's address,
  and the check only reads addresses. Before merging, a maintainer checks that the GitHub account
  that opened the pull request is the one behind each address its commits use (a noreply address
  names its account); a commit signature shown as "Verified" makes this check immediate. This
  matters most for a maintainer's address: the check accepts it without a line, and lets it remove
  or correct any line, so a commit that carries one must come from that maintainer's account.
- **The check runs the copy of `tools/cla-check/cla-check.ts` on `main`**, with the list of
  maintainers on `main`, never the ones in the pull request, so editing them in a pull request
  changes nothing until it is merged. A pull request can still edit the workflow file that calls
  the checker, and once merged a change to the checker applies. No rule of `main` blocks either:
  the branch rule requires the check `cla` and the CI, not a review by the code owners.
  [.github/CODEOWNERS](.github/CODEOWNERS) only makes GitHub ask the maintainers for a review
  when a pull request touches `.github/`, `tools/cla-check/`, `CLA.md`, `CLA-SIGNATORIES.md`,
  `CONTRIBUTORS.md` or `.gitattributes`. What covers these changes is the maintainers reading
  the pull request before they merge it.
- **The check judges the pull request as it was when the check ran.** If `main` changes
  afterwards, the result shown stays the one computed against the former tip: the branch rule
  does not itself require the branch to be up to date. A maintainer may ask you to rebase, which
  runs the check again. Changing the base branch of a pull request also runs it again; until that
  run starts, the result shown is the one against the former base.

## Contributors

Contributors are listed in [CONTRIBUTORS.md](CONTRIBUTORS.md). After your first merged contribution,
a maintainer adds your name there, unless you ask not to be listed.
