const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } = require('node:fs');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { describe, it } = require('node:test');

const {
  buildModelReviewPrompt,
  buildModelRouteInvocation,
  expectedCoverageAreas,
  isolatedRawOutputPath,
  modelRouteEnvironment,
  windowsPowerShellRouteEnvironment,
  runModelReview,
  runModelRouteProcess,
  resolveWindowsNodeShim,
  resolveModelReviewCheckoutState,
  watchModelReviewCheckout,
  isInternalReviewPath,
} = require('../dist/app/model_review_runner.js');
const { getReviewHostAdapter } = require('../dist/app/review_host_adapters.js');
const { writeReviewInputFiles, parseDiffByFile, createGateReviewInput, unreadReviewInputFiles } = require('../dist/app/review_input.js');
const { createHeadLineCounter } = require('../dist/finding_location.js');
const { computePrGateNextAction } = require('../dist/app/pr_gate_next_action.js');
const { notInspectedFiles, laneArtifactViolation } = require('../dist/local_review_evidence.js');
const { writeTrustedRoutedProvenance } = require('../dist/app/local_review_runner_support.js');
const { readCurrentHeadLaneEvidence } = require('../dist/local_review_evidence.js');
const { resolveTrustedLocalStore } = require('../dist/trusted_local_store.js');
const { cloneGitRepo } = require('./support/git_fixture.cjs');

const FULL_SCOPE = { scope: 'full', baseHeadSha: null, deltaPaths: [] };

function reviewInput(repoRoot, host = 'grok-build') {
  if (existsSync(repoRoot) && !existsSync(join(repoRoot, '.git'))) {
    execFileSync('git', ['init', '--quiet', repoRoot]);
  }
  const plan = {
    host,
    tier: 'review',
    model: host === 'grok-build' ? 'grok-4.5' : 'gpt-5.6-luna',
    effort: host === 'codex' ? 'high' : null,
    isolation: 'read-only',
    timeoutSeconds: 60,
    maxTurns: 8,
    substitution: null,
  };
  return {
    plan,
    selectedPlan: plan,
    repoRoot,
    lane: 'code-quality',
    issueNumber: 309,
    prNumber: 310,
    headSha: 'abc123',
    profile: 'local-focused',
    promptStackHash: 'hash123',
    promptText: 'INSPECT EXACT LANE PROMPT',
    promptStack: [{ id: 'review-lanes/code-quality', source: 'builtin', path: null, sha256: null, trust: 'policy' }],
    budget: { maxTurns: 8, timeoutSeconds: 60, files: 2, changedLines: 10, coverageAreas: 1, minimumTurns: 8, minimumTimeoutSeconds: 60 },
    // Most fake-host tests do not exercise review-input preparation; an
    // explicit empty list marks that preparation as already done.
    reviewInputFiles: [],
    resolveHead: async () => 'abc123',
  };
}

function laneResult() {
  return {
    issueNumber: 309,
    prNumber: 310,
    headSha: 'abc123',
    lane: 'code-quality',
    status: 'passed',
    severity: 'none',
    recommendation: 'approve',
    summary: 'No blocking code-quality defects found.',
    blockers: [],
    findings: [],
    artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: null }],
    commands: ['git diff --check'],
    surfaces: ['routed review runner'],
    contextReviewed: [{ kind: 'diff', source: 'git diff', trust: 'local-evidence', freshness: 'current' }],
    toolsUsed: ['git'],
    completeness: 'Inspected the routed runner and its focused tests; no broad suite was run.',
    coverage: [{ area: 'code-quality', status: 'clear' }],
    preconditions: [],
  };
}

function cursorEnvelope(result) {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result,
    session_id: 'cursor-preface-session',
    model: 'grok-4.6[effort=high,fast=true]',
  });
}

