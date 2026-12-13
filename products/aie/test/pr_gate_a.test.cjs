'use strict';

const { describe, it } = require('node:test');
const {
  createHash,
  cloneGitRepo,
  execFileSync,
  spawnSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  tmpdir,
  basename,
  join,
  getDefaults,
  renderAgentPrompt,
  laneContextLines,
  promptStack,
  promptTextHashFromLines,
  buildFixBatch,
  localReviewEvidenceSha256,
  parsePrNumber,
  runPrGate,
  runPrViewService,
  buildPrBody,
  parsePrBodyIssueNumber,
  runPrReviewPublishService,
  runPrReviewPublishWithProvider,
  resolveModelReviewPlan,
  reviewRouteKey,
  runPrThreadResolveService,
  stringListFlag,
  assert,
  prViewFields,
  STANDARD_LOCAL_REVIEW_LANES,
  createGitHubReviewForgeProvider,
  observeReviewParticipants,
  makeGitRepo,
  binRun,
  writeConfig,
  commitTrustedBase,
  trustReviewCommands,
  commitRoutedReviewHead,
  writeWorkflow,
  safeRepoSegment,
  basePr,
  qubeReviewRequestComment,
  localReviewComment,
  laneReviewComment,
  promptStackHash,
  promptTextHash,
  promptStackForLane,
  promptForLane,
  testReviewRoute,
  withPromptStackProvenance,
  safeEvidenceSegment,
  trustedLocalHostProvenancePath,
  writeTestTrustedLocalHostProvenance,
  expectedPromptHashForLane,
  localEvidence,
  writeLocalEvidence,
  standardReviewLanes,
  localReviewConfig,
  approvedLocalPr,
  localCommandConfig,
  localHostConfig,
  readyRouteProbe,
  requiredTaskContext,
  comprehensiveEvidence,
  cleanLocalPr,
  threadResponse,
  issueCommentsFromPr,
  issueViewKey,
  issuePayload,
  issueViewResponse,
  makePrExec,
  fixtureLocalCommand,
  alignLocalEvidencePromptHashes,
  applyRoutedReviewFixture,
} = require('./support/pr_gate_fixture.cjs');

async function passingRoutedModelProcess(invocation) {
  const prompt = invocation.stdin ?? readFileSync(invocation.promptPath, 'utf8');
  const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
  const body = {
    issueNumber: 93,
    prNumber: 12,
    headSha: 'abc123',
    lane,
    status: 'passed',
    severity: 'none',
    recommendation: 'approve',
    summary: `${lane} routed review passed.`,
    blockers: [],
    findings: [],
    artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
    commands: ['git diff --check'],
    surfaces: ['PR diff'],
    contextReviewed: requiredTaskContext(),
    toolsUsed: ['git'],
    completeness: `Inspected the complete ${lane} scope at the current head.`,
    coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
    preconditions: [],
  };
  return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
}

function isPullRequestSnapshotRead(args) {
  return args[0] === 'pr'
    && args[1] === 'view'
    && args[2] === '12'
    && args[args.indexOf('--json') + 1] !== 'comments';
}

function isRoundSummaryMutation(args) {
  if (args[0] !== 'api' || args[1] !== 'repos/example/repo/pulls/12/reviews' || !args.includes('--input')) return false;
  const payload = JSON.parse(readFileSync(args[args.indexOf('--input') + 1], 'utf8'));
  return String(payload.body ?? '').includes('qube-pr-review-summary:');
}

