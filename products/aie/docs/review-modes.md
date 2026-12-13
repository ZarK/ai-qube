# Review modes

Executor can review a pull request in three modes. One field selects the mode: `policy.reviews.mode`.

The adapter, lane runners, and `route` blocks remain details of the selected mode. They do not replace the mode field.

## external

An external review service reviews the pull request on its own servers. Examples include CodeRabbit and other provider bots.

Executor requests the review, waits for provider feedback, and reads that feedback back. Executor does not start model CLIs for review lanes.

Choose this mode when a review service already covers the repository.

## host

The coding agent runs the reviews. Executor renders one prompt per review lane. The host agent starts one fresh subagent per lane. Each subagent writes lane evidence and publishes its review.

Executor does not start isolated model CLIs in this mode.

Choose this mode when the host can spawn independent review subagents and you want those subagents to own the lane work.

## isolated

Executor runs the reviews. The gate starts a model CLI per lane in a fresh read-only session. It validates each answer against the evidence contract and publishes the review.

Choose this mode when you want Executor to run the lane batch itself, including failover to a second host.

Use `qube pr gate <pr> --dry-run --json --local-review-prompts` to inspect the lane plan. The `qube aie pr gate` path accepts the same flags.

Each host adapter reads its own result envelope. Review results must match the issue, pull request, head, and lane. Ambiguous or incomplete JSON fails closed. Host progress text and prompt fragments do not become review findings.

Root-level, untracked host scratch files named `_tmp_<pid>_<hash>` do not invalidate review. Source edits and changes to tracked files still invalidate the batch. Isolated hosts retain proxy and certificate settings, but do not inherit unrelated credentials. Connection failures report `model-route-network` with a recovery action.

If one lane fails to run, the round remains incomplete. The gate retains valid current-head results, names the failed lane and reason, and reuses completed lanes on retry. Partial results cannot satisfy the required review source or permit a merge.

### Selected and executed routes

Each accepted isolated lane records both the route selected before execution and the route that produced the evidence. The selected route identifies the configured host, model, effort, and tier. The executed route keeps requested, transport-resolved, and host-reported model identities separate, and records the transport that ran the lane.

A configured run shows one route. A fallback shows the executed route first, followed by the selected route, a stable reason code and safe explanation, and any route or model substitutions. An unpinned model is shown as `host default (not reported)` unless the host reports the actual model. A fallback to the implementation host is marked as degraded reviewer separation.

This route appears in local evidence, trusted host provenance, provider markers and readback, consolidated round summaries, and `aie pr view` JSON. Human output uses the same values. Publisher identity is reported separately because the account that sends a review is not the host that computed it. A same-head rerun with a different route replaces stale provider-visible provenance.

## See the active mode

`aie doctor` prints one review-mode line. The line includes:

- the active mode and whether it is configured or inferred
- resolved reviewers and models
- the publisher identity
- the installed instruction tool version next to the running tool version

If the managed instruction stamp is older than the running tool, doctor names `aie init . --force`.

When `policy.reviews.mode` is omitted, Executor infers the mode:

- a global or lane `route` selects `isolated`
- a local, mixed, or shadow adapter without a route selects `host`
- otherwise the mode is `external`

## Fresh setup defaults

Plain `aie init . --yes` writes these values. `--defaults --yes` writes the same recommended values. The schema fallback is replaced by this setup at write time. A maintainer can read every shipped default from this page.

### Isolated setup when a review host is installed

- `policy.reviews.mode` is `isolated`. Isolated is the Executor-run mode.
- `policy.reviews.adapter` is `local`. The local adapter lets the gate run lanes and reach ship-ready from lane evidence.
- `policy.reviews.profile` is `local-focused`.
- `policy.reviews.severityThreshold` is `high`. Advisory findings never block merge.
- `policy.reviews.agents` is empty. Isolated review does not request an external review service.
- `policy.reviews.localAgents` is empty. Isolated review uses `route` and `models`. Host mode writes the installed review hosts here.
- `policy.reviews.waitMinutes` is `0`. Isolated review does not wait for an external reviewer.
- `policy.reviews.route` points at the first installed host, tier `review`, `timeoutSeconds` `900`, `maxTurns` `16`. Both values are minimums, not caps. Each lane run calculates its turn budget and timeout from its review input: the changed files in scope (only the delta files on a delta round), their changed lines, and the coverage areas. A large pull request gets a larger budget. `maxTurns` accepts any integer from 4 and `timeoutSeconds` any integer from 30, with no upper limit. When a run on a route without shell does not read every changed file, the gate continues the lane over the unread files in the same gate run.
- `policy.reviews.models.review` records the first live catalog model for each installed host that can list models. Setup does not embed model identifiers that can become obsolete.
- Setup leaves effort unset because the model catalog does not report effort support. You can select another listed model or an effort after init.
- `policy.reviews.failover` is written only when a second installed host also has a live model.
- `providers.review.publisher` stays `user` unless you pass a publisher flag. A user publisher that matches the pull request author cannot publish a formal GitHub review event. Isolated ship-ready uses lane evidence.
- Init asks whether to install attribution hygiene rules. The recommended answer is yes. `--yes` writes `policy.instructions.noCreditWarning` true. `--no-credit-warning` omits the block.

### Default lanes

