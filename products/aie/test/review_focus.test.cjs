const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const {
  activeLocalReviewFocuses,
  activeLocalReviewFocusesForConfig,
  carryForwardScopeFromConfig,
  effectiveReviewLanes,
  resolveReviewLanes,
} = require('../dist/review_focus.js');
const { getDefaults, validateConfig } = require('../dist/config/index.js');

describe('review focus selection', () => {
  it('activates always-required focuses from configured lanes', () => {
    const focuses = activeLocalReviewFocuses({
      profile: 'local-focused',
      lanes: [
        { id: 'issue-compliance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'code-quality', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'performance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'security', required: 'when-matched', match: ['**/auth/**'], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
      ],
      changedPaths: ['src/index.ts'],
    });

    assert.deepEqual(focuses, ['issue-compliance', 'code-quality', 'performance']);
  });

  it('adds when-matched focuses for changed paths', () => {
    const focuses = activeLocalReviewFocuses({
      profile: 'local-focused',
      lanes: [
        { id: 'issue-compliance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'code-quality', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'performance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'ui-ux-accessibility', required: 'when-matched', match: ['**/*.tsx'], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'security', required: 'when-matched', match: ['**/auth/**'], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
      ],
      changedPaths: ['src/components/Button.tsx'],
    });

    assert.deepEqual(focuses, ['issue-compliance', 'code-quality', 'performance', 'ui-ux-accessibility']);
  });

  it('matches double-star UI patterns against root-level paths', () => {
    const focuses = activeLocalReviewFocuses({
      profile: 'local-focused',
      lanes: [
        { id: 'issue-compliance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'code-quality', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'performance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'ui-ux-accessibility', required: 'when-matched', match: ['**/*.tsx'], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
      ],
      changedPaths: ['App.tsx'],
      maxActive: 5,
    });

    assert.deepEqual(focuses, ['issue-compliance', 'code-quality', 'performance', 'ui-ux-accessibility']);
  });

  it('keeps always-required focuses when capping when-matched focuses', () => {
    const focuses = activeLocalReviewFocuses({
      profile: 'local-focused',
      lanes: [
        { id: 'issue-compliance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'code-quality', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'performance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'security', required: 'when-matched', match: ['**/auth/**'], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'ui-ux-accessibility', required: 'when-matched', match: ['**/*.tsx'], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'docs-instructions', required: 'when-matched', match: ['**/*.md'], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
      ],
      changedPaths: ['src/auth/login.ts', 'src/components/Button.tsx', 'README.md'],
      maxActive: 5,
    });

    assert.equal(focuses.length, 5);
    assert.deepEqual(focuses.slice(0, 3), ['issue-compliance', 'code-quality', 'performance']);
    assert.equal(focuses.filter(focus => ['security', 'ui-ux-accessibility', 'docs-instructions'].includes(focus)).length, 2);
  });

  it('activates the built-in polyglot dynamic lane catalog when no lanes are configured in local-focused mode', () => {
    assert.deepEqual(
      activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [],
        changedPaths: ['src/index.ts'],
      }),
      ['issue-compliance', 'code-quality'],
    );
    assert.deepEqual(
      activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [],
        changedPaths: ['README.md'],
      }),
      ['issue-compliance', 'code-quality', 'docs-instructions'],
    );
  });

  it('matches PascalCase, camelCase, snake_case, and polyglot manifests across the built-in catalog', () => {
    const dotnetFocuses = activeLocalReviewFocuses({
      profile: 'local-focused',
      lanes: [],
      changedPaths: [
        'src/Indexing/CopyDescriptorIndex.cs',
        'src/Storage/LibrarySchema.cs',
        'src/Cache/CatalogueRecordCache.cs',
        'tests/CopyDescriptorIndexTests.cs',
      ],
    });
    assert.deepEqual(dotnetFocuses, [
      'issue-compliance',
      'code-quality',
      'data-database',
      'performance',
      'tests-quality',
    ]);

    assert.deepEqual(
      activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [],
        changedPaths: ['Directory.Packages.props'],
      }),
      ['issue-compliance', 'code-quality', 'security', 'release-ci-supply-chain'],
    );

    for (const manifest of ['pyproject.toml', 'uv.lock', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum', 'src/App.csproj', '.github/workflows/ci.yml']) {
      const focuses = activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [],
        changedPaths: [manifest],
      });
      assert.ok(focuses.includes('security'), `${manifest} must activate security`);
      assert.ok(focuses.includes('release-ci-supply-chain'), `${manifest} must activate release-ci-supply-chain`);
      assert.equal(focuses.includes('concurrency-resource'), false, `${manifest} must not false-positive concurrency-resource`);
    }

    assert.deepEqual(
      activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [],
        changedPaths: ['src/Runtime/StageExecutor.cs', 'src/Runtime/FileLock.cs'],
      }),
      ['issue-compliance', 'code-quality', 'concurrency-resource'],
    );

    assert.deepEqual(
      activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [],
        changedPaths: ['src/Views/MainWindow.xaml'],
      }),
      ['issue-compliance', 'code-quality', 'ui-ux-accessibility'],
    );

    assert.deepEqual(
      activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [],
        changedPaths: ['src/Diagnostics/StructuredLogger.cs'],
      }),
      ['issue-compliance', 'code-quality', 'error-observability'],
    );

    // Verify camelCase, snake_case, and kebab-case filenames match identically across languages.
    for (const variantPaths of [
      ['src/copyDescriptorIndex.ts', 'src/librarySchema.ts'],
      ['src/copy_descriptor_index.py', 'src/library_schema.sql'],
      ['src/copy-descriptor-index.ts', 'src/library-schema.sql'],
    ]) {
      assert.deepEqual(
        activeLocalReviewFocuses({
          profile: 'local-focused',
          lanes: [],
          changedPaths: variantPaths,
        }),
        ['issue-compliance', 'code-quality', 'data-database', 'performance'],
        `${variantPaths.join(', ')} must activate data-database and performance`,
      );
    }
  });

  it('avoids false positives on benign entrypoints, dependency lockfiles, and substring collisions', () => {
    for (const benign of [
      'src/index.ts',
      'packages/core/src/index.js',
      'src/review_feedback.ts',
      'src/sandbox.ts',
      'apps/cli/main.go',
      'CHANGELOG.md',
    ]) {
      assert.deepEqual(
        activeLocalReviewFocuses({ profile: 'local-focused', lanes: [], changedPaths: [benign] }),
        ['issue-compliance', 'code-quality'],
        `${benign} must not trigger dynamic lanes`,
      );
    }

    // CatalogueRecordCache contains "log" and must trigger performance, not error-observability.
    assert.deepEqual(
      activeLocalReviewFocuses({ profile: 'local-focused', lanes: [], changedPaths: ['src/CatalogueRecordCache.cs'] }),
      ['issue-compliance', 'code-quality', 'performance'],
    );

    // Dependency lockfiles must trigger security and release-ci-supply-chain, never concurrency-resource.
    for (const lockfile of ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'Cargo.lock', 'uv.lock']) {
      const focuses = activeLocalReviewFocuses({ profile: 'local-focused', lanes: [], changedPaths: [lockfile] });
      assert.ok(focuses.includes('security'), `${lockfile} must activate security`);
      assert.ok(focuses.includes('release-ci-supply-chain'), `${lockfile} must activate release-ci-supply-chain`);
      assert.equal(focuses.includes('concurrency-resource'), false, `${lockfile} must not trigger concurrency-resource`);
    }
  });

  it('enforces risk-priority ordering under the default active-focus cap of 6', () => {
    const focuses = activeLocalReviewFocuses({
      profile: 'local-focused',
      lanes: [],
      changedPaths: [
        'src/auth/token.ts',
        'src/db/LibrarySchema.cs',
        'src/runtime/StageExecutor.cs',
        'src/search/CopyDescriptorIndex.cs',
        'apps/web/src/Grid.tsx',
        'src/health/DiagnosticLogger.cs',
        'tests/GridTests.cs',
        'README.md',
        'package.json',
      ],
    });
    assert.deepEqual(focuses, [
      'issue-compliance',
      'code-quality',
      'security',
      'data-database',
      'concurrency-resource',
      'performance',
    ]);
  });

  it('activates matching built-in lanes from issue labels case-insensitively', () => {
    assert.deepEqual(
      activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [],
        changedPaths: ['src/app.ts'],
        issueLabels: ['C-Database'],
      }),
      ['issue-compliance', 'code-quality', 'data-database'],
    );
    assert.deepEqual(
      activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [],
        changedPaths: ['src/app.ts'],
        issueLabels: ['c-data', 'C-Frontend', 'c-security'],
      }),
      ['issue-compliance', 'code-quality', 'security', 'data-database', 'ui-ux-accessibility'],
    );
  });

  it('merges sparse repo overrides onto the built-in catalog with additive match extension by default', () => {
    const defaults = getDefaults();
    const raw = {
      version: defaults.version,
      providers: defaults.providers,
      policy: {
        ...defaults.policy,
        reviews: {
          ...defaults.policy.reviews,
          adapter: 'local',
          profile: 'local-focused',
          lanes: [
            { id: 'security', match: ['custom/boundary/**'] },
            { id: 'docs-instructions', optOut: true },
          ],
        },
      },
    };
    const validated = validateConfig(raw);
    assert.equal(validated.ok, true, (validated.errors ?? []).map(error => error.message).join('\n'));
    const config = validated.config;

    // Sparse security override inherits local-host runner and extends built-in match patterns.
    const resolved = effectiveReviewLanes(config);
    const security = resolved.find(lane => lane.id === 'security');
    assert.equal(security.runner, 'local-host');
    assert.equal(security.required, 'when-matched');
    assert.ok(security.match.includes('custom/boundary/**'));
    assert.ok(security.match.includes('**/auth/**'));

    // Both custom boundary and built-in auth paths activate security, and unmentioned built-in lanes still activate.
    assert.ok(activeLocalReviewFocusesForConfig(config, ['custom/boundary/bridge.ts']).includes('security'));
    assert.ok(activeLocalReviewFocusesForConfig(config, ['src/auth/login.ts']).includes('security'));
    assert.ok(activeLocalReviewFocusesForConfig(config, ['src/Storage/LibrarySchema.cs']).includes('data-database'));

    // Opted-out docs-instructions stays suppressed while keeping other built-in lanes active.
    assert.deepEqual(
      activeLocalReviewFocusesForConfig(config, ['README.md']),
      ['issue-compliance', 'code-quality'],
    );

    // Carry-forward scope resolves merged built-in and extended match patterns.
    const carryScope = carryForwardScopeFromConfig(config);
    assert.ok(carryScope.laneMatchPatterns.security.includes('custom/boundary/**'));
    assert.ok(carryScope.laneMatchPatterns.security.includes('**/auth/**'));
    assert.ok(carryScope.laneMatchPatterns['data-database'].includes('**/*schema*'));
  });

  it('replaces built-in match patterns when matchMode is replace and bypasses built-ins when laneCatalog is custom', () => {
    const replaced = resolveReviewLanes({
      profile: 'local-focused',
      lanes: [
        {
          id: 'security',
          required: 'when-matched',
          match: ['custom/boundary/**'],
          matchMode: 'replace',
          severityThreshold: 'high',
          prompt: [],
          tools: [],
          runner: 'local-host',
        },
      ],
    });
    assert.deepEqual(replaced.find(lane => lane.id === 'security').match, ['custom/boundary/**']);
    assert.equal(
      activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [
          {
            id: 'security',
            required: 'when-matched',
            match: ['custom/boundary/**'],
            matchMode: 'replace',
            severityThreshold: 'high',
            prompt: [],
            tools: [],
            runner: 'local-host',
          },
        ],
        changedPaths: ['src/auth/login.ts'],
        issueLabels: ['C-Security'],
      }).includes('security'),
      false,
    );
    assert.equal(
      activeLocalReviewFocuses({
        profile: 'local-focused',
        lanes: [
          {
            id: 'security',
            required: 'when-matched',
            match: ['custom/boundary/**'],
            matchMode: 'replace',
            severityThreshold: 'high',
            prompt: [],
            tools: [],
            runner: 'local-host',
          },
        ],
        changedPaths: ['custom/boundary/bridge.ts'],
      }).includes('security'),
      true,
    );

    // Custom catalog disables built-in lanes completely.
    const customFocuses = activeLocalReviewFocuses({
      profile: 'local-focused',
      laneCatalog: 'custom',
      lanes: [
        { id: 'code-quality', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
      ],
      changedPaths: ['src/Storage/LibrarySchema.cs', 'README.md'],
    });
    assert.deepEqual(customFocuses, ['code-quality']);
  });
});