describe('model review runner', () => {
  it('executes a fake host with literal argument arrays, stdin fidelity, and Windows-safe paths', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie fake host '));
    const fakeHost = join(repoRoot, 'fake-host.cjs');
    writeFileSync(fakeHost, `let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => { input += chunk; }); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ args: process.argv.slice(2), input })));\n`);
    const args = [fakeHost, 'literal;separator', '$(not-a-command)', 'C:\\review path\\prompt.json'];
    const result = await runModelRouteProcess({
      executable: process.execPath,
      args,
      cwd: repoRoot,
      stdin: 'exact prompt bytes',
      promptPath: null,
      schemaPath: null,
      timeoutMs: 5_000,
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.stdinDelivered, true);
    assert.deepEqual(JSON.parse(result.stdout), { args: args.slice(1), input: 'exact prompt bytes' });
  });

  it('does not inherit unrelated parent secrets in routed host processes', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-fake-env-'));
    const fakeHost = join(repoRoot, 'fake-env.cjs');
    const secretName = 'QUBE_ROUTE_TEST_SECRET';
    writeFileSync(fakeHost, `process.stdout.write(JSON.stringify({ secret: process.env.${secretName} ?? null, path: process.env.PATH ?? null }));\n`);
    const previous = process.env[secretName];
    process.env[secretName] = 'must-not-reach-review-host';
    try {
      const result = await runModelRouteProcess({
        executable: process.execPath,
        args: [fakeHost],
        cwd: repoRoot,
        stdin: null,
        promptPath: null,
        schemaPath: null,
        timeoutMs: 5_000,
      });
      const routeEnvironment = modelRouteEnvironment();
      const routePathKey = Object.keys(routeEnvironment).find(key => key.toUpperCase() === 'PATH');
      assert.deepEqual(JSON.parse(result.stdout), { secret: null, path: routePathKey ? routeEnvironment[routePathKey] : null });
      assert.equal(modelRouteEnvironment({ [secretName]: 'hidden', PATH: 'kept', GH_TOKEN: 'hidden' }).PATH, 'kept');
      assert.equal(modelRouteEnvironment({ [secretName]: 'hidden', PATH: 'kept', GH_TOKEN: 'hidden' })[secretName], undefined);
      assert.equal(modelRouteEnvironment({ [secretName]: 'hidden', PATH: 'kept', GH_TOKEN: 'hidden' }).GH_TOKEN, undefined);
    } finally {
      if (previous === undefined) delete process.env[secretName];
      else process.env[secretName] = previous;
    }
  });

  it('removes incomplete PowerShell Core paths and requires a healthy Windows fallback', () => {
    const root = mkdtempSync(join(tmpdir(), 'aie-powershell-health-'));
    const broken = join(root, 'broken');
    const healthy = join(root, 'healthy');
    const systemRoot = join(root, 'windows');
    mkdirSync(broken, { recursive: true });
    mkdirSync(join(healthy, 'Modules', 'Microsoft.PowerShell.Management'), { recursive: true });
    mkdirSync(join(healthy, 'Modules', 'Microsoft.PowerShell.Utility'), { recursive: true });
    writeFileSync(join(broken, 'pwsh.exe'), '');
    writeFileSync(join(healthy, 'pwsh.exe'), '');
    writeFileSync(join(healthy, 'Modules', 'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Management.psd1'), '');
    writeFileSync(join(healthy, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'), '');

    const blocked = windowsPowerShellRouteEnvironment({ PATH: broken, SYSTEMROOT: systemRoot, PSModulePath: join(root, 'polluted-modules') });
    assert.equal(blocked.status, 'blocked');
    assert.deepEqual(blocked.removedPathEntries, [broken]);
    assert.match(blocked.diagnostic, /built-in module directory is incomplete/);
    assert.equal(blocked.environment.PATH, '');
    assert.equal(blocked.environment.PSModulePath, '');

    const fallbackDirectory = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
    mkdirSync(join(fallbackDirectory, 'Modules', 'Microsoft.PowerShell.Management'), { recursive: true });
    mkdirSync(join(fallbackDirectory, 'Modules', 'Microsoft.PowerShell.Utility'), { recursive: true });
    writeFileSync(join(fallbackDirectory, 'powershell.exe'), '');
    writeFileSync(join(fallbackDirectory, 'Modules', 'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Management.psd1'), '');
    writeFileSync(join(fallbackDirectory, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'), '');
    const fallback = windowsPowerShellRouteEnvironment({ PATH: `${broken};${root}`, SYSTEMROOT: systemRoot, PSModulePath: join(root, 'polluted-modules') });
    assert.equal(fallback.status, 'ready');
    assert.equal(fallback.environment.PATH, `${root};${fallbackDirectory}`);
    assert.equal(fallback.environment.PSModulePath, join(fallbackDirectory, 'Modules'));

    const completeCore = windowsPowerShellRouteEnvironment({ PATH: `${healthy};${root}`, SYSTEMROOT: join(root, 'missing') });
    assert.equal(completeCore.status, 'ready');
    assert.equal(completeCore.environment.PATH, `${healthy};${root}`);
    assert.equal(completeCore.environment.PSModulePath, join(healthy, 'Modules'));
  });

  it('terminates a fake host at the configured execution bound', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-fake-timeout-'));
    const fakeHost = join(repoRoot, 'fake-timeout.cjs');
    writeFileSync(fakeHost, `setInterval(() => {}, 1_000);\n`);

    const result = await runModelRouteProcess({
      executable: process.execPath,
      args: [fakeHost],
      cwd: repoRoot,
      stdin: null,
      promptPath: null,
      schemaPath: null,
      timeoutMs: 100,
    });

    assert.equal(result.timedOut, true);
    assert.notEqual(result.exitCode, 0);
  });

  it('reports bounded process progress without changing the host envelope', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-fake-progress-'));
    const fakeHost = join(repoRoot, 'fake-progress.cjs');
    writeFileSync(fakeHost, `setTimeout(() => process.stdout.write('done'), 350);\n`);
    const progress = [];

    const result = await runModelRouteProcess({
      executable: process.execPath,
      args: [fakeHost],
      cwd: repoRoot,
      stdin: null,
      promptPath: null,
      schemaPath: null,
      timeoutMs: 1_000,
      progressLabel: 'code-quality via fake-host',
      progressIntervalMs: 50,
      onProgress: event => progress.push(event),
    });

    assert.equal(result.stdout, 'done');
    assert.deepEqual(progress.map(event => event.phase), ['started', 'waiting', 'completed']);
    assert.ok(progress.every(event => event.label === 'code-quality via fake-host' && event.elapsedMs <= event.timeoutMs));
  });

  it('force-terminates a fake host that ignores graceful shutdown', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-fake-hard-timeout-'));
    const fakeHost = join(repoRoot, 'fake-hard-timeout.cjs');
    writeFileSync(fakeHost, `process.on('SIGTERM', () => {}); setInterval(() => {}, 1_000);\n`);
    const startedAt = Date.now();

    const result = await runModelRouteProcess({
      executable: process.execPath,
      args: [fakeHost],
      cwd: repoRoot,
      stdin: null,
      promptPath: null,
      schemaPath: null,
      timeoutMs: 100,
    });

    assert.equal(result.timedOut, true);
    assert.notEqual(result.exitCode, 0);
    assert.ok(Date.now() - startedAt < 3_000);
  });

  it('keeps Codex prompt content on stdin and uses fixed read-only arguments', () => {
    const input = reviewInput('C:\\repo with spaces', 'codex');
    const prompt = buildModelReviewPrompt(input);
    const codexScript = 'C:\\npm path\\node_modules\\@openai\\codex\\bin\\codex.js';
    const schemaPath = 'C:\\repo with spaces\\.git\\qube\\aie\\model-route\\review.schema.json';
    const invocation = buildModelRouteInvocation(input, { executable: 'node.exe', prefixArgs: [codexScript] }, prompt, null, schemaPath);

    assert.equal(invocation.executable, 'node.exe');
    assert.equal(invocation.args[0], codexScript);
    assert.equal(invocation.stdin, prompt);
    assert.match(prompt, /Your budget for this review input is 8 turns and 60 seconds, calculated from 2 changed files and 10 changed lines in scope/);
    assert.match(prompt, /keep the final turn for the required JSON result/);
    assert.match(prompt, /If a PowerShell built-in module fails to load/);
    // The prompt must state the exact verdict-consistency and progress-snapshot
    // rules the strict validator enforces, or hosts fail on rules they never saw.
    assert.match(prompt, /Verdict consistency is validated after generation/);
    // The convergence contract: blockers need a violated criterion or an
    // introduced defect, and re-review rounds verify fixes instead of
    // re-opening the full surface.
    assert.match(prompt, /Blocker admissibility/);
    assert.match(prompt, /a diff does not need to be perfect/);
    assert.match(prompt, /endLine to at most line\+9/);
    assert.match(prompt, /Never put English instructions in suggestion/);
    assert.match(prompt, /do not re-open the full review surface/);
    assert.match(prompt, /Do not read any path under \.qube\/aie\/reviews\/\*\*/);
    assert.match(prompt, /Inspect the full current-head diff for this lane/);
    assert.match(prompt, /passed maps to approve/);
    assert.match(prompt, /keep blockers empty and severity below high/);
    assert.match(prompt, /Do not emit JSON progress, pending envelopes, or interim verdicts/);
    assert.match(prompt, /Every contextReviewed entry must contain exactly kind, source, trust, and freshness/);
    assert.match(prompt, /Do not use path or summary fields/);
    assert.equal(invocation.args.includes(prompt), false);
    assert.deepEqual(invocation.args.slice(-2), ['--json', '-']);
    assert.ok(invocation.args.includes('read-only'));
    assert.ok(invocation.args.includes('gpt-5.6-luna'));
    assert.ok(invocation.args.includes('model_reasoning_effort="high"'));
    assert.ok(invocation.args.includes('--ignore-user-config'));
    assert.ok(invocation.args.includes('--ignore-rules'));
    assert.ok(invocation.args.includes('read-only'));
    assert.ok(invocation.args.includes('--strict-config'));
    assert.ok(invocation.args.includes('shell_environment_policy.inherit=all'));
    assert.equal(invocation.args.includes('--approve-for-me'), false, '--approve-for-me cannot be combined with --sandbox');
    assert.equal(invocation.args.includes('sandbox_permissions=["disk-full-read-access"]'), false);
    assert.equal(
      invocation.args.includes('windows.sandbox="unelevated"'),
      process.platform === 'win32',
      'Windows isolated review must enable the unelevated sandbox backend after --ignore-user-config',
    );
    assert.ok(invocation.args.includes('multi_agent'));
    assert.ok(invocation.args.includes('mcp_servers={}'));
    assert.ok(invocation.args.includes('web_search="disabled"'));
    assert.equal(invocation.args[invocation.args.indexOf('--output-schema') + 1], schemaPath);
  });

  it('normalizes untrusted artifact digests and rejects invalid artifact contracts', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-routed-artifact-'));
    writeFileSync(join(repoRoot, 'README.md'), 'routed artifact fixture\n');
    const codexRun = result => runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true,
        stdout: `${JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread' })}\n${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'ok' } })}\n${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(result) } })}\n`,
      }),
    });
    return (async () => {
      // terminal:/test-output: pseudo-paths are outside the shared artifact contract.
      const terminalArtifact = await codexRun({ ...laneResult(), artifacts: [{ kind: 'terminal', path: 'terminal:test run', sha256: null }] });
      assert.equal(terminalArtifact.evidence, null);
      assert.equal(terminalArtifact.reasonCode, 'model-route-contract-mismatch');
      const rawPath = isolatedRawOutputPath(resolveTrustedLocalStore(repoRoot), 309, 310, 'abc123', 'code-quality');
      assert.equal(existsSync(rawPath), true);
      assert.match(terminalArtifact.error, /Raw output:/);
      assert.match(terminalArtifact.error, /\.raw-output\.json/);
      const raw = JSON.parse(readFileSync(rawPath, 'utf8'));
      assert.equal(raw.headSha, 'abc123');
      assert.equal(raw.reasonCode, 'model-route-contract-mismatch');
      assert.match(raw.diagnostic, /did not match/);
      assert.ok(typeof raw.stdout === 'string' && raw.stdout.length > 0);
      // Uppercase digests are rejected exactly as laneArtifactViolation rejects them.
      const digest = createHash('sha256').update(readFileSync(join(repoRoot, 'README.md'))).digest('hex');
      const uppercaseDigest = await codexRun({ ...laneResult(), artifacts: [{ kind: 'source', path: 'README.md', sha256: digest.toUpperCase() }] });
      assert.equal(uppercaseDigest.evidence, null);
      assert.equal(uppercaseDigest.reasonCode, 'model-route-artifact-digest');
      // Valid-shaped model-transcribed digests are discarded as untrusted input.
      const digestedCommand = await codexRun({ ...laneResult(), artifacts: [{ kind: 'command', path: 'command:git diff --check', sha256: digest }] });
      assert.notEqual(digestedCommand.evidence, null);
      assert.equal(digestedCommand.reasonCode, null);
      assert.equal(digestedCommand.evidence.artifacts[0].sha256, null);
      // File digests are discarded whether their model-transcribed value is right or wrong.
      const validDigest = await codexRun({ ...laneResult(), artifacts: [{ kind: 'source', path: 'README.md', sha256: digest }] });
      assert.notEqual(validDigest.evidence, null);
      assert.equal(validDigest.reasonCode, null);
      assert.equal(validDigest.evidence.artifacts[0].sha256, null);
      const wrongDigest = await codexRun({ ...laneResult(), artifacts: [{ kind: 'source', path: 'README.md', sha256: '0'.repeat(64) }] });
      assert.notEqual(wrongDigest.evidence, null);
      assert.equal(wrongDigest.reasonCode, null);
      assert.equal(wrongDigest.evidence.artifacts[0].sha256, null);
      // Discarding a digest does not bypass the repository-relative path check.
      const missingPath = 'products/aie/docs/M4-init-agent-instructions-and-make-it-so-missing.md';
      const missingArtifact = await codexRun({ ...laneResult(), artifacts: [{ kind: 'source', path: missingPath, sha256: digest }] });
      assert.equal(missingArtifact.evidence, null);
      assert.equal(missingArtifact.reasonCode, 'model-route-contract-mismatch');
      const missingRaw = JSON.parse(readFileSync(rawPath, 'utf8'));
      assert.doesNotMatch(missingRaw.stdout, /M4-init-agent-instructions-and-make-it-so-missing/);
      assert.match(missingRaw.stdout, /\[REDACTED\]\.md/);
    })();
  });

  it('names the failed contract rule for every routed rejection path', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-routed-rule-'));
    reviewInput(repoRoot, 'grok-build');
    writeFileSync(join(repoRoot, 'README.md'), 'routed rule fixture\n');
    const digest = createHash('sha256').update(readFileSync(join(repoRoot, 'README.md'))).digest('hex');
    const rawPath = isolatedRawOutputPath(resolveTrustedLocalStore(repoRoot), 309, 310, 'abc123', 'code-quality');
    const grokRun = result => runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify(result), sessionId: 'rule-session' }),
      }),
    });
    // [name, mutate, rule, field, reasonCode]
    const cases = [
      ['result shape', result => { result.unexpectedField = true; }, 'result-shape', 'result', 'model-route-contract-mismatch'],
      ['issue mismatch', result => { result.issueNumber = 999; }, 'issue-mismatch', 'issueNumber', 'model-route-contract-mismatch'],
      ['pr mismatch', result => { result.prNumber = 999; }, 'pr-mismatch', 'prNumber', 'model-route-contract-mismatch'],
      ['head mismatch', result => { result.headSha = 'stale-head'; }, 'head-mismatch', 'headSha', 'model-route-contract-mismatch'],
      ['lane mismatch', result => { result.lane = 'security'; }, 'lane-mismatch', 'lane', 'model-route-contract-mismatch'],
      ['coverage shape', result => { result.coverage = [{ area: 'code-quality', status: 'bogus' }]; }, 'coverage-shape', 'coverage[0]', 'model-route-contract-mismatch'],
      ['coverage areas', result => { result.coverage = []; }, 'coverage-areas-mismatch', 'coverage', 'model-route-contract-mismatch'],
      ['status value', result => { result.status = 'pending'; result.recommendation = 'pending'; }, 'status-value', 'status', 'model-route-nonterminal-result'],
      ['severity value', result => { result.severity = 'surprising'; }, 'severity-value', 'severity', 'model-route-contract-mismatch'],
      ['recommendation value', result => { result.recommendation = 'bogus'; }, 'recommendation-value', 'recommendation', 'model-route-contract-mismatch'],
      ['recommendation status', result => { result.recommendation = 'request-changes'; }, 'recommendation-status-mismatch', 'recommendation', 'model-route-contract-mismatch'],
      ['required text', result => { result.summary = '   '; }, 'required-text-empty', 'summary', 'model-route-contract-mismatch'],
      ['string array', result => { result.blockers = 'blocked'; }, 'string-array-shape', 'blockers', 'model-route-contract-mismatch'],
      ['finding shape', result => { result.findings = [{ severity: 'advisory', message: '' }]; }, 'finding-shape', 'findings[0]', 'model-route-contract-mismatch'],
      ['blocking verdict', result => { result.findings = [{ severity: 'blocking', message: 'Blocking defect in the reviewed change.' }]; }, 'blocking-verdict-inconsistent', 'status', 'model-route-contract-mismatch'],
      ['artifact shape', result => { result.artifacts = [{ kind: 'source', path: 'README.md' }]; }, 'artifact-shape', 'artifacts[0]', 'model-route-contract-mismatch'],
      ['artifact missing', result => { result.artifacts = []; }, 'artifact-missing', 'artifacts', 'model-route-contract-mismatch'],
      ['artifact path', result => { result.artifacts = [{ kind: 'source', path: 'missing.txt', sha256: null }]; }, 'artifact-path-unsafe', 'artifacts[0].path', 'model-route-contract-mismatch'],
      ['artifact digest', result => { result.artifacts = [{ kind: 'source', path: 'README.md', sha256: digest.toUpperCase() }]; }, 'artifact-digest-invalid', 'artifacts[0].sha256', 'model-route-artifact-digest'],
      ['context shape', result => { result.contextReviewed = []; }, 'context-shape', 'contextReviewed', 'model-route-contract-mismatch'],
    ];
    for (const [name, mutate, rule, field, reasonCode] of cases) {
      const candidate = laneResult();
      mutate(candidate);
      const rejected = await grokRun(candidate);
      assert.equal(rejected.evidence, null, `${name}: evidence must be rejected`);
      assert.equal(rejected.reasonCode, reasonCode, `${name}: reasonCode`);
      assert.match(rejected.error, new RegExp(`contract rule ${rule} failed \\(field: ${field.replace('[', '\\[').replace(']', '\\]')}\\)`), `${name}: error names rule and field`);
      const raw = JSON.parse(readFileSync(rawPath, 'utf8'));
      assert.equal(raw.reasonCode, reasonCode, `${name}: raw reasonCode`);
      assert.match(raw.diagnostic, new RegExp(rule), `${name}: raw diagnostic names rule`);
    }
  });

  it('names evidence-normalize-failed when a result cannot become lane evidence', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-routed-normalize-'));
    reviewInput(repoRoot, 'grok-build');
    const rawPath = isolatedRawOutputPath(resolveTrustedLocalStore(repoRoot), 309, 310, 'abc123', 'unknown-lane');
    const candidate = laneResult();
    candidate.lane = 'unknown-lane';
    candidate.coverage = [{ area: 'unknown-lane', status: 'clear' }];
    const rejected = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      lane: 'unknown-lane',
      runProcess: async () => ({
        exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify(candidate), sessionId: 'normalize-session' }),
      }),
      resolveExecutable: async () => 'grok.exe',
    });
    assert.equal(rejected.evidence, null);
    assert.equal(rejected.reasonCode, 'model-route-contract-mismatch');
    assert.match(rejected.error, /contract rule evidence-normalize-failed failed \(field: result\)/);
    const raw = JSON.parse(readFileSync(rawPath, 'utf8'));
    assert.match(raw.diagnostic, /evidence-normalize-failed/);
  });

  it('keeps findings when coverage is attested clear and does not pass the lane', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-routed-coverage-clear-'));
    reviewInput(repoRoot, 'grok-build');
    const rawPath = isolatedRawOutputPath(resolveTrustedLocalStore(repoRoot), 309, 310, 'abc123', 'code-quality');
    const grokRun = result => runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify(result), sessionId: 'coverage-clear-session' }),
      }),
    });

    const advisory = laneResult();
    advisory.findings = [{ severity: 'advisory', message: 'Advisory defect kept despite clear coverage.' }];
    const downgraded = await grokRun(advisory);
    assert.notEqual(downgraded.evidence, null);
    assert.equal(downgraded.evidence.status, 'inconclusive');
    assert.equal(downgraded.evidence.recommendation, 'inconclusive');
    assert.equal(downgraded.evidence.findings.length, 1);
    assert.match(downgraded.evidence.findings[0].message, /Advisory defect kept/);
    assert.match(downgraded.evidence.summary, /coverage-findings-inconsistent/);
    assert.equal(downgraded.reasonCode, 'model-route-coverage-findings-inconsistent');
    const raw = JSON.parse(readFileSync(rawPath, 'utf8'));
    assert.equal(raw.reasonCode, 'model-route-coverage-findings-inconsistent');

    const blocking = laneResult();
    blocking.status = 'needs-work';
    blocking.severity = 'high';
    blocking.recommendation = 'request-changes';
    blocking.blockers = ['Blocking defect in the reviewed change.'];
    blocking.findings = [{ severity: 'blocking', message: 'Blocking defect kept despite clear coverage.' }];
    const kept = await grokRun(blocking);
    assert.notEqual(kept.evidence, null);
    assert.equal(kept.evidence.status, 'needs-work');
    assert.equal(kept.evidence.recommendation, 'request-changes');
    assert.equal(kept.evidence.findings.length, 1);
    assert.match(kept.evidence.findings[0].message, /Blocking defect kept/);
    assert.match(kept.evidence.summary, /coverage-findings-inconsistent/);
  });

  it('names artifact-path-unsafe for a junction artifact and keeps findings in raw output', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-routed-junction-'));
    reviewInput(repoRoot, 'grok-build');
    const outside = mkdtempSync(join(tmpdir(), 'aie-routed-junction-outside-'));
    writeFileSync(join(outside, 'outside.txt'), 'outside the review root\n');
    symlinkSync(outside, join(repoRoot, 'linked'), 'junction');
    const rawPath = isolatedRawOutputPath(resolveTrustedLocalStore(repoRoot), 309, 310, 'abc123', 'code-quality');
    const candidate = laneResult();
    candidate.coverage = [{ area: 'code-quality', status: 'finding' }];
    candidate.findings = [{ severity: 'advisory', message: 'Junction artifact finding kept in raw output.' }];
    candidate.artifacts = [{ kind: 'source', path: 'linked/outside.txt', sha256: null }];
    const rejected = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify(candidate), sessionId: 'junction-session' }),
      }),
    });
    assert.equal(rejected.evidence, null);
    assert.equal(rejected.reasonCode, 'model-route-contract-mismatch');
    assert.match(rejected.error, /contract rule artifact-path-unsafe failed \(field: artifacts\[0\]\.path\)/);
    const raw = JSON.parse(readFileSync(rawPath, 'utf8'));
    assert.match(raw.diagnostic, /artifact-path-unsafe/);
    assert.match(raw.stdout, /Junction artifact finding kept in raw output/);
  });

  it('rejects head and lane mismatches so their findings never reach the gate', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-routed-identity-'));
    reviewInput(repoRoot, 'grok-build');
    const grokRun = result => runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify(result), sessionId: 'identity-session' }),
      }),
    });
    for (const [mutate, rule] of [
      [result => { result.headSha = 'stale-head'; }, 'head-mismatch'],
      [result => { result.lane = 'security'; }, 'lane-mismatch'],
    ]) {
      const candidate = laneResult();
      candidate.status = 'needs-work';
      candidate.severity = 'high';
      candidate.recommendation = 'request-changes';
      candidate.blockers = ['Untrusted blocking claim.'];
      candidate.coverage = [{ area: 'code-quality', status: 'finding' }];
      candidate.findings = [{ severity: 'blocking', message: 'Untrusted finding must not reach the gate.' }];
      mutate(candidate);
      const rejected = await grokRun(candidate);
      assert.equal(rejected.evidence, null, `${rule}: no lane evidence reaches the gate`);
      assert.equal(rejected.reasonCode, 'model-route-contract-mismatch');
      assert.match(rejected.error, new RegExp(`contract rule ${rule} failed`));
    }
  });

  it('routes Codex through a private strict schema file and removes it after execution', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-codex-schema-'));
    const input = reviewInput(repoRoot, 'codex');
    let capturedSchemaPath = null;

    const result = await runModelReview({
      ...input,
      resolveExecutable: async () => 'codex.exe',
      runProcess: async invocation => {
        capturedSchemaPath = invocation.schemaPath;
        assert.equal(invocation.promptPath, null);
        assert.equal(existsSync(invocation.schemaPath), true);
        const schema = JSON.parse(readFileSync(invocation.schemaPath, 'utf8'));
        assert.equal(schema.properties.issueNumber.const, 309);
        assert.equal(schema.properties.issueNumber.type, 'integer');
        assert.equal(schema.properties.lane.const, 'code-quality');
        assert.equal(schema.properties.lane.type, 'string');
        assert.deepEqual(schema.properties.status.enum, ['passed', 'failed', 'needs-work', 'inconclusive']);
        assert.deepEqual(schema.properties.recommendation.enum, ['approve', 'request-changes', 'inconclusive']);
        assert.deepEqual(schema.properties.findings.items.required, ['id', 'severity', 'message', 'suggestion', 'location', 'confidence']);
        assert.deepEqual(schema.properties.findings.items.properties.confidence, { anyOf: [{ type: 'number', minimum: 0, maximum: 1 }, { type: 'null' }] });
        assert.deepEqual(schema.properties.artifacts.items.required, ['kind', 'path', 'sha256']);
        assert.deepEqual(schema.properties.artifacts.items.properties.sha256, { type: 'null' });
        assert.equal(invocation.args[invocation.args.indexOf('--output-schema') + 1], invocation.schemaPath);
        return {
          exitCode: 0,
          stderr: '',
          timedOut: false,
          stdinDelivered: true,
          stdout: `${JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread' })}\n${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } })}\n`,
        };
      },
    });

    assert.equal(result.error, null);
    assert.equal(result.evidence.runnerProvenance.sessionId, 'codex-thread');
    assert.equal(result.evidence.modelTier, 'review');
    assert.equal(result.evidence.usage, undefined);
    assert.equal(existsSync(capturedSchemaPath), false);
  });

  it('keeps review schemas, prompts, and raw diagnostics in the linked worktree git directory', async t => {
    const primary = cloneGitRepo('committed', 'aie-route-primary-');
    const worktreeParent = mkdtempSync(join(tmpdir(), 'aie-route-linked-'));
    const repoRoot = join(worktreeParent, 'checkout');
    t.after(() => {
      rmSync(worktreeParent, { recursive: true, force: true });
      rmSync(primary, { recursive: true, force: true });
    });
    execFileSync('git', ['worktree', 'add', '-b', 'review', repoRoot], { cwd: primary, stdio: 'ignore' });
    const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const routeDirectory = join(gitDir, 'qube', 'aie', 'model-route');

    for (const host of ['codex', 'grok-build']) {
      let privatePath = null;
      const result = await runModelReview({
        ...reviewInput(repoRoot, host),
        resolveExecutable: async () => 'review.exe',
        runProcess: async invocation => {
          privatePath = host === 'codex' ? invocation.schemaPath : invocation.promptPath;
          assert.equal(dirname(privatePath), routeDirectory);
          const content = readFileSync(privatePath, 'utf8');
          if (host === 'codex') assert.equal(JSON.parse(content).properties.lane.const, 'code-quality');
          else assert.match(content, /INSPECT EXACT LANE PROMPT/);
          return {
            exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true,
            stdout: host === 'codex'
              ? `${JSON.stringify({ type: 'thread.started', thread_id: 'review-session' })}\n${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{}' } })}\n`
              : JSON.stringify({ text: '{}', sessionId: 'review-session' }),
          };
        },
      });
      assert.equal(result.reasonCode, 'model-route-contract-mismatch');
      assert.equal(existsSync(privatePath), false);
      const rawPath = isolatedRawOutputPath(resolveTrustedLocalStore(repoRoot), 309, 310, 'abc123', 'code-quality');
      assert.equal(rawPath, join(routeDirectory, 'raw', '309', '310', 'abc123', 'code-quality.raw-output.json'));
      assert.equal(JSON.parse(readFileSync(rawPath, 'utf8')).reasonCode, 'model-route-contract-mismatch');
      assert.equal(existsSync(join(primary, '.git', 'qube', 'aie')), false);
    }
  });

  for (const linked of [false, true]) {
    for (const changesCheckout of [false, true]) {
      it(`${changesCheckout ? 'rejects checkout writes' : 'allows trusted store writes'} when a ${linked ? 'linked' : 'primary'} checkout review completes immediately`, async t => {
        const primary = cloneGitRepo('committed', 'aie-route-monitor-');
        const worktreeParent = mkdtempSync(join(tmpdir(), 'aie-route-monitor-linked-'));
        const repoRoot = linked ? join(worktreeParent, 'checkout') : primary;
        t.after(() => {
          rmSync(worktreeParent, { recursive: true, force: true });
          rmSync(primary, { recursive: true, force: true });
        });
        if (linked) execFileSync('git', ['worktree', 'add', '-b', 'review', repoRoot], { cwd: primary, stdio: 'ignore' });
        const store = resolveTrustedLocalStore(repoRoot);
        const result = await runModelReview({
          ...reviewInput(repoRoot),
          resolveCheckoutState: async () => 'unchanged',
          resolveExecutable: async () => 'review.exe',
          runProcess: async invocation => {
            assert.equal(dirname(invocation.promptPath), join(store.path, 'model-route'));
            writeFileSync(join(store.path, 'model-route', 'review.log'), 'review started\n');
            if (changesCheckout) writeFileSync(join(repoRoot, 'README.md'), 'changed during review\n');
            writeFileSync(join(store.path, 'model-route', 'review.log'), 'review completed\n');
            return {
              exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true,
              stdout: JSON.stringify({ text: JSON.stringify(laneResult()), sessionId: 'review-session' }),
            };
          },
        });
        assert.equal(result.reasonCode, changesCheckout ? 'model-route-checkout-mismatch' : null, result.error);
        if (changesCheckout) {
          assert.equal(result.evidence, null);
          assert.match(result.error, /README\.md/);
        } else {
          assert.equal(result.evidence.status, 'passed');
        }
      });
    }
  }

  it('refuses a symlinked model route directory before starting a review', async t => {
    const repoRoot = cloneGitRepo('committed', 'aie-route-symlink-');
    const outside = mkdtempSync(join(tmpdir(), 'aie-route-outside-'));
    t.after(() => {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    });
    const store = resolveTrustedLocalStore(repoRoot);
    mkdirSync(store.path, { recursive: true });
    symlinkSync(outside, join(store.path, 'model-route'), process.platform === 'win32' ? 'junction' : 'dir');
    let started = false;
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'review.exe',
      runProcess: async () => { started = true; throw new Error('Review must not start.'); },
    });
    assert.equal(result.reasonCode, 'model-route-unavailable');
    assert.match(result.error, /symlink|junction/i);
    assert.equal(started, false);
    assert.deepEqual(readdirSync(outside), []);
  });

  it('records host-reported usage on routed evidence and omits it when the host reports none', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-usage-'));
    const withUsage = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread' }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } }),
          JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 9 } }),
        ].join('\n'),
      }),
    });
    assert.equal(withUsage.error, null);
    assert.deepEqual(withUsage.evidence.usage, { inputTokens: 40, outputTokens: 9 });
    assert.equal(withUsage.evidence.modelTier, 'review');

    const withoutUsage = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify(laneResult()), sessionId: 'grok-session' }),
      }),
    });
    assert.equal(withoutUsage.error, null);
    assert.equal(withoutUsage.evidence.usage, undefined);
    assert.ok(!Object.hasOwn(withoutUsage.evidence, 'usage'));
  });

  it('accepts one bounded Cursor ACP preface and retains only its fixed local diagnostic', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-cursor-preface-'));
    const rawPreface = `Cursor inspected the current head; private host chatter must not persist. ${'progress '.repeat(2_048)}`;
    const accepted = await runModelReview({
      ...reviewInput(repoRoot, 'cursor'),
      transport: 'acp',
      transportModel: 'grok-4.6[effort=high,fast=true]',
      resolveExecutable: async () => 'cursor-agent.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: cursorEnvelope(`${rawPreface}${JSON.stringify(laneResult())}`),
      }),
    });

    assert.equal(accepted.error, null);
    assert.equal(accepted.evidence.status, 'passed');
    assert.equal(accepted.evidence.runnerProvenance.sessionId, 'cursor-preface-session');
    assert.equal(accepted.evidence.runnerProvenance.resultDecodeDiagnostic, 'cursor-bounded-preface-normalized');
    assert.doesNotMatch(JSON.stringify(accepted.evidence), /private host chatter/);

    const evidenceDir = join(repoRoot, '.qube', 'aie', 'reviews', '309', '310', 'abc123');
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(join(evidenceDir, 'code-quality.json'), `${JSON.stringify({
      version: 1,
      issueNumber: 309,
      prNumber: 310,
      headSha: 'abc123',
      profile: 'local-focused',
      adapter: 'local-host',
      lane: 'code-quality',
      ...accepted.evidence,
    }, null, 2)}\n`);
    const reloaded = readCurrentHeadLaneEvidence(repoRoot, 309, 310, 'abc123', 'code-quality');
    assert.equal(reloaded.runnerProvenance.resultDecodeDiagnostic, 'cursor-bounded-preface-normalized');
    const trustedPath = writeTrustedRoutedProvenance(repoRoot, 309, 310, 'abc123', reloaded);
    assert.equal(JSON.parse(readFileSync(trustedPath, 'utf8')).resultDecodeDiagnostic, 'cursor-bounded-preface-normalized');
  });

  it('fails closed in a separate Cursor production-path probe for ambiguous, trailing, stale, and wrong-lane results', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-cursor-negative-probe-'));
    const cursorInput = {
      ...reviewInput(repoRoot, 'cursor'),
      transport: 'acp',
      transportModel: 'grok-4.6[effort=high,fast=true]',
      resolveExecutable: async () => 'cursor-agent.exe',
    };

    const ambiguous = await runModelReview({
      ...cursorInput,
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: cursorEnvelope(`${JSON.stringify(laneResult())} ${JSON.stringify(laneResult())}`),
      }),
    });
    assert.equal(ambiguous.evidence, null);
    assert.equal(ambiguous.reasonCode, 'model-route-result-decode');

    const trailing = await runModelReview({
      ...cursorInput,
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: cursorEnvelope(`${JSON.stringify(laneResult())} trailing`),
      }),
    });
    assert.equal(trailing.evidence, null);
    assert.equal(trailing.reasonCode, 'model-route-result-decode');
    assert.match(trailing.error, /^cursor-result-trailing-output Raw output:/);

    const wrongHead = laneResult();
    wrongHead.headSha = 'stale-head';
    const stale = await runModelReview({
      ...cursorInput,
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: cursorEnvelope(JSON.stringify(wrongHead)),
      }),
    });
    assert.equal(stale.evidence, null);
    assert.equal(stale.reasonCode, 'model-route-contract-mismatch');

    const wrongLane = laneResult();
    wrongLane.lane = 'security';
    const mismatched = await runModelReview({
      ...cursorInput,
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: cursorEnvelope(JSON.stringify(wrongLane)),
      }),
    });
    assert.equal(mismatched.evidence, null);
    assert.equal(mismatched.reasonCode, 'model-route-contract-mismatch');
  });

  it('classifies a Codex policy-blocked git inspection as a host fault, not a contract mismatch', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-codex-policy-'));
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 1,
        stderr: 'rejected: blocked by policy\ngit rev-parse HEAD',
        timedOut: false,
        stdinDelivered: true,
        stdout: '',
      }),
    });
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-policy-blocked');
    assert.match(result.error, /fails over to the configured second host/);
  });

  it('does not treat review prose that quotes a policy block as a host fault', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-grok-policy-quote-'));
    const quoted = {
      ...laneResult(),
      summary: 'The host reported rejected: blocked by policy for git rev-parse on a prior Codex run; this Grok lane inspected the checkout.',
    };
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify(quoted), sessionId: 'grok-session' }),
      }),
    });
    assert.equal(result.reasonCode, null);
    assert.notEqual(result.evidence, null);
    assert.equal(result.evidence.status, 'passed');
  });

  it('does not treat policy text in successful command output as a host fault', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-codex-policy-source-'));
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 'codex-source' }),
          JSON.stringify({
            type: 'item.completed',
            item: {
              type: 'command_execution',
              exit_code: 0,
              aggregated_output: 'diff output documents a prior blocked by policy failure',
            },
          }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } }),
        ].join('\n'),
      }),
    });
    assert.equal(result.reasonCode, null);
    assert.notEqual(result.evidence, null);
    assert.equal(result.evidence.status, 'passed');
  });

  it('repeats the coverage consistency check immediately before terminal output', () => {
    const prompt = buildModelReviewPrompt(reviewInput('C:\\repo'));
    assert.match(prompt, /--- EXACT QUBE LANE PROMPT END ---\nFINAL OUTPUT CHECK:/);
    assert.match(prompt, /coverage area with one or more findings must use status "finding"/);
    assert.ok(prompt.endsWith('emit exactly one terminal JSON object.'));
  });

  it('does not treat policy-matching source text from a failed inspection command as a host fault', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-codex-policy-regex-'));
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 'codex-policy-regex' }),
          JSON.stringify({
            type: 'item.completed',
            item: {
              type: 'command_execution',
              exit_code: 1,
              aggregated_output: '721: return /blocked by policy|rejected:\\s*blocked/i.test(inspectionPolicyHaystack(result));',
            },
          }),
          JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'ok' } }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } }),
        ].join('\n'),
      }),
    });
    assert.equal(result.reasonCode, null);
    assert.notEqual(result.evidence, null);
  });

  it('rejects a structured failed command that reports a policy block', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-codex-policy-command-'));
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 'codex-policy-command' }),
          JSON.stringify({
            type: 'item.completed',
            item: {
              type: 'command_execution',
              exit_code: 1,
              aggregated_output: 'rejected: blocked by policy\ngit diff HEAD',
            },
          }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } }),
        ].join('\n'),
      }),
    });
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-policy-blocked');
  });

  it('does not accept a schema-valid Codex verdict when the host blocked git inspection', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-codex-policy-valid-'));
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: 'rejected: blocked by policy\ngit diff HEAD',
        timedOut: false,
        stdinDelivered: true,
        stdout: `${JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread' })}\n${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } })}\n`,
      }),
    });
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-policy-blocked');
  });

  it('accepts a Codex lane that inspected git and returned a terminal verdict', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-codex-git-ok-'));
    const inspected = {
      ...laneResult(),
      commands: ['git rev-parse HEAD', 'git diff'],
      artifacts: [
        { kind: 'command', path: 'command:git rev-parse HEAD', sha256: null },
        { kind: 'command', path: 'command:git diff', sha256: null },
      ],
    };
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: `${JSON.stringify({ type: 'thread.started', thread_id: 'codex-git' })}\n${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'abc123' } })}\n${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'diff' } })}\n${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(inspected) } })}\n`,
      }),
    });
    assert.equal(result.error, null);
    assert.equal(result.reasonCode, null);
    assert.notEqual(result.evidence, null);
    assert.equal(result.evidence.status, 'passed');
    assert.deepEqual(result.evidence.commands, ['git rev-parse HEAD', 'git diff']);
  });

  it('routes Grok through a private prompt file and injects trusted provenance', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-model-route-'));
    const input = reviewInput(repoRoot, 'grok-build');
    let capturedPromptPath = null;
    let capturedArgs = null;

    const result = await runModelReview({
      ...input,
      resolveExecutable: async () => 'grok.exe',
      runProcess: async invocation => {
        capturedPromptPath = invocation.promptPath;
        capturedArgs = invocation.args;
        assert.equal(invocation.stdin, null);
        assert.equal(existsSync(invocation.promptPath), true);
        assert.match(readFileSync(invocation.promptPath, 'utf8'), /INSPECT EXACT LANE PROMPT/);
        assert.equal(invocation.args.some(arg => arg.includes('INSPECT EXACT LANE PROMPT')), false);
        const pending = { ...laneResult(), status: 'pending', recommendation: 'pending', summary: 'Inspection in progress.' };
        return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: `${JSON.stringify(pending)}\n${JSON.stringify(laneResult())}`, sessionId: 'grok-session' }) };
      },
    });

    assert.equal(result.error, null);
    assert.equal(result.evidence.runnerProvenance.host, 'grok-build');
    assert.deepEqual(result.evidence.runnerProvenance.route, {
      source: 'configured',
      selected: { host: 'grok-build', model: 'grok-4.5', effort: null, tier: 'review' },
      executed: { host: 'grok-build', requestedModel: 'grok-4.5', transportModel: null, reportedModel: null, modelSource: 'configured', effort: null, tier: 'review', transport: null },
      reason: null,
      substitutions: [],
      degradedReviewerSeparation: false,
    });
    assert.equal(result.evidence.runnerProvenance.isolation, 'read-only');
    assert.equal(result.evidence.runnerProvenance.sessionId, 'grok-session');
    assert.equal(result.evidence.promptStack[0].id, 'review-lanes/code-quality');
    assert.ok(capturedArgs.includes('dontAsk'));
    assert.equal(capturedArgs[capturedArgs.indexOf('--sandbox') + 1], process.platform === 'darwin' ? 'read-only' : 'strict');
    assert.ok(capturedArgs.includes('--no-plan'));
    assert.ok(capturedArgs.includes('Bash(*)'));
    assert.ok(capturedArgs.includes('Edit'));
    assert.ok(capturedArgs.includes('Read(.qube/aie/reviews/**)'));
    assert.equal(capturedArgs.includes('plan'), false);
    assert.ok(capturedArgs.includes('--no-subagents'));
    assert.ok(capturedArgs.includes('--disable-web-search'));
    assert.equal(capturedArgs[capturedArgs.indexOf('--output-format') + 1], 'json');
    const rulesIndex = capturedArgs.indexOf('--rules');
    assert.ok(rulesIndex >= 0);
    const rulesValue = capturedArgs[rulesIndex + 1];
    const schemaStart = rulesValue.indexOf('{');
    assert.ok(schemaStart >= 0);
    const schema = JSON.parse(rulesValue.slice(schemaStart));
    assert.equal(schema.properties.issueNumber.const, 309);
    assert.equal(schema.properties.lane.const, 'code-quality');
    assert.equal(schema.properties.artifacts.minItems, 1);
    assert.equal(existsSync(capturedPromptPath), false);
  });

  it('prefers a valid Grok structured result over provisional text objects', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-grok-structured-'));
    const provisional = { issueNumber: 309, prNumber: 310, headSha: 'abc123', lane: 'code-quality', status: 'pending', recommendation: 'pending', blockers: [], findings: [] };
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({ text: `${JSON.stringify(provisional)}${JSON.stringify(provisional)}`, structuredOutput: laneResult(), sessionId: 'grok-structured' }),
      }),
    });

    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'passed');
    assert.equal(result.evidence.runnerProvenance.sessionId, 'grok-structured');

    const wrongHead = { ...laneResult(), headSha: 'stale-head' };
    const rejected = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify(laneResult()), structuredOutput: wrongHead, sessionId: 'grok-stale-structured' }),
      }),
    });
    assert.equal(rejected.evidence, null);
    assert.equal(rejected.reasonCode, 'model-route-contract-mismatch');
  });

  it('executes the exact probed Cursor transport model and records fallback provenance', { skip: process.platform !== 'win32' }, async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-cursor-transport-'));
    let capturedArgs = null;
    const selectedPlan = {
      ...reviewInput(repoRoot, 'cursor').plan,
      model: 'cursor-grok-4.6-high',
    };
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'cursor'),
      selectedPlan,
      transport: 'acp',
      transportModel: 'grok-4.6[effort=high,fast=true]',
      routeSource: 'fallback',
      routeReasonCode: 'model-route-model-unsupported',
      plan: {
        ...reviewInput(repoRoot, 'cursor').plan,
        model: 'cursor-grok-4.6-high-fast',
        substitution: 'The preferred Cursor model is incompatible with ACP; used the compatible Cursor route.',
      },
      resolveExecutable: async () => 'cursor.exe',
      runProcess: async invocation => {
        capturedArgs = invocation.args;
        return {
          exitCode: 0,
          stderr: '',
          timedOut: false,
          stdinDelivered: true,
          stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(laneResult()), session_id: 'cursor-session' }),
        };
      },
    });

    assert.equal(result.error, null);
    assert.deepEqual(capturedArgs.slice(0, 5), [
      '--acp-review',
      '--model',
      'grok-4.6[effort=high,fast=true]',
      '--requested-model',
      'cursor-grok-4.6-high-fast',
    ]);
    assert.equal(result.evidence.runnerProvenance.route.source, 'fallback');
    assert.equal(result.evidence.runnerProvenance.route.selected.model, 'cursor-grok-4.6-high');
    assert.equal(result.evidence.runnerProvenance.route.executed.requestedModel, 'cursor-grok-4.6-high-fast');
    assert.equal(result.evidence.runnerProvenance.route.executed.transport, 'acp');
    assert.equal(result.evidence.runnerProvenance.route.executed.transportModel, 'grok-4.6[effort=high,fast=true]');
    assert.equal(result.evidence.runnerProvenance.route.executed.modelSource, 'transport-resolved');
    assert.equal(result.evidence.runnerProvenance.route.reason.code, 'model-route-model-unsupported');
    assert.deepEqual(result.evidence.runnerProvenance.route.substitutions.map(entry => entry.kind), ['route', 'model']);
  });

  it('redacts model-derived evidence before persistence or publication', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-model-route-redact-'));
    const reviewedPath = 'products/aie/docs/M4-init-agent-instructions-and-make-it-so.md';
    mkdirSync(dirname(join(repoRoot, reviewedPath)), { recursive: true });
    writeFileSync(join(repoRoot, reviewedPath), 'Reviewed documentation.\n');
    const token = (...parts) => parts.join('');
    const tokens = [
      token('gh', 'p_', 'abcdefghijklmnopqrstuvwxyz123456'),
      token('s', 'k-proj-', 'abcdefghijklmnopqrstuvwxyz123456'),
      token('xa', 'i-', 'abcdefghijklmnopqrstuvwxyz123456'),
      token('gl', 'pat-', 'abcdefghijklmnopqrstuvwxyz123456'),
      token('np', 'm_', 'abcdefghijklmnopqrstuvwxyz123456'),
      token('xo', 'xb-', '1234567890-abcdefghijklmnopqrstuvwxyz'),
      token('AI', 'za', 'abcdefghijklmnopqrstuvwxyz1234567890'),
      token('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
      token('ey', 'Jabcdefghijk', '.abcdefghijklmnop.abcdefghijklmnop'),
    ];
    const body = laneResult();
    body.status = 'needs-work';
    body.severity = 'high';
    body.recommendation = 'request-changes';
    body.summary = `Summary ${tokens[0]} ${tokens[1]}`;
    body.blockers = [`Blocker ${tokens[2]}`, 'client_secret=lowercase-punctuation_secret-value'];
    body.findings = [{ severity: 'advisory', message: `Message ${tokens[3]}`, suggestion: `Suggestion ${tokens[4]}`, location: { path: `source-${tokens[5]}.ts` } }];
    body.artifacts = [
      { kind: 'source', path: reviewedPath, sha256: null },
      { kind: 'command', path: `command:inspect ${reviewedPath}`, sha256: null },
    ];
    body.commands = [`command ${tokens[6]}`, `cat ${reviewedPath}`];
    body.surfaces = [`surface ${tokens[7]}`];
    body.contextReviewed = [
      { kind: 'doc', source: reviewedPath, trust: 'local-evidence', freshness: 'current' },
      { kind: 'diff', source: `source ${tokens[8]}`, trust: 'local-evidence', freshness: 'current' },
    ];
    body.toolsUsed = ['tool password="lowercase-secret-value"'];
    body.coverage = [{ area: 'code-quality', status: 'finding' }];
    body.completeness = 'Complete -----BEGIN PRIVATE KEY-----\nprivate-key-material\n-----END PRIVATE KEY-----';
    body.preconditions = ['Precondition auth_token=lowercase-secret-value'];

    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: 'redacted' }) }),
    });

    assert.equal(result.error, null);
    const serialized = JSON.stringify(result.evidence);
    for (const token of tokens) assert.doesNotMatch(serialized, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(serialized, /lowercase-secret-value|private-key-material/);
    assert.match(serialized, /\[REDACTED\]/);
    assert.equal(result.evidence.artifacts[0].path, reviewedPath);
    assert.match(result.evidence.artifacts[1].path, /\[REDACTED\]\.md/);
    assert.equal(result.evidence.contextReviewed[0].source, reviewedPath);
    assert.match(result.evidence.commands[1], /\[REDACTED\]\.md/);
  });

  it('drops findings copied from the routed spawn prompt', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-model-route-prompt-fragment-'));
    const body = laneResult();
    body.severity = 'low';
    body.coverage = [{ area: 'code-quality', status: 'finding' }];
    body.findings = [
      { id: 'Cursor ACP review capability boundary: use only repository reads.', severity: 'advisory', message: 'Copied identifier.', location: null },
      { id: 'PROMPT-2', severity: 'advisory', message: 'Copied path.', location: { path: 'Do not request shell or terminal commands during review.' } },
      { id: 'PROMPT-3', severity: 'advisory', message: 'Do not emit JSON progress, pending envelopes, or interim verdicts.', location: null },
    ];
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ structuredOutput: body, sessionId: 'prompt-fragments' }) }),
    });

    assert.equal(result.error, null);
    assert.deepEqual(result.evidence.findings, []);
  });

  it('accepts a confidence-bearing advisory and preserves confidence into routed evidence', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-model-route-confidence-'));
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    writeFileSync(join(repoRoot, 'src', 'parser.ts'), Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n'));
    const body = laneResult();
    body.status = 'needs-work';
    body.severity = 'high';
    body.recommendation = 'request-changes';
    body.blockers = ['Fix the unchecked parser bound.'];
    body.findings = [
      { severity: 'blocking', message: 'Fix the unchecked parser bound.', location: { path: 'src/parser.ts', line: 12 }, confidence: 0.8 },
      { severity: 'advisory', message: 'Prefer the shared helper.', location: { path: 'src/parser.ts', line: 20 }, confidence: 0.3 },
    ];
    body.coverage = [{ area: 'code-quality', status: 'finding' }];

    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: 'confidence' }) }),
    });

    assert.equal(result.error, null);
    assert.ok(result.evidence, 'a confidence-bearing result must be accepted, not rejected whole');
    const byMessage = Object.fromEntries(result.evidence.findings.map(finding => [finding.message, finding.confidence]));
    assert.equal(byMessage['Fix the unchecked parser bound.'], 0.8, 'confidence must survive into routed evidence for the confidence-ranked cap');
    assert.equal(byMessage['Prefer the shared helper.'], 0.3);
  });

  it('rejects an out-of-range confidence without discarding the lane silently', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-model-route-confidence-bad-'));
    const body = laneResult();
    body.findings = [{ severity: 'advisory', message: 'Out-of-range confidence.', location: { path: 'src/parser.ts', line: 4 }, confidence: 1.5 }];

    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: 'bad-confidence' }) }),
    });

    assert.equal(result.evidence, null, 'an out-of-range confidence must fail the lane closed, not coerce silently');
  });

  it('fails closed on malformed or incomplete routed output', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-model-route-bad-'));
    const malformed = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: '{"type":"item.completed","item":{"type":"agent_message","text":"not-json"}}\n' }),
    });
    assert.equal(malformed.evidence, null);
    assert.equal(malformed.reasonCode, 'model-route-malformed-json');

    const malformedProgress = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: [
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'not-json' } }),
          JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'ok' } }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } }),
        ].join('\n'),
      }),
    });
    assert.equal(malformedProgress.error, null);
    assert.equal(malformedProgress.evidence.status, 'passed', 'transient host prose must not become lane evidence');

    const multipleCodexMessages = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: `${JSON.stringify({ type: 'thread.started', thread_id: 'multiple-codex' })}\n${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } })}\n${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } })}\n`,
      }),
    });
    assert.equal(multipleCodexMessages.evidence, null);
    assert.equal(multipleCodexMessages.reasonCode, 'model-route-multiple-terminal');

    const codexProgress = {
      ...laneResult(),
      status: 'pending',
      severity: 'none',
      recommendation: 'pending',
      summary: 'Inspection in progress.',
      blockers: [],
      findings: [],
    };
    const codexProgressThenFinal = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 'codex-progress' }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(codexProgress) } }),
          JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'ok' } }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } }),
        ].join('\n'),
      }),
    });
    assert.equal(codexProgressThenFinal.error, null);
    assert.equal(codexProgressThenFinal.evidence.status, 'passed');

    const attestedProgress = {
      ...laneResult(),
      status: 'inconclusive',
      severity: 'none',
      recommendation: 'inconclusive',
      summary: 'Review not started.',
      blockers: [],
      findings: [],
      coverage: [{ area: 'code-quality', status: 'not-inspected' }],
      completeness: 'Not inspected.',
    };
    const secondAttestedProgress = {
      ...attestedProgress,
      summary: 'Review continues; the delta is limited to a test and no performance finding has been established.',
      completeness: 'Delta inspection is in progress; changed test and directly invoked production probe code have been read. Focused verification remains.',
    };
    const attestedProgressThenFinal = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: [
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(attestedProgress) } }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(secondAttestedProgress) } }),
          JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'ok' } }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } }),
        ].join('\n'),
      }),
    });
    assert.equal(attestedProgressThenFinal.error, null);
    assert.equal(attestedProgressThenFinal.evidence.status, 'passed');

    const substantiveInconclusive = {
      ...attestedProgress,
      summary: 'Review not complete because the dependency contract could not be inspected.',
      completeness: 'Inspection not yet complete because the dependency source was unavailable.',
    };
    const inconclusiveThenFinal = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: [
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(substantiveInconclusive) } }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } }),
        ].join('\n'),
      }),
    });
    assert.equal(inconclusiveThenFinal.reasonCode, 'model-route-multiple-terminal');

    const multipleFinalObjects = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({ text: `${JSON.stringify(laneResult())}\n${JSON.stringify(laneResult())}`, sessionId: 'multiple' }),
      }),
    });
    assert.equal(multipleFinalObjects.evidence, null);
    assert.equal(multipleFinalObjects.reasonCode, 'model-route-multiple-terminal');

    const progressThenFinal = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({
          text: `${JSON.stringify({
            issueNumber: 309,
            prNumber: 310,
            headSha: 'abc123',
            lane: 'code-quality',
            status: 'pending',
            severity: 'none',
            recommendation: 'pending',
            summary: 'Inspection in progress.',
            blockers: [],
            findings: [],
            artifacts: [{ kind: 'progress', path: 'command:pending', sha256: null }],
            commands: [],
            surfaces: [],
            contextReviewed: [{ kind: 'diff', source: 'lane-prompt-bundle', trust: 'untrusted-task-input', freshness: 'current' }],
            toolsUsed: [],
            completeness: 'Progress snapshot only.',
            preconditions: [],
          })}${JSON.stringify(laneResult())}`,
          sessionId: 'progress-then-final',
        }),
      }),
    });
    assert.equal(progressThenFinal.error, null);
    assert.equal(progressThenFinal.evidence.status, 'passed');

    const contradictoryPending = { ...laneResult(), status: 'pending', recommendation: 'pending', blockers: ['Contradictory blocker.'] };
    const contradictorySequence = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({ text: `${JSON.stringify(contradictoryPending)}\n${JSON.stringify(laneResult())}`, sessionId: 'contradictory' }),
      }),
    });
    assert.equal(contradictorySequence.evidence, null);
    assert.equal(contradictorySequence.reasonCode, 'model-route-contract-mismatch');

    const nonterminalFinal = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify(codexProgress), sessionId: 'pending-final' }),
      }),
    });
    assert.equal(nonterminalFinal.evidence, null);
    assert.equal(nonterminalFinal.reasonCode, 'model-route-nonterminal-result');

    const missingDigest = laneResult();
    delete missingDigest.artifacts[0].sha256;
    const missingDigestResult = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(missingDigest), sessionId: 'missing-digest' }) }),
    });
    assert.equal(missingDigestResult.evidence, null);
    assert.equal(missingDigestResult.reasonCode, 'model-route-contract-mismatch');

    const incompleteResult = laneResult();
    incompleteResult.artifacts = [];
    const incomplete = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(incompleteResult), sessionId: 'bad' }) }),
    });
    assert.equal(incomplete.evidence, null);
    assert.equal(incomplete.reasonCode, 'model-route-contract-mismatch');

    const mismatchedResult = laneResult();
    mismatchedResult.lane = 'security';
    const mismatched = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(mismatchedResult), sessionId: 'wrong-lane' }) }),
    });
    assert.equal(mismatched.evidence, null);
    assert.equal(mismatched.reasonCode, 'model-route-contract-mismatch');

    const falseSuccess = laneResult();
    falseSuccess.findings = [{ severity: 'blocking', message: 'Fix the false-success path.' }];
    const blockingPassed = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(falseSuccess), sessionId: 'false-success' }) }),
    });
    assert.equal(blockingPassed.evidence, null);
    assert.equal(blockingPassed.reasonCode, 'model-route-contract-mismatch');

    const blockersApproved = laneResult();
    blockersApproved.blockers = ['This result cannot be approved.'];
    const approvedWithBlockers = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(blockersApproved), sessionId: 'blockers-approved' }) }),
    });
    assert.equal(approvedWithBlockers.evidence, null);
    assert.equal(approvedWithBlockers.reasonCode, 'model-route-contract-mismatch');
  });

  it('classifies timeout and authentication failures without returning raw model output', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-model-route-fail-'));
    const timedOut = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({ exitCode: 1, stderr: '', stdout: '', timedOut: true, stdinDelivered: true }),
    });
    assert.equal(timedOut.reasonCode, 'model-route-timeout');

    const auth = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 1, stderr: 'login required token abcdefghijklmnopqrstuvwxyz1234567890', stdout: '', timedOut: false, stdinDelivered: true }),
    });
    assert.equal(auth.reasonCode, 'model-route-authentication');
    assert.doesNotMatch(auth.error, /abcdefghijklmnopqrstuvwxyz/);
  });

  it('classifies missing hosts, rejected models, and generic non-zero exits', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-model-route-errors-'));
    const missingHost = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => { throw new Error('grok executable was not found'); },
    });
    assert.equal(missingHost.reasonCode, 'model-route-unavailable');

    const rejectedModel = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 2, stderr: 'configured model is unavailable', stdout: '', timedOut: false, stdinDelivered: true }),
    });
    assert.equal(rejectedModel.reasonCode, 'model-route-model-unavailable');

    const cursorMismatch = await runModelReview({
      ...reviewInput(repoRoot, 'cursor'),
      transport: 'acp',
      transportModel: 'grok-4.6[effort=high,fast=true]',
      plan: { ...reviewInput(repoRoot, 'cursor').plan, model: 'cursor-grok-4.6-high-fast' },
      resolveExecutable: async () => 'cursor.exe',
      runProcess: async () => ({
        exitCode: 1,
        stderr: 'Cursor model compatibility failed: requested cursor-grok-4.6-high-fast; transport acp; probed value unavailable.',
        stdout: '',
        timedOut: false,
        stdinDelivered: true,
      }),
    });
    assert.equal(cursorMismatch.reasonCode, 'model-route-model-unsupported');
    assert.match(cursorMismatch.error, /Cursor model compatibility failed/);

    const nonZero = await runModelReview({
      ...reviewInput(repoRoot, 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({ exitCode: 17, stderr: 'runner stopped', stdout: '', timedOut: false, stdinDelivered: true }),
    });
    assert.equal(nonZero.reasonCode, 'model-route-process-failed');
    assert.match(nonZero.error, /code 17/);

    const untrustedReviewText = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 1, stderr: 'runner stopped', stdout: 'The configured model validation appears unavailable in reviewed code.', timedOut: false, stdinDelivered: true }),
    });
    assert.equal(untrustedReviewText.reasonCode, 'model-route-process-failed');
  });

  it('rejects checkout drift, incomplete prompt delivery, and permissively malformed evidence', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-model-route-strict-'));
    const checkoutMismatch = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveHead: async () => 'different-head',
      resolveExecutable: async () => 'grok.exe',
    });
    assert.equal(checkoutMismatch.reasonCode, 'model-route-checkout-mismatch');

    const checkoutStates = ['before', 'after'];
    const checkoutContentsChanged = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveCheckoutState: async () => checkoutStates.shift(),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(laneResult()), sessionId: 'drift' }) }),
    });
    assert.equal(checkoutContentsChanged.reasonCode, 'model-route-checkout-mismatch');
    assert.match(checkoutContentsChanged.error, /contents changed/);

    let monitorClosed = false;
    const watchedChange = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      watchCheckout: () => ({
        close: () => { monitorClosed = true; },
        violation: () => 'ignored-cache/large.bin',
      }),
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(laneResult()), sessionId: 'watched-drift' }) }),
    });
    assert.equal(watchedChange.reasonCode, 'model-route-checkout-mismatch');
    assert.match(watchedChange.error, /ignored-cache\/large\.bin/);
    assert.equal(monitorClosed, true);

    const promptFailure = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: 'EPIPE', stdout: '', timedOut: false, stdinDelivered: false }),
    });
    assert.equal(promptFailure.reasonCode, 'model-route-prompt-delivery');

    const invalid = laneResult();
    invalid.severity = 'surprising';
    invalid.artifacts = [{}];
    const malformedEvidence = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(invalid), sessionId: 'invalid' }) }),
    });
    assert.equal(malformedEvidence.reasonCode, 'model-route-contract-mismatch');

    const untrustedDigest = laneResult();
    untrustedDigest.artifacts = [{ kind: 'source', path: 'tracked.txt', sha256: '0'.repeat(64) }];
    writeFileSync(join(repoRoot, 'tracked.txt'), 'trusted bytes');
    const normalizedEvidence = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(untrustedDigest), sessionId: 'untrusted-digest' }) }),
    });
    assert.equal(normalizedEvidence.reasonCode, null);
    assert.equal(normalizedEvidence.evidence.artifacts[0].sha256, null);

    const directoryArtifact = laneResult();
    mkdirSync(join(repoRoot, 'artifact-directory'));
    directoryArtifact.artifacts = [{ kind: 'source', path: 'artifact-directory', sha256: null }];
    const directoryEvidence = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(directoryArtifact), sessionId: 'directory' }) }),
    });
    assert.equal(directoryEvidence.reasonCode, 'model-route-contract-mismatch');
  });

  it('detects content changes when a tracked file was already dirty', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-checkout-content-'));
    execFileSync('git', ['init', '--quiet', repoRoot]);
    execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'QUBE Test']);
    writeFileSync(join(repoRoot, 'tracked.txt'), 'committed\n');
    execFileSync('git', ['-C', repoRoot, 'add', 'tracked.txt']);
    execFileSync('git', ['-C', repoRoot, 'commit', '--quiet', '-m', 'fixture']);
    writeFileSync(join(repoRoot, 'tracked.txt'), 'dirty before review\n');
    const before = await resolveModelReviewCheckoutState(repoRoot);
    writeFileSync(join(repoRoot, 'tracked.txt'), 'changed during review\n');
    const after = await resolveModelReviewCheckoutState(repoRoot);
    assert.notEqual(after, before);
  });

  it('ignores review input diff files that parallel lanes write and remove', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-checkout-review-input-'));
    execFileSync('git', ['init', '--quiet', repoRoot]);
    writeFileSync(join(repoRoot, 'tracked.txt'), 'committed\n');
    const before = await resolveModelReviewCheckoutState(repoRoot);
    const folder = join(repoRoot, '.qube', 'aie', 'review-input', 'other-lane');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, '0000.diff'), 'diff\n');
    assert.equal(await resolveModelReviewCheckoutState(repoRoot), before);
    writeFileSync(join(repoRoot, 'other.txt'), 'changed during review\n');
    assert.notEqual(await resolveModelReviewCheckoutState(repoRoot), before);
  });

  it('detects a tracked file that is modified and restored during review', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-checkout-restored-'));
    execFileSync('git', ['init', '--quiet', repoRoot]);
    execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'QUBE Test']);
    const trackedFile = join(repoRoot, 'tracked.txt');
    writeFileSync(trackedFile, 'committed\n');
    execFileSync('git', ['-C', repoRoot, 'add', 'tracked.txt']);
    execFileSync('git', ['-C', repoRoot, 'commit', '--quiet', '-m', 'fixture']);
    const committedMtime = statSync(trackedFile).mtime;
    const monitor = watchModelReviewCheckout(repoRoot);
    try {
      writeFileSync(trackedFile, 'transient change\n');
      await new Promise(resolve => setTimeout(resolve, 100));
      writeFileSync(trackedFile, 'committed\n');
      utimesSync(trackedFile, committedMtime, committedMtime);
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.match(monitor.violation(), /tracked\.txt/);
    } finally {
      monitor.close();
    }
  });

  it('detects content changes inside ignored directories without scanning their contents', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-checkout-ignored-'));
    execFileSync('git', ['init', '--quiet', repoRoot]);
    execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'QUBE Test']);
    writeFileSync(join(repoRoot, '.gitignore'), '.env\nignored-cache/\n');
    writeFileSync(join(repoRoot, 'tracked.txt'), 'committed\n');
    execFileSync('git', ['-C', repoRoot, 'add', '.gitignore', 'tracked.txt']);
    execFileSync('git', ['-C', repoRoot, 'commit', '--quiet', '-m', 'fixture']);
    mkdirSync(join(repoRoot, 'ignored-cache'));
    mkdirSync(join(repoRoot, '.git', 'qube', 'aie', 'model-route'), { recursive: true });
    const ignoredFile = join(repoRoot, 'ignored-cache', 'large.bin');
    writeFileSync(ignoredFile, 'before\n');
    const monitor = watchModelReviewCheckout(repoRoot);
    try {
      writeFileSync(join(repoRoot, '.git', 'qube', 'aie', 'model-route', 'lane.json'), '{}\n');
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(monitor.violation(), null);
      const reviewEvidence = join(repoRoot, '.qube', 'aie', 'reviews', '668', '669', 'lane.json');
      mkdirSync(dirname(reviewEvidence), { recursive: true });
      writeFileSync(reviewEvidence, '{}\n');
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(monitor.violation(), null);
      writeFileSync(ignoredFile, 'after!\n');
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.match(monitor.violation(), /ignored-cache/);
    } finally {
      monitor.close();
    }
  });

  it('ignores the Umpire continuation lock but still detects other files under .qube', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-checkout-lock-'));
    execFileSync('git', ['init', '--quiet', repoRoot]);
    execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'QUBE Test']);
    writeFileSync(join(repoRoot, '.gitignore'), '.qube/\n');
    writeFileSync(join(repoRoot, 'tracked.txt'), 'committed\n');
    execFileSync('git', ['-C', repoRoot, 'add', '.gitignore', 'tracked.txt']);
    execFileSync('git', ['-C', repoRoot, 'commit', '--quiet', '-m', 'fixture']);
    const monitor = watchModelReviewCheckout(repoRoot);
    try {
      const locks = join(repoRoot, '.qube', 'aiu', 'locks');
      mkdirSync(locks, { recursive: true });
      writeFileSync(join(locks, 'continuation.lock'), '{}\n');
      writeFileSync(join(locks, 'continuation.lock.owner-1.stale'), '{}\n');
      rmSync(join(locks, 'continuation.lock'), { force: true });
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(monitor.violation(), null);
      writeFileSync(join(locks, 'other.lock'), '{}\n');
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.match(monitor.violation(), /other\.lock/);
    } finally {
      monitor.close();
    }
  });

  it('exempts exactly the paths the Umpire stop hook writes, in both separator forms', () => {
    const exempt = [
      '.qube/aiu', '.qube/aiu/locks', '.qube/aiu/state', '.qube/aiu/logs',
      '.qube/aiu/locks/continuation.lock',
      '.qube/aiu/locks/continuation.lock.0123abcd.stale',
      '.qube/aiu/state/continuation.json',
      '.qube/aiu/state/continuation.json.4242.1790000000000.tmp',
      '.qube/aiu/logs/continuation.jsonl',
      '.qube/aiu/logs/continuation.jsonl.1',
    ];
    for (const path of exempt) {
      assert.equal(isInternalReviewPath(path), true, path);
      assert.equal(isInternalReviewPath(path.replaceAll('/', '\\')), true, path.replaceAll('/', '\\'));
    }
    const counted = [
      '.qube/aiu/logs/other.jsonl',
      '.qube/aiu/logs/continuation.jsonl.2',
      '.qube/aiu/logs/continuation.jsonl.1/x',
      '.qube/aiu/state/continuation.json.bak',
      '.qube/aiu/state/host-activation/codex.json',
      '.qube/aiu/state/host-activation',
      '.qube/aiu/whip.json',
      '.qube/aiu/locks/other.lock',
      '.qube/aiu/logs/sub/continuation.jsonl',
      '.qube/aiu2/logs/continuation.jsonl',
    ];
    for (const path of counted) {
      assert.equal(isInternalReviewPath(path), false, path);
      assert.equal(isInternalReviewPath(path.replaceAll('/', '\\')), false, path.replaceAll('/', '\\'));
    }
  });

  it('ignores the hook continuation log during a monitored checkout', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-checkout-log-'));
    execFileSync('git', ['init', '--quiet', repoRoot]);
    execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'QUBE Test']);
    writeFileSync(join(repoRoot, '.gitignore'), '.qube/\n');
    writeFileSync(join(repoRoot, 'tracked.txt'), 'committed\n');
    execFileSync('git', ['-C', repoRoot, 'add', '.gitignore', 'tracked.txt']);
    execFileSync('git', ['-C', repoRoot, 'commit', '--quiet', '-m', 'fixture']);
    const monitor = watchModelReviewCheckout(repoRoot);
    try {
      const logs = join(repoRoot, '.qube', 'aiu', 'logs');
      const state = join(repoRoot, '.qube', 'aiu', 'state');
      mkdirSync(logs, { recursive: true });
      mkdirSync(state, { recursive: true });
      writeFileSync(join(logs, 'continuation.jsonl'), '{}\n');
      writeFileSync(join(state, 'continuation.json'), '{}\n');
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(monitor.violation(), null);
      writeFileSync(join(logs, 'other.jsonl'), '{}\n');
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.match(monitor.violation(), /other\.jsonl/);
    } finally {
      monitor.close();
    }
  });

  it('resolves an npm Windows command shim to its Node entrypoint without a shell', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aie-grok-shim-'));
    const script = join(root, 'node_modules', '@xai', 'grok', 'bin', 'grok.js');
    mkdirSync(join(root, 'node_modules', '@xai', 'grok', 'bin'), { recursive: true });
    writeFileSync(script, '');
    const shim = join(root, 'grok.cmd');
    writeFileSync(shim, '@ECHO off\r\nnode "%dp0%\\node_modules\\@xai\\grok\\bin\\grok.js" %*\r\n');

    const resolved = await resolveWindowsNodeShim(shim);
    assert.ok(resolved && typeof resolved === 'object');
    assert.equal(resolved.prefixArgs[0], script);
  });
});

