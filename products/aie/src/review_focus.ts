import type { Config } from './config/index.js';
import { BUILTIN_LANE_ISSUE_LABELS, builtinFocusedReviewLanes } from './config/review_lane_catalog.js';
import type { ReviewLaneCatalogMode, ReviewLanePolicy, ReviewModelTierId } from './core/policy.js';
import { type CarryForwardScope, type LocalReviewLaneId, type LocalReviewProfile, requiredLocalReviewLanes } from './local_review_evidence.js';
import { pathsTouchPatterns as sharedPathsTouchPatterns, simpleGlobMatch } from './risk_cards/glob.js';

const DEFAULT_MAX_ACTIVE_FOCUSES = 6;

/** Fixed one-line digest per lane: what the lane hunts for. Shared by the start/view brief and the pr gate self-check. */
export const LANE_HEURISTIC_DIGESTS: Record<LocalReviewLaneId, string> = {
  'task-record-compliance': 'Durable task records match the work actually performed.',
  'issue-compliance': 'Every acceptance criterion is observably satisfied at the PR head with no false-success path.',
  'code-quality': 'Correct, maintainable code with no dead, duplicated, or speculative logic.',
  'security': 'Untrusted input handling, path traversal, injection, and trust-boundary violations.',
  'performance': 'Unbounded work, needless recomputation, and scaling hazards.',
  'data-database': 'Schema, migration, and data-integrity correctness.',
  'concurrency-resource': 'Races, deadlocks, leaked resources, and cross-process interference.',
  'error-observability': 'Loud failures with actionable messages and no swallowed errors.',
  'tests-quality': 'Tests validate the production contract, not the implementation mirror.',
  'docs-instructions': 'Shipped docs and rendered instructions match real behavior.',
  'ui-ux-accessibility': 'Visual correctness, usability, and accessibility of user-facing UI.',
  'release-ci-supply-chain': 'CI, packaging, and dependency changes stay pinned and intentional.',
  'manual-qa': 'Hands-on verification of the running product.',
  'final-gate': 'All configured gates and reviews are complete at the current head.',
};