const { carryForwardDeltaTouched, defaultCarryForwardContext, defaultLaneModelTier, resolveLaneModelTier } = require('../dist/review_focus.js');

describe('per-lane model tier defaults', () => {
  it('defaults judgment lanes to review and docs/task-record lanes to economy', () => {
    assert.equal(defaultLaneModelTier('issue-compliance'), 'review');
    assert.equal(defaultLaneModelTier('code-quality'), 'review');
    assert.equal(defaultLaneModelTier('security'), 'review');
    assert.equal(defaultLaneModelTier('final-gate'), 'review');
    assert.equal(defaultLaneModelTier('docs-instructions'), 'economy');
    assert.equal(defaultLaneModelTier('task-record-compliance'), 'economy');
  });

  it('resolves route.tier over lane.tier over the lane default', () => {
    assert.equal(resolveLaneModelTier({ tier: 'economy' }, 'code-quality'), 'economy');
    assert.equal(resolveLaneModelTier({ tier: 'economy', route: { tier: 'review' } }, 'code-quality'), 'review');
    assert.equal(resolveLaneModelTier({ tier: 'review', route: { tier: 'economy' } }, 'docs-instructions'), 'economy');
    assert.equal(resolveLaneModelTier(undefined, 'docs-instructions'), 'economy');
    assert.equal(resolveLaneModelTier({}, 'issue-compliance'), 'review');
  });

  it('omits opted-out lanes from the active focus set', () => {
    const focuses = activeLocalReviewFocuses({
      profile: 'local-focused',
      lanes: [
        { id: 'issue-compliance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
        { id: 'code-quality', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host', optOut: true },
        { id: 'performance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
      ],
    });
    assert.deepEqual(focuses, ['issue-compliance', 'performance']);
  });

  it('does not revive profile defaults when every configured focus is opted out', () => {
    const focuses = activeLocalReviewFocuses({
      profile: 'local-focused',
      lanes: [
        { id: 'issue-compliance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host', optOut: true },
        { id: 'code-quality', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host', optOut: true },
      ],
    });
    assert.deepEqual(focuses, []);
  });

  it('does not revive an opted-out lane through profile defaults when no configured lane activates', () => {
    const focuses = activeLocalReviewFocuses({
      profile: 'local-focused',
      laneCatalog: 'custom',
      lanes: [
        { id: 'issue-compliance', required: 'always', match: [], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host', optOut: true },
        { id: 'performance', required: 'when-matched', match: ['src/perf/**'], severityThreshold: 'high', prompt: [], tools: [], runner: 'local-host' },
      ],
      changedPaths: ['src/app.ts'],
    });
    assert.deepEqual(focuses, []);
    assert.equal(focuses.includes('issue-compliance'), false);
  });

  it('does not silently plan a judgment lane as economy without an explicit override', () => {
    assert.notEqual(resolveLaneModelTier({}, 'code-quality'), 'economy');
    assert.notEqual(defaultLaneModelTier('security'), 'economy');
  });
});

describe('carry-forward context modes', () => {
  const contextPatterns = ['AGENTS.md', '**/AGENTS.md', 'docs/spec.md'];

  it('keeps fail-closed all-mode behavior as the default', () => {
    assert.equal(carryForwardDeltaTouched(['CLAUDE.md'], [], contextPatterns), true);
    assert.equal(carryForwardDeltaTouched(['.qube/aie/config.json'], [], contextPatterns), true);
    assert.equal(carryForwardDeltaTouched(['docs/spec.md'], [], contextPatterns, 'all'), true);
  });

  it('scope mode carries doc-only deltas and still honors lane globs', () => {
    assert.equal(carryForwardDeltaTouched(['CLAUDE.md'], [], contextPatterns, 'scope'), false);
    assert.equal(carryForwardDeltaTouched(['.qube/aie/config.json'], [], contextPatterns, 'scope'), false);
    assert.equal(carryForwardDeltaTouched(['docs/spec.md'], ['src/**'], contextPatterns, 'scope'), false);
    assert.equal(carryForwardDeltaTouched(['src/app.ts'], ['src/**'], contextPatterns, 'scope'), true);
    assert.equal(carryForwardDeltaTouched(['notes.md'], ['src/**'], contextPatterns, 'scope'), false);
  });

  it('scope mode still reruns broad empty-match lanes on any non-context delta', () => {
    assert.equal(carryForwardDeltaTouched(['src/app.ts'], [], contextPatterns, 'scope'), true);
    assert.equal(carryForwardDeltaTouched(['CLAUDE.md', 'src/app.ts'], [], contextPatterns, 'scope'), true);
    assert.equal(carryForwardDeltaTouched(['CLAUDE.md', 'AGENTS.md'], [], contextPatterns, 'scope'), false);
  });

  it('config mode reruns on configuration surfaces only', () => {
    assert.equal(carryForwardDeltaTouched(['.qube/aie/config.json'], [], contextPatterns, 'config'), true);
    assert.equal(carryForwardDeltaTouched(['CLAUDE.md'], [], contextPatterns, 'config'), false);
    assert.equal(carryForwardDeltaTouched(['.qube/aie/reviews/93/12/abc/code-quality.json'], [], contextPatterns, 'config'), false);
    assert.equal(carryForwardDeltaTouched(['src/app.ts'], [], contextPatterns, 'config'), true);
  });

  it('assigns conservative per-lane defaults', () => {
    assert.equal(defaultCarryForwardContext('issue-compliance'), 'all');
    assert.equal(defaultCarryForwardContext('final-gate'), 'all');
    assert.equal(defaultCarryForwardContext('task-record-compliance'), 'all');
    assert.equal(defaultCarryForwardContext('security'), 'config');
    assert.equal(defaultCarryForwardContext('release-ci-supply-chain'), 'config');
    assert.equal(defaultCarryForwardContext('performance'), 'scope');
    assert.equal(defaultCarryForwardContext('code-quality'), 'scope');
  });
});