describe('coverage attestation contract', () => {
  it('defaults expected coverage to the lane id only', () => {
    assert.deepEqual(expectedCoverageAreas({ lane: 'code-quality' }), ['code-quality']);
    const prompt = buildModelReviewPrompt({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-lane-coverage-'))),
      promptText: 'INSPECT EXACT LANE PROMPT',
    });
    assert.match(prompt, /Attest coverage for exactly these areas: code-quality\./);
    assert.equal(prompt.includes('multi-process-concurrency'), false);
  });

  function grokRun(body, coverageAreas) {
    return runModelReview({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-coverage-')), 'grok-build'),
      ...(coverageAreas ? { coverageAreas } : {}),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: 'coverage' }) }),
    });
  }

  it('rejects a result without the coverage attestation', async () => {
    const body = laneResult();
    delete body.coverage;
    const result = await grokRun(body);
    assert.notEqual(result.error, null);
    assert.equal(result.evidence, null);
  });

  it('rejects a result missing an expected coverage area', async () => {
    const body = laneResult();
    const result = await grokRun(body, ['truthful-state-transitions']);
    assert.notEqual(result.error, null);
    assert.equal(result.evidence, null);
  });

  it('normalizes a passed result with a not-inspected area to inconclusive', async () => {
    const body = laneResult();
    body.coverage = [{ area: 'code-quality', status: 'not-inspected' }];
    const result = await grokRun(body);
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'inconclusive');
    assert.notEqual(result.evidence.status, 'passed');
  });

  it('keeps findings reported against an all-clear attestation without passing', async () => {
    const body = laneResult();
    body.findings = [{ severity: 'advisory', message: 'Residual advisory.', suggestion: null, location: null }];
    body.coverage = [{ area: 'code-quality', status: 'clear' }];
    const result = await grokRun(body);
    assert.equal(result.error, null);
    assert.notEqual(result.evidence, null);
    assert.equal(result.evidence.status, 'inconclusive');
    assert.equal(result.evidence.findings.length, 1);
    assert.match(result.evidence.summary, /coverage-findings-inconsistent/);
  });

  it('accepts a complete attestation alongside several findings', async () => {
    const body = laneResult();
    body.findings = [
      { severity: 'advisory', message: 'First residual advisory.', suggestion: null, location: null },
      { severity: 'advisory', message: 'Second residual advisory.', suggestion: null, location: null },
    ];
    body.coverage = [
      { area: 'code-quality', status: 'finding' },
      { area: 'truthful-state-transitions', status: 'clear' },
    ];
    const result = await grokRun(body, ['truthful-state-transitions']);
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'passed');
    assert.equal(result.evidence.findings.length, 2);
  });
});

