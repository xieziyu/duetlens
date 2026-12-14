# Changelog

Only **user-visible** changes are recorded here. Internal refactors, docs and CI adjustments are not
listed — read `git log` for those. Versions follow [Semantic Versioning](https://semver.org/);
while on `0.x`, the minor position doubles as the breaking-change position.

## [0.15.0] - 2026-12-14

### Improved

- **Faster cold start, review loading, and large-diff browsing, with a smaller app bundle.** Window
  creation no longer waits for login shell environment probing; secondary screens now load on
  demand, syntax-highlighting grammars load lazily by file extension with a line-level cache, and
  rendering overhead during streaming replies and diff scrolling is reduced. Local branch discovery
  now runs concurrently, SQLite adds 8 query indexes with tuned WAL runtime settings, and the app
  package excludes `better-sqlite3` build sources and intermediates. (#133)

### Fixed

- **Fixed background review tabs clearing the active tab's `⌘F` diff search highlights.** Hidden
  background tabs previously updated global `CSS.highlights` when review events arrived, wiping out
  search highlights in the foreground tab. Only the active tab now manages search highlights, and
  background tabs pause live-reply timer polling. (#133)
- **Fixed recently toggled viewed-file or tab states being lost when leaving a review immediately.**
  The 400ms save debounce timer was previously cancelled on unmount, dropping unsaved state; toggling
  the collapse-on-viewed setting also re-fetched state and reset open collapse states. Pending UI
  state now flushes before unmount, and changing that setting no longer resets current fold states.
  (#133)

### Upgrade notes

- On first launch, the database migrates automatically from v26 to v27 to add 8 query indexes
  without changing tables or existing columns. Version 0.14.0 can continue using the migrated
  database without manual steps.
- The update is available through the in-app updater.

## [0.14.0] - 2026-11-12

### Added

- **Review branches in GitButler worktrees.** The branch picker groups branches by worktree and
  defaults to the checked-out branch when you open Duetlens from a linked worktree. Diff previews
  and reviews default to the selected stack's base. Copying an absolute path or opening a file
  in your editor resolves it in the branch's active checkout. (#127)

### Upgrade notes

- The database schema remains at v26. Versions 0.13.0 and 0.14.0 can use the same database without
  a migration.
- The update is available through the in-app updater.

## [0.13.0] - 2026-11-11

### Added

- **Copy file paths and jump to your editor from a review.** Copy repository-relative or absolute
  paths or open local files from the diff header or file tree. Command-click a diff line or open a
  file from a finding's actions to jump to the relevant line. Set VS Code or Cursor as your default
  in Settings, or choose an editor when opening a file. (#125)

### Upgrade notes

- On first launch, the database migrates from v25 to v26 and adds a default editor setting.
  Version 0.12.2 can still use the migrated database and ignores the new setting.
- The update is available through the in-app updater.

## [0.12.2] - 2026-11-10

### Fixed

- **Fixed high CPU usage when a PR review was left open and idle.** The status dot kept pulsing
  after scanning finished, causing the review page to repaint continuously. The dot is now static
  while the PR is awaiting review submission and pulses only during scanning. (#123)

### Upgrade notes

- The database schema remains at v25. Versions 0.12.1 and 0.12.2 can use the same database without
  a migration.
- The update is available through the in-app updater.

## [0.12.1] - 2026-11-09

### Fixed

- **Review list animations no longer use CPU continuously while the home screen is idle.** GitHub
  PR reviews awaiting submission can stay in the reviewing state for a long time, and their pulsing
  dots kept repainting the home screen. Recent reviews and history now use static dots and retain
  their status labels. The wordmark cursor blinks at most twice and stays still when the system's
  Reduce Motion setting is enabled. (#120)

### Upgrade notes

- The database schema remains at v25. Versions 0.12.0 and 0.12.1 can use the same database without
  a migration.
- The in-app updater handles the update. There is no need to download the dmg again.

## [0.12.0] - 2026-09-23

### Added

- **Every review now picks the agent that runs it — codex or pi.** The entry form gained an agent
  row, and the choice sticks to that review: reruns, follow-up turns and the commit scopes under a
  PR all use the same one, while Settings only holds the prefill. An agent that isn't installed or
  isn't ready says why on its own option and can't be picked. Model and reasoning effort follow the
  selected agent — the two don't share model names, so each keeps its own default, and pi's effort
  maps onto its `--thinking` levels. Settings gained a pi section: executable path (blank means the
  `pi` on your PATH) and default model. Credentials and billing stay with whatever provider pi is
  configured against; Duetlens only probes whether it's ready. The read-only guarantee works
  differently on pi: it has no built-in sandbox, so the guarantee comes from **withholding tools** —
  none of its own `bash` / `edit` / `write` or `read` / `grep` / `find` / `ls` are enabled, and no
  extensions, skills or prompt templates are loaded (the `.pi/` directory inside the repo under
  review is someone else's code, and reviewing it is not the same as trusting it). All that's left
  are Duetlens' own tools, which read the pinned revision — the same boundary codex already had.
  The active toolset is checked when the session starts, and the review fails closed rather than
  running against an unexpected one. (#107)

### Upgrade notes

- The database schema moves up to v25 (0.11.2 was v24). Existing databases migrate on first launch,
  with nothing to do by hand.
- **Downgrading is different this time: the older app is broken afterwards.** Past migrations only
  added columns, so older releases kept working against a migrated database. This one renames the
  session id column (`codex_thread_id` to `agent_session_id`), so on 0.11.x **starting a new review
  fails outright**, and existing reviews can no longer be resumed. If you want the option to go
  back, copy `~/Library/Application Support/Duetlens/duetlens.db` aside before upgrading and restore
  that copy when downgrading.
- Using pi means installing it and configuring its provider yourself. Skipping it changes nothing
  about the codex path.
- The in-app updater handles this release; there is no need to download the dmg again.

## [0.11.2] - 2026-09-07

### Fixed

- **Commit scopes are listed newest first, and huge PRs no longer drop the recent commits.** The
  review-screen scope switcher and the entry-screen scope picker used to follow GitHub's order,
  oldest to newest, so switching to the commit you just pushed meant scrolling all the way down.
  Both now list newest first, and `⌥↑` / `⌥↓` follow the same row order (the k/N in the top-bar chip
  still counts oldest to newest, matching the position the agent is told in the first-round prompt).
  The bigger problem was how the list was fetched: the REST endpoint returns at most the **oldest**
  250 commits, so on a PR with hundreds of them the ones cut off were exactly the ones you were
  looking for. The list now comes from GraphQL, paging backwards from the newest commit —
  truncation drops the oldest, the total is exact, and the pinned commit's ordinal accounts for the
  commits that were cut. The menu also scrolls its keyboard cursor into view on long lists, and
  reopening it within a session recomputes local scan states instead of hitting gh again. (#103)

### Upgrade notes

- The database schema is unchanged at v24, so 0.11.1 and this release can be installed either way
  around.
- The in-app updater handles the update; there is no need to download the dmg again.

## [0.11.1] - 2026-09-07

### Added

- **A PR review can switch between the whole PR and any single commit in it, and switching does not
  start a scan.** The read-only `@sha` marker in the top bar becomes a dropdown listing the whole PR
  and every commit in it (oldest to newest, matching GitHub), each row carrying its own state — not
  scanned / scanning / N findings / N submitted. `⌥↑` / `⌥↓` step through them without opening the
  menu. Switching to a commit that has not been reviewed only fetches its diff against its parent;
  the agent starts when you press "run review" — looking at a single commit is usually about
  understanding what that step does first, not about getting an opinion right away. Each scope keeps
  its own diff snapshot, rounds, findings, conversation and submission record, with no bleed between
  them; the first-round prompt tells the agent this is commit k of N and what sits on either side,
  and PR-level findings are not mixed in. Picking a commit at the entry screen now also creates the
  PR level, so the whole PR is one click away. History and the recent list still show one row per
  PR, with child scopes folded in as "N commit scopes", counts aggregated, and the row showing as
  scanning while any of them is. Submitting stays per scope (GitHub accepts one commit id per
  review), and submitting at the PR level points out how many findings are still pending in the
  other scopes. (#98)

### Upgrade notes

- The database schema moves to v24 (0.10.0 was v23); an existing database migrates on first launch,
  with nothing to do. **The migration is one-way** — 0.10.x can still open a migrated database, it
  just cannot see or write back what lives in the new columns (the commit scopes under a PR, and
  which scope you last stopped on). To downgrade for real, back up
  `~/Library/Application Support/Duetlens/duetlens.db` first.
- The in-app updater handles the update; there is no need to download the dmg again.

## [0.10.0] - 2026-08-29

### Added

- **A github-pr review can be scoped to a single commit.** The entry screen gains a scope row for
  github-pr sources: review the whole PR (the default), or pin one commit inside it. With a commit
  pinned, the diff is taken against its parent, and rerun, resume and submit all stay on that same
  commit — a moved PR head can no longer silently turn round two into a whole-PR review. The review
  screen and the history / recent lists carry an `@sha` marker, so a commit-scoped review is
  distinguishable at a glance. Once a commit is pinned the base picker becomes a read-only note: a
  commit's only sensible baseline is its parent. The 422 pre-check on submit uses that commit's
  diff as well, so anchors are no longer cleared by comparing against the whole-PR diff. Reviewing
  a large PR in one pass is impractical; going commit by commit splits it into steps that each
  stand on their own, without leaving the PR. Known limit: GitHub returns at most 250 commits for a
  PR, and past that the picker shows the most recent 250 and says so. (#92)

### Fixed

- **GitButler sources no longer fail on every diff.** but 0.22 removed `--no-tui` from `but diff`,
  and we passed it unconditionally, so every GitButler review stopped at `unexpected argument`. The
  flag is now probed through `but diff --help` before being passed — dropping it outright is not an
  option either, because 0.20.0 and older fall back to the `but.ui.tui` git config, and with that
  enabled a review hangs on a TUI you cannot see. The two failure modes are asymmetric (new
  versions error out, old ones stall silently), so this has to be asked rather than tried. (#93)

### Upgrade notes

- The database schema moves to v23 (0.9.1 was v22); an existing database migrates automatically on
  first launch, with nothing to do by hand. **The migration is one-way** — 0.9.x can still open a
  migrated database, it simply cannot see the new column (which commit a review pinned) and never
  writes it back. If you really need to downgrade, back up
  `~/Library/Application Support/Duetlens/duetlens.db` first.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.9.1] - 2026-08-26

### Added

- **Two new color themes: Cyberpunk and Xianxia.** The theme picker in settings now offers five,
  each with a dark and a light variant. Cyberpunk is an indigo night canvas lit by cyan and magenta
  neon — the agent channel takes electric cyan, the human channel neon magenta, so the primary CTA
  hands itself to violet (magenta there would read as "the human side"). Neon does not glow in
  daylight, so the light variant keeps only hue and area: text stays dark, fills come from the
  bright end. Xianxia pairs an ink-teal night with a celadon day, jade for the agent, gilt for the
  human, and ochre for the CTA — the warm end is already crowded by severity red, deleted-line red
  and the human channel's gold, and that slot is the only one with room left. The glow is
  Cyberpunk's signature and runs through a single new `--glow-accent` token, so the other four
  themes render exactly as they did before. (#88, #90)

### Fixed

- **Clicking the same finding card or the same file re-locates again.** Clicking a finding card
  scrolls the diff to its inline card, but after scrolling away, clicking that same card did
  nothing; the file tree behaved the same way once you scrolled off a file. Both locate paths were
  keyed on a value: clicking again writes the same id, no dependency changes, the effect never
  re-runs and the click is dropped. A locate request now carries a nonce that increments on every
  request — the id still drives the highlight, the nonce only says "this is a new request". Gutter
  dots, selecting a discussion, jumping to code, adding a finding and promoting a discussion all
  count as requests. (#87)
- **In dark themes, the scanbar check marks, failure crosses and the stop-scan confirm button are
  no longer nearly invisible.** `--sev-high` and `--agent` are tuned as text colors and are
  therefore light-toned in dark mode, yet five places still painted white on top of them: measured
  contrast was 2.46 / 2.66 on duetlens, 2.99 / 2.52 on github, 1.74 / 2.87 on cyberpunk. Switching
  them to `--on-accent` brings dark mode to 7.13–11.72; light mode is unaffected, since
  `--on-accent` resolves to white there. This was not introduced by the new themes — every dark
  theme had it. (#89)

### Upgrade notes

- The database schema is unchanged at v22, so this version and 0.9.0 can be installed in either
  order.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.9.0] - 2026-08-25

### Added

- **`cmd+w` closes the active review tab.** Tabs could only be closed with the mouse (the x button
  or a middle click), because the key belonged to Electron's default "Close Window" — a menu
  accelerator is handled before the renderer ever sees the keydown, so no amount of front-end
  handling could win it back. Closing the window moved to `shift+cmd+w`. Closing a tab reuses the
  existing path, so the "still running in the background" notice and the unsent-draft confirmation
  both still apply; with no tab strip on screen (entry, history, settings) the key still closes the
  window, which is what it means when there are no tabs; and with a modal open it does nothing at
  all, the same way `ctrl-tab` yields. (#84)
- **The first scan now sees the PR title, body and comments.** PR context only ever fed reruns, so
  the first-round agent had nothing but a diff, and the built-in Scope check ("the body promises
  something the diff does not implement") had no description to compare against until round two.
  The first round now gets the title, body, PR-level comments and review verdicts. Loose inline
  threads still wait for the first rerun: there is no finding of ours to attach them to yet, and
  they are the bulkiest part of the block; the fetch that does not need them now also skips the
  most expensive part of the query. PR descriptions longer than 6000 characters keep their head and
  tail with an explicit note about how much was elided, because checklists live at the end of a
  description and that is exactly what the Scope check needs to read. (#85)

### Upgrade notes

- The database schema is unchanged at v22, so this version and 0.8.0 can be installed in either
  order.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.8.0] - 2026-08-24

### Added

- **Agent replies in a discussion now stream in, and the whole wait is drawn in the bubble the
  answer will land in.** Measured over real follow-up turns, a turn takes a median of 12.6s (p90
  33s) and the final text only occupies the last two or three seconds — everything before it was a
  bare three-dot indicator, even though the backend already knew which file the agent was reading.
  The bubble now evolves in place through four phases — queued, gathering evidence, replying,
  interrupted — with an evidence row saying what was read, what was searched and how long it took,
  and nothing jumps when the text settles. Follow-up evidence is also attributed to the discussion
  instead of being merged into the scan log, where it was inflating the "N/M changed files read"
  coverage. A reply can be interrupted: the partial text stays on screen and can be copied, but is
  never persisted — storing half a sentence would have it replayed as context in the next turn. It
  is render state, so it disappears on a review switch or when the discussion is cleared, and the
  card says so. Scroll sticks to the bottom only while you are already there, with a jump-back
  button once you scroll away. Known limit: a follow-up still queued has no turn to interrupt, so
  the stop button only appears once it starts. (#74)
- **Several reviews can be open as tabs at once, up to 20.** A tab is only a handle on a view;
  closing one never touches the codex session behind it, and closing one that is still scanning says
  so and offers a way back. Background tabs stay mounted: in-flight reply text, the round activity
  log, unsent drafts and scroll position are all still there when you switch back. The set of open
  tabs is restored across restarts, dropping ids the database no longer resolves so you never get a
  hollow tab that never finishes loading. `ctrl-tab` steps through tabs; findings reported while a
  tab sat in the background show an unread count that clears on activation; closing a tab that still
  holds unsent text asks first. Submit/export became a view inside a tab rather than a screen beside
  it — as a sibling screen there is no answer to which review it belongs to after a tab switch. When
  the strip overflows it scrolls horizontally and always keeps the active tab in view (narrowing the
  window, closing a neighbour, and the at-limit notice appearing all count), the overflowing edges
  fade to show there is more, and a vertical wheel is translated into horizontal scroll. (#78, #80)
- **Headings and ordered lists render properly in agent prose.** `###` and `1.` used to show up
  literally, and consecutive lines were joined into one run-on paragraph. Headings keep the host font
  size and mark a section by weight, color and spacing alone, so a chat bubble never shows a second
  body size; h1 and h2 add a hairline rule. This also fixes a hang present since finding cards gained
  markdown: a fence with an info string such as `c++` or `objective-c` matched neither branch, so the
  renderer spun in place until it ran out of memory. (#75)

### Fixed

- **A review left scanning when the app exited no longer spins forever.** A codex session dies with
  the process, but the database row does not: the review stays `scanning`. Now that tabs are restored
  across restarts, that becomes a spinner that never stops on the next launch. Cold start settles
  every half-written shape the last process left behind — a genuinely interrupted round, a half-written
  settle, and a review with no round row at all. Whichever side already landed repairs the other: a
  round left scanning under a finished parent becomes done, not failed, since labelling a completed
  scan as interrupted would hand you a bogus failure card and retry button. A single-instance lock is
  taken before the database is opened; without it a second instance would fail rounds the first one is
  actively running. A second launch now focuses the running window, or creates one if the last window
  was closed. (#77)
- **A codex resource probe no longer fails the whole round.** From codex 0.149 on, a builtin
  `list_mcp_resources` tool ships whenever an MCP server is configured, and its description tells the
  model to prefer resources over web search. When the model takes that advice, codex sends
  `resources/list` to Duetlens, which declared only the `tools` capability, so the SDK answered -32601.
  codex reported that failure as an MCP tool call under `server: "duetlens"`, and the undelivered-call
  safety net matched on the server name alone — killing the scan round and tearing down the session.
  It depends on whether the model decides to probe, so it was intermittent, and the error text pointed
  at a codex version mismatch, which was misleading. The server now declares the `resources` capability
  and answers both resource lists with an empty list (we publish no resources; empty is the honest
  answer), and the guard additionally requires the tool to be one we declare, so future codex builtins
  get the same treatment. (#76)
- **Tab labels no longer say the same thing twice.** The backend composes review titles as
  `<identity> · <subject>`, and the tab already draws that identity next to the source icon, so a PR
  read `#4218` + `#4218 · refactor(...)` and a GitButler branch read `feat/x` + `GitButler · feat/x`,
  with both halves truncated. The duplicated leading segments are now stripped off the title (the
  review topbar had the same duplication), and the title shrinks all the way to zero before the
  identity loses a character. The native `title` tooltip never showed up on the tab strip and is
  replaced by an in-app hover card: project plus full identity on one line, the full title on the next.
  Also fixes a pre-existing case where a full PR URL resolved to the owner instead of the repo. (#79)

### Upgrade notes

- The database schema moves to v22 (0.7.2 was v21); an existing database migrates on first launch with
  nothing to do. **The migration is one-way** — going back to 0.7.x still opens the migrated database,
  but what lives in the new columns (which review tabs were open and which one was active) is invisible
  to it and never written back. Back up `~/Library/Application Support/Duetlens/duetlens.db` before
  downgrading.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.7.2] - 2026-08-24

### Fixed

- **Reviews no longer silently report zero findings on codex 0.149 and later.** That release folds
  MCP tool calls into approvals, which flipped `approvalPolicy: "never"` from "don't ask, allow" to
  "don't ask, deny". Every `report_finding` and `write_summary` the agent made was rejected, so a
  review ran to completion with an empty result page and nothing unusual in the logs —
  indistinguishable, on screen, from a review that genuinely found nothing. The handshake now asks
  for the `granular` approval policy with all five gates closed (currently the only spelling that
  means "don't ask and allow") and falls back to `"never"` when codex rejects that policy; older
  builds ignore fields they do not understand, so no second handshake is needed. On top of that, a
  round now fails loudly when codex refuses to hand a tool call to the built-in MCP server, instead
  of degrading into an empty verdict. (#72)

### Upgrade notes

- The database schema is unchanged at v21; 0.7.0, 0.7.1 and 0.7.2 can be installed in any direction.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.7.1] - 2026-08-21

### Fixed

- **Launching from the Dock or Spotlight no longer drops half the environment codex needs.** launchd
  hands the app an almost empty environment, and only `PATH` was being recovered; everything else was
  thrown away. A custom codex `model_providers` entry with `env_key`, a plain `OPENAI_API_KEY`, proxy
  variables — none of them were visible in a GUI launch, so a review died immediately with "missing
  environment variable X" while the very same config worked fine with the codex CLI in a terminal,
  which made the failure almost impossible to self-diagnose. The same login-shell probe now brings back
  the full environment: `PATH` keeps its existing merge and fallback-directory logic, and every other
  variable is backfilled only when the process does not already have that key, so anything launchd or
  the command line passed in still wins. Switches that would change how this process runs
  (`ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` and friends) and the app's own startup switches
  (`DUETLENS_USER_DATA`) are never adopted. The probe result stays in memory only: never logged, never
  stored, never sent over IPC. (#70)

### Upgrade notes

- The database schema is unchanged at v21; 0.7.0 and 0.7.1 can be installed in any direction.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.7.0] - 2026-08-20

### Added

- **A review can now be diffed against a base you choose.** Only "which branch to review" was
  selectable; what it got compared against came from auto-detecting the default branch, so a branch
  in a stack could only be reviewed one layer at a time — reviewing it together with the layers
  below was not possible. The entry screen now has a base picker next to the branch picker, each row
  stating the range it covers, with a stack ladder and a live change-surface count. A GitButler
  source offers the lower branches of the same stack plus the workspace base; a local repository
  widens the candidates to all local branches. The chosen base is persisted on the review, so a
  rerun or a resume keeps the same baseline instead of quietly re-detecting a different one on the
  second round. (#58)
- **A stacked PR can be reviewed together with the PRs below it.** `gh pr diff` only ever returns a
  PR's own diff, so a PR stacked on top of others was reviewed without the context underneath. The
  ancestor chain is now discovered by walking `baseRefName` and looking up the PR whose head is that
  branch — that chain is the stack itself — and the widened diff comes from the compare API, so no
  clone is needed. The pre-submit check still uses the PR's own diff, since that is what GitHub
  validates against, and a finding anchored in a lower PR now says it is out of scope rather than
  vaguely calling it stale. (#59)

### Fixed

- **Reviewing one branch in a GitButler workspace no longer exposes another branch's changes.** The
  diff only ever contained that branch's commits, while `get_file` and `search_code` read the
  worktree — and a GitButler worktree is every applied lane merged together, so the agent could cite
  code the review had never shown, with nothing on screen hinting at it; following a committed
  symlink could also read outside the repository. The branch head is now pinned at prepare and every
  evidence call is served from that tree, with calls made before prepare refused outright (they
  would otherwise read the index). The diff is taken once and required to come from the pinned head:
  a branch that moved before anything was read is re-pinned, one that moved after evidence was
  served is an error rather than a second tree read silently. Two silent baseline swaps are fixed
  along the way: a short ref now resolves as `refs/heads` then `refs/remotes`, peeled to a commit,
  because a same-name tag wins the short-ref lookup; and the default diff is refused when such a tag
  exists, since `but diff` only takes a name and returns an empty change set there. A change surface
  that cannot be counted now reads as unknown instead of 0 files, so a conflicting branch no longer
  looks like an empty one. (#61)
- **In-flight states on the entry screen are visible, and the base area stops jumping.** The screen
  had six in-flight states, each drawn its own way, all of them motionless faint grey text; they are
  now one Busy indicator (an agent-coloured ring plus a line of text). The ancestor-chain probe
  moved out of the PR card's metadata row and into the base picker slot itself — a multi-second wait
  tucked into a caption inside a dense metadata line goes unnoticed. The placeholder matches the
  real row height, so the swap to the picker does not push the page, and a PR that turns out not to
  be stacked collapses with a transition instead of dropping the row and jumping the page 50px.
  Several ways to review the wrong thing are gone too: the probe is keyed on the PR identity alone
  (it carries owner/repo, so the repoPath fallback never applied), where editing the path used to
  re-probe and blank the candidate list for seconds — picker and scope warning both vanished while
  the chosen base stayed in effect; a first-layer chain failure is now raised instead of returning
  an empty chain, since a valid PR always has a base and swallowing the error disguised rate limits
  as "not stacked"; and a chosen base that is not among the candidates once the chain settles is
  cleared, so a failed probe cannot start a review on a wider base than the screen is showing. (#66)
- **Start always reviews the PR the card is showing.** A bare `#123` reference was resolved for
  display using the local repository path, but the raw text was submitted and the backend derived
  owner/repo from that path a second time. Changing the path does not change the query string, so
  the old preview stayed on screen and the start gate stayed open: clicking start inside the
  debounce window reviewed the other repository's #123 while the card still showed the first one.
  The GitHub panel now reports the resolved `owner/repo#n` and the review starts from that, so what
  the card shows and what gets reviewed cannot diverge. (#67)

### Upgrade notes

- The database schema moves to v21 (0.6.0 was v20); an existing database migrates on first launch
  with no action needed. **The migration is one-way** — 0.6.0 can still open a migrated database, it
  simply cannot see the content of the new column (the diff base chosen for a review) and never
  writes it back. If you really need to downgrade, back up
  `~/Library/Application Support/Duetlens/duetlens.db` first.
- Updates are delivered by the in-app updater; there is no need to download the dmg again.

## [0.6.0] - 2026-08-20

### Added

- **The adversarial self-check is now grounded in tool evidence.** It used to run in the same thread,
  asking the model to reconsider its own findings — but the first turn's reasoning chain is still in
  context, so the search space has already been pruned, and the payoff is small. The real failure
  mode of agent review is not a missed finding but a fabricated one, a citation of a call path that
  does not exist; noise hurts more than omission because it teaches people to ignore the whole
  channel. The self-check now has `judge_finding`: a verdict is one of confirmed / refuted /
  cannot_verify, a rationale is required, and it is rejected unless that turn actually read the
  finding's file through `get_file` or `search_code` — a model can fabricate a citation in prose, it
  cannot fabricate a tool call the backend recorded. `cannot_verify` is deliberately distinct from
  confirmed: no evidence is not the same as established. The turn judges reported findings before
  hunting for missed ones, and is skipped entirely when there is nothing to judge. `search_code`
  (literal `git grep`) lets the model check whether a symbol or call site really exists; it is
  declared only when the source has a real code tree, so github-pr sessions never see a tool they
  cannot use. Verdicts are annotations: they never touch severity or triage — demoting a finding is a
  soft dismissal, and dismissal belongs to the reviewer. (#52)
- **An update downloaded in the background is now flagged on the left rail.** It was previously
  visible only on the settings screen, so nothing told you that a restart would upgrade you. The
  settings button now carries an unread dot while an update is ready, with a tooltip naming the
  version waiting for a restart, and going to settings from that button scrolls straight to the
  About section so the restart button is in view. Only the ready phase lights up — there is nothing
  actionable while downloading or on error. (#56)

### Fixed

- **Symlinks pointing outside the repository are no longer read.** The path check was purely lexical
  while reading a file follows symlinks, so a link holding `leak -> ~/.ssh/id_rsa` passed the check
  as `<repo>/leak` and then handed the private key straight to the agent's evidence tools. The target
  is now resolved to its real path and re-checked against the repository root; links that stay inside
  the repo keep working. (#54)
- **The adversarial evidence gate no longer refuses verdicts the agent had earned, and the cost hint
  was rewritten.** Evidence keys did not fold `.` / `..`, yet `a/x/../b.ts` really does read
  `a/b.ts`, so a file the agent had read was treated as unread. The keys also rewrote backslashes and
  trimmed spaces, both legal POSIX filename characters — merging them let the agent read one file and
  rule on another. The two directions are not symmetric: a stray space only causes a refusal you can
  recover from, a merged key is a silent pass. The intensity hint's "about a third more" came from a
  single run that happened to be the cheapest of four, and now states the observed range. Separately,
  the severity chip could overflow when `category` is long; it now truncates with the full text on
  hover. (#53)
- **The status dot in the settings rows is no longer a blank gap.** The dot only got a background
  from its tone class (ok / warn / error / checking), and the update row's "up to date" and idle
  phases match none of them, so the dot stayed transparent while still taking 7px plus a 6px gap —
  reading as a missing icon and an empty space left of the text. (#51)
- **The scan coverage counter now says "read" rather than "evidenced".** The forensic wording made
  the number look like the agent was building a case against the code, when it only means the agent
  actually read those files. The empty-findings header and the tooltip changed with it. (#55)

### Upgrade notes

- The database schema moves to v20 (0.5.0 was v18); an existing database migrates on first launch
  with no action needed. **The migration is one-way** — 0.5.0 can still open a migrated database, it
  just cannot see or write the new columns (which turn reported a finding, and the self-check's
  verdict and round). Back up `~/Library/Application Support/Duetlens/duetlens.db` before
  downgrading.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.5.0] - 2026-08-18

### Added

- **The home screen now lists only the 20 most recent reviews.** Once records pile up that column
  just keeps growing, and the home screen is where you pick one thing to start on; anything older
  belongs in the review history screen on the left rail, which has search, filters and grouping. The
  count beside the heading now reads the number of rows actually listed, so it can no longer say 35
  above a list of 20. (#49)

### Fixed

- **Clicking a row in the branch picker selects that branch again.** The rows are non-focusable divs,
  so mousedown dropped focus out of the filter input, the blur handler saw a null `relatedTarget`,
  decided focus had left the component and closed the menu, and the row unmounted before mouseup — no
  click event ever fired. In practice nothing but the auto-selected default branch could be picked,
  unless you reached for the arrow keys and Enter. A regression since #43 in 0.4.0. (#48)

### Upgrade notes

- The database schema is unchanged at v18, so 0.4.0 and this release can be installed either way
  round.
- The in-app updater handles this update; there is no need to download the dmg again.

## [0.4.0] - 2026-08-13

### Added

- **A scan now shows what the agent is doing.** The stage stepper used to sit on "reading the diff"
  for minutes with a spinner as the only moving thing on screen — and across 203 real scans a round
  runs 181s at the median and 460s at p90, with the first finding arriving at 169s median, so the
  findings counter reads 0 for the first few minutes. The scan bar now carries a live row (which file
  it is reading, what it is searching for, how long this step has been running), the expanded panel
  and the empty findings pane both carry an action feed, and there is an "N of M changed files
  evidenced" coverage count. Deliberately no percentage bar: how long the agent will explore cannot be
  declared in advance, so the denominator would be invented; coverage is coverage, not completion.
  (#46)
- **Rerun is now reachable from the submit and export screens, with a `⌘E` shortcut** (`Ctrl+E` off
  macOS). After submitting a review to GitHub or exporting the report, the next step is usually
  another round once the author has pushed fixes, and until now that step meant walking back to the
  diff screen to find the topbar button. For `github-pr` reviews the entry — button *and* shortcut —
  appears only after a successful submit: leaving the submit screen unmounts it along with any
  half-written Review comment, and that is not a path worth advertising. (#40)
- **The local-repo switch lists recently reviewed repos.** The head-row switch button now opens a menu
  with the current repo on top and ticked, and the directory dialog kept as the last item, so picking
  another repo no longer means walking the system file dialog every time. With no other candidate it
  stays the plain button it was. (#42)
- **There is a website now**: <https://xieziyu.github.io/duetlens/>, linked from the top of both
  READMEs.

### Fixed

- **Dragging a sidebar divider no longer lags behind the cursor.** The drag was never throttled: every
  `pointermove` rewrote the three-column grid, and the middle column is the fully rendered,
  unvirtualised diff — so each event paid a full subtree relayout and the divider separated from the
  pointer. The drag now moves a 1px dashed ghost line instead (a compositor-only path whose cost does
  not depend on the size of the diff), writes the real column width once on release, and shows the
  target width in pixels next to the pointer. Two related defects went with it: the responsive width
  caps at narrow window widths were invisible to the drag, so the preview and the committed value both
  ran past what the layout would honour; and releasing the button outside the window left the ghost
  line on screen forever. (#39)
- **macOS Ctrl inline-edit keys are no longer eaten by review hotkeys.** The review-screen navigation
  listener and the diff find listeners all gated on `metaKey || ctrlKey`, while on macOS Ctrl+F/B/A/E/K
  are text-control inline-edit keys — pressing Ctrl+F inside the composer or a finding editor stole
  focus into the find bar. Those hotkeys now accept `⌘` only on macOS. (#41)
- **The branch picker closes properly and announces the highlighted branch.** The menu stayed open
  after Tab moved focus away, covering the controls below it; Escape and picking now hand focus back
  to the trigger instead of dropping it on body; and in a long branch list the highlighted row scrolls
  into view. (#43)

### Upgrade notes

- The database schema is unchanged at v18, so 0.3.0 and this release can be installed either way
  round.
- The in-app updater handles this update; there is no need to download the dmg again.

## [0.3.0] - 2026-08-08

### Added

- **The file list on the left gains a directory tree view.** It is one click away from the existing
  flat view and expands and collapses level by level. A chain of single-child directories compacts
  into one row (`src/backend/store`), and a collapsed directory row carries its subtree file count and
  finding badge. Filtering force-expands the matching paths without touching what you collapsed by
  hand, so clearing the filter returns to where you were. The view is a global preference, also
  available in Settings; the collapse state is kept per review and deliberately not persisted. (#37)
- **Light/dark gains a "follow system" option.** The button at the bottom of the rail now cycles
  light → dark → follow system, and following the system switches live with the OS, no restart. A
  long-standing defect went with it: the renderer had to wait for the stored settings to come back
  before it knew which theme to paint, so anyone not on dark saw one dark frame at every launch. (#36)
- **A rerun now shows its start-up progress.** The panel used to sit on a disabled "starting…" button
  while the backend tore down the previous session, pulled the latest diff and read PR comments — tens
  of seconds on a large PR, with nothing moving on screen. It now turns into a waiting view in place,
  with the same four stages as the entry screen, the elapsed time per stage, and a "slower than
  expected" hint after 6s. A failure still falls back to the form with the note and intensity
  intact. (#34)

### Fixed

- **Enter and Escape pressed while an IME is composing are no longer taken for real keys.** The Enter
  that confirms a candidate and the Escape that cancels one are indistinguishable from a deliberate
  press, and all 8 handlers acted on them: the dismiss-reason box saved half-typed text, and Escape in
  the composer or the editor threw away whole drafts. (#25)
- **A stale recheck note no longer reaches the author in place of the body it describes.** A
  "still present" note is written before the body it ends up next to, so once that body is rewritten
  the card shows two descriptions of the same problem — and the one sent to the author is the old one.
  The same held for a suggestion left unrefreshed that round: accepting it would overwrite code the
  author had just changed. Both are now cleared on a rewrite. A finding whose body was rewritten
  without a new note also no longer drops out of the submit queue. (#35)
- **Suggestion patches are re-indented to the line they are anchored to.** Patches from the agent
  routinely arrive with the leading indentation stripped, and that text is submitted to GitHub
  verbatim — clicking "Commit suggestion" moved the line to column 0, which is merely ugly in TS and
  semantic breakage in Python or YAML. Alignment now happens at read time and multi-line patches shift
  as a block; submission and export align against the current head diff and pin the commit id, instead
  of drifting from the review-time snapshot. (#31)
- **The section merged into the PR review body is renamed to "其他意见(未落在改动行上)".** It holds
  the findings that could not be posted as inline comments, some of which carry a concrete
  `file:line` — calling it an overall opinion contradicted those, and the reviewer's own prose sitting
  right above it is the real overall opinion. (#26)

### Upgrade notes

- The database schema moves to v18 (0.2.x was v16) and an existing database migrates on first launch —
  nothing to do. **Migration is one-way.** Going back to 0.2.x still opens the migrated database, but
  what is stored in the new columns (the round a body was written in, the file list view preference) is
  invisible to it and is never written back. Back up
  `~/Library/Application Support/Duetlens/duetlens.db` before downgrading.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.2.2] - 2026-07-31

### Fixed

- **A real GitButler repository is no longer mistaken for "not a GitButler project".** GitButler 0.22
  renamed the JSON output switch from `--format json` to `--json`, and all three call sites still
  passed the old spelling: the entry screen reported "not a GitButler project (not set up)" and fell
  back to a plain-git review, branch cards showed 0 changed files, and fetching the diff failed once a
  review actually started. The spelling the installed `but` accepts is now picked automatically, so
  both the old and the new CLI work. (#22)
- **The github theme now actually looks like GitHub.** It used to style only the code half, leaving the
  app chrome on duetlens blue; the syntax colors themselves were stale — several retired values — and
  grouped by duetlens' idea of grammar, while GitHub counts literals as constants, gives tags their own
  slot, does not treat attributes as types, and reserves orange for type and class names. Syntax colors
  are rebuilt on current Primer tokens, and the chrome moves with them: Primer surfaces, 6px radius,
  GitHub green primary button. The duetlens and parchment themes render exactly as before. (#23)

### Upgrade notes

- The database schema is unchanged at v16; 0.2.0, 0.2.1 and 0.2.2 can be installed in any direction.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.2.1] - 2026-07-30

### Fixed

- **"Stop the scan" now actually stops it.** The request used to die on `missing field turnId`, so the
  round kept burning tokens until it finished on its own, while the error card claimed the opposite —
  that the round had never started. One more defect on the same path went with it: stopping no longer
  interrupts a follow-up turn queued behind the scan. (#19)
- **A codex whose protocol no longer matches this build is refused, instead of running on under an
  unknown policy.** Starting a session injects a read-only sandbox and "never ask for approval", but
  codex silently ignores fields it does not recognise — rename one and the request still "sends
  successfully" while the review agent is no longer read-only, with nothing anywhere reporting it. The
  effective policy is now read back at start-up and a mismatch refuses to launch; any policy approval
  request during a session is treated as proof of failure, ending the round and tearing the session
  down. Each of the two failures explains itself rather than surfacing a bare `-32600` behind a
  "retry" button — retrying either one reproduces it. (#20)

### Upgrade notes

- The database schema is unchanged at v16; 0.2.0 and 0.2.1 can be installed in either direction.
- This build targets codex 0.145.0. If starting a review reports a protocol mismatch, upgrade the codex
  on your machine — the change is only that a silent downgrade became an explicit refusal.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.2.0] - 2026-07-29

### Added

- **Conclusions reached in discussion can be written back to a finding in one click.** During a
  follow-up turn the agent no longer edits the finding directly; it renders a confirm card that only
  takes effect once you accept it. Scan and self-check turns still apply directly. Dismissal is now
  its own verb — before this the agent had no way to say "this one does not hold" and had to put the
  reason into the body, destroying the original text. (#12)
- **The agent writes a read-only review summary at the end of a scan**, together with the files worth
  a manual pass, which are clickable. The summary is material for the reviewer, not the reviewer's
  output: it is never sent to the PR author and never enters the exported report — a sentence written
  by a machine reaches the author only if a person writes it down again. If a rerun skips the summary,
  the stale one is labelled with the round it came from. (#14)
- **`github-pr` reviews can export a Markdown report too.** Submit and export now sit side by side in
  one screen, sharing one set of findings and one triage pipeline. Each entry in the report is tagged
  as submitted or pending, the scope can be narrowed to pending only, and the file name carries the
  PR number. (#17)
- **A finding degraded to the summary keeps its file anchor**: summary entries carry `file:line`, and
  the degrade can be reversed back to an inline comment. (#13)
- **Dismissed findings fold into their own group**, collapsed by default, instead of sitting struck
  through in their original severity bucket. (#15)
- **A parchment color theme**, tuned separately for light and dark. (#10)
- **Prompt rules screen**: the merged-preview column is gone and the editor spans the main area; with
  no repo selected every section is still listed read-only, and the project layer shows the current
  repo with a switch action. (#11)

### Fixed

- **A new problem on a line that already had a fixed finding is no longer taken for that finding.**
  The old path restored the closed finding to pending and swallowed the new report, leaving a card
  badged "fixed" while the list still showed it as open. (#16)
- **Submitted suggestions keep the indentation of their first line** — applying one used to silently
  re-indent the anchored line. (#8)
- **A double click during an in-flight submit no longer posts the comments twice.** Leaving the submit
  screen mid-flight and coming back resets the local state, which made that second click perfectly
  legal on screen. (#17)
- **A long recent-repo name on the entry screen no longer wraps**; the path truncates instead. (#9)

### Upgrade notes

- The database schema moves to v16 and an existing database migrates on first launch — nothing to do.
  **Migration is one-way.** Going back to 0.1.0 still opens the database, but everything stored in the
  new columns (summaries, anchor-drop markers, and so on) is invisible to it and is never written
  back. Back up `~/Library/Application Support/Duetlens/duetlens.db` before downgrading.
- The update arrives through the in-app updater; there is no need to download the dmg again.

## [0.1.0] - 2026-07-26

First public release.

[0.15.0]: https://github.com/xieziyu/duetlens/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/xieziyu/duetlens/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/xieziyu/duetlens/compare/v0.12.2...v0.13.0
[0.12.2]: https://github.com/xieziyu/duetlens/compare/v0.12.1...v0.12.2
[0.12.1]: https://github.com/xieziyu/duetlens/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/xieziyu/duetlens/compare/v0.11.2...v0.12.0
[0.11.2]: https://github.com/xieziyu/duetlens/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/xieziyu/duetlens/compare/v0.10.0...v0.11.1
[0.10.0]: https://github.com/xieziyu/duetlens/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/xieziyu/duetlens/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/xieziyu/duetlens/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/xieziyu/duetlens/compare/v0.7.2...v0.8.0
[0.7.2]: https://github.com/xieziyu/duetlens/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/xieziyu/duetlens/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/xieziyu/duetlens/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/xieziyu/duetlens/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/xieziyu/duetlens/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/xieziyu/duetlens/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/xieziyu/duetlens/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/xieziyu/duetlens/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/xieziyu/duetlens/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/xieziyu/duetlens/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/xieziyu/duetlens/releases/tag/v0.1.0