const FOCUS_LANE_IDS = new Set<LocalReviewLaneId>([
  'task-record-compliance',
  'issue-compliance',
  'code-quality',
  'security',
  'performance',
  'data-database',
  'concurrency-resource',
  'error-observability',
  'tests-quality',
  'docs-instructions',
  'ui-ux-accessibility',
  'release-ci-supply-chain',
  'manual-qa',
  'final-gate',
]);

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function uniquePatternList(patterns: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const pattern of patterns) {
    const trimmed = pattern.trim();
    if (trimmed === '') continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function cloneLanePolicy(lane: ReviewLanePolicy): ReviewLanePolicy {
  return {
    ...lane,
    match: [...(lane.match ?? [])],
    ...(lane.matchMode ? { matchMode: lane.matchMode } : {}),
    prompt: [...(lane.prompt ?? [])],
    tools: [...(lane.tools ?? [])],
    suppress: [...(lane.suppress ?? [])],
    route: lane.route ? { ...lane.route } : null,
  };
}

function mergeBuiltinLaneOverride(builtin: ReviewLanePolicy, override: ReviewLanePolicy): ReviewLanePolicy {
  const matchMode = override.matchMode ?? 'extend';
  const overrideMatch = override.match ?? [];
  const mergedMatch = matchMode === 'replace'
    ? uniquePatternList(overrideMatch)
    : uniquePatternList([...builtin.match, ...overrideMatch]);
  return {
    id: builtin.id,
    required: override.required ?? builtin.required,
    match: mergedMatch,
    ...(override.matchMode ? { matchMode: override.matchMode } : {}),
    severityThreshold: override.severityThreshold ?? builtin.severityThreshold,
    prompt: override.prompt !== undefined ? [...override.prompt] : [...builtin.prompt],
    tools: override.tools !== undefined ? [...override.tools] : [...builtin.tools],
    runner: override.runner ?? builtin.runner,
    ...(override.command !== undefined ? { command: override.command } : builtin.command !== undefined ? { command: builtin.command } : {}),
    rereview: override.rereview ?? builtin.rereview,
    route: override.route !== undefined ? (override.route ? { ...override.route } : null) : (builtin.route ? { ...builtin.route } : null),
    carryForwardContext: override.carryForwardContext ?? builtin.carryForwardContext,
    tier: override.tier ?? builtin.tier,
    suppress: override.suppress !== undefined ? [...override.suppress] : [...builtin.suppress],
    maxAdvisoryFindings: override.maxAdvisoryFindings !== undefined ? override.maxAdvisoryFindings : builtin.maxAdvisoryFindings,
    optOut: override.optOut ?? builtin.optOut,
  };
}

export function resolveReviewLanes(input: {
  profile: LocalReviewProfile;
  lanes: readonly ReviewLanePolicy[];
  laneCatalog?: ReviewLaneCatalogMode;
}): ReviewLanePolicy[] {
  const catalogMode = input.laneCatalog ?? 'builtin';
  if (input.profile !== 'local-focused' || catalogMode === 'custom') {
    return input.lanes.map(cloneLanePolicy);
  }
  const builtins = builtinFocusedReviewLanes();
  const overrides = new Map<string, ReviewLanePolicy>();
  for (const lane of input.lanes) {
    overrides.set(lane.id, lane);
  }
  const builtinIds = new Set(builtins.map(lane => lane.id));
  const resolved = builtins.map(builtin => {
    const override = overrides.get(builtin.id);
    return override ? mergeBuiltinLaneOverride(builtin, override) : cloneLanePolicy(builtin);
  });
  const seenExtra = new Set<string>();
  for (const lane of input.lanes) {
    if (builtinIds.has(lane.id) || seenExtra.has(lane.id)) continue;
    seenExtra.add(lane.id);
    resolved.push(cloneLanePolicy(lane));
  }
  return resolved;
}

export function effectiveReviewLanes(
  config: Pick<Config, 'reviewProfile' | 'reviewLanes'> & { reviewLaneCatalog?: ReviewLaneCatalogMode },
): ReviewLanePolicy[] {
  const profile = config.reviewProfile === 'remote-compatible' ? 'local-standard' : config.reviewProfile;
  return resolveReviewLanes({
    profile,
    lanes: config.reviewLanes,
    laneCatalog: config.reviewLaneCatalog,
  });
}

function pathMatchesAny(changedPaths: readonly string[], patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  return changedPaths.some(path => patterns.some(pattern => simpleGlobMatch(path, pattern)));
}

export function pathsTouchPatterns(paths: readonly string[], patterns: readonly string[]): boolean {
  return sharedPathsTouchPatterns(paths, patterns);
}

export function issueLabelsMatchLane(lane: ReviewLanePolicy, issueLabels: readonly string[]): boolean {
  if (issueLabels.length === 0 || lane.matchMode === 'replace') return false;
  const targetLabels = BUILTIN_LANE_ISSUE_LABELS[lane.id as LocalReviewLaneId];
  if (!targetLabels || targetLabels.length === 0) return false;
  const normalizedTarget = new Set(targetLabels.map(label => label.trim().toLowerCase()));
  return issueLabels.some(label => normalizedTarget.has(label.trim().toLowerCase()));
}

export function laneMatchesChangedScope(
  lane: ReviewLanePolicy,
  changedPaths: readonly string[],
  issueLabels: readonly string[] = [],
): boolean {
  return pathMatchesAny(changedPaths, lane.match) || issueLabelsMatchLane(lane, issueLabels);
}

export type CarryForwardContextMode = 'all' | 'config' | 'scope';

const ECONOMY_LANE_TIERS = new Set<string>(['docs-instructions', 'task-record-compliance']);

export function defaultLaneModelTier(laneId: string): ReviewModelTierId {
  return ECONOMY_LANE_TIERS.has(laneId) ? 'economy' : 'review';
}

export function resolveLaneModelTier(
  lane: { tier?: ReviewModelTierId; route?: { tier: ReviewModelTierId } | null } | undefined,
  laneId: string,
): ReviewModelTierId {
  if (lane?.route?.tier) return lane.route.tier;
  if (lane?.tier) return lane.tier;
  return defaultLaneModelTier(laneId);
}

export function defaultCarryForwardContext(laneId: string): CarryForwardContextMode {
  if (laneId === 'issue-compliance' || laneId === 'final-gate' || laneId === 'task-record-compliance') return 'all';
  if (laneId === 'security' || laneId === 'release-ci-supply-chain') return 'config';
  return 'scope';
}

export function carryForwardScopeFromConfig(config: Config): CarryForwardScope {
  const lanes = effectiveReviewLanes(config);
  return {
    baseRef: `${config.baseRemote}/${config.baseBranch}`,
    laneMatchPatterns: Object.fromEntries(lanes.map(lane => [lane.id, [...lane.match]])),
    contextPatterns: [...config.reviewContextSources.instructions, ...config.reviewContextSources.requirements],
    laneContextModes: Object.fromEntries(lanes.map(lane => [lane.id, lane.carryForwardContext ?? defaultCarryForwardContext(lane.id)])),
  };
}

export function carryForwardDeltaTouched(deltaPaths: readonly string[], matchPatterns: readonly string[], contextPatterns: readonly string[], contextMode: CarryForwardContextMode = 'all'): boolean {
  const normalized = deltaPaths.map(path => normalizePath(path));
  const isConfigPath = (path: string): boolean => path.toLowerCase().startsWith('.qube/') && !path.toLowerCase().startsWith('.qube/aie/reviews/');
  const isContextPath = (path: string): boolean => {
    if (isConfigPath(path)) return true;
    const baseName = (path.split('/').pop() ?? '').toLowerCase();
    if (baseName === 'agents.md' || baseName === 'claude.md') return true;
    return contextPatterns.length > 0 && pathMatchesAny([path], contextPatterns);
  };
  const contextPaths = normalized.filter(isContextPath);
  if (contextMode === 'all' && contextPaths.length > 0) return true;
  if (contextMode === 'config' && contextPaths.some(isConfigPath)) return true;
  // Scope evaluation runs on the delta minus context paths and review-evidence
  // audit files, so doc-only or evidence-only commits carry scoped lanes forward
  // while a mixed doc+source commit still re-runs them.
  const scopePaths = normalized.filter(path => !isContextPath(path) && !path.toLowerCase().startsWith('.qube/aie/reviews/'));
  return matchPatterns.length > 0 ? pathMatchesAny(scopePaths, matchPatterns) : scopePaths.length > 0;
}

function readFocusId(lane: ReviewLanePolicy): LocalReviewLaneId | null {
  return FOCUS_LANE_IDS.has(lane.id as LocalReviewLaneId) ? lane.id as LocalReviewLaneId : null;
}

function laneActivated(lane: ReviewLanePolicy, changedPaths: readonly string[], issueLabels: readonly string[]): boolean {
  if (lane.required === 'always') return true;
  if (lane.required === 'when-matched') return laneMatchesChangedScope(lane, changedPaths, issueLabels);
  return false;
}

export function activeLocalReviewFocuses(input: {
  profile: LocalReviewProfile;
  lanes: readonly ReviewLanePolicy[];
  changedPaths?: readonly string[];
  issueLabels?: readonly string[];
  maxActive?: number;
  laneCatalog?: ReviewLaneCatalogMode;
}): readonly LocalReviewLaneId[] {
  const changedPaths = input.changedPaths ?? [];
  const issueLabels = input.issueLabels ?? [];
  const maxActive = input.maxActive ?? DEFAULT_MAX_ACTIVE_FOCUSES;
  const effectiveLanes = resolveReviewLanes({
    profile: input.profile,
    lanes: input.lanes,
    laneCatalog: input.laneCatalog,
  });
  if (effectiveLanes.length > 0) {
    const entries = effectiveLanes
      .map(lane => ({ lane, id: readFocusId(lane) }))
      .filter((entry): entry is { lane: ReviewLanePolicy; id: LocalReviewLaneId } => entry.id !== null);
    const always = [...new Set(entries.filter(entry => entry.lane.required === 'always' && entry.lane.optOut !== true).map(entry => entry.id))];
    const matched = [...new Set(entries
      .filter(entry => entry.lane.required === 'when-matched' && entry.lane.optOut !== true && laneActivated(entry.lane, changedPaths, issueLabels))
      .map(entry => entry.id)
      .filter(id => !always.includes(id)))];
    if (entries.length > 0) {
      if (always.length === 0 && matched.length === 0) return [];
      const matchedRoom = Math.max(0, maxActive - always.length);
      return [...always, ...matched.slice(0, matchedRoom)];
    }
  }
  return requiredLocalReviewLanes(input.profile);
}

export function reviewLanePublicationPolicy(lanes: readonly ReviewLanePolicy[]): {
  laneSuppress: Record<string, string[]>;
  laneAdvisoryCaps: Record<string, number>;
} {
  const laneSuppress: Record<string, string[]> = {};
  const laneAdvisoryCaps: Record<string, number> = {};
  for (const lane of lanes) {
    if ((lane.suppress ?? []).length > 0) laneSuppress[lane.id] = [...lane.suppress];
    if (typeof lane.maxAdvisoryFindings === 'number') laneAdvisoryCaps[lane.id] = lane.maxAdvisoryFindings;
  }
  return { laneSuppress, laneAdvisoryCaps };
}

export function activeLocalReviewFocusesForConfig(
  config: Pick<Config, 'reviewProfile' | 'reviewLanes'> & { reviewLaneCatalog?: ReviewLaneCatalogMode },
  changedPaths?: readonly string[],
  issueLabels?: readonly string[],
): readonly LocalReviewLaneId[] {
  const profile = config.reviewProfile === 'remote-compatible' ? 'local-standard' : config.reviewProfile;
  return activeLocalReviewFocuses({
    profile,
    lanes: config.reviewLanes,
    laneCatalog: config.reviewLaneCatalog,
    changedPaths,
    issueLabels,
  });
}