describe('nonterminal final results', () => {
  function grokFinal(body) {
    return runModelReview({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-nonterminal-')), 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: 'nonterminal-check' }) }),
    });
  }

  it('reports a pending progress object with missing keys as nonterminal and names the result-shape rule', async () => {
    const result = await grokFinal({ status: 'pending', summary: 'Still working' });
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-nonterminal-result');
    assert.match(result.error, /nonterminal status "pending"/);
    assert.match(result.error, /contract rule result-shape failed \(field: result\)/);
  });

  it('reports a pending result with mismatched coverage areas as nonterminal and names the coverage-areas-mismatch rule', async () => {
    const body = { ...laneResult(), status: 'pending', recommendation: 'pending', coverage: [] };
    const result = await grokFinal(body);
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-nonterminal-result');
    assert.match(result.error, /nonterminal status "pending"/);
    assert.match(result.error, /contract rule coverage-areas-mismatch failed \(field: coverage\)/);
  });

  it('reports a fully shaped pending result as nonterminal and names the status-value rule', async () => {
    const body = { ...laneResult(), status: 'pending', recommendation: 'pending' };
    const result = await grokFinal(body);
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-nonterminal-result');
    assert.match(result.error, /contract rule status-value failed \(field: status\)/);
  });

  it('keeps a terminal result with missing keys a contract mismatch', async () => {
    const body = Object.fromEntries(Object.entries(laneResult()).filter(([key]) => key !== 'artifacts' && key !== 'coverage'));
    const result = await grokFinal(body);
    assert.equal(body.status, 'passed');
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-contract-mismatch');
    assert.notEqual(result.reasonCode, 'model-route-nonterminal-result');
    assert.match(result.error, /contract rule result-shape failed \(field: result\)/);
    assert.doesNotMatch(result.error, /nonterminal/);
  });

  it('keeps a result whose status is not a string a contract mismatch', async () => {
    const shaped = await grokFinal({ ...laneResult(), status: 42 });
    assert.equal(shaped.evidence, null);
    assert.equal(shaped.reasonCode, 'model-route-contract-mismatch');
    assert.match(shaped.error, /contract rule status-value failed \(field: status\)/);
    assert.doesNotMatch(shaped.error, /nonterminal/);

    const unshaped = await grokFinal({ status: 42, summary: 'Still working' });
    assert.equal(unshaped.evidence, null);
    assert.equal(unshaped.reasonCode, 'model-route-contract-mismatch');
    assert.match(unshaped.error, /contract rule result-shape failed \(field: result\)/);
    assert.doesNotMatch(unshaped.error, /nonterminal/);
  });
});