Fresh setup leaves `policy.reviews.lanes` empty (`[]`) in `local-focused` mode. At runtime, Executor activates the built-in polyglot dynamic lane catalog automatically, matching filenames case-insensitively across JS/TS, .NET, Python, Rust, and Go repositories:

- `issue-compliance`: `required` `always`, runner `local-host`, `rereview` `always-rerun`, carry-forward `all`. Checks whether the change satisfies the issue.
- `code-quality`: `required` `always`, runner `local-host`, `rereview` `delta`, carry-forward `scope`. Checks whether the code is sound.
- `security`: `required` `when-matched`, runner `local-host`, `rereview` `delta`, carry-forward `config`. Matches auth, security, crypto, trust, tokens, routes, endpoints, IPC, desktop main-process, filesystem/path/archive/scan/import/export/network boundaries, subprocesses, scripts, `.github/**`, `.qube/**`, `package.json`, polyglot dependency manifests/lockfiles, and the `C-Security` issue label.
- `data-database`: `required` `when-matched`, runner `local-host`, `rereview` `delta`, carry-forward `scope`. Matches schemas, SQL, SQLite/Postgres/MySQL, migrations, stores, repositories, transactions, persistence/undo, and `C-Database` or `C-Data` issue labels.
- `concurrency-resource`: `required` `when-matched`, runner `local-host`, `rereview` `delta`, carry-forward `scope`. Matches code locks (excluding dependency lockfiles), mutexes, workers, queues, schedulers, streams, watchers, processes, executors, pools, cancellation, and disposal.
- `performance`: `required` `when-matched`, runner `local-host`, `rereview` `delta`, carry-forward `scope`. Matches indexes (excluding bare `index.*` entrypoints), embeddings, matrices, vectors, retrieval, search, queries, scans, sweeps, caches, batching, virtualized grids, and benchmarks.
- `ui-ux-accessibility`: `required` `when-matched`, runner `local-host`, `rereview` `delta`, carry-forward `scope`. Matches `apps/web/**`, `apps/renderer/**`, `**/ui/**`, `**/views/**`, `**/components/**`, `**/pages/**`, `design/**`, UI stylesheets/templates (`*.css`, `*.scss`, `*.html`, `*.tsx`, `*.jsx`, `*.vue`, `*.svelte`, `*.xaml`, `*.axaml`), and the `C-Frontend` issue label.
- `error-observability`: `required` `when-matched`, runner `local-host`, `rereview` `delta`, carry-forward `scope`. Matches doctor, health, diagnostics, errors, loggers, telemetry, metrics, and tracing.
- `tests-quality`: `required` `when-matched`, runner `local-host`, `rereview` `delta`, carry-forward `scope`. Matches test directories, fixtures, and polyglot test files.
- `docs-instructions`: `required` `when-matched`, runner `local-host`, `rereview` `delta`, carry-forward `scope`, `tier` `economy`. Matches `README*`, `CONTRIBUTING*`, `AGENTS.md`, `CLAUDE.md`, and `docs/**/*.md`.
- `release-ci-supply-chain`: `required` `when-matched`, runner `local-host`, `rereview` `delta`, carry-forward `config`. Matches CI workflows, `.npmrc`, polyglot dependency manifests/lockfiles, Dockerfiles, and release/publish files.

Dynamic `when-matched` lanes activate in risk-priority order up to the active-focus cap (`6` lanes including always-on lanes).

To customize lanes in `.qube/aie/config.json`, list only the entries you want to change in `policy.reviews.lanes`:

- Entries merge onto the built-in catalog by default (`policy.reviews.laneCatalog: "builtin"`). Unmentioned built-in lanes remain active.
- `match` patterns extend the built-in patterns by default (`"matchMode": "extend"`). Set `"matchMode": "replace"` on a lane to replace its built-in patterns.
- Set `"optOut": true` on a lane entry to disable that built-in lane.
- Set `policy.reviews.laneCatalog` to `"custom"` to use only the lanes listed in `policy.reviews.lanes`.

### Convergence

- Advisory findings never block. Only `severityThreshold` `high` blockers stop merge.
- Reviews cap at two rounds unless a blocker fix changes the head. This rule lives in the managed instruction files that init writes.
- Merge when round two ends with green checks and no unresolved blockers. Residual advisories are fix-or-drop in the same pull request.

### Quality gate and UI audit

- Init records `policy.gates.definitions` from the repository `package.json` scripts `test`, then `verify`, then `check`, when one of those scripts exists. The command uses `pnpm`, `npm`, `yarn`, or `bun` from the lockfile, in the form `<manager> run <script>`.
- When `aiq` is available, `policy.gates.qualityControl` is `true` and init records one `kind: aiq` pre-PR gate: `qube aiq --up-to 2 --format json`. That command runs lint and format on the QUBE changed-file set. It does not call a repository-local helper script. Gate evidence is recorded under `.qube/aie/gates/`.
- When `aiq` is not available, `policy.gates.qualityControl` stays `false`.
- `policy.audit.manualUiAudit` is `true` only when the repository has user-facing UI and `agent-browser` is on PATH. The shipped static default is `false`.

### When no review path is configured

QUBE does not emulate another agent harness or generate a manual fallback reviewer. Native review requires one of the five supported harness profiles: Codex, Claude Code, OpenCode, Grok Build, or Cursor. External review requires a configured reviewer.

If neither path is configured, doctor and the review gate report review as unavailable. Configure a real harness or an external reviewer, then rerun init before you ship a pull request.