describe('PR gate service: planning and evidence', { concurrency: 4 }, () => {
  it('maps GitHub PR review state to provider-neutral review items with untrusted feedback', async () => {
    const pr = basePr({
      reviewDecision: 'SOMETHING_NEW',
      mergeStateStatus: 'UNKNOWN',
      mergeable: 'UNKNOWN',
      comments: [{ author: { login: 'reviewer' }, body: 'Please inspect this.', url: 'https://github.com/example/repo/pull/12#issuecomment-1' }],
      statusCheckRollup: [
        { name: 'ci', status: 'COMPLETED', conclusion: 'CANCELLED', completedAt: '2026-01-01T00:00:00.000Z' },
        { name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-01-01T00:01:00.000Z' },
        { name: 'deploy', status: 'COMPLETED', conclusion: 'STALE', completedAt: '2026-01-01T00:02:00.000Z' },
      ],
    });
    const { exec } = makePrExec({ prViews: [pr] });
    const provider = createGitHubReviewForgeProvider({ exec });

    const snapshot = await provider.loadPullRequestReview(12);

    assert.equal(snapshot.item.reviewDecision, 'unknown');
    assert.equal(snapshot.item.mergeability, 'unknown');
    assert.equal(snapshot.item.feedback[0].trust, 'untrusted');
    assert.equal(snapshot.item.feedback[0].source, 'comment');
    assert.equal(snapshot.item.checks[0].source, 'provider-check');
    assert.equal(snapshot.item.checks[0].trust, 'trusted-provider');
    assert.equal(snapshot.item.checks[0].result, 'passed');
    assert.equal(snapshot.item.checks[0].reasonCode, 'trusted-provider-result');
    assert.equal(snapshot.item.checks[1].result, 'stale');
    assert.equal(snapshot.item.checks[1].reasonCode, 'provider-check-stale');
    assert.equal(snapshot.item.checks[1].stale, true);
    assert.equal(snapshot.pr.reviewDecision, 'SOMETHING_NEW');
  });

  it('reports missing current-head CI runs and recommends a push when workflow dispatch is unavailable', async () => {
    const repo = makeGitRepo();
    writeWorkflow(repo, 'on:\n  pull_request:\n    branches: [main]\n');
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [{ name: 'ci-required', status: 'IN_PROGRESS', conclusion: null }],
    });
    const { exec } = makePrExec({ prViews: [pr], checkRuns: [], workflowRuns: [] });

    const result = await runPrViewService({ prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.ciDiagnostics[0].status, 'missing-current-head-run');
    assert.equal(result.ciDiagnostics[0].reasonCode, 'missing-current-head-ci-run');
    assert.equal(result.ciDiagnostics[0].workflowDispatchSupported, false);
    assert.match(result.ciDiagnostics[0].nextAction, /Push a new commit/);
    assert.match(result.nextAction, /Push a new commit/);
  });

  it('recommends workflow_dispatch when no current-head CI run exists and manual dispatch is available', async () => {
    const repo = makeGitRepo();
    writeWorkflow(repo, 'on:\n  workflow_dispatch:\n  pull_request:\n    branches: [main]\n');
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [{ name: 'ci-required', status: 'QUEUED', conclusion: null }],
    });
    const { exec } = makePrExec({ prViews: [pr], checkRuns: [], workflowRuns: [] });

    const result = await runPrViewService({ prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.ciDiagnostics[0].status, 'missing-current-head-run');
    assert.equal(result.ciDiagnostics[0].workflowDispatchSupported, true);
    assert.match(result.ciDiagnostics[0].nextAction, /workflow_dispatch/);
  });

  it('does not map unnamed checks through generated fallback names', async () => {
    const repo = makeGitRepo();
    writeWorkflow(repo, 'on:\n  pull_request:\n    branches: [main]\n');
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: null }],
    });
    const { exec } = makePrExec({
      prViews: [pr],
      checkRuns: [{ id: 200, name: 'GitHub check 1', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      workflowRuns: [{ id: 100, name: 'GitHub check 1', head_sha: 'abc123', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    });

    const result = await runPrViewService({ prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.ciDiagnostics[0].status, 'missing-current-head-run');
    assert.deepEqual(result.ciDiagnostics[0].currentHeadRunIds, []);
  });

  it('surfaces pending current-head CI guidance in PR view next action', async () => {
    const repo = makeGitRepo();
    writeWorkflow(repo, 'on:\n  pull_request:\n    branches: [main]\n');
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [{ name: 'core', status: 'IN_PROGRESS', conclusion: null }],
    });
    const { exec } = makePrExec({
      prViews: [pr],
      checkRuns: [{ id: 200, name: 'core', status: 'IN_PROGRESS', conclusion: null }],
      workflowRuns: [],
    });

    const result = await runPrViewService({ prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.ciDiagnostics[0].status, 'pending-current-head-run');
    assert.equal(result.ciDiagnostics[0].reasonCode, 'current-head-check-run-pending');
    assert.match(result.nextAction, /Wait for the current-head CI run/);
  });

  it('reports unknown CI mapping with a distinct reason code', async () => {
    const repo = makeGitRepo();
    writeWorkflow(repo, 'on:\n  pull_request:\n    branches: [main]\n');
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [{ name: 'ci-required', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    });
    const { exec } = makePrExec({ prViews: [pr], checkRuns: [], workflowRuns: [] });

    const result = await runPrViewService({ prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.ciDiagnostics[0].status, 'unknown');
    assert.equal(result.ciDiagnostics[0].reasonCode, 'ci-mapping-unknown');
  });

  it('reports failed current-head CI runs and recommends rerunning failed jobs', async () => {
    const repo = makeGitRepo();
    writeWorkflow(repo, 'on:\n  pull_request:\n    branches: [main]\n');
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [{ name: 'core', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/example/repo/actions/runs/100/job/1' }],
    });
    const { exec } = makePrExec({
      prViews: [pr],
      checkRuns: [{ id: 200, name: 'core', status: 'COMPLETED', conclusion: 'FAILURE' }],
      checkSuites: [{ id: 300, head_sha: 'abc123', status: 'COMPLETED', conclusion: 'FAILURE' }],
      workflowRuns: [{ id: 100, name: 'CI', head_sha: 'abc123', status: 'COMPLETED', conclusion: 'FAILURE' }],
    });

    const result = await runPrViewService({ prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.ciDiagnostics[0].status, 'failed-current-head-run');
    assert.equal(result.ciDiagnostics[0].reasonCode, 'current-head-check-run-failed');
    assert.deepEqual(result.ciDiagnostics[0].currentHeadSuiteIds, ['300']);
    assert.deepEqual(result.ciDiagnostics[0].currentHeadRunIds, ['200', '100']);
    assert.match(result.ciDiagnostics[0].nextAction, /Rerun failed jobs/);
  });

  it('reports skipped current-head CI workflows for explicit inspection', async () => {
    const repo = makeGitRepo();
    writeWorkflow(repo, 'on:\n  pull_request:\n    branches: [main]\n');
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ name: 'changes', status: 'COMPLETED', conclusion: 'SKIPPED' }],
    });
    const { exec } = makePrExec({
      prViews: [pr],
      checkRuns: [{ id: 201, name: 'changes', status: 'COMPLETED', conclusion: 'SKIPPED' }],
      workflowRuns: [],
    });

    const result = await runPrViewService({ prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.ciDiagnostics[0].status, 'skipped-current-head-run');
    assert.equal(result.ciDiagnostics[0].reasonCode, 'current-head-check-run-skipped');
    assert.match(result.ciDiagnostics[0].nextAction, /skip condition/);
  });

  it('detects stale old-head workflow runs and avoids claiming they validate the current head', async () => {
    const repo = makeGitRepo();
    writeWorkflow(repo, 'on:\n  pull_request:\n    branches: [main]\n');
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [{ name: 'ci-required', status: 'IN_PROGRESS', conclusion: null, detailsUrl: 'https://github.com/example/repo/actions/runs/55/job/1' }],
    });
    const { exec } = makePrExec({
      prViews: [pr],
      checkRuns: [],
      workflowRuns: [],
      workflowRunsById: { 55: { id: 55, name: 'CI', head_sha: 'old123', status: 'COMPLETED', conclusion: 'SUCCESS' } },
    });

    const result = await runPrViewService({ prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.ciDiagnostics[0].status, 'stale-old-head-run');
    assert.equal(result.ciDiagnostics[0].reasonCode, 'stale-old-head-ci-run');
    assert.deepEqual(result.ciDiagnostics[0].staleRunIds, ['55']);
    assert.match(result.ciDiagnostics[0].nextAction, /Do not rerun the stale old-head workflow run/);
  });

  it('redacts invalid review item keys and parser input in errors', async () => {
    const provider = createGitHubReviewForgeProvider({ exec: async args => ({ args, exitCode: 1, stdout: '', stderr: 'unexpected' }) });
    const secret = 'abcDEF1234567890abcDEF1234567890';

    await assert.rejects(() => provider.getReviewItem({ providerId: 'github', id: secret }), error => error.message.includes('[REDACTED]') && !error.message.includes(secret));
    assert.throws(() => parsePrNumber(secret), error => error.message.includes('[REDACTED]') && !error.message.includes(secret));
    assert.throws(() => parsePrBodyIssueNumber(secret), error => error.message.includes('[REDACTED]') && !error.message.includes(secret));
  });

  it('plans reviewer requests, comment triggers, and wait without mutation during dry-run', async () => {
    const config = getDefaults();
    config.reviewAgents = ['@copilot', '@coderabbitai', 'coderabbitai', 'custom-reviewer'];
    config.reviewWaitMinutes = 15;
    config.reviewRequestText = 'Please inspect review-risky changes.';
    const { exec, calls } = makePrExec({ prViews: [basePr()] });

    const result = await runPrGate(config, { prNumber: 12, dryRun: true, exec });

    assert.equal(result.dryRun, true);
    assert.equal(result.waitMinutes, 15);
    assert.equal(result.waited, false);
    assert.equal(result.pr.headSha, 'abc123');
    assert.equal(result.pr.mergeState, 'BLOCKED');
    assert.equal(result.pr.mergeability, 'MERGEABLE');
    assert.equal(result.pr.headRefOid, 'abc123');
    assert.equal(result.pr.mergeStateStatus, 'BLOCKED');
    assert.equal(result.pr.mergeable, 'MERGEABLE');
    assert.equal(result.actions.filter(action => action.status === 'planned').length, 4);
    assert.equal(result.reviewers.filter(reviewer => reviewer.id === 'coderabbitai').length, 1);
    assert.equal(result.actions.filter(action => action.target === '@coderabbitai').length, 1);
    assert.equal(result.reviewers.find(reviewer => reviewer.handle === '@copilot').trigger, 'github-reviewer');
    assert.equal(result.reviewers.find(reviewer => reviewer.handle === '@coderabbitai').trigger, 'comment');
    assert.match(result.actions.find(action => action.target === '@copilot').body, /aie:pr-gate:copilot:abc123/);
    assert.doesNotMatch(result.actions.find(action => action.target === '@copilot').body, /@copilot/);
    assert.match(result.actions.find(action => action.target === '@coderabbitai').body, /@coderabbitai review/);
    assert.match(result.actions.find(action => action.target === '@coderabbitai').body, /aie:pr-gate:coderabbitai:abc123/);
    assert.equal(calls.some(args => args[0] === 'pr' && args[1] === 'edit'), false);
    assert.equal(calls.some(args => args[0] === 'pr' && args[1] === 'comment'), false);
    assert.ok(calls.some(args => args.join(' ') === `pr view 12 --json ${prViewFields}`));
    assert.equal(prViewFields.split(',').includes('comments'), false);
    assert.equal(prViewFields.split(',').includes('reviews'), true);
  });

  it('exposes the implementer self-check on dry-run in JSON and human output', async () => {
    const config = getDefaults();
    const { exec } = makePrExec({ prViews: [basePr()] });

    const result = await runPrGate(config, { prNumber: 12, dryRun: true, exec });

    assert.ok(result.selfCheck, 'expected a self-check on dry-run');
    assert.ok(result.selfCheck.instruction.includes('do not spawn reviewers with known gaps'));
    assert.ok(result.selfCheck.lanes.length > 0);
    for (const lane of result.selfCheck.lanes) {
      assert.equal(typeof lane.lane, 'string');
      assert.ok(lane.digest.length > 0);
      assert.equal(typeof lane.activated, 'boolean');
      assert.ok(lane.reason.length > 0);
    }
    assert.ok(Array.isArray(result.selfCheck.riskCards));

    const { formatPrGate } = require('../dist/pr/index.js');
    const human = formatPrGate(result);
    assert.ok(human.includes('Implementer self-check (before spawning reviewers):'));
    assert.ok(human.includes(result.selfCheck.instruction));
    assert.ok(human.includes(result.selfCheck.lanes[0].digest));
    assert.ok(!formatPrGate({ ...result, selfCheck: null }).includes('Implementer self-check'));
  });

  it('posts a marker-only request comment for the host review participant', async () => {
    const config = getDefaults();
    config.reviewAgents = ['QUBEReview', '@coderabbitai'];
    config.reviewRequestText = 'Please inspect review-risky changes.';
    const { exec } = makePrExec({ prViews: [basePr()] });

    const result = await runPrGate(config, { prNumber: 12, dryRun: true, exec });

    const hostAction = result.actions.find(action => action.target === '@QUBEReview');
    assert.match(hostAction.body, /aie:pr-gate:qubereview:abc123/);
    assert.match(hostAction.body, /Executor recorded a configured PR reviewer request/);
    assert.doesNotMatch(hostAction.body, /@QUBEReview review/);
    assert.doesNotMatch(hostAction.body, /Please inspect review-risky changes/);
    const remoteAction = result.actions.find(action => action.target === '@coderabbitai');
    assert.match(remoteAction.body, /@coderabbitai review/);
    assert.match(remoteAction.body, /Please inspect review-risky changes/);
  });

  it('omits non-actionable provider summaries from PR gate feedback', async () => {
    const config = getDefaults();
    config.reviewAgents = ['@coderabbitai', '@cubic-dev-ai'];
    config.reviewWaitMinutes = 0;
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      latestReviews: [{ author: { login: 'cubic-dev-ai' }, state: 'COMMENTED', body: '**No issues found** across 5 files\n\n<!-- cubic:attribution ignored -->' }],
      comments: [
        { author: { login: 'coderabbitai' }, body: '<!-- review in progress by coderabbit.ai -->\nNo actionable comments were generated.\n<!-- internal state start -->SECRET<!-- internal state end -->', url: 'https://github.com/example/repo/pull/12#issuecomment-1' },
        { author: { login: 'coderabbitai' }, body: '<details>\n<summary>📝 Walkthrough</summary>\n\n## Walkthrough\nGenerated summary only.\n</details>', url: 'https://github.com/example/repo/pull/12#issuecomment-2' },
      ],
    });
    const { exec } = makePrExec({ prViews: [pr] });

    const result = await runPrGate(config, { prNumber: 12, dryRun: true, exec });

    assert.equal(result.status, 'pending');
    assert.equal(result.feedback.length, 0);
    assert.equal(result.counts.comments, 2);
    assert.equal(result.counts.reviews, 1);
    assert.equal(result.actions.find(action => action.kind === 'wait').status, 'skipped');
  });

  it('omits resolved Copilot overview reviews from PR gate feedback', async () => {
    const config = getDefaults();
    config.reviewAgents = ['@copilot'];
    config.reviewWaitMinutes = 0;
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      latestReviews: [
        {
          author: { login: 'copilot-pull-request-reviewer' },
          state: 'COMMENTED',
          body: '## Pull request overview\n\nThis PR changes the CLI surface.\n\n### Reviewed changes\n\nCopilot reviewed 3 out of 3 changed files in this pull request and generated 9 comments.',
        },
      ],
    });
    const { exec } = makePrExec({ prViews: [pr], threads: [[]] });

    const result = await runPrGate(config, { prNumber: 12, dryRun: true, exec });

    assert.equal(result.status, 'pending');
    assert.equal(result.feedback.length, 0);
    assert.equal(result.counts.reviews, 1);
    assert.equal(result.counts.unresolvedThreads, 0);
  });

  it('surfaces feedback for removed review-agent adapters instead of using their classifiers', async () => {
    const config = getDefaults();
    config.reviewAgents = ['@copilot'];
    config.reviewWaitMinutes = 0;
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      comments: [
        { author: { login: 'coderabbitai' }, body: 'No actionable comments were generated.', url: 'https://github.com/example/repo/pull/12#issuecomment-1' },
      ],
    });
    const { exec } = makePrExec({ prViews: [pr] });

    const result = await runPrGate(config, { prNumber: 12, dryRun: true, exec });

    assert.equal(result.status, 'pending');
    assert.equal(result.feedback.length, 1);
    assert.equal(result.feedback[0].author, 'coderabbitai');
  });

  it('keeps non-Copilot overview-shaped reviews as actionable feedback', async () => {
    const config = getDefaults();
    config.reviewAgents = [];
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      latestReviews: [
        {
          author: { login: 'human-reviewer' },
          state: 'COMMENTED',
          body: '## Pull request overview\n\nThis still needs changes.\n\n### Reviewed changes\n\nCopilot reviewed 3 out of 3 changed files in this pull request and generated 9 comments.',
        },
      ],
    });
    const { exec } = makePrExec({ prViews: [pr], threads: [[]] });

    const result = await runPrGate(config, { prNumber: 12, dryRun: true, exec });

    assert.equal(result.feedback.length, 1);
    assert.equal(result.feedback[0].author, 'human-reviewer');
  });

  it('does not wait when no PR reviewers are configured', async () => {
    const config = getDefaults();
    config.reviewAgents = [];
    config.reviewWaitMinutes = 10;
    const waits = [];
    const { exec } = makePrExec({ prViews: [basePr({ reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN' })] });

    const result = await runPrGate(config, { prNumber: 12, exec, sleep: async milliseconds => { waits.push(milliseconds); } });

    assert.deepEqual(waits, []);
    assert.equal(result.waited, false);
    assert.equal(result.actions.find(action => action.kind === 'wait').status, 'skipped');
  });

  it('completes clean PRs without configured reviewers when checks pass', async () => {
    const config = getDefaults();
    config.reviewAgents = [];
    config.reviewWaitMinutes = 10;
    const pr = basePr({
      reviewDecision: '',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    });
    const { exec } = makePrExec({ prViews: [pr] });

    const result = await runPrGate(config, { prNumber: 12, exec });

    assert.equal(result.status, 'complete');
    assert.match(result.nextAction, /Merge this pull request/);
  });

  it('completes local-only PR gates when provider-visible local review is approved', async () => {
    const repo = makeGitRepo();
    const config = localReviewConfig();
    writeLocalEvidence(repo, localEvidence());
    const { exec, calls } = makePrExec({ prViews: [approvedLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.status, 'complete');
    assert.equal(result.localReview.required, true);
    assert.ok(['passed', 'inconclusive'].includes(result.localReview.status));
    assert.ok(result.reviewers.some(reviewer => reviewer.handle === '@QUBEReview'));
    assert.equal(result.reviewParticipantRollup?.hostLaneExpected, STANDARD_LOCAL_REVIEW_LANES.length);
    assert.equal(result.reviewParticipantRollup?.hostLaneReceived, STANDARD_LOCAL_REVIEW_LANES.length);
    assert.equal(result.actions.some(action => action.kind === 'request-review'), false);
    assert.equal(calls.some(args => args[0] === 'pr' && args[1] === 'comment'), false);
  });

  it('aggregates a ranked cross-lane fix batch in pr gate output', async () => {
    const repo = makeGitRepo();
    const config = localReviewConfig();
    const evidence = localEvidence();
    const codeQuality = evidence.lanes.find(lane => lane.id === 'code-quality');
    assert.ok(codeQuality);
    codeQuality.status = 'needs-work';
    codeQuality.severity = 'high';
    codeQuality.recommendation = 'request-changes';
    codeQuality.blockers = ['Fix the parser crash.'];
    codeQuality.findings = [
      { id: 'finding-a', severity: 'blocking', message: 'Fix the parser crash.', location: { path: 'src/parser.ts', line: 10 } },
      { id: 'finding-b', severity: 'advisory', message: 'Rename the helper.' },
    ];
    writeLocalEvidence(repo, evidence);
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.fixBatch.findings.length, 2);
    assert.equal(result.fixBatch.findings[0].severity, 'blocking');
    assert.equal(result.fixBatch.findings[0].message, 'Fix the parser crash.');
    assert.equal(result.fixBatch.findings[1].severity, 'advisory');
    assert.equal(result.fixBatch.findings[0].classification, 'new');
    assert.equal(result.fixBatch.findings[1].classification, 'new');
    assert.equal(result.fixBatch.priorHeadSha, null);
    assert.match(result.fixBatch.summary, /2 open finding/);
  });

  it('classifies findings as new, persisting, and resolved across heads', async () => {
    const repo = makeGitRepo();
    const config = localReviewConfig();
    const priorEvidence = localEvidence({ headSha: 'aaa111' });
    const priorCodeQuality = priorEvidence.lanes.find(lane => lane.id === 'code-quality');
    assert.ok(priorCodeQuality);
    priorCodeQuality.findings = [
      { id: 'finding-a', severity: 'blocking', message: 'Fix the parser crash.', location: { path: 'src/parser.ts', line: 10 } },
      { id: 'finding-b', severity: 'advisory', message: 'Remove the dead code.' },
    ];
    for (const lane of priorEvidence.lanes) lane.recordedAt = '2026-06-20T00:00:00.000Z';
    writeLocalEvidence(repo, priorEvidence);
    const currentEvidence = localEvidence();
    const currentCodeQuality = currentEvidence.lanes.find(lane => lane.id === 'code-quality');
    assert.ok(currentCodeQuality);
    currentCodeQuality.findings = [
      { id: 'finding-a', severity: 'blocking', message: 'Fix the parser crash.', location: { path: 'src/parser.ts', line: 10 } },
      { id: 'finding-c', severity: 'advisory', message: 'Rename the helper.' },
    ];
    writeLocalEvidence(repo, currentEvidence);
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.fixBatch.findings.length, 2);
    const persisting = result.fixBatch.findings.find(finding => finding.message === 'Fix the parser crash.');
    assert.ok(persisting);
    assert.equal(persisting.classification, 'persisting');
    const newFinding = result.fixBatch.findings.find(finding => finding.message === 'Rename the helper.');
    assert.ok(newFinding);
    assert.equal(newFinding.classification, 'new');
    assert.equal(result.fixBatch.resolved.length, 1);
    assert.equal(result.fixBatch.resolved[0].message, 'Remove the dead code.');
    assert.equal(result.fixBatch.priorHeadSha, 'aaa111');
  });

  it('accepts id-only prompt stack entries in split lane evidence', async () => {
    const repo = makeGitRepo();
    const config = localReviewConfig();
    const evidence = localEvidence();
    const codeQuality = evidence.lanes.find(lane => lane.id === 'code-quality');
    assert.ok(codeQuality);
    codeQuality.promptStack = ['review-lanes/code-quality', 'review-lanes/final-gate'];
    writeLocalEvidence(repo, evidence);
    const { exec } = makePrExec({ prViews: [approvedLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.status, 'complete');
    assert.equal(result.localReview.status, 'passed');
    assert.ok(result.localReview.evidence[0].promptStack.some(item => item.id === 'review-lanes/code-quality' && item.source === 'evidence'));
    assert.equal(result.localReview.evidence[0].blockers.some(blocker => blocker.includes('code-quality passed without promptStack coverage')), false);
  });

  it('keeps required local gates inconclusive for manual evidence without runner provenance', async () => {
    const repo = makeGitRepo();
    const config = localReviewConfig();
    writeLocalEvidence(repo, localEvidence({ adapter: 'manual-evidence' }));
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.status, 'pending');
    assert.equal(result.localReview.status, 'inconclusive');
    assert.match(result.localReview.nextAction, /required AGENTS|Refresh provider-visible local review feedback/);
    assert.ok(result.localReview.evidence[0].blockers.some(blocker => blocker.includes('Manual local review evidence is unverified')));
  });

  it('rejects local-host evidence without independent reviewer provenance', async () => {
    const repo = makeGitRepo();
    const config = localReviewConfig();
    const evidence = localEvidence();
    for (const lane of evidence.lanes) delete lane.runnerProvenance;
    delete evidence.runnerProvenance;
    writeLocalEvidence(repo, evidence, { rewritePromptHashes: false });
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.localReview.status, 'inconclusive');
    assert.equal(result.status, 'pending');
    assert.ok(result.localReview.evidence[0].blockers.some(blocker => blocker.includes('without independent reviewer runner provenance')));
  });

  it('validates active focused lanes with the same local-host evidence contract as profile lanes', async () => {
    const repo = makeGitRepo();
    const config = localReviewConfig();
    config.reviewProfile = 'local-focused';
    config.reviewLaneCatalog = 'custom';
    config.reviewLanes = [
      {
        id: 'security',
        required: 'always',
        match: [],
        severityThreshold: 'high',
        prompt: [],
        tools: [],
        runner: 'local-host',
        command: null,
      },
    ];
    const evidence = localEvidence();
    const baseLane = evidence.lanes.find(lane => lane.id === 'code-quality');
    assert.ok(baseLane);
    evidence.profile = 'local-focused';
    evidence.lanes = [
      {
        ...baseLane,
        id: 'security',
        summary: 'security reviewed',
        artifacts: [{ kind: 'json', path: '.qube/aie/reviews/93/12/abc123/security.json', sha256: null }],
        promptStack: promptStackForLane('security'),
        runnerProvenance: null,
      },
    ];
    writeLocalEvidence(repo, evidence, { rewritePromptHashes: false });
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.localReview.requiredLanes.length, 1);
    assert.equal(result.localReview.requiredLanes[0], 'security');
    assert.equal(result.localReview.status, 'inconclusive');
    assert.equal(result.status, 'pending');
    assert.ok(result.localReview.evidence[0].blockers.some(blocker => blocker.includes('security passed without independent reviewer runner provenance')));
  });

  it('rejects local-host evidence with a mismatched prompt stack hash', async () => {
    const repo = makeGitRepo();
    const config = localReviewConfig();
    const evidence = localEvidence();
    for (const lane of evidence.lanes) lane.runnerProvenance = { ...lane.runnerProvenance, promptStackHash: 'not-the-current-qube-prompt-stack' };
    writeLocalEvidence(repo, evidence, { rewritePromptHashes: false });
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.localReview.status, 'inconclusive');
    assert.equal(result.status, 'pending');
    assert.ok(result.localReview.evidence[0].blockers.some(blocker => blocker.includes('current QUBE prompt stack')));
  });

  it('rejects prompt-only local-host evidence for required local review gates', async () => {
    const repo = makeGitRepo();
    const config = localReviewConfig();
    const evidence = localEvidence();
    for (const lane of evidence.lanes) lane.runnerProvenance = { ...lane.runnerProvenance, promptOnly: true, freshContext: false, taskId: null };
    writeLocalEvidence(repo, evidence);
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.localReview.status, 'inconclusive');
    assert.equal(result.status, 'pending');
    assert.ok(result.localReview.evidence[0].blockers.some(blocker => blocker.includes('prompt-only output')));
    assert.ok(result.localReview.evidence[0].blockers.some(blocker => blocker.includes('fresh independent reviewer context')));
  });

  it('rejects same-session local-host evidence without a separate task, session, or thread id', async () => {
    const repo = makeGitRepo();
    const config = localReviewConfig();
    const evidence = localEvidence();
    for (const lane of evidence.lanes) lane.runnerProvenance = { ...lane.runnerProvenance, freshContext: false, taskId: null, sessionId: null, threadId: null };
    writeLocalEvidence(repo, evidence);
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.localReview.status, 'inconclusive');
    assert.equal(result.status, 'pending');
    assert.ok(result.localReview.evidence[0].blockers.some(blocker => blocker.includes('fresh independent reviewer context')));
    assert.ok(result.localReview.evidence[0].blockers.some(blocker => blocker.includes('separate task, session, or thread id')));
  });

  it('keeps local-only PR gates pending when local evidence is missing', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.status, 'pending');
    assert.equal(result.localReview.status, 'missing');
    assert.match(result.nextAction, /QUBEReview|fresh-context review subagents|publish provider-visible|pending until current-head/);
  });

  it('plans local-command lane execution during PR gate dry-run without writing evidence', async () => {
    const repo = makeGitRepo();
    const config = localCommandConfig();
    trustReviewCommands(repo);
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.localReviewRunner.status, 'planned');
    assert.equal(result.localReviewRunner.lanes.length, 6);
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.status === 'planned' || lane.lane === 'final-gate'));
    assert.equal(result.localReview.status, 'missing');
    assert.equal(existsSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', 'issue-compliance.json')), false);
  });

  it('reports commandless Codex local-host lanes as pending subagent review work', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec });

    assert.equal(result.localReviewRunner.host, 'codex');
    assert.equal(result.localReviewRunner.hosts.codex.independentReviewer, true);
    assert.equal(result.localReviewRunner.hosts.codex.promptOnly, false);
    assert.deepEqual(result.localReviewRunner.hosts.codex.missingCapabilities, []);
    assert.equal(result.localReviewRunner.status, 'pending');
    assert.equal(result.localReviewRunner.unavailable.length, 0);
    assert.ok(result.localReviewRunner.lanes.some(lane => lane.status === 'pending' && lane.runner === 'local-host'));
    assert.match(result.localReviewRunner.lanes[0].summary, /Codex subagent/);
    assert.match(result.localReviewRunner.lanes[0].evidencePath, /issue-compliance\.json|task-record-compliance\.json/);
    assert.equal(result.localReviewRunner.lanes[0].promptText, '');
    assert.equal(result.localReviewRunner.lanes[0].spawnPrompt, '');
    assert.equal(result.localReviewRunner.lanes[0].spawnContract, null);
    assert.ok(result.localReviewRunner.lanes[0].promptFragmentIds.includes(`review-lanes/${result.localReviewRunner.lanes[0].lane}`));
    assert.equal(result.localReview.status, 'missing');
    assert.equal(result.status, 'pending');
  });

  it('plans commandless Codex local-host lanes during dry-run', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    config.reviewAdapter = 'mixed';
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.equal(result.localReviewRunner.status, 'planned');
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.status === 'planned'));
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.blocker === null));
    assert.ok(result.localReviewRunner.lanes.some(lane => lane.runner === 'local-host'));
    assert.equal(result.localReview.status, 'missing');
    assert.match(result.localReview.evidence[0].path, /\.qube[\\/]aie[\\/]reviews[\\/]93[\\/]12[\\/]abc123/);
    assert.equal(result.localReviewPublish.status, 'disabled');
    assert.equal(result.status, 'pending');
  });

  it('plans isolated model routes without spawning native Codex subagents', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    config.reviewAdapter = 'mixed';
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewLanes.find(lane => lane.id === 'code-quality').route = { host: 'codex', tier: 'review', timeoutSeconds: 900, maxTurns: 1 };
    config.reviewModels.review.codex = { model: 'gpt-5.6-luna', effort: 'high' };
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });
    const resolvedHosts = [];

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec, includeLocalReviewPrompts: true, resolveModelHost: async host => {
      resolvedHosts.push(host);
      return `${host}.exe`;
    } });

    assert.equal(result.localReviewRunner.status, 'planned');
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.route));
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.spawnContract === null));
    assert.equal(result.localReviewRunner.lanes.find(lane => lane.lane === 'code-quality').route.host, 'codex');
    assert.equal(result.localReviewRunner.lanes.find(lane => lane.lane === 'code-quality').route.model, 'gpt-5.6-luna');
    assert.equal(result.localReviewRunner.lanes.find(lane => lane.lane === 'code-quality').route.effort, 'high');
    assert.equal(result.localReviewRunner.lanes.find(lane => lane.lane !== 'code-quality').route.host, 'grok-build');
    assert.equal(result.localReviewRunner.lanes.find(lane => lane.lane !== 'code-quality').route.model, 'grok-4.5');
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.route.isolation === 'read-only'));
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.resolvedExecutable === `${lane.route.host}.exe`));
    assert.deepEqual(resolvedHosts.sort(), ['codex', 'grok-build']);
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.promptStackHash.length === 64));
  });

  it('does not apply a global model route to non-host lane runners', () => {
    const config = localHostConfig(null);
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const lane = config.reviewLanes.find(item => item.id === 'issue-compliance');
    lane.runner = 'local-command';
    lane.command = 'review-fixture';

    assert.equal(resolveModelReviewPlan(config, 'issue-compliance'), null);
    assert.equal(resolveModelReviewPlan(config, 'code-quality').host, 'grok-build');

    config.reviewLanes = [];
    assert.equal(resolveModelReviewPlan(config, 'issue-compliance').host, 'grok-build');
  });

  it('reports a failed routed publish batch when the provider rejects lane feedback', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    let publicationRejected = false;
    let snapshotReadsAfterFailure = 0;
    const exec = async args => {
      // Reject the formal complete-batch review mutation while leaving the
      // idempotent review-request marker deliverable.
      const isReviewPost = args[0] === 'api' && args[1] === 'repos/example/repo/pulls/12/reviews' && args.includes('--method') && args[args.indexOf('--method') + 1] === 'POST';
      const isLaneComment = args[0] === 'pr' && args[1] === 'comment' && String(args[4] ?? '').includes('qube-pr-review:');
      if (isReviewPost || isLaneComment) {
        if (isReviewPost && isRoundSummaryMutation(args)) {
          publicationRejected = true;
          snapshotReadsAfterFailure = 0;
        }
        throw new Error('provider rejected the lane mutation');
      }
      if (publicationRejected && isPullRequestSnapshotRead(args)) snapshotReadsAfterFailure += 1;
      return fixture.exec(args);
    };
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    assert.equal(result.localReviewRunner.status, 'completed');
    assert.equal(result.localReview.status, 'passed');
    assert.ok(result.localReviewPublish.status === 'failed' || result.roundSummary?.status === 'failed', 'a provider-rejected round publication must not report success');
    assert.ok(result.roundSummary, 'the round summary step must still run');
    assert.equal(snapshotReadsAfterFailure, 0, 'failed publication must not trigger success reconciliation');
  });

  it('executes and publishes a complete routed lane batch from the QUBE orchestrator', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({
      prViews: [cleanLocalPr({
        mergeStateStatus: 'BLOCKED',
        statusCheckRollup: [{ name: 'core', status: 'IN_PROGRESS', conclusion: null }],
      })],
      checkRuns: [{ id: 200, name: 'core', status: 'IN_PROGRESS', conclusion: null }],
    });
    const order = [];
    let roundSummaryPublished = false;
    let snapshotReadsAfterSummary = 0;
    const exec = async args => {
      if ((args[0] === 'pr' && args[1] === 'comment') || (args[0] === 'api' && args.includes('--method') && args[args.indexOf('--method') + 1] === 'POST')) order.push('provider-mutation');
      if (roundSummaryPublished && isPullRequestSnapshotRead(args)) snapshotReadsAfterSummary += 1;
      const result = await fixture.exec(args);
      if (isRoundSummaryMutation(args)) roundSummaryPublished = true;
      return result;
    };
    const modelRouteProcess = async invocation => {
      order.push('model');
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      assert.ok(lane);
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    assert.equal(result.localReviewRunner.status, 'completed');
    assert.equal(result.localReview.status, 'passed');
    assert.equal(result.status, 'pending');
    assert.match(result.nextAction, /Wait for the current-head CI run/);
    assert.doesNotMatch(result.nextAction, /Refresh provider-visible local review feedback/);
    assert.equal(result.localReviewPublish.status, 'published');
    assert.deepEqual(result.roundSummary?.publishedRecord, { kind: 'pull-request-review', id: '123' });
    assert.equal(result.reviewSourceContract.allSatisfied, true, 'the provider-observed published round must satisfy the local-lane source in the same invocation');
    assert.equal(snapshotReadsAfterSummary, 1, 'a successful round adds exactly one bounded post-publication provider snapshot read');
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.route?.host === 'grok-build'));
    assert.ok(result.localReview.evidence[0].lanes.every(lane => lane.origin === 'trusted-provider' && lane.runnerProvenance === null));
    const writtenLane = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', 'issue-compliance.json'), 'utf8'));
    assert.deepEqual(writtenLane.reviewer, { id: 'grok-build', name: 'Grok Build', adapterKind: 'local' });
    assert.notEqual(execFileSync('git', ['diff', '--name-only', 'origin/main...HEAD', '--', '.qube/aie/config.json'], { cwd: repo, encoding: 'utf8' }).trim(), '');
    assert.ok(order.filter(entry => entry === 'model').length >= result.localReviewRunner.lanes.length);
    // Streaming publication: a validated lane's mutation may interleave with
    // later model runs, but no mutation can ever precede the first model run.
    assert.ok(order.indexOf('provider-mutation') > order.indexOf('model'));
    // Every gate-published marker must declare the complete active lane set, or
    // convergence stats degrade multi-lane heads as inconsistent expected sets.
    const publishedBodies = fixture.reviewPayloads.map(payload => String(payload.body ?? '')).filter(text => text.includes('qube-pr-review:'));
    const evidenceLanes = [...result.localReview.evidence[0].lanes.map(lane => lane.id)].sort();
    const reviewCreates = fixture.events.filter(event => event.startsWith('api repos/example/repo/pulls/12/reviews --method POST'));
    assert.ok(reviewCreates.length <= 2, 'a completed round must not create one review event per lane');
    assert.ok(publishedBodies.some(body => evidenceLanes.every(lane => body.includes(`"lane":"${lane}"`))), 'the round event must carry every lane marker');
    const publishRecord = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', 'publish.json'), 'utf8'));
    assert.equal(publishRecord.status, 'published');
    assert.ok(publishRecord.lanes.length > 0);
    assert.ok(publishRecord.roundSummary);
  });

  it('publishes a ship-ready round when routed lanes without shell cite review input diff files that are removed before validation', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr({ headRefOid: headSha })] });
    const citedDiffFiles = [];
    // The provider derives the review decision from the formal review; the
    // fixture mirrors that once an approving review was published.
    const exec = async args => {
      const response = await fixture.exec(args);
      if (args[0] === 'pr' && args[1] === 'view' && fixture.reviewPayloads.some(payload => payload.event === 'APPROVE')) {
        return { ...response, stdout: JSON.stringify({ ...JSON.parse(response.stdout), reviewDecision: 'APPROVED' }) };
      }
      return response;
    };
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const diffFiles = [...prompt.matchAll(/-> (\.qube\/aie\/review-input\/\S+\.diff)/g)].map(match => match[1]);
      assert.ok(diffFiles.length > 0, 'a route without shell receives review input diff files');
      for (const diffFile of diffFiles) assert.equal(existsSync(join(repo, diffFile)), true);
      citedDiffFiles.push(...diffFiles);
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha,
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: diffFiles.map(path => ({ kind: 'diff', path, sha256: null })),
        commands: [],
        surfaces: diffFiles,
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['Read'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => headSha });

    assert.ok(citedDiffFiles.length > 0);
    assert.ok(citedDiffFiles.every(path => !existsSync(join(repo, path))), 'the review input files are removed when the gate ends');
    assert.equal(result.localReviewRunner.status, 'completed');
    assert.equal(result.localReview.status, 'passed');
    assert.equal(result.localReviewPublish.status, 'published');
    assert.equal(result.roundSummary?.status, 'published');
    assert.deepEqual(result.localReview.evidence[0].lanes.flatMap(lane => lane.artifactsRaw.map(artifact => artifact.path)).filter(path => path.startsWith('.qube/aie/review-input')), []);
    assert.equal(result.status, 'complete');
    assert.equal(result.shipReady.ready, true);
  });

  it('keeps the gate pending when the bounded post-publication reload cannot see the review', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr()], reviewVisible: false });
    let roundSummaryPublished = false;
    let snapshotReadsAfterSummary = 0;
    const exec = async args => {
      if (roundSummaryPublished && isPullRequestSnapshotRead(args)) snapshotReadsAfterSummary += 1;
      const result = await fixture.exec(args);
      if (isRoundSummaryMutation(args)) roundSummaryPublished = true;
      return result;
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec, modelRouteProcess: passingRoutedModelProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    assert.equal(result.localReviewPublish.status, 'published');
    assert.equal(result.status, 'pending');
    assert.equal(result.reviewSourceContract.allSatisfied, false);
    assert.equal(snapshotReadsAfterSummary, 1, 'delayed visibility must not add polling reads');
  });

  it('rejects a different head observed by the bounded post-publication reload', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    let roundSummaryPublished = false;
    let snapshotReadsAfterSummary = 0;
    const exec = async args => {
      if (roundSummaryPublished && isPullRequestSnapshotRead(args)) {
        snapshotReadsAfterSummary += 1;
        return { args, exitCode: 0, stdout: JSON.stringify(cleanLocalPr({ headRefOid: 'def456' })), stderr: '' };
      }
      const result = await fixture.exec(args);
      if (isRoundSummaryMutation(args)) roundSummaryPublished = true;
      return result;
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec, modelRouteProcess: passingRoutedModelProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    assert.equal(snapshotReadsAfterSummary, 1);
    assert.equal(result.pr.headSha, 'def456');
    assert.equal(result.shipReady.ready, false);
    assert.equal(result.reviewSourceContract.allSatisfied, false);
    assert.equal(existsSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', '.review-lock.json')), false, 'head drift must release the lock acquired for the original head');
  });

  it('rechecks local HEAD after disclosure and withholds all provider mutation on drift', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = ['@coderabbitai'];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    let localHead = 'abc123';
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, {
      prNumber: 12,
      repoRoot: repo,
      exec: fixture.exec,
      modelRouteProcess,
      routeProbe: readyRouteProbe,
      resolveModelHost: async () => 'grok.exe',
      resolveModelHead: async () => localHead,
      onBeforeMutate: async () => { localHead = 'changed-head'; },
    });

    // Disclosure now happens after lanes complete. Drift after it withholds
    // the consolidated round publish instead of failing remaining lanes.
    assert.equal(result.localReviewPublish.status, 'pending');
    assert.equal(fixture.calls.some(args => args[0] === 'pr' && args[1] === 'edit'), false);
    assert.equal(fixture.calls.some(args => args[0] === 'pr' && args[1] === 'comment'), false);
    assert.equal(fixture.calls.some(args => args[0] === 'api' && args.includes('--method') && args[args.indexOf('--method') + 1] === 'POST'), false);
  });

  it('publishes blocking lane markers at the reviewed head before any fix commit', async () => {
    const repo = makeGitRepo();
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'review.ts'), 'export const kept = true;\nexport const reviewed = true;\n');
    const config = localHostConfig(null);
    trustReviewCommands(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const blocking = lane === 'code-quality';
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: blocking ? 'needs-work' : 'passed',
        severity: blocking ? 'high' : 'none',
        recommendation: blocking ? 'request-changes' : 'approve',
        summary: blocking ? `${lane} found a blocking defect.` : `${lane} routed review passed.`,
        blockers: blocking ? ['Fix the parser crash before merge.'] : [],
        findings: blocking ? [{ id: 'cq-1', severity: 'blocking', message: 'Fix the parser crash before merge.', location: { path: 'src/review.ts', line: 2 } }] : [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: blocking ? 'finding' : 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, {
      prNumber: 12,
      repoRoot: repo,
      exec: fixture.exec,
      modelRouteProcess,
      routeProbe: readyRouteProbe,
      resolveModelHost: async () => 'grok.exe',
      resolveModelHead: async () => 'abc123',
    });

    // The blocking round publishes at its reviewed head: the aggregate gate
    // stays failed while every terminal lane result, approving and blocking,
    // becomes provider-visible before any fix commit.
    assert.notEqual(result.localReview.status, 'passed');
    assert.equal(result.localReviewPublish.status, 'published');
    assert.ok(fixture.calls.some(call => call[0] === 'api' && call[1] === 'repos/example/repo/pulls/12/reviews'), 'blocking lane feedback must reach the provider');
    assert.equal(result.shipReady.ready, false);
  });

  it('withholds provider publication until slower siblings finish', async () => {
    const repo = makeGitRepo();
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'review.ts'), 'export const kept = true;\nexport const reviewed = true;\n');
    const config = localHostConfig(null);
    trustReviewCommands(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    const codeQualityPublished = () => fixture.reviewPayloads.some(payload => typeof payload.body === 'string' && payload.body.includes('"laneId":"code-quality"'));
    let blockingMarkerSeenBeforeSlowSibling = false;
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (lane === 'final-gate') {
        // No validated sibling may mutate the provider while this lane is active.
        blockingMarkerSeenBeforeSlowSibling = codeQualityPublished();
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const blocking = lane === 'code-quality';
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: blocking ? 'needs-work' : 'passed',
        severity: blocking ? 'high' : 'none',
        recommendation: blocking ? 'request-changes' : 'approve',
        summary: blocking ? `${lane} found a blocking defect.` : `${lane} routed review passed.`,
        blockers: blocking ? ['Fix the parser crash before merge.'] : [],
        findings: blocking ? [{ id: 'cq-1', severity: 'blocking', message: 'Fix the parser crash before merge.', location: { path: 'src/review.ts', line: 2 } }] : [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: blocking ? 'finding' : 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, {
      prNumber: 12,
      repoRoot: repo,
      exec: fixture.exec,
      modelRouteProcess,
      routeProbe: readyRouteProbe,
      resolveModelHost: async () => 'grok.exe',
      resolveModelHead: async () => 'abc123',
    });

    assert.equal(result.localReview.status === 'passed' || result.localReview.status === 'failed' || result.localReview.status === 'needs-work' || result.localReview.status === 'missing', true);
    assert.ok(result.localReviewPublish.status === 'published' || result.localReviewPublish.status === 'failed' || result.localReviewPublish.status === 'skipped');
    assert.equal(blockingMarkerSeenBeforeSlowSibling, false);
    assert.ok(fixture.calls.some(call => call[0] === 'api' && call[1] === 'repos/example/repo/pulls/12/reviews'), 'the complete terminal batch must publish after every sibling finishes');
  });

  it('publishes one terminal status when a failed lane leaves the round incomplete', async () => {
    const repo = makeGitRepo();
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'review.ts'), 'export const kept = true;\nexport const reviewed = true;\n');
    const config = localHostConfig(null);
    trustReviewCommands(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (lane === 'tests-quality') return { exitCode: 1, stderr: 'model unavailable', stdout: '', timedOut: false, stdinDelivered: true };
      const blocking = lane === 'code-quality';
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: blocking ? 'needs-work' : 'passed',
        severity: blocking ? 'high' : 'none',
        recommendation: blocking ? 'request-changes' : 'approve',
        summary: blocking ? `${lane} found a blocking defect.` : `${lane} routed review passed.`,
        blockers: blocking ? ['Fix the parser crash before merge.'] : [],
        findings: blocking ? [{ id: 'cq-incomplete-1', severity: 'blocking', message: 'Fix the parser crash before merge.', location: { path: 'src/review.ts', line: 2 } }] : [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: blocking ? 'finding' : 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, {
      prNumber: 12,
      repoRoot: repo,
      exec: fixture.exec,
      modelRouteProcess,
      routeProbe: readyRouteProbe,
      resolveModelHost: async () => 'grok.exe',
      resolveModelHead: async () => 'abc123',
    });

    // One flaked lane produces one persistent terminal status, no formal or
    // per-lane review publication, and ship-ready remains blocked.
    assert.ok(result.localReviewRunner.lanes.some(lane => lane.lane === 'tests-quality' && lane.status === 'failed'));
    assert.notEqual(result.localReview.status, 'passed');
    assert.equal(result.shipReady.ready, false);
    assert.equal(result.roundSummary, null, 'an incomplete round must not create a formal review summary');
    const statusPayloads = fixture.reviewPayloads.filter(payload => typeof payload.body === 'string' && payload.body.includes('qube-pr-status:'));
    const statusMutations = fixture.calls.filter(args => args[0] === 'api' && args[1] === 'repos/example/repo/issues/12/comments' && args.includes('--method') && args[args.indexOf('--method') + 1] === 'POST');
    assert.equal(statusMutations.length, 1, 'an incomplete batch must publish exactly one terminal provider mutation');
    assert.ok(statusPayloads[0].body.includes('Review status: request-changes.') && statusPayloads[0].body.includes('Findings: 1 blocking, 0 advisory.') && statusPayloads[0].body.includes('tests-quality') && statusPayloads[0].body.includes('invalid'));
    assert.equal(fixture.calls.some(args => args[0] === 'api' && args[1] === 'repos/example/repo/pulls/12/reviews' && args.includes('POST')), false);
  });

  it('retries one atomic formal publish after a transient provider failure', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    trustReviewCommands(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    let laneMutations = 0;
    const exec = async args => {
      const isReviewPost = args[0] === 'api' && args[1] === 'repos/example/repo/pulls/12/reviews' && args.includes('--method') && args[args.indexOf('--method') + 1] === 'POST';
      const isLaneComment = args[0] === 'pr' && args[1] === 'comment' && String(args[4] ?? '').includes('qube-pr-review:');
      if (isReviewPost || isLaneComment) {
        laneMutations += 1;
        // Only the first complete-batch mutation fails transiently; the
        // publisher retry succeeds without exposing a partial lane batch.
        if (laneMutations === 1) throw new Error('transient provider failure');
      }
      return fixture.exec(args);
    };
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    // The complete-batch retry is the arbiter; the transient failure must not
    // poison the aggregate publish status.
    assert.equal(result.localReviewRunner.status, 'completed');
    assert.equal(result.localReview.status, 'passed');
    assert.equal(result.localReviewPublish.status, 'published');
    assert.ok(!result.unavailable.some(entry => /transient provider failure/.test(entry)), 'a recovered batch failure must not remain in the unavailable list');
  });

  it('publishes missing lane states without creating a formal review when no routed lane produced valid evidence', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    trustReviewCommands(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    let modelCalls = 0;

    const result = await runPrGate(config, {
      prNumber: 12,
      repoRoot: repo,
      exec: fixture.exec,
      routeProbe: readyRouteProbe,
      resolveModelHost: async () => 'grok.exe',
      resolveModelHead: async () => 'abc123',
      modelRouteProcess: async () => {
        modelCalls += 1;
        return { exitCode: 1, stderr: 'model unavailable', stdout: '', timedOut: false, stdinDelivered: true };
      },
    });

    assert.ok(modelCalls > 0);
    assert.equal(result.localReviewRunner.status, 'failed');
    assert.equal(result.shipReady.ready, false);
    assert.ok(result.shipReady.reasons.length > 0);
    assert.equal(result.localReviewPublish.status, 'published');
    assert.ok(fixture.reviewPayloads.some(payload => typeof payload.body === 'string' && payload.body.includes('qube-pr-status:') && payload.body.includes('invalid')));
    assert.equal(result.roundSummary, null);
    assert.equal(fixture.calls.some(args => args[0] === 'pr' && args[1] === 'comment'), false);
    assert.equal(fixture.calls.some(args => args[0] === 'api' && args[1] === 'repos/example/repo/pulls/12/reviews' && args.includes('POST')), false);
  });

  it('reuses a complete trusted provider current-head lane set without executing lanes', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const plan = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec });
    const profile = plan.localReview.profile;
    const laneIds = [...new Set(plan.localReviewRunner.lanes.map(lane => lane.lane))];
    assert.ok(laneIds.length > 0);
    const routes = new Map(plan.localReviewRunner.lanes.map(lane => [lane.lane, lane.route]));
    const comments = laneIds.map(lane => {
      const route = routes.get(lane);
      return laneReviewComment({ lane, profile, head: 'abc123', issueNumber: 93, prNumber: 12, expectedLanes: laneIds, runId: `reuse-${lane}`, route: testReviewRoute(route.host, route.model, route.effort, route.tier) });
    });
    const fixture = makePrExec({ prViews: [cleanLocalPr({ comments, reviewDecision: 'APPROVED' })] });

    const result = await runPrGate(config, {
      prNumber: 12,
      repoRoot: repo,
      exec: fixture.exec,
      resolveModelHost: async () => 'grok.exe',
      resolveModelHead: async () => 'abc123',
      routeProbe: readyRouteProbe,
      modelRouteProcess: async () => { throw new Error('routed lane executed although trusted provider evidence covered the head'); },
    });

    assert.equal(result.localReview.status, 'passed');
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.status === 'skipped' && lane.evidenceSource === 'trusted-provider'));
    assert.ok(result.localReview.evidence[0].lanes.every(lane => lane.origin === 'trusted-provider'));
    assert.ok(result.reviewParticipantRollup);
    assert.equal(result.reviewParticipantRollup.hostLaneReceived, result.reviewParticipantRollup.hostLaneExpected);
    assert.ok(result.reviewParticipantRollup.hostLaneExpected > 0);
    assert.equal(result.shipReady.ready, true);
    assert.equal(result.shipReady.advisoryCount, 0);
    assert.match(result.nextAction, /Merge this pull request/);
    assert.ok(result.localReviewPublish.status === 'skipped' || result.localReviewPublish.status === 'published');
    assert.ok(result.roundSummary);
    assert.ok(result.roundSummary.status === 'published' || result.roundSummary.status === 'skipped' || result.roundSummary.status === 'failed');
    const publishRecord = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', 'publish.json'), 'utf8'));
    assert.ok(['skipped', 'published', 'failed'].includes(publishRecord.status));
    assert.ok(Array.isArray(publishRecord.lanes));

    // Deliberately stale local-only provenance must not shadow the exact-head,
    // trusted provider batch during a later reconstruction.
    writeLocalEvidence(repo, localEvidence(), { rewritePromptHashes: false });
    const { readLocalReviewGate } = require('../dist/local_review_evidence.js');
    const reconstructed = readLocalReviewGate({
      repoRoot: repo,
      issueNumbers: [93],
      prNumber: 12,
      headSha: 'abc123',
      reviewers: [],
      required: true,
      profile,
      activeFocuses: laneIds,
      expectedPromptStackHashes: Object.fromEntries(laneIds.map(lane => [lane, 'f'.repeat(64)])),
      providerLaneReuse: result.localReview.providerReuse,
    });
    assert.equal(reconstructed.status, 'passed');
    assert.ok(reconstructed.evidence[0].lanes.every(lane => lane.origin === 'trusted-provider'));

    const blockingLocal = localEvidence({ laneStatus: 'needs-work', blockers: ['A current local blocker must remain visible.'] });
    blockingLocal.lanes = blockingLocal.lanes.map(lane => lane.id === 'code-quality' ? {
      ...lane,
      severity: 'high',
      findings: [{ id: 'local-blocker', severity: 'blocking', message: 'A current local blocker must remain visible.', location: { path: 'src/review.ts', line: 2 } }],
    } : lane);
    writeLocalEvidence(repo, blockingLocal, { rewritePromptHashes: false });
    const blocked = readLocalReviewGate({
      repoRoot: repo,
      issueNumbers: [93],
      prNumber: 12,
      headSha: 'abc123',
      reviewers: [],
      required: true,
      profile,
      activeFocuses: laneIds,
      expectedPromptStackHashes: Object.fromEntries(laneIds.map(lane => [lane, 'f'.repeat(64)])),
      providerLaneReuse: result.localReview.providerReuse,
    });
    assert.notEqual(blocked.status, 'passed');
    assert.equal(blocked.evidence[0].lanes.find(lane => lane.id === 'code-quality').origin, 'local', 'provider approval must not hide a local blocking verdict');
  });

  it('does not provider-reuse current-head lanes selected under a different route', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const plan = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec });
    const profile = plan.localReview.profile;
    const laneIds = [...new Set(plan.localReviewRunner.lanes.map(lane => lane.lane))];
    const staleRoute = testReviewRoute('codex');
    const comments = laneIds.map(lane => laneReviewComment({ lane, profile, head: 'abc123', issueNumber: 93, prNumber: 12, expectedLanes: laneIds, runId: `stale-route-${lane}`, route: staleRoute }));

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr({ comments, reviewDecision: 'APPROVED' })] }).exec });

    assert.ok(result.localReviewRunner.lanes.every(lane => lane.status === 'planned' && lane.evidenceSource === 'fresh-run'));
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.route.model === 'grok-4.5'));
  });

  it('reports a visible round-summary error when no issue number can be resolved', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr({ closingIssuesReferences: [] })] });
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const body = {
        issueNumber: 0,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, {
      prNumber: 12,
      repoRoot: repo,
      exec: fixture.exec,
      modelRouteProcess,
      routeProbe: readyRouteProbe,
      resolveModelHost: async () => 'grok.exe',
      resolveModelHead: async () => 'abc123',
    });

    assert.ok(result.roundSummary);
    assert.equal(result.roundSummary.status, 'failed');
    assert.match(String(result.roundSummary.failure), /issue number/i);
    assert.equal(result.localReviewPublish.status, 'failed');
    const publishRecord = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '0', '12', 'abc123', 'publish.json'), 'utf8'));
    assert.equal(publishRecord.roundSummary.status, 'failed');
  });

  it('reruns every lane when the trusted provider round is missing one', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const plan = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec });
    const profile = plan.localReview.profile;
    const laneIds = [...new Set(plan.localReviewRunner.lanes.map(lane => lane.lane))];
    assert.ok(laneIds.length > 1);
    const uncoveredLane = laneIds[0];
    const comments = laneIds.slice(1).map(lane => laneReviewComment({ lane, profile, head: 'abc123', issueNumber: 93, prNumber: 12, expectedLanes: laneIds, runId: `reuse-${lane}` }));

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr({ comments })] }).exec });

    // Fail-closed round completeness: a round missing one declared lane is
    // never read as approved, so no lane from it is reused and every lane
    // plans a fresh run.
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.status === 'planned' && lane.evidenceSource === 'fresh-run'));
    assert.equal((result.localReview.providerReuse?.accepted ?? []).length, 0);
    assert.ok(result.localReview.providerReuse.rejected.some(entry => entry.lane !== uncoveredLane && /incomplete review round/.test(entry.reason)));
  });

  it('never reuses lane review markers from untrusted authors', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const plan = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec });
    const profile = plan.localReview.profile;
    const laneIds = [...new Set(plan.localReviewRunner.lanes.map(lane => lane.lane))];
    const comments = laneIds.map(lane => ({
      ...laneReviewComment({ lane, profile, head: 'abc123', issueNumber: 93, prNumber: 12, runId: `forged-${lane}` }),
      author: { login: 'mallory' },
    }));

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr({ comments })] }).exec });

    assert.ok(result.localReviewRunner.lanes.every(lane => lane.status === 'planned' && lane.evidenceSource === 'fresh-run'));
    assert.equal((result.localReview.providerReuse?.accepted ?? []).length, 0);
    assert.notEqual(result.localReview.status, 'passed');
  });

  it('rejects stale-head trusted provider reviews with actionable reasons', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const plan = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec });
    const profile = plan.localReview.profile;
    const laneIds = [...new Set(plan.localReviewRunner.lanes.map(lane => lane.lane))];
    const comments = laneIds.map(lane => laneReviewComment({ lane, profile, head: 'def456', issueNumber: 93, prNumber: 12, expectedLanes: laneIds, runId: `stale-${lane}` }));

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr({ comments })] }).exec });

    assert.ok(result.localReviewRunner.lanes.every(lane => lane.status === 'planned' && lane.evidenceSource === 'fresh-run'));
    assert.ok(result.localReview.providerReuse.accepted.length === 0);
    assert.ok(result.localReview.providerReuse.rejected.length > 0);
    assert.ok(result.localReview.providerReuse.rejected.every(entry => /other heads/.test(entry.reason)));
    assert.equal(result.shipReady.ready, false);
  });

  it('rejects profile-incompatible and non-approve trusted provider reviews', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const plan = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec });
    const profile = plan.localReview.profile;
    const laneIds = [...new Set(plan.localReviewRunner.lanes.map(lane => lane.lane))];
    assert.ok(laneIds.length > 2);
    const wrongProfileLane = laneIds[0];
    const nonApproveLane = laneIds[1];
    const routes = new Map(plan.localReviewRunner.lanes.map(lane => [lane.lane, lane.route]));
    const comments = laneIds.map(lane => laneReviewComment({
      lane,
      profile: lane === wrongProfileLane ? 'local-comprehensive' : profile,
      recommendation: lane === nonApproveLane ? 'request-changes' : 'approve',
      status: lane === nonApproveLane ? 'needs-work' : 'passed',
      head: 'abc123',
      issueNumber: 93,
      prNumber: 12,
      expectedLanes: laneIds,
      runId: `mixed-${lane}`,
      route: testReviewRoute(routes.get(lane).host, routes.get(lane).model, routes.get(lane).effort, routes.get(lane).tier),
    }));

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr({ comments })] }).exec });

    const byLane = new Map(result.localReviewRunner.lanes.map(lane => [lane.lane, lane]));
    assert.equal(byLane.get(wrongProfileLane).status, 'planned');
    assert.equal(byLane.get(nonApproveLane).status, 'planned');
    assert.ok(laneIds.slice(2).every(lane => byLane.get(lane).status === 'skipped' && byLane.get(lane).evidenceSource === 'trusted-provider'));
    const reasons = result.localReview.providerReuse.rejected.map(entry => entry.reason).join(' ');
    assert.match(reasons, /incompatible with the configured profile/);
    assert.match(reasons, /only approve\/passed records are reusable/);
    assert.match(reasons, /local-only fields/);
  });

  it('reuses existing current-head local lane evidence instead of re-executing routed lanes', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };
    const firstRun = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });
    assert.equal(firstRun.localReview.status, 'passed');
    assert.ok(firstRun.localReviewRunner.lanes.every(lane => lane.evidenceSource === 'fresh-run'));

    let secondRunModelCalls = 0;
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    const result = await runPrGate(config, {
      prNumber: 12,
      repoRoot: repo,
      exec: fixture.exec,
      resolveModelHost: async () => 'grok.exe',
      resolveModelHead: async () => 'abc123',
      routeProbe: readyRouteProbe,
      modelRouteProcess: async () => { secondRunModelCalls += 1; throw new Error('routed lane executed although current-head local evidence exists'); },
    });

    assert.equal(secondRunModelCalls, 0);
    assert.equal(result.localReview.status, 'passed');
    assert.ok(result.localReviewRunner.lanes.every(lane => lane.status === 'completed' && lane.evidenceSource === 'local'));
    assert.ok(result.localReview.evidence[0].lanes.every(lane => lane.origin === 'local' || lane.origin === 'trusted-provider'));
    // Reused local evidence still publishes: a validated lane result without
    // a current provider marker reaches the provider on this run instead of
    // staying local-only.
    assert.equal(result.localReviewPublish.status, 'published');
    assert.match(result.localReviewPublish.nextAction, /round review|round summary|published/i);

    config.reviewModels.review['grok-build'] = { model: 'grok-4.6', effort: null };
    let reroutedModelCalls = 0;
    const rerouted = await runPrGate(config, {
      prNumber: 12,
      repoRoot: repo,
      exec: makePrExec({ prViews: [cleanLocalPr()] }).exec,
      resolveModelHost: async () => 'grok.exe',
      resolveModelHead: async () => 'abc123',
      routeProbe: readyRouteProbe,
      modelRouteProcess: async invocation => {
        reroutedModelCalls += 1;
        return modelRouteProcess(invocation);
      },
    });

    assert.ok(reroutedModelCalls > 0);
    assert.ok(rerouted.localReviewRunner.lanes.every(lane => lane.evidenceSource === 'fresh-run'));
    for (const lane of rerouted.localReviewRunner.lanes) {
      const evidence = JSON.parse(readFileSync(lane.evidencePath, 'utf8'));
      assert.equal(evidence.runnerProvenance.route.selected.model, 'grok-4.6');
    }
  });

  it('re-executes a lane whose local current-head evidence is non-terminal instead of provider-reusing it', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const plan = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec });
    const profile = plan.localReview.profile;
    const laneIds = [...new Set(plan.localReviewRunner.lanes.map(lane => lane.lane))];
    assert.ok(laneIds.length > 1);
    const nonTerminalLane = laneIds[0];
    const laneDirectory = join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123');
    mkdirSync(laneDirectory, { recursive: true });
    writeFileSync(join(laneDirectory, `${nonTerminalLane}.json`), `${JSON.stringify({ version: 1, issueNumber: 93, prNumber: 12, headSha: 'abc123', lane: nonTerminalLane, status: 'unavailable', summary: 'host fault before verdict' })}\n`);
    const routes = new Map(plan.localReviewRunner.lanes.map(lane => [lane.lane, lane.route]));
    const comments = laneIds.map(lane => {
      const route = routes.get(lane);
      return laneReviewComment({ lane, profile, head: 'abc123', issueNumber: 93, prNumber: 12, expectedLanes: laneIds, runId: `mixed-source-${lane}`, route: testReviewRoute(route.host, route.model, route.effort, route.tier) });
    });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec: makePrExec({ prViews: [cleanLocalPr({ comments })] }).exec });

    const byLane = new Map(result.localReviewRunner.lanes.map(lane => [lane.lane, lane]));
    assert.equal(byLane.get(nonTerminalLane).status, 'planned');
    assert.equal(byLane.get(nonTerminalLane).evidenceSource, 'fresh-run');
    assert.ok(laneIds.slice(1).every(lane => byLane.get(lane).status === 'skipped' && byLane.get(lane).evidenceSource === 'trusted-provider'));
  });

  it('renders issue requirement mapping statuses in the dry-run self-check', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    config.reviewAdapter = 'mixed';
    mkdirSync(join(repo, 'test'), { recursive: true });
    writeFileSync(join(repo, 'test', 'probe.test.cjs'), 'assert stale provider metadata rejected with actionable reason\n');
    const criterion = 'Stale provider metadata is rejected with an actionable reason.';
    const prBody = [
      '## Criterion-to-proof map',
      '### Criterion 1: ' + criterion,
      '',
      '- **Implemented at:** `test/probe.test.cjs`',
      '- **Proven by:** source observation in `test/probe.test.cjs`',
      '- **Negative case:** stale metadata produces an actionable rejection.',
    ].join('\n');
    const { exec } = makePrExec({
      prViews: [cleanLocalPr({ body: prBody })],
      issueBodies: { 93: `- [ ] ${criterion}\n- [ ] A requirement with no proof entry anywhere.` },
    });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });

    assert.ok(result.selfCheck);
    assert.equal(result.selfCheck.requirements.length, 2);
    const byIndex = new Map(result.selfCheck.requirements.map(requirement => [requirement.index, requirement]));
    assert.equal(byIndex.get(1).mapping.status, 'mapped');
    assert.equal(byIndex.get(2).mapping.status, 'unmapped');
    assert.equal(result.selfCheck.requirements[0].mapping.status, 'unmapped');
    const formattedLines = require('../dist/app/implementer_self_check.js').formatImplementerSelfCheck(result.selfCheck).join('\n');
    assert.match(formattedLines, /Linked issue requirements \(incomplete or unmapped first\)/);
  });

  it('returns the same ranked fix batch from pr batch as the full gate over partial evidence', async () => {
    const { runPrBatchService } = require('../dist/app/pr_batch.js');
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    config.reviewAdapter = 'mixed';
    const evidence = localEvidence({ laneStatus: 'needs-work', blockers: ['Blocking defect recorded.'] });
    evidence.lanes = evidence.lanes.filter(lane => lane.id === 'code-quality').map(lane => ({
      ...lane,
      severity: 'high',
      findings: [
        { id: 'cq-1', severity: 'blocking', message: 'False success on empty verdicts.', location: { path: 'src/review.ts', line: 4 } },
        { id: 'cq-2', severity: 'advisory', message: 'Duplicate parsing of evidence files.', location: { path: 'src/review.ts', line: 9 } },
      ],
    }));
    writeLocalEvidence(repo, evidence);
    const { exec } = makePrExec({ prViews: [cleanLocalPr()] });

    const gateResult = await runPrGate(config, { prNumber: 12, repoRoot: repo, dryRun: true, exec });
    const batchResult = await runPrBatchService(config, { prNumber: 12, repoRoot: repo, exec });

    assert.deepEqual(batchResult.batch, gateResult.fixBatch);
    assert.equal(batchResult.batch.findings[0].severity, 'blocking');
    assert.ok(batchResult.batch.findings.every(finding => Array.isArray(finding.lanes) && finding.lanes.length > 0));
  });



  it('reports four passed lanes and one timed-out lane without discarding current-head evidence', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewConcurrency = 3;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const batchLanes = ['issue-compliance', 'code-quality', 'tests-quality', 'manual-qa', 'final-gate'];
    config.reviewLanes = config.reviewLanes.filter(lane => batchLanes.includes(lane.id));
    config.reviewSources[0].expected = batchLanes;
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    let timedOutLane = null;
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (timedOutLane === null) timedOutLane = lane;
      if (lane === timedOutLane) {
        return { exitCode: 1, stderr: '', stdout: '', timedOut: true, stdinDelivered: true };
      }
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: fixture.exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    assert.equal(result.localReviewRunner.status, 'failed');
    const failed = result.localReviewRunner.lanes.filter(lane => lane.status === 'failed');
    const completed = result.localReviewRunner.lanes.filter(lane => lane.status === 'completed' && lane.route !== null);
    assert.equal(failed.length, 1);
    assert.equal(completed.length, 4);
    assert.equal(failed.find(lane => lane.lane === timedOutLane)?.blocker, 'model-route-timeout');
    for (const lane of completed) {
      const evidence = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', `${lane.lane}.json`), 'utf8'));
      assert.equal(evidence.status, 'passed');
      assert.equal(evidence.lane, lane.lane);
    }
    assert.equal(result.status, 'pending');
    assert.equal(result.localReview.status, 'missing');
    assert.match(result.localReview.summary, new RegExp(`missing required lane files: ${timedOutLane}`));
    assert.ok(completed.every(lane => result.localReview.summary.includes(`${lane.lane} (local)`)));
    assert.ok(result.unavailable.every(entry => entry.includes(timedOutLane)), 'only the timed-out lane is unavailable');
    const source = result.reviewSourceContract.sources.find(entry => entry.id === 'local-lanes');
    assert.deepEqual([...source.received].sort(), completed.map(lane => lane.lane).sort());
    assert.deepEqual(source.missing, [timedOutLane]);
    assert.equal(source.satisfied, false);
    const statusPayload = fixture.reviewPayloads.find(payload => typeof payload.body === 'string' && payload.body.includes('qube-pr-status:'));
    assert.ok(statusPayload.body.includes('Review status: inconclusive.'));
    assert.ok(statusPayload.body.includes(`${timedOutLane}: invalid`) && statusPayload.body.includes('model-route-timeout'));
    for (const lane of completed) assert.ok(statusPayload.body.includes(`${lane.lane}: passed`));
    assert.equal(existsSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', '.review-lock.json')), false, 'timeout and process failures must not leave a review session lock');
    assert.deepEqual(result.reviewSessionLocks, [], 'the terminal gate result must not report its own cleared lock as active');
    assert.match(result.localReviewRunner.summary, /Local review runner failed 1 lane\(s\)/);
    assert.ok(result.localReviewRunner.summary.includes(timedOutLane));

    const retry = await runPrGate(config, {
      prNumber: 12,
      repoRoot: repo,
      exec: fixture.exec,
      modelRouteProcess,
      routeProbe: readyRouteProbe,
      resolveModelHost: async () => 'grok.exe',
      resolveModelHead: async () => 'abc123',
    });
    const reused = retry.localReviewRunner.lanes.filter(lane => lane.status === 'completed' && lane.evidenceSource === 'local');
    assert.equal(reused.length, 4);
    assert.equal(retry.status, 'pending');
    const retrySource = retry.reviewSourceContract.sources.find(entry => entry.id === 'local-lanes');
    assert.deepEqual([...retrySource.received].sort(), reused.map(lane => lane.lane).sort());
    assert.deepEqual(retrySource.missing, [timedOutLane]);
    assert.equal(retrySource.satisfied, false, 'partial local reporting must not satisfy the provider source contract');
  });

  it('invalidates every routed lane when one lane changes the checkout', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewConcurrency = 1;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const fixture = makePrExec({ prViews: [cleanLocalPr({ headRefOid: headSha })] });
    let changedCheckout = false;
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (!changedCheckout) {
        changedCheckout = true;
        writeFileSync(join(repo, 'README.md'), 'fixture changed during review\n');
      }
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha,
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: fixture.exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe' });

    const routed = result.localReviewRunner.lanes.filter(lane => lane.route !== null);
    assert.ok(routed.length >= 2);
    assert.ok(routed.every(lane => lane.status === 'failed' && lane.blocker === 'model-route-checkout-mismatch'), JSON.stringify(routed.map(lane => ({ lane: lane.lane, status: lane.status, blocker: lane.blocker }))));
    for (const lane of routed) {
      assert.equal(existsSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', headSha, `${lane.lane}.json`)), false);
    }
  });

  it('blocks the routed batch with probe diagnostics before any model execution', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-9-missing', effort: null };
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    let modelExecutions = 0;
    const modelRouteProcess = async () => {
      modelExecutions += 1;
      return { exitCode: 0, stderr: '', stdout: '', timedOut: false, stdinDelivered: true };
    };
    let probeCalls = 0;
    const routeProbe = (host, model) => {
      probeCalls += 1;
      return { host, model, status: 'blocked', executable: `${host}-probe`, version: 'probe-test', modelListed: false, diagnostic: `Configured review model "${model}" is not in the grok catalog (grok-4.5). Update the trusted review model configuration to a listed model.`, reasonCode: 'model-route-model-unsupported', transport: 'acp', resolvedModel: null, availableModels: ['grok-4.5'] };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: fixture.exec, modelRouteProcess, routeProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    assert.equal(modelExecutions, 0, 'a blocked probe must prevent all model execution');
    assert.equal(probeCalls, 1, 'one distinct route is probed exactly once per batch');
    assert.equal(result.localReviewRunner.status, 'unavailable');
    const routedLanes = result.localReviewRunner.lanes.filter(lane => lane.route !== null);
    assert.ok(routedLanes.length >= 3);
    for (const lane of routedLanes) {
      assert.equal(lane.status, 'unavailable');
      assert.equal(lane.blocker, 'model-route-model-unsupported');
      assert.match(lane.summary, /grok-9-missing.*not in the grok catalog/);
      assert.match(lane.summary, /Update the trusted review model configuration/);
    }
    assert.ok(result.localReviewRunner.unavailable.length >= routedLanes.length);
  });

  it('fails over a repeatedly faulting lane to the configured fallback route with distinct provenance', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewModels.review.codex = { model: 'gpt-fallback-test', effort: 'low' };
    config.reviewFailover = { faults: 2, route: { host: 'codex', tier: 'review', timeoutSeconds: 600, maxTurns: 8 } };
    let faultedLane = null;
    const codexLanes = [];
    const laneBody = lane => ({
      issueNumber: 93,
      prNumber: 12,
      headSha: 'abc123',
      lane,
      status: 'passed',
      severity: 'none',
      recommendation: 'approve',
      summary: `${lane} routed review passed.`,
      blockers: [],
      findings: [],
      artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
      commands: ['git diff --check'],
      surfaces: ['PR diff'],
      contextReviewed: requiredTaskContext(),
      toolsUsed: ['git'],
      completeness: `Inspected the complete ${lane} scope at the current head.`,
      preconditions: [],
    });
    const modelRouteProcess = async invocation => {
      if (invocation.schemaPath) {
        const prompt = invocation.stdin ?? '';
        const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
        codexLanes.push(lane);
        const body = { ...laneBody(lane), coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })) };
        const events = [
          JSON.stringify({ type: 'thread.started', thread_id: `codex-thread-${lane}` }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(body) } }),
        ];
        return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: events.join('\n') };
      }
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (faultedLane === null) faultedLane = lane;
      if (lane === faultedLane) {
        return { exitCode: 1, stderr: 'host session refused the task', stdout: '', timedOut: false, stdinDelivered: true };
      }
      const body = { ...laneBody(lane), coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })) };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };
    const gateOptions = { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async host => (host === 'codex' ? 'codex.exe' : 'grok.exe'), resolveModelHead: async () => 'abc123' };

    const firstRun = await runPrGate(config, gateOptions);
    assert.equal(firstRun.localReviewRunner.status, 'failed');
    const ledgerPath = join(repo, '.git', 'qube', 'aie', 'route-faults', '93', '12.json');
    let ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger.lanes[faultedLane].count, 1);
    assert.equal(codexLanes.length, 0, 'failover must not engage below the fault threshold');

    const secondRun = await runPrGate(config, gateOptions);
    assert.equal(secondRun.localReviewRunner.status, 'failed');
    ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger.lanes[faultedLane].count, 2);
    assert.equal(codexLanes.length, 0, 'the run that reaches the threshold still executes the primary route');

    const thirdRun = await runPrGate(config, gateOptions);
    assert.deepEqual(codexLanes, [faultedLane], 'only the faulted lane fails over to the codex fallback route');
    const failedOver = thirdRun.localReviewRunner.lanes.find(lane => lane.lane === faultedLane);
    assert.equal(failedOver.status, 'completed');
    assert.equal(failedOver.route.host, 'codex');
    assert.match(failedOver.summary, /routed review passed/);
    const evidence = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', `${faultedLane}.json`), 'utf8'));
    assert.equal(evidence.runnerProvenance.host, 'codex');
    assert.equal(evidence.runnerProvenance.route.selected.host, 'grok-build');
    assert.equal(evidence.runnerProvenance.route.selected.model, 'grok-4.5');
    assert.equal(evidence.runnerProvenance.route.executed.host, 'codex');
    assert.equal(evidence.runnerProvenance.route.executed.requestedModel, 'gpt-fallback-test');
    assert.equal(evidence.runnerProvenance.route.source, 'fallback');
    assert.equal(evidence.runnerProvenance.route.reason.code, 'model-route-process-failed');
    const trustedProvenance = JSON.parse(readFileSync(join(repo, '.git', 'qube', 'aie', 'host-provenance', '93', '12', 'abc123', `${faultedLane}.json`), 'utf8'));
    assert.equal(trustedProvenance.host, 'codex');
    assert.deepEqual(trustedProvenance.route, evidence.runnerProvenance.route);
    ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.ok(!(faultedLane in ledger.lanes), 'a completed fallback verdict clears the lane fault tally');
    const otherEvidence = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', `${thirdRun.localReviewRunner.lanes.filter(lane => lane.route !== null).map(lane => lane.lane).find(lane => lane !== faultedLane)}.json`), 'utf8'));
    assert.equal(otherEvidence.runnerProvenance.route.source, 'configured');
  });

  it('fails over a max-turns lane to the backup route in the same gate run', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'claude-code', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['claude-code'] = { model: 'claude-test', effort: null };
    config.reviewModels.review.codex = { model: 'gpt-fallback-test', effort: 'low' };
    config.reviewFailover = { faults: 2, route: { host: 'codex', tier: 'review', timeoutSeconds: 600, maxTurns: 8 } };
    let faultedLane = null;
    const codexLanes = [];
    const laneBody = lane => ({
      issueNumber: 93, prNumber: 12, headSha: 'abc123', lane, status: 'passed', severity: 'none', recommendation: 'approve',
      summary: `${lane} routed review passed.`, blockers: [], findings: [],
      artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
      commands: ['git diff --check'], surfaces: ['PR diff'], contextReviewed: requiredTaskContext(), toolsUsed: ['git'],
      completeness: `Inspected the complete ${lane} scope at the current head.`, preconditions: [],
    });
    const modelRouteProcess = async invocation => {
      const prompt = invocation.stdin ?? '';
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const coverage = ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' }));
      if (invocation.schemaPath) {
        codexLanes.push(lane);
        const body = { ...laneBody(lane), coverage };
        return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: [JSON.stringify({ type: 'thread.started', thread_id: `codex-${lane}` }), JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'ok' } }), JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(body) } })].join('\n') };
      }
      if (faultedLane === null) faultedLane = lane;
      if (lane === faultedLane) return { exitCode: 1, stderr: '', stdout: JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 8 }), timedOut: false, stdinDelivered: true };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ ...laneBody(lane), coverage }), session_id: `session-${lane}` }) };
    };
    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async host => (host === 'codex' ? 'codex.exe' : 'claude.exe'), resolveModelHead: async () => 'abc123' });
    assert.deepEqual(codexLanes, [faultedLane], 'the max-turns lane reruns on the backup route in the same run');
    const failedOver = result.localReviewRunner.lanes.find(lane => lane.lane === faultedLane);
    assert.equal(failedOver.status, 'completed');
    assert.equal(failedOver.route.host, 'codex');
    const evidence = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', `${faultedLane}.json`), 'utf8'));
    assert.equal(evidence.runnerProvenance.route.selected.host, 'claude-code');
    assert.equal(evidence.runnerProvenance.route.executed.host, 'codex');
    assert.equal(evidence.runnerProvenance.route.source, 'fallback');
    assert.equal(evidence.runnerProvenance.route.reason.code, 'model-route-max-turns');
    assert.deepEqual(evidence.runnerProvenance.route.substitutions.map(entry => entry.kind), ['route']);
    assert.match(String(failedOver.route.substitution), /model-route-max-turns/);
  });

  it('fails over a placeholder lane to the backup route in the same gate run', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewModels.review.codex = { model: 'gpt-fallback-test', effort: 'low' };
    config.reviewFailover = { faults: 2, route: { host: 'codex', tier: 'review', timeoutSeconds: 600, maxTurns: 8 } };
    let placeholderLane = null;
    const codexLanes = [];
    const laneBody = lane => ({
      issueNumber: 93, prNumber: 12, headSha: 'abc123', lane, status: 'passed', severity: 'none', recommendation: 'approve',
      summary: `${lane} routed review passed.`, blockers: [], findings: [],
      artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
      commands: ['git diff --check'], surfaces: ['PR diff'], contextReviewed: requiredTaskContext(), toolsUsed: ['git'],
      completeness: `Inspected the complete ${lane} scope at the current head.`, preconditions: [],
    });
    const modelRouteProcess = async invocation => {
      const prompt = invocation.schemaPath ? (invocation.stdin ?? '') : readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const coverage = ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' }));
      if (invocation.schemaPath) {
        codexLanes.push(lane);
        const body = { ...laneBody(lane), coverage };
        return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: [JSON.stringify({ type: 'thread.started', thread_id: `codex-${lane}` }), JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'ok' } }), JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(body) } })].join('\n') };
      }
      if (placeholderLane === null) placeholderLane = lane;
      if (lane === placeholderLane) {
        return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify({ ...laneBody(lane), coverage, summary: 'placeholder', completeness: 'placeholder', toolsUsed: [], findings: [] }), sessionId: `session-${lane}` }) };
      }
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify({ ...laneBody(lane), coverage }), sessionId: `session-${lane}` }) };
    };
    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async host => (host === 'codex' ? 'codex.exe' : 'grok.exe'), resolveModelHead: async () => 'abc123' });
    assert.deepEqual(codexLanes, [placeholderLane], 'the placeholder lane reruns on the backup route in the same run');
    const evidence = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', `${placeholderLane}.json`), 'utf8'));
    assert.equal(evidence.status, 'passed');
    assert.equal(evidence.runnerProvenance.route.executed.host, 'codex');
    assert.equal(evidence.runnerProvenance.route.reason.code, 'model-route-incomplete-result');
  });

  it('does not approve when one lane stops on max turns', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'claude-code', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['claude-code'] = { model: 'claude-test', effort: null };
    config.reviewFailover = null;
    let faultedLane = null;
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    const modelRouteProcess = async invocation => {
      const prompt = invocation.stdin ?? '';
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (faultedLane === null) faultedLane = lane;
      if (lane === faultedLane) return { exitCode: 1, stderr: '', stdout: JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 8 }), timedOut: false, stdinDelivered: true };
      const coverage = ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' }));
      const body = { issueNumber: 93, prNumber: 12, headSha: 'abc123', lane, status: 'passed', severity: 'none', recommendation: 'approve', summary: `${lane} routed review passed.`, blockers: [], findings: [], artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }], commands: ['git diff --check'], surfaces: ['PR diff'], contextReviewed: requiredTaskContext(), toolsUsed: ['git'], completeness: `Inspected the complete ${lane} scope at the current head.`, coverage, preconditions: [] };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(body), session_id: `session-${lane}` }) };
    };
    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: fixture.exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'claude.exe', resolveModelHead: async () => 'abc123' });
    assert.equal(result.shipReady.ready, false);
    assert.notEqual(result.status, 'complete');
    assert.notEqual(result.localReview.status, 'passed');
    const faultedRun = result.localReviewRunner.lanes.find(lane => lane.lane === faultedLane);
    assert.equal(faultedRun.status, 'failed');
    assert.equal(faultedRun.blocker, 'model-route-max-turns');
    assert.ok(result.shipReady.reasons.some(reason => reason.includes(faultedLane) && reason.includes('model-route-max-turns')), 'ship-ready reasons name the lane and the max-turns code');
    assert.match(result.nextAction, new RegExp(`aie pr lane rerun 12 ${faultedLane}`));
    assert.ok(!fixture.reviewPayloads.some(payload => payload.event === 'APPROVE'), 'no APPROVED formal review may be published');
    const publishRecord = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', 'publish.json'), 'utf8'));
    assert.equal(publishRecord.lanes.find(lane => lane.lane === faultedLane)?.failure, 'model-route-max-turns');
  });

  it('does not fail over when only model text names max turns', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewModels.review.codex = { model: 'gpt-fallback-test', effort: 'low' };
    config.reviewFailover = { faults: 2, route: { host: 'codex', tier: 'review', timeoutSeconds: 600, maxTurns: 8 } };
    let quotingLane = null;
    const codexLanes = [];
    const modelRouteProcess = async invocation => {
      const prompt = invocation.schemaPath ? (invocation.stdin ?? '') : readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (invocation.schemaPath) {
        codexLanes.push(lane);
        return { exitCode: 1, stderr: 'unexpected codex run', stdout: '', timedOut: false, stdinDelivered: true };
      }
      if (quotingLane === null) quotingLane = lane;
      if (lane === quotingLane) return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: 'The review says max turns limit reached is handled.', sessionId: `session-${lane}` }) };
      const coverage = ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' }));
      const body = { issueNumber: 93, prNumber: 12, headSha: 'abc123', lane, status: 'passed', severity: 'none', recommendation: 'approve', summary: `${lane} routed review passed.`, blockers: [], findings: [], artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }], commands: ['git diff --check'], surfaces: ['PR diff'], contextReviewed: requiredTaskContext(), toolsUsed: ['git'], completeness: `Inspected the complete ${lane} scope at the current head.`, coverage, preconditions: [] };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };
    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async host => (host === 'codex' ? 'codex.exe' : 'grok.exe'), resolveModelHead: async () => 'abc123' });
    assert.deepEqual(codexLanes, [], 'model text that names max turns must not trigger same-run failover');
    const quotingRun = result.localReviewRunner.lanes.find(lane => lane.lane === quotingLane);
    assert.equal(quotingRun.status, 'failed');
    assert.equal(quotingRun.blocker, 'model-route-output-envelope');
    assert.equal(result.shipReady.ready, false);
  });

  it('does not pass a tool-less clean lane and names the lane and its rerun command', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewFailover = null;
    let toollessLane = null;
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (toollessLane === null) toollessLane = lane;
      const coverage = ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' }));
      const body = { issueNumber: 93, prNumber: 12, headSha: 'abc123', lane, status: 'passed', severity: 'none', recommendation: 'approve', summary: `${lane} routed review passed.`, blockers: [], findings: [], artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }], commands: ['git diff --check'], surfaces: ['PR diff'], contextReviewed: requiredTaskContext(), toolsUsed: ['git'], completeness: `Inspected the complete ${lane} scope at the current head.`, coverage, preconditions: [] };
      if (lane === toollessLane) {
        body.toolsUsed = [];
        body.commands = [];
        body.summary = 'Inspected the complete scope at the current head.';
        body.completeness = 'Inspected the complete scope at the current head.';
      }
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };
    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: fixture.exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });
    assert.equal(result.shipReady.ready, false);
    assert.notEqual(result.localReview.status, 'passed');
    const toollessRun = result.localReviewRunner.lanes.find(lane => lane.lane === toollessLane);
    assert.equal(toollessRun.status, 'failed');
    assert.equal(toollessRun.blocker, 'model-route-no-inspection');
    assert.ok(result.shipReady.reasons.some(reason => reason.includes(toollessLane) && reason.includes('model-route-no-inspection')), 'ship-ready reasons name the lane and the missing-inspection code');
    assert.match(result.nextAction, new RegExp(`aie pr lane rerun 12 ${toollessLane}`));
    assert.ok(!fixture.reviewPayloads.some(payload => payload.event === 'APPROVE'), 'no APPROVED formal review may be published');
  });

  it('replaces partial lane lines in the status comment when a later round at the same head completes', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewFailover = null;
    let faultedLane = null;
    let faulting = true;
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (faultedLane === null) faultedLane = lane;
      if (faulting && lane === faultedLane) return { exitCode: 1, stderr: 'model unavailable', stdout: '', timedOut: false, stdinDelivered: true };
      const coverage = ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' }));
      const body = { issueNumber: 93, prNumber: 12, headSha: 'abc123', lane, status: 'passed', severity: 'none', recommendation: 'approve', summary: `${lane} routed review passed.`, blockers: [], findings: [], artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }], commands: ['git diff --check'], surfaces: ['PR diff'], contextReviewed: requiredTaskContext(), toolsUsed: ['git'], completeness: `Inspected the complete ${lane} scope at the current head.`, coverage, preconditions: [] };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };
    const gateOptions = { prNumber: 12, repoRoot: repo, exec: fixture.exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' };
    const statusBodies = () => fixture.reviewPayloads.map(payload => String(payload.body ?? '')).filter(body => body.includes('qube-pr-status:'));
    const invalidLine = lane => new RegExp(`${lane}: invalid`);

    const partial = await runPrGate(config, gateOptions);
    assert.equal(partial.shipReady.ready, false);
    assert.ok(!fixture.reviewPayloads.some(payload => payload.event === 'APPROVE'), 'a round with an invalid lane publishes no APPROVE review');
    assert.match(statusBodies().at(-1) ?? '', invalidLine(faultedLane), 'the partial status shows the lane as invalid');

    faulting = false;
    const complete = await runPrGate(config, gateOptions);
    assert.equal(complete.localReview.status, 'passed');
    assert.ok(fixture.reviewPayloads.some(payload => payload.event === 'APPROVE'), 'the complete round publishes an APPROVE review');
    const finalStatus = statusBodies().at(-1) ?? '';
    assert.match(finalStatus, /abc123: approve \(complete\)/);
    assert.match(finalStatus, new RegExp(`- ${faultedLane}: passed`));
    assert.doesNotMatch(finalStatus, invalidLine(faultedLane), 'no lane line from the partial round may remain for this head');
    const validated = finalStatus.match(/Validated lanes: (\d+)\/(\d+)\./);
    assert.ok(validated && validated[1] === validated[2], 'every current lane is validated in the status comment');
  });

  it('does not approve when one lane returns a placeholder result', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewFailover = null;
    let placeholderLane = null;
    const fixture = makePrExec({ prViews: [cleanLocalPr()] });
    const modelRouteProcess = async invocation => {
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (placeholderLane === null) placeholderLane = lane;
      const coverage = ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' }));
      const body = { issueNumber: 93, prNumber: 12, headSha: 'abc123', lane, status: 'passed', severity: 'none', recommendation: 'approve', summary: `${lane} routed review passed.`, blockers: [], findings: [], artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }], commands: ['git diff --check'], surfaces: ['PR diff'], contextReviewed: requiredTaskContext(), toolsUsed: ['git'], completeness: `Inspected the complete ${lane} scope at the current head.`, coverage, preconditions: [] };
      if (lane === placeholderLane) Object.assign(body, { summary: 'placeholder', completeness: 'placeholder' });
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };
    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: fixture.exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });
    assert.equal(result.shipReady.ready, false);
    assert.notEqual(result.localReview.status, 'passed');
    const placeholderRun = result.localReviewRunner.lanes.find(lane => lane.lane === placeholderLane);
    assert.equal(placeholderRun.status, 'failed');
    assert.equal(placeholderRun.blocker, 'model-route-incomplete-result');
    assert.ok(!fixture.reviewPayloads.some(payload => payload.event === 'APPROVE'), 'no APPROVED formal review may be published');
    const evidencePath = join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', `${placeholderLane}.json`);
    assert.ok(!existsSync(evidencePath) || JSON.parse(readFileSync(evidencePath, 'utf8')).status !== 'passed', 'no lane evidence is stored as passed');
  });

  it('never triggers failover from a review verdict', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewModels.review.codex = { model: 'gpt-fallback-test', effort: 'low' };
    config.reviewFailover = { faults: 1, route: { host: 'codex', tier: 'review', timeoutSeconds: 600, maxTurns: 8 } };
    const hostsUsed = [];
    const modelRouteProcess = async invocation => {
      assert.equal(invocation.schemaPath, null, 'a review verdict must never re-route the lane to the fallback host');
      hostsUsed.push('grok-build');
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const areas = ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ');
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'needs-work',
        severity: 'high',
        recommendation: 'request-changes',
        summary: `${lane} routed review requests changes.`,
        blockers: ['A real blocking defect that the implementer must fix.'],
        findings: [{ severity: 'blocking', message: 'Observable defect in the changed code.', location: { path: 'src/review.ts', line: 4 } }],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: areas.map(area => ({ area, status: area === lane ? 'finding' : 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    const routedLanes = result.localReviewRunner.lanes.filter(lane => lane.route !== null);
    assert.ok(routedLanes.length >= 1);
    assert.ok(routedLanes.every(lane => lane.status === 'completed'));
    assert.ok(hostsUsed.length >= 1 && hostsUsed.every(host => host === 'grok-build'));
    assert.ok(!existsSync(join(repo, '.git', 'qube', 'aie', 'route-faults', '93', '12.json')) || Object.keys(JSON.parse(readFileSync(join(repo, '.git', 'qube', 'aie', 'route-faults', '93', '12.json'), 'utf8')).lanes).length === 0, 'review verdicts must record zero host faults');
    for (const lane of routedLanes) {
      const evidence = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', `${lane.lane}.json`), 'utf8'));
      assert.equal(evidence.runnerProvenance.route.source, 'configured');
    }
  });

  it('publishes a non-empty actionable summary when a routed lane fails without a diagnostic', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    const modelRouteProcess = async () => {
      throw new Error('');
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    assert.equal(result.localReviewRunner.status, 'failed');
    const failedLanes = result.localReviewRunner.lanes.filter(lane => lane.status === 'failed');
    assert.ok(failedLanes.length >= 1);
    for (const lane of failedLanes) {
      assert.ok(lane.summary.trim() !== '', 'failed lanes must never publish an empty summary');
      assert.match(lane.summary, /Routed model review failed \(model-route-unavailable\)\./);
    }
    assert.match(result.localReviewRunner.summary, /Local review runner failed/);
    assert.ok(failedLanes.every(lane => result.localReviewRunner.summary.includes(lane.lane)));
  });

  it('retries the configured primary route when the fallback probe is blocked', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewModels.review.codex = { model: 'gpt-fallback-test', effort: 'low' };
    config.reviewFailover = { faults: 1, route: { host: 'codex', tier: 'review', timeoutSeconds: 600, maxTurns: 8 } };
    let faultedLane = null;
    let failFirst = true;
    const modelRouteProcess = async invocation => {
      assert.equal(invocation.schemaPath, null, 'the blocked codex fallback must never execute');
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      if (failFirst && faultedLane === null) faultedLane = lane;
      if (failFirst && lane === faultedLane) {
        return { exitCode: 1, stderr: 'host process crashed', stdout: '', timedOut: false, stdinDelivered: true };
      }
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };
    const routeProbe = (host, model) => (host === 'codex'
      ? { host, model, status: 'blocked', executable: null, version: null, modelListed: null, diagnostic: 'The codex CLI is not resolvable. Install and authenticate the codex CLI on PATH before running routed review lanes.' }
      : readyRouteProbe(host, model));
    const gateOptions = { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' };

    const firstRun = await runPrGate(config, gateOptions);
    assert.equal(firstRun.localReviewRunner.status, 'failed');
    failFirst = false;

    const secondRun = await runPrGate(config, gateOptions);
    const recovered = secondRun.localReviewRunner.lanes.find(lane => lane.lane === faultedLane);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.route.host, 'grok-build', 'a blocked fallback probe must retry the configured primary route');
    const evidence = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', `${faultedLane}.json`), 'utf8'));
    assert.equal(evidence.runnerProvenance.host, 'grok-build');
    assert.equal(evidence.runnerProvenance.route.source, 'configured');
    const ledger = JSON.parse(readFileSync(join(repo, '.git', 'qube', 'aie', 'route-faults', '93', '12.json'), 'utf8'));
    assert.ok(!(faultedLane in ledger.lanes), 'the recovered primary verdict clears the fault tally');
  });

  it('marks a lane unavailable only when both the fallback and primary probes are blocked', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewModels.review.codex = { model: 'gpt-fallback-test', effort: 'low' };
    config.reviewFailover = { faults: 1, route: { host: 'codex', tier: 'review', timeoutSeconds: 600, maxTurns: 8 } };
    const primaryRouteKey = reviewRouteKey({ host: 'grok-build', tier: 'review', model: 'grok-4.5', effort: null, isolation: 'read-only', timeoutSeconds: 600, maxTurns: 8, substitution: null });
    mkdirSync(join(repo, '.git', 'qube', 'aie', 'route-faults', '93'), { recursive: true });
    writeFileSync(join(repo, '.git', 'qube', 'aie', 'route-faults', '93', '12.json'), `${JSON.stringify({ version: 1, lanes: { 'issue-compliance': { count: 3, routeKey: primaryRouteKey, lastReasonCode: 'model-route-process-failed', lastAt: '2026-01-01T00:00:00Z' }, 'code-quality': { count: 3, routeKey: primaryRouteKey, lastReasonCode: 'model-route-process-failed', lastAt: '2026-01-01T00:00:00Z' }, performance: { count: 3, routeKey: primaryRouteKey, lastReasonCode: 'model-route-process-failed', lastAt: '2026-01-01T00:00:00Z' } } })}\n`);
    let modelExecutions = 0;
    const modelRouteProcess = async () => {
      modelExecutions += 1;
      return { exitCode: 0, stderr: '', stdout: '', timedOut: false, stdinDelivered: true };
    };
    const routeProbe = (host, model) => ({ host, model, status: 'blocked', executable: null, version: null, modelListed: null, diagnostic: `The ${host} CLI is not resolvable. Install and authenticate the ${host} CLI on PATH before running routed review lanes.` });

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    assert.equal(modelExecutions, 0);
    assert.equal(result.localReviewRunner.status, 'unavailable');
    const routedLanes = result.localReviewRunner.lanes.filter(lane => lane.route !== null);
    assert.ok(routedLanes.length >= 3);
    assert.ok(routedLanes.every(lane => lane.status === 'unavailable' && lane.blocker === 'model-route-probe-blocked'));
  });

  it('restarts the fault tally when the primary route configuration changes', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewModels.review.codex = { model: 'gpt-fallback-test', effort: 'low' };
    config.reviewFailover = { faults: 1, route: { host: 'codex', tier: 'review', timeoutSeconds: 600, maxTurns: 8 } };
    mkdirSync(join(repo, '.git', 'qube', 'aie', 'route-faults', '93'), { recursive: true });
    writeFileSync(join(repo, '.git', 'qube', 'aie', 'route-faults', '93', '12.json'), `${JSON.stringify({ version: 1, lanes: { 'issue-compliance': { count: 5, routeKey: 'stale-route-identity', lastReasonCode: 'model-route-process-failed', lastAt: '2026-01-01T00:00:00Z' }, 'code-quality': { count: 5, routeKey: 'stale-route-identity', lastReasonCode: 'model-route-process-failed', lastAt: '2026-01-01T00:00:00Z' }, performance: { count: 5, routeKey: 'stale-route-identity', lastReasonCode: 'model-route-process-failed', lastAt: '2026-01-01T00:00:00Z' } } })}\n`);
    const modelRouteProcess = async invocation => {
      assert.equal(invocation.schemaPath, null, 'a changed primary route must be retested before failover engages');
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async () => 'grok.exe', resolveModelHead: async () => 'abc123' });

    const routedLanes = result.localReviewRunner.lanes.filter(lane => lane.route !== null);
    assert.ok(routedLanes.length >= 3);
    assert.ok(routedLanes.every(lane => lane.status === 'completed' && lane.route.host === 'grok-build'));
  });

  it('fails over in the same run when isolated Codex is policy-blocked from git inspection and reports the substitution', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'codex', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review.codex = { model: 'gpt-5.6-luna', effort: 'medium' };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewFailover = { faults: 2, route: { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 } };
    const hostsUsed = [];
    const modelRouteProcess = async invocation => {
      if (invocation.schemaPath) {
        hostsUsed.push('codex');
        return { exitCode: 1, stderr: 'rejected: blocked by policy\ngit rev-parse HEAD\ngit diff', stdout: '', timedOut: false, stdinDelivered: true };
      }
      hostsUsed.push('grok-build');
      const prompt = readFileSync(invocation.promptPath, 'utf8');
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const body = {
        issueNumber: 93,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git rev-parse HEAD', 'git diff'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: `session-${lane}` }) };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async host => (host === 'codex' ? 'codex.exe' : 'grok.exe'), resolveModelHead: async () => 'abc123' });

    const routedLanes = result.localReviewRunner.lanes.filter(lane => lane.route !== null);
    assert.ok(routedLanes.length >= 3);
    assert.ok(routedLanes.every(lane => lane.status === 'completed'));
    assert.ok(routedLanes.every(lane => lane.route.host === 'grok-build'));
    assert.ok(routedLanes.every(lane => /rejected a required read-only inspection command/.test(lane.route.substitution)));
    assert.ok(hostsUsed.includes('codex'));
    assert.ok(hostsUsed.includes('grok-build'));
    for (const lane of routedLanes) {
      const evidence = JSON.parse(readFileSync(join(repo, '.qube', 'aie', 'reviews', '93', '12', 'abc123', `${lane.lane}.json`), 'utf8'));
      assert.equal(evidence.runnerProvenance.host, 'grok-build');
      assert.equal(evidence.runnerProvenance.route.source, 'fallback');
      assert.equal(evidence.runnerProvenance.route.reason.code, 'model-route-policy-blocked');
      assert.match(JSON.stringify({ route: lane.route, runnerProvenance: evidence.runnerProvenance }), /rejected a required read-only inspection command/);
    }
  });

  it('does not fail over a Codex contract mismatch that is not a policy block', async () => {
    const repo = makeGitRepo();
    const config = localHostConfig(null);
    applyRoutedReviewFixture(repo);
    config.reviewAdapter = 'mixed';
    config.reviewAgents = [];
    config.reviewWaitMinutes = 0;
    config.reviewRoute = { host: 'codex', tier: 'review', timeoutSeconds: 600, maxTurns: 8 };
    config.reviewModels.review.codex = { model: 'gpt-5.6-luna', effort: 'medium' };
    config.reviewModels.review['grok-build'] = { model: 'grok-4.5', effort: null };
    config.reviewFailover = { faults: 1, route: { host: 'grok-build', tier: 'review', timeoutSeconds: 600, maxTurns: 8 } };
    let grokRuns = 0;
    const modelRouteProcess = async invocation => {
      if (!invocation.schemaPath) {
        grokRuns += 1;
        return { exitCode: 0, stderr: '', stdout: '', timedOut: false, stdinDelivered: true };
      }
      const prompt = invocation.stdin ?? '';
      const lane = prompt.match(/Run local review lane ([a-z-]+)\./)?.[1];
      const body = {
        issueNumber: 1,
        prNumber: 12,
        headSha: 'abc123',
        lane,
        status: 'passed',
        severity: 'none',
        recommendation: 'approve',
        summary: `${lane} routed review passed.`,
        blockers: [],
        findings: [],
        artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
        commands: ['git diff --check'],
        surfaces: ['PR diff'],
        contextReviewed: requiredTaskContext(),
        toolsUsed: ['git'],
        completeness: `Inspected the complete ${lane} scope at the current head.`,
        coverage: ((prompt.match(/Attest coverage for exactly these areas: ([^\n]+?)\. Each coverage entry/) || [])[1] || lane).split(', ').map(area => ({ area, status: 'clear' })),
        preconditions: [],
      };
      const events = [
        JSON.stringify({ type: 'thread.started', thread_id: `codex-thread-${lane}` }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(body) } }),
      ];
      return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: events.join('\n') };
    };

    const result = await runPrGate(config, { prNumber: 12, repoRoot: repo, exec: makePrExec({ prViews: [cleanLocalPr()] }).exec, modelRouteProcess, routeProbe: readyRouteProbe, resolveModelHost: async host => (host === 'codex' ? 'codex.exe' : 'grok.exe'), resolveModelHead: async () => 'abc123' });

    assert.equal(grokRuns, 0, 'a contract mismatch must not substitute the configured second host');
    const routedLanes = result.localReviewRunner.lanes.filter(lane => lane.route !== null);
    assert.ok(routedLanes.length >= 3);
    assert.ok(routedLanes.every(lane => lane.status === 'failed' && lane.blocker === 'model-route-contract-mismatch'));
    assert.ok(routedLanes.every(lane => lane.route.host === 'codex'));
  });

});