describe('transient host message isolation', () => {
  it('ignores a transient pending object without coverage before an attested final result', async () => {
    const pending = { ...laneResult(), status: 'pending', recommendation: 'pending', summary: 'Inspection in progress.' };
    delete pending.coverage;
    const result = await runModelReview({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-interim-')), 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: `${JSON.stringify(pending)}\n${JSON.stringify(laneResult())}`, sessionId: 'grok-session' }) }),
    });
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'passed');
  });

  it('still rejects a final result without coverage when transient messages omit it', async () => {
    const pending = { ...laneResult(), status: 'pending', recommendation: 'pending', summary: 'Inspection in progress.' };
    delete pending.coverage;
    const final = laneResult();
    delete final.coverage;
    const result = await runModelReview({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-interim-')), 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: `${JSON.stringify(pending)}\n${JSON.stringify(final)}`, sessionId: 'grok-session' }) }),
    });
    assert.notEqual(result.error, null);
    assert.equal(result.evidence, null);
  });
});

describe('transient host coverage isolation', () => {
  it('ignores freeform coverage areas in transient messages', async () => {
    const pending = { ...laneResult(), status: 'pending', recommendation: 'pending', summary: 'Inspection in progress.', coverage: [{ area: 'made-up-area', status: 'clear' }] };
    const result = await runModelReview({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-interim2-')), 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: `${JSON.stringify(pending)}\n${JSON.stringify(laneResult())}`, sessionId: 'grok-session' }) }),
    });
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'passed');
  });
});

