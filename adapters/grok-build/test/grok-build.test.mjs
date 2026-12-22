import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const adapter = require("../dist/index.js");

describe("grok-build adapter", () => {
  it("builds the native continuation verification invocation", () => {
    assert.deepEqual(adapter.buildGrokBuildVerifyInvocation({ root: "/repo", prompt: "verify", model: "grok-test" }), {
      args: ["--cwd", "/repo", "--single", "verify", "--output-format", "streaming-json", "--permission-mode", "dontAsk", "--no-subagents", "--disable-web-search", "--model", "grok-test"],
    });
  });

  it("depends only on core and exports the canonical host profile", () => {
    const manifest = require("../package.json");
    assert.deepEqual(Object.keys(manifest.dependencies), ["@tjalve/qube-core"]);
    assert.equal(adapter.isolatedReviewHostAdapter.id, "grok-build");
    assert.equal(adapter.grokBuildRouteRunnerPath.replaceAll("\\", "/"), ".grok/agents/qube-route-runner.md");
    assert.deepEqual([...adapter.isolatedReviewHostAdapter.executableNames], ["grok"]);
    assert.equal(adapter.grokBuildHostProfile.id, "grok-build");
    assert.deepEqual(adapter.grokBuildHostProfile.executables, { names: ["grok"], windowsNames: ["grok.exe"] });
    assert.equal(adapter.grokBuildHostProfile.instructionTarget.path, "AGENTS.md");
    assert.equal(adapter.grokBuildHostProfile.makeItSo.path, ".grok/commands/make-it-so.md");
    assert.equal(adapter.grokBuildHostProfile.makeItSo.invocation, "/make-it-so");
    assert.equal("commandTargets" in adapter.grokBuildHostProfile, false);
    assert.equal("instructionTargets" in adapter.grokBuildHostProfile, false);
    assert.equal("todo" in adapter.grokBuildHostProfile, false);
    assert.equal("dialogue" in adapter.grokBuildHostProfile, false);
    assert.equal("hooks" in adapter.grokBuildHostProfile, false);
    assert.equal("supportsProjectCommands" in adapter.grokBuildHostProfile, false);
    assert.equal(adapter.grokBuildHostProfile.taskList.support, "unsupported");
    assert.equal(adapter.grokBuildHostProfile.subagents.support, "supported");
    assert.equal(adapter.grokBuildHostProfile.review.local.support, "supported");
    assert.equal(adapter.grokBuildHostProfile.review.local.readOnly, true);
    assert.match(adapter.grokBuildHostProfile.review.local.description, /returns one candidate lane result to the main session/);
    assert.doesNotMatch(adapter.grokBuildHostProfile.review.local.description, /writes only named review evidence|invokes QUBE's configured publisher/);
    assert.deepEqual(adapter.grokBuildHostProfile.review.local.agents.map((target) => target.renderer), [
      "grok-review-focus-agent",
      "grok-review-explorer-agent",
      "grok-review-digest-agent",
      "grok-review-librarian-agent",
    ]);
    assert.equal(adapter.grokBuildHostProfile.review.isolated.support, "supported");
    assert.deepEqual(adapter.grokBuildHostProfile.review.isolated.agents, []);
    assert.equal(adapter.grokBuildHostProfile.modelDiscovery.support, "supported");
    assert.equal("executableNames" in adapter.grokBuildHostProfile.modelDiscovery, false);
    assert.equal(adapter.grokBuildHostProfile.umpire.continuation.support, "experimental");
    assert.equal(adapter.grokBuildHostProfile.umpire.continuation.currentIssueRecovery, true);
    assert.deepEqual(adapter.grokBuildHostProfile.umpire.probe.command, ["qube", "aiu", "doctor", "--json"]);
    assert.deepEqual(adapter.grokBuildHostProfile.trust.actions[0].paths, [".grok/hooks/ai-umpire.json"]);
    assert.equal(adapter.grokBuildHostProfile.trust.actions[1].command, "/hooks-trust");
  });

  it("builds isolated-review argv without a product copy", () => {
    const built = adapter.isolatedReviewHostAdapter.buildInvocation({
      repoRoot: "/repo",
      model: "grok-4.5",
      effort: null,
      maxTurns: 8,
      prompt: "inspect",
      promptPath: "/repo/.git/qube/prompt",
      schemaPath: null,
      schemaJson: "{}",
    }, "grok");
    assert.ok(built.args.includes("--prompt-file"));
    assert.ok(built.args.includes("--sandbox"));
    assert.equal(built.args[built.args.indexOf("--deny")], "--deny");
    assert.ok(built.args.includes("Bash(*)"), "Grok Build route must keep the Bash(*) shell deny");
    assert.equal(adapter.isolatedReviewHostAdapter.capabilities.shell, false);
    assert.equal(built.stdin, null);
  });

  it("parses grok models output", () => {
    const catalog = adapter.parseGrokModelCatalog("Available models:\n- grok-4.5\n- grok-4.6\n");
    assert.deepEqual(catalog, ["grok-4.5", "grok-4.6"]);

    const calls = [];
    const models = adapter.grokBuildHostProfile.modelDiscovery.listModels({
      executable: "node",
      prefixArgs: ["grok-script.js"],
      runCommand(executable, args) {
        calls.push([executable, args]);
        return "Available models:\n- grok-4.5\n- grok-4.6\n";
      },
    });
    assert.deepEqual(models, ["grok-4.5", "grok-4.6"]);
    assert.deepEqual(calls, [["node", ["grok-script.js", "models"]]]);
  });

  it("validates listed models with optional bracketed CLI options and preserves them in argv", () => {
    const catalogOutput = "Available models:\n  - default\n  * grok-4.7 (default)\n  - grok-4.6\n";
    const probe = (model) => adapter.isolatedReviewHostAdapter.probeAfterVersion({
      model,
      executable: "grok",
      prefixArgs: [],
      version: "grok 2.0.25",
      runCommand(_executable, args) {
        assert.deepEqual(args, ["models"]);
        return catalogOutput;
      },
    });

    assert.deepEqual(probe("grok-4.7[fast=true]"), { status: "ready", modelListed: true, diagnostic: null });
    assert.deepEqual(probe("grok-4.7"), { status: "ready", modelListed: true, diagnostic: null });
    assert.deepEqual(probe("default"), { status: "ready", modelListed: true, diagnostic: null });

    const invalid = probe("nonexistent[fast=true]");
    assert.equal(invalid.status, "blocked");
    assert.equal(invalid.modelListed, false);
    assert.match(invalid.diagnostic, /nonexistent\[fast=true\]/);

    const emptyBracket = probe("grok-4.7[]");
    assert.equal(emptyBracket.status, "blocked");
    assert.equal(emptyBracket.modelListed, false);

    const built = adapter.isolatedReviewHostAdapter.buildInvocation({
      repoRoot: "/repo",
      model: "grok-4.7[fast=true]",
      effort: "high",
      maxTurns: 8,
      prompt: "inspect",
      promptPath: "/repo/.git/qube/prompt",
      schemaPath: null,
      schemaJson: "{}",
    }, "grok");
    assert.equal(built.args[built.args.indexOf("--model") + 1], "grok-4.7[fast=true]");
    assert.equal(built.args[built.args.indexOf("--reasoning-effort") + 1], "high");
    assert.equal(built.args[built.args.indexOf("--output-format") + 1], "json");
    assert.ok(built.args.includes("--rules"));
    assert.equal(built.args.includes("--json-schema"), false);

    const macBuilt = adapter.buildGrokBuildInvocation({
      repoRoot: "/repo",
      model: "grok-4.7[fast=true]",
      effort: "high",
      maxTurns: 8,
      prompt: "inspect",
      promptPath: "/repo/.git/qube/prompt",
      schemaPath: null,
      schemaJson: "{\"type\":\"object\"}",
    }, "darwin");
    assert.equal(macBuilt.args[macBuilt.args.indexOf("--sandbox") + 1], "read-only");
    assert.match(macBuilt.args[macBuilt.args.indexOf("--rules") + 1], /\{"type":"object"\}/);

    const linuxBuilt = adapter.buildGrokBuildInvocation({
      repoRoot: "/repo",
      model: "grok-4.7[fast=true]",
      effort: "high",
      maxTurns: 8,
      prompt: "inspect",
      promptPath: "/repo/.git/qube/prompt",
      schemaPath: null,
      schemaJson: "{}",
    }, "linux");
    assert.equal(linuxBuilt.args[linuxBuilt.args.indexOf("--sandbox") + 1], "strict");
  });

  it("extracts a terminal JSON object after multi-turn prose or fenced output and rejects trailing prose", () => {
    const final = JSON.stringify({ status: "passed", findings: [] });
    const prefaced = adapter.isolatedReviewHostAdapter.parseEnvelope(JSON.stringify({
      text: `I'll inspect the diff.\n\n${final}`,
      sessionId: "grok-prefaced",
    }));
    assert.equal(prefaced.text, final);
    assert.deepEqual(prefaced.transientTexts, []);
    assert.equal(prefaced.sessionId, "grok-prefaced");

    const fenced = adapter.isolatedReviewHostAdapter.parseEnvelope(JSON.stringify({
      text: `Checked all files.\n\n\`\`\`json\n${final}\n\`\`\``,
      sessionId: "grok-fenced",
    }));
    assert.equal(fenced.text, final);
    assert.deepEqual(fenced.transientTexts, []);

    const withPriorStatus = adapter.isolatedReviewHostAdapter.parseEnvelope(JSON.stringify({
      text: `Step 1: {"status":"pending"}\nStep 2: ${final}`,
      sessionId: "grok-prior",
    }));
    assert.equal(withPriorStatus.text, final);
    assert.deepEqual(withPriorStatus.transientTexts, ['{"status":"pending"}']);

    const trailingProse = adapter.isolatedReviewHostAdapter.parseEnvelope(JSON.stringify({
      text: `${final}\nDone reviewing.`,
      sessionId: "grok-trailing",
    }));
    assert.equal(trailingProse, null);
  });

  it("separates noisy JSONL progress from the final review payload", () => {
    const progress = JSON.stringify({ status: "pending" });
    const final = JSON.stringify({ status: "passed" });
    const parsed = adapter.isolatedReviewHostAdapter.parseEnvelope([
      "starting review",
      JSON.stringify({ type: "progress", message: "reading" }),
      JSON.stringify({ text: progress, sessionId: "grok-session" }),
      JSON.stringify({ text: final, model: "grok-4.6", usage: { input_tokens: 10 } }),
      JSON.stringify({ type: "telemetry" }),
    ].join("\n"));

    assert.equal(parsed.text, final);
    assert.deepEqual(parsed.transientTexts, [progress]);
    assert.equal(parsed.sessionId, "grok-session");
    assert.equal(parsed.reportedModel, "grok-4.6");
    assert.equal(parsed.usage.inputTokens, 10);
    assert.equal(parsed.successfulToolCalls, undefined);
  });

  it("reports no successful tool call count for recorded Grok Build output", () => {
    const recorded = readFileSync(new URL("./fixtures/review-output.json", import.meta.url), "utf8");
    const record = JSON.parse(recorded);
    assert.equal(record.num_turns, 2, "the recorded run made tool calls across model turns");
    const parsed = adapter.isolatedReviewHostAdapter.parseEnvelope(recorded);

    assert.equal(parsed.text, JSON.stringify(record.structuredOutput));
    assert.equal(parsed.sessionId, record.sessionId);
    assert.equal(parsed.usage.inputTokens, record.usage.input_tokens);
    assert.equal("successfulToolCalls" in parsed, false);
  });

  it("does not read a count of 0 from an empty tool_calls array after records with tool calls", () => {
    const final = JSON.stringify({ status: "passed" });
    const parsed = adapter.isolatedReviewHostAdapter.parseEnvelope([
      JSON.stringify({ type: "tool_call", tool_calls: [{ name: "read_file" }, { name: "grep" }], toolCalls: 2 }),
      JSON.stringify({ text: final, sessionId: "grok-session", tool_calls: [] }),
    ].join("\n"));

    assert.equal(parsed.text, final);
    assert.notEqual(parsed.successfulToolCalls, 0);
    assert.equal("successfulToolCalls" in parsed, false);
  });

  it("prefers structured output over provisional text objects", () => {
    const pending = { status: "inconclusive", findings: [], blockers: [] };
    const final = { status: "passed", findings: [], blockers: [] };
    const parsed = adapter.isolatedReviewHostAdapter.parseEnvelope(JSON.stringify({
      text: `${JSON.stringify(pending)}${JSON.stringify(pending)}`,
      structuredOutput: final,
      sessionId: "grok-structured",
    }));

    assert.deepEqual(JSON.parse(parsed.text), final);
    assert.equal("transientTexts" in parsed, false);
    assert.equal(parsed.sessionId, "grok-structured");
  });

  it("falls back to the last text object when structured output is not an object", () => {
    const pending = JSON.stringify({ status: "pending" });
    const final = JSON.stringify({ status: "passed" });
    const parsed = adapter.isolatedReviewHostAdapter.parseEnvelope(JSON.stringify({
      text: `${pending}${final}`,
      structuredOutput: "not-json",
    }));

    assert.equal(parsed.text, final);
    assert.deepEqual(parsed.transientTexts, [pending]);
  });

  it("parses a Grok stop-hook payload and rejects Claude snake_case", () => {
    const parsed = adapter.parseGrokStopPayload({
      cwd: "/repo",
      hookEventName: "stop",
      sessionId: "s1",
      stopHookActive: false,
      reason: "end_turn",
    });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.payload.session_id, "s1");
    assert.equal(adapter.isGrokSessionEndReason("end_turn"), false);
    assert.equal(adapter.isGrokSessionEndReason("abort"), true);
    const rejected = adapter.parseGrokStopPayload({
      cwd: "/repo",
      hook_event_name: "Stop",
      session_id: "s1",
      stop_hook_active: false,
    });
    assert.equal(rejected.ok, false);
  });

  it("owns the Stop hook file content", () => {
    assert.equal(adapter.grokBuildStopHookFile.relativePath.replaceAll("\\", "/"), ".grok/hooks/ai-umpire.json");
    assert.match(adapter.grokBuildStopHookFile.content, /hook-stop --tool grok-build/);
  });

  it("owns the executable Grok continuation contract", () => {
    const decoded = adapter.grokBuildContinuationAdapter.decodeEvent({ cwd: "/repo", hookEventName: "stop", sessionId: "g1", stopHookActive: false, reason: "channel_closed" });
    assert.equal(decoded.ok, true);
    assert.equal(decoded.event.sessionEnd, true);
    assert.deepEqual(adapter.grokBuildContinuationAdapter.encodeResponse({ decision: "block", prompt: "Continue." }).response, { decision: "block", reason: "Continue." });
    assert.equal(adapter.grokBuildContinuationAdapter.probe({ surface: "plugin-event", version: null }).status, "blocked");
  });
});
