import type { Config } from './config/index.js';
import { normalizeExecutorPolicy, type ExecutorPolicy, type ReviewContextSources } from './core/policy.js';
import { selectEnabledGates } from './gate_config.js';
import { isSupplyChainSensitive } from './gate_sensitivity.js';

export function prThreadContextMode(sources: ReviewContextSources): ReviewContextSources['reviewThreads'] {
  return sources.reviewThreads;
}

export function configToExecutorPolicy(config: Config): ExecutorPolicy {
  const gates = selectEnabledGates(config.gates, config.qualityControl);
  return normalizeExecutorPolicy({
    labels: {
      priorities: config.priorityLabels.map(name => ({ name, description: '', color: '' })),
      statuses: config.statusLabels.map(name => ({ name, description: '', color: '' })),
      components: config.componentLabels.map(name => ({ name, description: '', color: '' })),
    },
    milestoneOrdering: { ...config.milestoneOrdering, order: [...config.milestoneOrdering.order] },
    branch: {
      pattern: config.branchNaming,
      baseRemote: config.baseRemote,
      baseBranch: config.baseBranch,
      requirePrimaryCheckout: config.noWorktree,
      requireFreshBase: config.requireBaseBranchFreshness,
      blockOnOpenReviews: config.blockOnOpenPRs,
      ignoredReviewAuthors: [...config.ignoredAutomationAuthors],
    },
    lifecycle: { assignOnStart: config.assignOnStart, commentOnStart: config.commentOnStart, autonomousMode: config.autonomousMode },
    shipping: { ...config.normalizedPolicy.shipping, autonomousMode: config.autonomousMode },
    reviews: {
      adapter: config.reviewAdapter,
      mode: config.reviewMode,
      profile: config.reviewProfile,
      severityThreshold: config.reviewSeverityThreshold,
      promptFragments: {
        repository: [...config.reviewPromptFragments.repository],
        safety: [...config.reviewPromptFragments.safety],
        style: [...config.reviewPromptFragments.style],
        adapter: [...config.reviewPromptFragments.adapter],
        reviewer: [...config.reviewPromptFragments.reviewer],
        commandAddendum: [...config.reviewPromptFragments.commandAddendum],
      },
      contextSources: {
        instructions: [...config.reviewContextSources.instructions],
        requirements: [...config.reviewContextSources.requirements],
        issues: config.reviewContextSources.issues,
        issueComments: config.reviewContextSources.issueComments,
        linkedIssues: config.reviewContextSources.linkedIssues,
        milestones: config.reviewContextSources.milestones,
        pullRequests: config.reviewContextSources.pullRequests,
        prComments: config.reviewContextSources.prComments,
        reviewThreads: config.reviewContextSources.reviewThreads,
      },
      lanes: config.reviewLanes.map(lane => ({ ...lane, match: [...lane.match], ...(lane.matchMode ? { matchMode: lane.matchMode } : {}), prompt: [...lane.prompt], tools: [...lane.tools], route: lane.route ? { ...lane.route } : null })),
      ...(config.reviewLaneCatalog !== 'builtin' ? { laneCatalog: config.reviewLaneCatalog } : {}),
      reviewers: [...config.reviewAgents],
      localReviewers: [...config.localReviewAgents],
      waitMinutes: config.reviewWaitMinutes,
      concurrency: config.reviewConcurrency,
      requestText: config.reviewRequestText,
      carryForwardPublish: config.reviewCarryForwardPublish,
      models: {
        review: { ...config.reviewModels.review },
        economy: { ...config.reviewModels.economy },
        synthesis: { ...config.reviewModels.synthesis },
      },
      route: config.reviewRoute ? { ...config.reviewRoute } : null,
      failover: config.reviewFailover ? { faults: config.reviewFailover.faults, route: { ...config.reviewFailover.route } } : null,
    },
    gates: { definitions: gates.map(gate => ({ key: gate.name, name: gate.name, command: gate.command, stage: gate.stage, required: gate.required, externalService: gate.externalService, supplyChainSensitive: isSupplyChainSensitive(gate.command) })) },
    audit: { manualUiAudit: config.manualUiAudit, appLaunch: config.uiAuditAppLaunch, target: config.uiAuditTarget, evidenceRoot: config.uiAuditEvidenceRoot },
    instructions: { ...config.instructions },
    supplyChain: { ...config.supplyChain },
  });
}