describe('review input for routes without shell', () => {
  it('gives a route without shell the changed-file list and diff paths without the Git and Node.js line', () => {
    const input = {
      ...reviewInput('C:\\repo', 'grok-build'),
      reviewInputFiles: [{ path: 'src/example.ts', added: 2, removed: 1, diffPath: '.qube/aie/review-input/test-run/0000.diff' }],
    };
    const prompt = buildModelReviewPrompt(input);
    assert.match(prompt, /You have no shell on this route/);
    assert.match(prompt, /Use Read and Grep/);
    assert.match(prompt, /src\/example\.ts \(\+2 -1\) -> \.qube\/aie\/review-input\/test-run\/0000\.diff/);
    assert.doesNotMatch(prompt, /Prefer Git and Node\.js/);
  });

  it('keeps the current inspection text for routes with shell', () => {
    for (const host of ['codex', 'claude-code']) {
      const prompt = buildModelReviewPrompt(reviewInput('C:\\repo', host));
      assert.match(prompt, /Prefer Git and Node\.js for portable file inspection/);
      assert.doesNotMatch(prompt, /You have no shell on this route/);
    }
  });

  it('keeps the prompt within a fixed bound for 300 changed files while every diff file is readable', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-review-input-large-'));
    const chunks = [];
    for (let index = 0; index < 300; index += 1) {
      const name = `src/file-${String(index).padStart(3, '0')}.ts`;
      chunks.push(`diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,2 +1,2 @@\n context\n-old line\n+new line ${'x'.repeat(200)}\n`);
    }
    const files = writeReviewInputFiles(repoRoot, 'large-run', chunks.join(''));
    assert.equal(files.length, 300);
    for (const file of files) {
      const content = readFileSync(join(repoRoot, file.diffPath), 'utf8');
      assert.match(content, /^\d+ \+new line/m);
    }
    const prompt = buildModelReviewPrompt({ ...reviewInput(repoRoot, 'grok-build'), reviewInputFiles: files });
    assert.ok(prompt.length < 50_000, `prompt was ${prompt.length} characters`);
    assert.equal(parseDiffByFile(chunks.join('')).length, 300);
  });

  it('makes a lane that leaves changed files unread inconclusive and names them', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-review-input-unread-'));
    const reviewInputFiles = [
      { path: 'src/read.ts', added: 1, removed: 0, diffPath: '.qube/aie/review-input/test-run/0000.diff' },
      { path: 'src/unread.ts', added: 1, removed: 0, diffPath: '.qube/aie/review-input/test-run/0001.diff' },
    ];
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      reviewInputFiles,
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify({ ...laneResult(), surfaces: [reviewInputFiles[0].diffPath] }), sessionId: 'grok-session' }),
      }),
    });
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'inconclusive');
    assert.deepEqual(result.evidence.notInspected, ['src/unread.ts']);
    assert.match(result.evidence.summary, /did not read: src\/unread\.ts/);
    assert.deepEqual(notInspectedFiles([{ lanes: [result.evidence] }]), ['src/unread.ts']);
    const nextAction = computePrGateNextAction({
      shipReady: false,
      twoRoundMergeMet: false,
      hostRequestRecorded: false,
      inconclusiveLanes: ['code-quality'],
      notInspectedFiles: notInspectedFiles([{ lanes: [result.evidence] }]),
      prNumber: 310,
      fallback: 'rerun',
    });
    assert.match(nextAction, /^Rerun `aie pr gate 310`: the gate runs the lane again and continues it/);
    assert.match(nextAction, /src\/unread\.ts/);
    assert.doesNotMatch(nextAction, /split|smaller/i);
  });

  it('keeps a full-review lane that reads every diff file passed with no not-inspected files', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-review-input-read-all-'));
    const reviewInputFiles = [
      { path: 'src/read.ts', added: 1, removed: 0, diffPath: '.qube/aie/review-input/test-run/0000.diff' },
      { path: 'src/other.ts', added: 1, removed: 0, diffPath: '.qube/aie/review-input/test-run/0001.diff' },
    ];
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      reviewInputFiles,
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify({ ...laneResult(), surfaces: reviewInputFiles.map(file => file.diffPath) }), sessionId: 'grok-session' }) }),
    });
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'passed');
    assert.deepEqual(result.evidence.notInspected, []);
  });

  it('records the runner list in notInspected when the lane summary already says Not inspected', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-review-input-own-note-'));
    const reviewInputFiles = [
      { path: 'src/read.ts', added: 1, removed: 0, diffPath: '.qube/aie/review-input/test-run/0000.diff' },
      { path: 'src/unread.ts', added: 1, removed: 0, diffPath: '.qube/aie/review-input/test-run/0001.diff' },
    ];
    const ownNote = 'Not inspected: remaining files due to the turn limit.';
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      reviewInputFiles,
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify({ ...laneResult(), summary: `Partial review. ${ownNote}`, completeness: `Read one file. ${ownNote}`, surfaces: [reviewInputFiles[0].diffPath] }), sessionId: 'grok-session' }),
      }),
    });
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'inconclusive');
    assert.deepEqual(result.evidence.notInspected, ['src/unread.ts']);
    assert.deepEqual(notInspectedFiles([{ lanes: [result.evidence] }]), ['src/unread.ts']);
  });

  it('ignores Not inspected prose in lane text and never turns it into a split action or a file name', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'aie-review-input-prose-'));
    const ownNote = 'Not inspected: remaining files due to the turn limit.';
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({
        exitCode: 0,
        stderr: '',
        timedOut: false,
        stdinDelivered: true,
        stdout: JSON.stringify({ text: JSON.stringify({ ...laneResult(), status: 'inconclusive', recommendation: 'inconclusive', summary: `Ran out of turns. ${ownNote}`, completeness: ownNote, coverage: [{ area: 'code-quality', status: 'not-inspected' }] }), sessionId: 'grok-session' }),
      }),
    });
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'inconclusive');
    assert.deepEqual(result.evidence.notInspected, []);
    const files = notInspectedFiles([{ lanes: [{ ...result.evidence, notInspected: result.evidence.notInspected }] }]);
    assert.deepEqual(files, []);
    const nextAction = computePrGateNextAction({
      shipReady: false,
      twoRoundMergeMet: false,
      hostRequestRecorded: false,
      inconclusiveLanes: ['code-quality'],
      notInspectedFiles: files,
      prNumber: 310,
      fallback: 'rerun',
    });
    assert.doesNotMatch(nextAction, /Split the pull request/);
    assert.doesNotMatch(nextAction, /remaining files/);
  });

  it('prepares line-numbered diff files from git and lets a no-shell lane cite them without git', async () => {
    const repoRoot = cloneGitRepo('committed', 'aie-review-input-git-');
    writeFileSync(join(repoRoot, 'README.md'), 'fixture\nadded review line\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'change'], { cwd: repoRoot });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    let promptText = '';
    let diffContent = '';
    const gateInput = createGateReviewInput(repoRoot, 'origin/main', headSha);
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      reviewInputFiles: await gateInput.files(FULL_SCOPE),
      headSha,
      resolveHead: async () => headSha,
      resolveExecutable: async () => 'grok.exe',
      runProcess: async invocation => {
        promptText = readFileSync(invocation.promptPath, 'utf8');
        const match = /-> (\.qube\/aie\/review-input\/\S+\.diff)/.exec(promptText);
        assert.ok(match, 'prompt lists a diff file');
        diffContent = readFileSync(join(repoRoot, match[1]), 'utf8');
        const lane = { ...laneResult(), headSha, surfaces: [match[1]], toolsUsed: ['Read'], commands: [] };
        return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(lane), sessionId: 'grok-session' }) };
      },
    });
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'passed');
    assert.doesNotMatch(promptText, /Prefer Git and Node\.js/);
    assert.match(diffContent, /2 \+added review line/);
    gateInput.remove();
    assert.equal(existsSync(join(repoRoot, '.qube', 'aie', 'review-input')) && readdirSync(join(repoRoot, '.qube', 'aie', 'review-input')).length > 0, false);
  });

  function committedReviewInputRepo() {
    const repoRoot = cloneGitRepo('committed', 'aie-review-input-evidence-');
    writeFileSync(join(repoRoot, 'README.md'), 'fixture\nadded review line\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'change'], { cwd: repoRoot });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    return { repoRoot, headSha };
  }

  async function runCitingArtifacts(repoRoot, headSha, artifactsFor) {
    const gateInput = createGateReviewInput(repoRoot, 'origin/main', headSha);
    try {
      return await runModelReview({
        ...reviewInput(repoRoot, 'grok-build'),
        reviewInputFiles: await gateInput.files(FULL_SCOPE),
        headSha,
        resolveHead: async () => headSha,
        resolveExecutable: async () => 'grok.exe',
        runProcess: async invocation => {
          const match = /-> (\.qube\/aie\/review-input\/\S+\.diff)/.exec(readFileSync(invocation.promptPath, 'utf8'));
          assert.ok(match, 'prompt lists a diff file');
          const lane = { ...laneResult(), headSha, surfaces: [match[1]], toolsUsed: ['Read'], commands: [], artifacts: artifactsFor(match[1]) };
          return { exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(lane), sessionId: 'grok-session' }) };
        },
      });
    } finally {
      gateInput.remove();
    }
  }

  it('records a cited review input diff file as the changed repository file so evidence stays valid after the folder is removed', async () => {
    const { repoRoot, headSha } = committedReviewInputRepo();
    const result = await runCitingArtifacts(repoRoot, headSha, diffPath => [{ kind: 'diff', path: diffPath, sha256: null }]);
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'passed');
    assert.deepEqual(result.evidence.artifacts, [{ kind: 'diff', path: 'README.md', sha256: null }]);
    assert.equal(existsSync(join(repoRoot, '.qube', 'aie', 'review-input')) && readdirSync(join(repoRoot, '.qube', 'aie', 'review-input')).length > 0, false);
    assert.equal(laneArtifactViolation('code-quality', 'passed', result.evidence.artifacts, repoRoot), null);
  });

  it('still rejects a lane that cites a repository path missing at the head', async () => {
    const { repoRoot, headSha } = committedReviewInputRepo();
    const result = await runCitingArtifacts(repoRoot, headSha, diffPath => [
      { kind: 'diff', path: diffPath, sha256: null },
      { kind: 'file', path: 'src/missing.ts', sha256: null },
    ]);
    assert.equal(result.evidence, null);
    assert.match(result.error, /artifact-path-unsafe/);
  });

  it('rejects a lane that cites a review input path QUBE did not write in that invocation', async () => {
    const { repoRoot, headSha } = committedReviewInputRepo();
    const foreign = join(repoRoot, '.qube', 'aie', 'review-input', 'other-invocation');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, '0000.diff'), 'diff\n');
    const result = await runCitingArtifacts(repoRoot, headSha, diffPath => [
      { kind: 'diff', path: diffPath, sha256: null },
      { kind: 'diff', path: '.qube/aie/review-input/other-invocation/0000.diff', sha256: null },
    ]);
    assert.equal(result.evidence, null);
    assert.match(result.error, /artifact-review-input-unknown/);
  });
});