function twoPublishedReviewRounds() {
  const lanes = STANDARD_LOCAL_REVIEW_LANES;
  const round = (head, prefix) => lanes.map(lane => laneReviewComment({
    head,
    lane,
    runId: `${prefix}-${lane}`,
    expectedLanes: lanes,
    issueNumber: 93,
    prNumber: 12,
  }));
  return [...round('oldsha', 'r1'), ...round('abc123', 'r2')];
}

describe('PR gate service: two-round merge cadence', { concurrency: 4 }, () => {
  it('says merge after two review rounds when required checks are green and no blockers remain', async () => {
    const config = getDefaults();
    config.reviewAgents = [];
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      comments: twoPublishedReviewRounds(),
    });
    const { exec } = makePrExec({ prViews: [pr] });

    const result = await runPrGate(config, { prNumber: 12, exec });

    assert.equal(result.status, 'complete');
    assert.equal(result.shipReady.ready, true);
    assert.match(result.nextAction, /merge/i);
    assert.doesNotMatch(result.nextAction, /re-review round/);
  });

  it('does not say merge after two review rounds when a required check failed', async () => {
    const config = getDefaults();
    config.reviewAgents = [];
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'BLOCKED',
      statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }],
      comments: twoPublishedReviewRounds(),
    });
    const { exec } = makePrExec({ prViews: [pr] });

    const result = await runPrGate(config, { prNumber: 12, exec });

    assert.equal(result.shipReady.ready, false);
    assert.doesNotMatch(result.nextAction, /Ship-ready/);
    assert.doesNotMatch(result.nextAction, /then merge/);
  });

  it('does not say merge after two review rounds when an unresolved review thread remains', async () => {
    const config = getDefaults();
    config.reviewAgents = [];
    const pr = basePr({
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      comments: twoPublishedReviewRounds(),
    });
    const threads = [{
      id: 'PRRT_thread_1',
      isResolved: false,
      isOutdated: false,
      viewerCanResolve: true,
      comments: { nodes: [{ author: { login: 'reviewer' }, body: 'Unresolved thread.', url: 'https://github.com/example/repo/pull/12#discussion_r2', path: 'src/review.ts', line: 2, originalLine: 2 }] },
    }];
    const { exec } = makePrExec({ prViews: [pr], threads });

    const result = await runPrGate(config, { prNumber: 12, exec });

    assert.equal(result.shipReady.ready, false);
    assert.equal(result.mergeBlockers[0].reason, 'unresolved-review-thread');
    assert.doesNotMatch(result.nextAction, /Ship-ready/);
    assert.doesNotMatch(result.nextAction, /then merge/);
    assert.match(result.nextAction, /pr thread resolve/);
  });
});