describe('finding locations at the reviewed head', () => {
  function blockingBody(location) {
    const body = laneResult();
    body.status = 'needs-work';
    body.severity = 'high';
    body.recommendation = 'request-changes';
    body.blockers = ['Fix the cited defect.'];
    body.findings = [{ severity: 'blocking', message: 'Fix the cited defect.', location, confidence: 0.9 }];
    body.coverage = [{ area: 'code-quality', status: 'finding' }];
    return body;
  }

  // A repository whose head commit holds the given files.
  function headRepo(files = {}) {
    const repoRoot = cloneGitRepo('committed', 'aie-head-check-');
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repoRoot, path)), { recursive: true });
      writeFileSync(join(repoRoot, path), content);
      execFileSync('git', ['add', path], { cwd: repoRoot });
    }
    if (Object.keys(files).length > 0) execFileSync('git', ['commit', '-m', 'head files'], { cwd: repoRoot });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    return { repoRoot, headSha };
  }

  function hostRun(repoRoot, headSha, host, executable, stdout) {
    return runModelReview({
      ...reviewInput(repoRoot, host),
      headSha,
      resolveHead: async () => headSha,
      resolveExecutable: async () => executable,
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout }),
    });
  }

  function grokRun(repoRoot, headSha, body) {
    return hostRun(repoRoot, headSha, 'grok-build', 'grok.exe', JSON.stringify({ text: JSON.stringify({ ...body, headSha }), sessionId: 'head-check' }));
  }

  // Codex enumerates its tool items, so its envelope carries a real count.
  function codexRun(repoRoot, headSha, body, successfulCommands) {
    const commands = Array.from({ length: successfulCommands }, (_, index) => JSON.stringify({ type: 'item.completed', item: { id: `cmd-${index}`, type: 'command_execution', command: 'git diff', exit_code: 0, status: 'completed' } }));
    return hostRun(repoRoot, headSha, 'codex', 'codex.exe', [
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-head-check' }),
      ...commands,
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ ...body, headSha }) } }),
    ].join('\n'));
  }

  const thirtyLines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n');

  it('withholds a blocking finding that cites a file missing at the head and leaves the lane inconclusive', async () => {
    const { repoRoot, headSha } = headRepo();
    const result = await grokRun(repoRoot, headSha, blockingBody({ path: 'src/missing.ts', line: 500 }));

    assert.notEqual(result.evidence, null);
    assert.equal(result.evidence.status, 'inconclusive');
    assert.notEqual(result.evidence.status, 'passed');
    assert.equal(result.evidence.recommendation, 'inconclusive');
    assert.deepEqual(result.evidence.findings, []);
    assert.deepEqual(result.evidence.blockers, []);
    assert.equal(result.reasonCode, 'model-route-finding-missing-at-head');
    assert.match(result.evidence.summary, /Withheld finding citing code missing at the reviewed head: src\/missing\.ts:500 does not exist at the reviewed head/);
    const rawPath = isolatedRawOutputPath(resolveTrustedLocalStore(repoRoot), 309, 310, headSha, 'code-quality');
    assert.equal(existsSync(rawPath), true);
    assert.match(JSON.parse(readFileSync(rawPath, 'utf8')).stdout, /src\/missing\.ts/);
  });

  it('withholds a blocking finding that cites a line past the end of the file at the head', async () => {
    const { repoRoot, headSha } = headRepo({ 'src/short.ts': 'one\ntwo\nthree\n' });
    const result = await grokRun(repoRoot, headSha, blockingBody({ path: 'src/short.ts', line: 240, endLine: 248 }));

    assert.notEqual(result.evidence, null);
    assert.equal(result.evidence.status, 'inconclusive');
    assert.deepEqual(result.evidence.findings, []);
    assert.equal(result.reasonCode, 'model-route-finding-missing-at-head');
    assert.match(result.evidence.summary, /src\/short\.ts:240 is past the end of src\/short\.ts, which has 3 line\(s\) at the reviewed head/);
  });

  it('withholds a blocking finding that cites an untracked file that is not at the head', async () => {
    const { repoRoot, headSha } = headRepo();
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    writeFileSync(join(repoRoot, 'src', 'untracked.ts'), thirtyLines);
    const result = await grokRun(repoRoot, headSha, blockingBody({ path: 'src/untracked.ts', line: 4 }));

    assert.notEqual(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-finding-missing-at-head');
    assert.equal(result.evidence.status, 'inconclusive');
    assert.deepEqual(result.evidence.findings, []);
    assert.match(result.evidence.summary, /src\/untracked\.ts:4 does not exist at the reviewed head/);
  });

  it('withholds a blocking finding that cites a line only the modified working-tree file has', async () => {
    const { repoRoot, headSha } = headRepo({ 'src/short.ts': 'one\ntwo\nthree\n' });
    writeFileSync(join(repoRoot, 'src', 'short.ts'), thirtyLines);
    const result = await grokRun(repoRoot, headSha, blockingBody({ path: 'src/short.ts', line: 20 }));

    assert.equal(result.reasonCode, 'model-route-finding-missing-at-head');
    assert.match(result.evidence.summary, /src\/short\.ts:20 is past the end of src\/short\.ts, which has 3 line\(s\) at the reviewed head/);
  });

  it('withholds the same citation the publication line counter rejects on the same head', async () => {
    const { repoRoot, headSha } = headRepo({ 'src/short.ts': 'one\ntwo\nthree\n' });
    writeFileSync(join(repoRoot, 'src', 'untracked.ts'), thirtyLines);
    const counter = createHeadLineCounter(repoRoot, headSha);
    assert.equal(counter('src/untracked.ts'), null);
    assert.equal(counter('src/short.ts'), 3);
    const result = await grokRun(repoRoot, headSha, blockingBody({ path: 'src/untracked.ts', line: 1 }));
    assert.equal(result.reasonCode, 'model-route-finding-missing-at-head');
  });

  it('keeps a finding that cites a file present at the head when an unrelated untracked file exists', async () => {
    const { repoRoot, headSha } = headRepo({ 'src/real.ts': thirtyLines });
    writeFileSync(join(repoRoot, 'notes.txt'), 'unrelated local file\n');
    const result = await grokRun(repoRoot, headSha, blockingBody({ path: 'src/real.ts', line: 12, endLine: 15 }));

    assert.equal(result.error, null);
    assert.equal(result.reasonCode, null);
    assert.equal(result.evidence.status, 'needs-work');
    assert.equal(result.evidence.recommendation, 'request-changes');
    assert.equal(result.evidence.findings.length, 1);
    assert.equal(result.evidence.findings[0].severity, 'blocking');
    assert.deepEqual(result.evidence.findings[0].location, { path: 'src/real.ts', line: 12, endLine: 15 });
    assert.doesNotMatch(result.evidence.summary, /Withheld finding/);
  });

  it('still publishes a blocking finding with a valid path and line range at the head', async () => {
    const { repoRoot, headSha } = headRepo({ 'src/real.ts': thirtyLines });
    const result = await grokRun(repoRoot, headSha, blockingBody({ path: 'src/real.ts', line: 12, endLine: 15 }));

    assert.equal(result.error, null);
    assert.equal(result.reasonCode, null);
    assert.equal(result.evidence.status, 'needs-work');
    assert.equal(result.evidence.findings.length, 1);
    assert.equal(result.evidence.findings[0].severity, 'blocking');
    assert.deepEqual(result.evidence.findings[0].location, { path: 'src/real.ts', line: 12, endLine: 15 });
    const rawPath = isolatedRawOutputPath(resolveTrustedLocalStore(repoRoot), 309, 310, headSha, 'code-quality');
    assert.equal(existsSync(rawPath), true, 'raw model output is kept for a published finding, not only on failure');
    assert.equal(JSON.parse(readFileSync(rawPath, 'utf8')).reasonCode, 'model-route-completed');
  });

  it('makes a lane inconclusive when the host reports 0 successful tool calls but the result claims tools and findings', async () => {
    const { repoRoot, headSha } = headRepo({ 'src/real.ts': thirtyLines });
    const result = await codexRun(repoRoot, headSha, blockingBody({ path: 'src/real.ts', line: 4 }), 0);

    assert.notEqual(result.evidence, null);
    assert.equal(result.evidence.status, 'inconclusive');
    assert.equal(result.reasonCode, 'model-route-no-successful-tool-calls');
    assert.deepEqual(result.evidence.findings, []);
    assert.match(result.evidence.summary, /Host reported 0 successful tool calls while the result claimed/);
  });

  it('reports no tool call count for recorded Grok Build output and says the zero-tool-call check did not run', async () => {
    const { repoRoot, headSha } = headRepo({ 'src/real.ts': thirtyLines });
    const recorded = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'grok-build', 'review-output.json'), 'utf8'));
    const body = { ...blockingBody({ path: 'src/real.ts', line: 4 }), headSha, commands: ['git diff --check'], toolsUsed: ['Read', 'Grep'] };
    const stdout = JSON.stringify({ ...recorded, text: JSON.stringify(body), structuredOutput: body });
    const parsed = getReviewHostAdapter('grok-build').parseEnvelope(stdout);
    assert.equal('successfulToolCalls' in parsed, false, 'Grok Build output holds no successful tool call count');

    const result = await hostRun(repoRoot, headSha, 'grok-build', 'grok.exe', stdout);
    assert.equal(result.error, null);
    assert.equal(result.reasonCode, null);
    assert.equal(result.evidence.status, 'needs-work');
    assert.equal(result.evidence.findings.length, 1);
    assert.match(result.evidence.completeness, /The host reported no successful tool call count, so the zero-tool-call check did not run\./);
  });

  it('does not read a count of 0 from a Grok Build record with an empty tool_calls array after records with tool calls', async () => {
    const { repoRoot, headSha } = headRepo();
    const body = { ...laneResult(), headSha, commands: [], toolsUsed: ['Read'] };
    const stdout = [
      JSON.stringify({ type: 'tool_call', tool_calls: [{ name: 'read_file' }, { name: 'grep' }], toolCalls: 2 }),
      JSON.stringify({ text: JSON.stringify(body), sessionId: 'grok-tool-calls', tool_calls: [] }),
    ].join('\n');
    const result = await hostRun(repoRoot, headSha, 'grok-build', 'grok.exe', stdout);

    assert.equal(result.error, null);
    assert.equal(result.reasonCode, null);
    assert.equal(result.evidence.status, 'passed');
    assert.doesNotMatch(result.evidence.summary, /Host reported 0 successful tool calls/);
  });

  it('does not pass a lane with no tools, no commands, and no findings, and names the missing inspection', async () => {
    const { repoRoot, headSha } = headRepo();
    const body = {
      ...laneResult(),
      summary: 'Inspected the complete scope at the current head.',
      completeness: 'Inspected the complete scope at the current head.',
      commands: [],
      toolsUsed: [],
      artifacts: [{ kind: 'source', path: 'README.md', sha256: null }],
    };
    const result = await grokRun(repoRoot, headSha, body);

    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-no-inspection');
    assert.match(result.error, /no tools and no commands/);
    assert.match(result.error, /field: toolsUsed/);
    assert.match(result.error, /Rerun the lane so the reviewer reads the changed files/);
    assert.doesNotMatch(result.error, /split the pull request/, 'a missing inspection is not repaired by splitting the change');
  });

  it('does not pass a lane with real tools and no findings when the host reports 0 successful tool calls', async () => {
    const { repoRoot, headSha } = headRepo();
    const result = await codexRun(repoRoot, headSha, { ...laneResult(), commands: [], toolsUsed: ['Read'] }, 0);

    assert.notEqual(result.evidence, null);
    assert.equal(result.evidence.status, 'inconclusive');
    assert.equal(result.reasonCode, 'model-route-no-successful-tool-calls');
    assert.match(result.evidence.summary, /Host reported 0 successful tool calls while the result claimed 1 tool\(s\)/);
  });

  it('accepts a passed lane with no findings, real tools, and a host tool-call count above 0', async () => {
    const { repoRoot, headSha } = headRepo();
    const result = await codexRun(repoRoot, headSha, { ...laneResult(), commands: [], toolsUsed: ['Read'] }, 3);

    assert.equal(result.error, null);
    assert.equal(result.reasonCode, null);
    assert.equal(result.evidence.status, 'passed');
    assert.deepEqual(result.evidence.findings, []);
    assert.doesNotMatch(result.evidence.completeness, /no successful tool call count/);
  });
});

describe('incomplete results and the turn limit', () => {
  function grokResult(body) {
    return runModelReview({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-incomplete-')), 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: JSON.stringify(body), sessionId: 'incomplete-check' }) }),
    });
  }

  it('stores no passed lane for a placeholder final result and names the incomplete result', async () => {
    const body = laneResult();
    body.summary = 'placeholder';
    body.completeness = 'placeholder';
    const result = await grokResult(body);
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-incomplete-result');
    assert.match(result.error, /incomplete-result/);
    assert.match(result.error, /field: summary/);
  });

  it('rejects progress wording, a pending context source, and findings with no tools or commands', async () => {
    const progress = laneResult();
    progress.summary = 'Delta inspection still in progress.';
    progress.completeness = 'Delta inspection still in progress.';
    const progressResult = await grokResult(progress);
    assert.equal(progressResult.evidence, null);
    assert.equal(progressResult.reasonCode, 'model-route-incomplete-result');

    const pending = laneResult();
    pending.contextReviewed = [{ kind: 'diff', source: 'pending', trust: 'local-evidence', freshness: 'current' }];
    const pendingResult = await grokResult(pending);
    assert.equal(pendingResult.evidence, null);
    assert.equal(pendingResult.reasonCode, 'model-route-incomplete-result');
    assert.match(pendingResult.error, /field: contextReviewed/);

    const noTools = laneResult();
    noTools.toolsUsed = [];
    noTools.commands = [];
    noTools.findings = [{ severity: 'advisory', message: 'Advisory without inspection evidence.', suggestion: null, location: null }];
    noTools.coverage = [{ area: 'code-quality', status: 'finding' }];
    const noToolsResult = await grokResult(noTools);
    assert.equal(noToolsResult.evidence, null);
    assert.equal(noToolsResult.reasonCode, 'model-route-no-inspection');
    assert.match(noToolsResult.error, /field: toolsUsed/);
  });

  it('names the incomplete result, not a contract mismatch, for an unfinished transient result', async () => {
    const unfinished = laneResult();
    unfinished.summary = 'Inspection is not yet complete because the diff is large.';
    unfinished.completeness = 'Inspection is not yet complete because the diff is large.';
    const result = await runModelReview({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-transient-incomplete-')), 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: JSON.stringify({ text: `${JSON.stringify(unfinished)}\n${JSON.stringify(laneResult())}`, sessionId: 'transient-incomplete' }) }),
    });
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-incomplete-result');
  });

  it('names the max-turns code, not a contract mismatch, when transient messages reach the turn limit', async () => {
    const lines = [JSON.stringify({ type: 'thread.started', thread_id: 'max-turns' })];
    for (let index = 0; index < 8; index += 1) {
      lines.push(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `still working ${index}` } }));
    }
    lines.push(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(laneResult()) } }));
    const result = await runModelReview({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-max-turns-')), 'codex'),
      resolveExecutable: async () => 'codex.exe',
      runProcess: async () => ({ exitCode: 0, stderr: '', timedOut: false, stdinDelivered: true, stdout: lines.join('\n') }),
    });
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-max-turns');
    assert.match(result.error, /model-route-max-turns/);
  });

  function claudeRun(processResult) {
    return runModelReview({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-max-turns-claude-')), 'claude-code'),
      resolveExecutable: async () => 'claude.exe',
      runProcess: async () => ({ stderr: '', timedOut: false, stdinDelivered: true, ...processResult }),
    });
  }
  const claudeMaxTurns = JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 8, session_id: 'claude-max-turns' });

  it('names the max-turns code when the host reports max turns in its structured output', async () => {
    for (const exitCode of [1, 0]) {
      const result = await claudeRun({ exitCode, stdout: claudeMaxTurns });
      assert.equal(result.evidence, null);
      assert.equal(result.reasonCode, 'model-route-max-turns', `exit code ${exitCode}`);
      assert.match(result.error, /model-route-max-turns/);
    }
  });

  it('never reads max turns from host or model text', async () => {
    const phrase = 'Error: max turns limit reached (error_max_turns)';
    const grokExit = await runModelReview({
      ...reviewInput(mkdtempSync(join(tmpdir(), 'aie-max-turns-text-')), 'grok-build'),
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => ({ exitCode: 1, stderr: phrase, stdout: phrase, timedOut: false, stdinDelivered: true }),
    });
    assert.equal(grokExit.reasonCode, 'model-route-process-failed');

    const malformed = await claudeRun({ exitCode: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: `The review found that max turns limit reached is handled. ${phrase}` }) });
    assert.equal(malformed.evidence, null);
    assert.equal(malformed.reasonCode, 'model-route-malformed-json');

    const noEnvelope = await claudeRun({ exitCode: 0, stdout: `max turns limit reached\n${phrase}`, stderr: phrase });
    assert.equal(noEnvelope.evidence, null);
    assert.equal(noEnvelope.reasonCode, 'model-route-output-envelope');
  });

  it('reports a timed-out run as a timeout even when its output names max turns', async () => {
    const quoted = await claudeRun({ exitCode: 1, timedOut: true, stdout: 'max turns limit reached', stderr: 'max turns limit reached' });
    assert.equal(quoted.reasonCode, 'model-route-timeout');
    const structured = await claudeRun({ exitCode: 1, timedOut: true, stdout: claudeMaxTurns });
    assert.equal(structured.reasonCode, 'model-route-timeout');
  });

  it('rejects a passed result that calls itself unfinished even with a because clause', async () => {
    const body = laneResult();
    body.summary = 'Inspection is not yet complete because the diff is large.';
    body.completeness = 'Inspection is not yet complete because the diff is large.';
    const result = await grokResult(body);
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-incomplete-result');
    assert.match(result.error, /field: summary/);
  });

  it('rejects a passed result whose text is only a bare progress status', async () => {
    for (const statusText of ['Not yet inspected.', 'Not yet been inspected.', 'Still inspecting.', 'Inspecting.', 'Pending.', 'Incomplete.', 'Inspecting the diff.', 'Inspection continues.']) {
      const body = laneResult();
      body.summary = statusText;
      body.completeness = statusText;
      const result = await grokResult(body);
      assert.equal(result.evidence, null, statusText);
      assert.equal(result.reasonCode, 'model-route-incomplete-result', statusText);
    }
    const subjectStatus = laneResult();
    subjectStatus.summary = 'The inspection is incomplete.';
    subjectStatus.completeness = 'The inspection is incomplete.';
    const subjectResult = await grokResult(subjectStatus);
    assert.equal(subjectResult.evidence, null);
    assert.equal(subjectResult.reasonCode, 'model-route-incomplete-result');

    for (const leadingStatus of ['Pending. No blocking defects found.', 'placeholder. No blocking defects found.', 'Not yet inspected. The runner was read.', 'Pending; no defects found.']) {
      const body = laneResult();
      body.summary = leadingStatus;
      body.completeness = leadingStatus;
      const result = await grokResult(body);
      assert.equal(result.evidence, null, leadingStatus);
      assert.equal(result.reasonCode, 'model-route-incomplete-result', leadingStatus);
    }
  });

  it('accepts a finished result that uses incomplete for the inspected code', async () => {
    const body = laneResult();
    body.summary = 'Reviewed the incomplete retry handling and confirmed the fallback is sound.';
    body.completeness = 'Inspected the runner and its tests; coverage is complete.';
    const result = await grokResult(body);
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'passed');

    const laterSentences = laneResult();
    laterSentences.summary = 'No blockers remain. The review of the incomplete retry path is sound. The review found no pending work.';
    const laterResult = await grokResult(laterSentences);
    assert.equal(laterResult.error, null);
    assert.equal(laterResult.evidence.status, 'passed');

    const statusWordsAsCode = laneResult();
    statusWordsAsCode.summary = 'Not completed lanes are rejected before publish, which I verified in the gate test. In progress events are ignored and only the final JSON is stored.';
    const statusWordsResult = await grokResult(statusWordsAsCode);
    assert.equal(statusWordsResult.error, null);
    assert.equal(statusWordsResult.evidence.status, 'passed');
  });

  it('still accepts a complete final result with real findings and tools', async () => {
    const body = laneResult();
    body.findings = [{ severity: 'advisory', message: 'Residual advisory with inspected basis.', suggestion: null, location: null }];
    body.coverage = [{ area: 'code-quality', status: 'finding' }];
    const result = await grokResult(body);
    assert.equal(result.error, null);
    assert.equal(result.evidence.status, 'passed');
    assert.equal(result.evidence.findings.length, 1);
    assert.deepEqual(result.evidence.toolsUsed, ['git']);
  });
});

describe('head line counter', () => {
  it('reads line counts from git objects at the head, not from the checkout', () => {
    const repoRoot = cloneGitRepo('committed', 'aie-head-counter-');
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    writeFileSync(join(repoRoot, 'README.md'), 'changed\nin\nthe\ncheckout\n');
    const counter = createHeadLineCounter(repoRoot, headSha);

    assert.equal(counter('README.md'), 1);
    assert.equal(counter('src/missing.ts'), null);
    assert.equal(counter('../outside.ts'), null);
    assert.equal(counter('/absolute.ts'), null);
    assert.equal(createHeadLineCounter(repoRoot, 'refs/heads/missing-head')('README.md'), undefined);
  });
});

describe('review input diff parsing', () => {
  it('numbers added lines that look like file headers and parses quoted paths', () => {
    const diff = [
      'diff --git "a/src/my file.ts" "b/src/my file.ts"',
      '--- "a/src/my file.ts"',
      '+++ "b/src/my file.ts"',
      '@@ -1,2 +1,3 @@',
      ' const a = 1;',
      '+++i;',
      ' const b = 2;',
      '',
    ].join('\n');
    const files = parseDiffByFile(diff);
    assert.equal(files.length, 1);
    assert.equal(files[0].path, 'src/my file.ts');
    const octal = parseDiffByFile('diff --git "a/h\\303\\251.ts" "b/h\\303\\251.ts"\n--- "a/h\\303\\251.ts"\n+++ "b/h\\303\\251.ts"\n@@ -1 +1 @@\n-old\n+new\n');
    assert.equal(octal[0].path, 'hé.ts');
    assert.equal(files[0].added, 1);
    assert.match(files[0].diff, /2 \+\+\+i;/);
    assert.match(files[0].diff, /3  const b = 2;/);
  });

  it('prepares the gate review input once for concurrent callers and only when the checkout is at the head', async () => {
    const repoRoot = cloneGitRepo('committed', 'aie-review-input-gate-');
    writeFileSync(join(repoRoot, 'README.md'), 'fixture\nadded review line\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'change'], { cwd: repoRoot });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const gateInput = createGateReviewInput(repoRoot, 'origin/main', headSha);
    const first = gateInput.files(FULL_SCOPE);
    const second = gateInput.files(FULL_SCOPE);
    assert.equal(first, second, 'concurrent callers share one preparation');
    const files = await first;
    assert.equal(files, await gateInput.files(FULL_SCOPE));
    assert.deepEqual(files.map(file => file.path), ['README.md']);
    assert.equal(readdirSync(join(repoRoot, '.qube', 'aie', 'review-input')).length, 1);
    gateInput.remove();
    assert.deepEqual(readdirSync(join(repoRoot, '.qube', 'aie', 'review-input')), []);
    gateInput.remove();

    const offHead = createGateReviewInput(repoRoot, 'origin/main', 'f'.repeat(40));
    assert.deepEqual(await offHead.files(FULL_SCOPE), [], 'a checkout off the requested head prepares nothing');
    assert.deepEqual(readdirSync(join(repoRoot, '.qube', 'aie', 'review-input')), []);
  });

  it('prepares a delta review input with only the delta files, diffed from the approved head', async () => {
    const repoRoot = cloneGitRepo('committed', 'aie-review-input-delta-');
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    writeFileSync(join(repoRoot, 'src', 'first.ts'), 'export const first = 1;\n');
    writeFileSync(join(repoRoot, 'src', 'second.ts'), 'export const second = 2;\n');
    execFileSync('git', ['add', 'src'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'two files'], { cwd: repoRoot });
    const approvedHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    writeFileSync(join(repoRoot, 'src', 'first.ts'), 'export const first = 1;\nexport const fixed = true;\n');
    execFileSync('git', ['add', 'src'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'fix'], { cwd: repoRoot });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const gateInput = createGateReviewInput(repoRoot, 'origin/main', headSha);
    const deltaScope = { scope: 'delta', baseHeadSha: approvedHead, deltaPaths: ['src/first.ts'] };

    const full = await gateInput.files(FULL_SCOPE);
    assert.deepEqual(full.map(file => file.path), ['src/first.ts', 'src/second.ts'], 'a full review keeps the whole diff');
    const delta = await gateInput.files(deltaScope);
    assert.equal(delta, await gateInput.files({ ...deltaScope, deltaPaths: ['src/first.ts', 'src/first.ts'] }), 'the same range is prepared once');
    assert.deepEqual(delta.map(file => file.path), ['src/first.ts']);
    assert.notEqual(delta[0].diffPath, full[0].diffPath, 'delta files have their own folder');
    const content = readFileSync(join(repoRoot, delta[0].diffPath), 'utf8');
    assert.match(content, /^2 \+export const fixed = true;$/m);
    assert.match(content, /^1 {2}export const first = 1;$/m, 'the approved line is context in the delta');
    assert.deepEqual(await gateInput.files({ ...deltaScope, deltaPaths: [] }), [], 'a delta with no changed paths prepares nothing');
    assert.equal(await gateInput.files({ ...deltaScope, baseHeadSha: 'f'.repeat(40) }), null, 'an unknown approved head fails closed');
    gateInput.remove();
    assert.deepEqual(readdirSync(join(repoRoot, '.qube', 'aie', 'review-input')), []);
  });

  it('gives a path renamed away in a delta its own diff file', async () => {
    const repoRoot = cloneGitRepo('committed', 'aie-review-input-rename-');
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    writeFileSync(join(repoRoot, 'src', 'old.ts'), 'export const value = 1;\nexport const other = 2;\n');
    execFileSync('git', ['add', 'src'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'add old'], { cwd: repoRoot });
    const approvedHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    execFileSync('git', ['mv', 'src/old.ts', 'src/new.ts'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'rename'], { cwd: repoRoot });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const gateInput = createGateReviewInput(repoRoot, 'origin/main', headSha);
    try {
      const files = await gateInput.files({ scope: 'delta', baseHeadSha: approvedHead, deltaPaths: ['src/new.ts', 'src/old.ts'] });
      assert.deepEqual(files.map(file => file.path).sort(), ['src/new.ts', 'src/old.ts']);
      assert.deepEqual(unreadReviewInputFiles(files, [files.find(file => file.path === 'src/new.ts').diffPath]), ['src/old.ts']);
    } finally {
      gateInput.remove();
    }
  });

  it('fails closed when a no-shell route has no prepared diff and git cannot compute one', async () => {
    const repoRoot = cloneGitRepo('committed', 'aie-review-input-missing-');
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const gateInput = createGateReviewInput(repoRoot, 'refs/heads/missing-base', headSha);
    assert.equal(await gateInput.files(FULL_SCOPE), null);
    assert.equal(existsSync(join(repoRoot, '.qube', 'aie', 'review-input')), false);
    const result = await runModelReview({
      ...reviewInput(repoRoot, 'grok-build'),
      reviewInputFiles: undefined,
      headSha,
      resolveHead: async () => headSha,
      resolveExecutable: async () => 'grok.exe',
      runProcess: async () => { throw new Error('must not run'); },
    });
    assert.equal(result.evidence, null);
    assert.equal(result.reasonCode, 'model-route-review-input-unavailable');
  });
});
