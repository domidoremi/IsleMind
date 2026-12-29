import type { SkillDefinition } from "@/types/skillContracts";
import type {
  WorkflowDefinitionRecord,
  WorkflowDefinitionToolRequest,
  WorkflowDefinitionValidationResult,
} from "./workflowDefinitionPolicy";
import type { WorkflowStepObservation } from "./workflowStepExecutor";

export interface WorkflowSkillFormattingPolicyDependencies {
  redactSensitiveText(value: string): string;
  clampWorkflowOutput(value: string, limit: number): string;
  formatToolRequestIdentity(request: WorkflowDefinitionToolRequest | undefined): string;
}

interface WorkflowSkillFormattingInput {
  workflow: WorkflowDefinitionRecord;
  serializedDefinition: string;
  priority?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface WorkflowSkillFormattingPolicy {
  buildWorkflowSkillDefinition(input: WorkflowSkillFormattingInput): SkillDefinition;
  collectWorkflowToolRefs(workflow: WorkflowDefinitionRecord): string[];
  collectReusableWorkflowToolArguments(
    request: WorkflowDefinitionToolRequest | undefined,
    observation?: WorkflowStepObservation,
  ): { profile?: string; profileReason?: string } | undefined;
  buildWorkflowApprovalSummary(
    workflow: WorkflowDefinitionRecord,
    validation: Pick<
      WorkflowDefinitionValidationResult,
      "ok" | "errors" | "warnings"
    >,
  ): string;
  collectWorkflowRagProfileRequirements(
    workflow: WorkflowDefinitionRecord,
  ): string[];
}

const WORKFLOW_RAG_PROFILE_REQUIREMENT_LIMIT = 180;
const WORKFLOW_SKILL_PROMPT_TEXT_LIMIT = 360;
const WORKFLOW_SKILL_PROMPT_LIST_ITEM_LIMIT = 180;
const WORKFLOW_SKILL_PREVIEW_TEXT_LIMIT = 180;
const WORKFLOW_SKILL_PREVIEW_LIST_ITEM_LIMIT = 140;
const WORKFLOW_APPROVAL_SUMMARY_LINE_LIMIT = 360;
const RAG_CONTEXT_PACK_TOOL_ID = "rag:context_pack";
const RAG_CONTEXT_PACK_TOOL_NAME = "rag.context_pack";
const RAG_PROFILE_VALUES = new Set(["fast", "balanced", "deep", "offline"]);

export function createWorkflowSkillFormattingPolicy(
  dependencies: WorkflowSkillFormattingPolicyDependencies,
): WorkflowSkillFormattingPolicy {
  function safePreviewText(value: string, limit: number): string {
    return dependencies
      .clampWorkflowOutput(
        dependencies.redactSensitiveText(value.replace(/\s+/g, " ").trim()),
        limit,
      )
      .replace(/\n\[output truncated\]$/, " [truncated]")
      .trim();
  }

  function safePreviewList(values: readonly string[], limit: number): string[] {
    return values.map((value) => safePreviewText(value, limit)).filter(Boolean);
  }

  function safeApprovalSummary(value: string): string {
    return value
      .split("\n")
      .map((line) =>
        safePreviewText(line, WORKFLOW_APPROVAL_SUMMARY_LINE_LIMIT),
      )
      .filter(Boolean)
      .join("\n");
  }

  function formatToolRequest(request?: WorkflowDefinitionToolRequest): string {
    return dependencies.formatToolRequestIdentity(request);
  }

  function collectWorkflowToolRefs(
    workflow: WorkflowDefinitionRecord,
  ): string[] {
    const refs = workflow.steps
      .map((step) => step.toolRequest)
      .filter((request): request is WorkflowDefinitionToolRequest => Boolean(request))
      .map(formatToolRequest)
      .filter(Boolean);
    return [...new Set(refs)];
  }

  function parseObservationOutput(output?: string): Record<string, unknown> | undefined {
    if (!output?.trim()) return undefined;
    try {
      const parsed = JSON.parse(output);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  // A chat trace can contain transient inputs. Only these reviewable preferences are reusable.
  function collectReusableWorkflowToolArguments(
    request: WorkflowDefinitionToolRequest | undefined,
    observation?: WorkflowStepObservation,
  ) {
    // An MCP tool can share the display name; a bare name alone is not proof of origin.
    if (!request || request.serverId !== undefined ||
      (request.source !== undefined && request.source !== "rag") ||
      (request.name !== undefined && request.name !== RAG_CONTEXT_PACK_TOOL_NAME) ||
      (request.toolId !== undefined
        ? request.toolId !== RAG_CONTEXT_PACK_TOOL_ID
        : request.source !== "rag" || request.name !== RAG_CONTEXT_PACK_TOOL_NAME)
    ) return undefined;
    const sources = [request.arguments, observation?.diagnostic.metadata, parseObservationOutput(observation?.output)];
    const args: { profile?: string; profileReason?: string } = {};
    for (const source of sources) {
      const profile = typeof source?.profile === "string" ? source.profile.trim() : "";
      if (!args.profile && RAG_PROFILE_VALUES.has(profile)) args.profile = profile;
      if (!args.profileReason && typeof source?.profileReason === "string") {
        const reason = safePreviewText(source.profileReason, WORKFLOW_RAG_PROFILE_REQUIREMENT_LIMIT);
        if (reason) args.profileReason = reason;
      }
    }
    return args.profile || args.profileReason ? args : undefined;
  }

  function collectWorkflowRagProfileRequirements(
    workflow: WorkflowDefinitionRecord,
  ): string[] {
    const requirements = workflow.steps
      .flatMap((step) => {
        const args = collectReusableWorkflowToolArguments(step.toolRequest);
        if (!args) return [];
        const values: string[] = [];
        if (args.profile) {
          values.push(safePreviewText(`RAG profile: ${args.profile}`, WORKFLOW_RAG_PROFILE_REQUIREMENT_LIMIT));
        }
        const { profileReason } = args;
        if (profileReason) {
          values.push(
            safePreviewText(
              `RAG profile reason: ${profileReason}`,
              WORKFLOW_RAG_PROFILE_REQUIREMENT_LIMIT,
            ),
          );
        }
        return values;
      })
      .filter(Boolean);
    return [...new Set(requirements)];
  }

  function buildWorkflowSkillPrompt(
    workflow: WorkflowDefinitionRecord,
    serializedDefinition: string,
  ): string {
    const requirements = collectWorkflowRagProfileRequirements(workflow);
    const stepLines = workflow.steps.map((step, index) => {
      const tool = formatToolRequest(step.toolRequest);
      const title = safePreviewText(step.title, WORKFLOW_SKILL_PROMPT_TEXT_LIMIT) || `Step ${index + 1}`;
      const checks = safePreviewList(step.acceptance ?? [], WORKFLOW_SKILL_PROMPT_LIST_ITEM_LIMIT);
      const acceptance = checks.length ? ` Acceptance: ${checks.join("; ")}.` : "";
      return `${index + 1}. ${title}${tool ? ` Tool: ${tool}.` : ""}${acceptance}`;
    });
    const name = safePreviewText(workflow.name, WORKFLOW_SKILL_PROMPT_TEXT_LIMIT) || "Agent workflow";
    const description = safePreviewText(workflow.description ?? "", WORKFLOW_SKILL_PROMPT_TEXT_LIMIT);
    const checks = safePreviewList(workflow.acceptanceChecks, WORKFLOW_SKILL_PROMPT_LIST_ITEM_LIMIT);
    return [
      `Agentic workflow: ${name}`,
      description ? `Description: ${description}` : "",
      `Permission ceiling: ${workflow.permissionCeiling}.`,
      `Expected output: ${workflow.expectedOutput ?? "reply"}.`,
      requirements.length ? `RAG profile requirements: ${requirements.join("; ")}.` : "",
      "Execution policy: run only when the user selects, enables, or explicitly asks for this workflow. Do not create, modify, enable, or save workflows silently. Respect visible permission gates and preserve trace evidence.",
      "Steps:",
      ...stepLines,
      checks.length ? `Acceptance checks: ${checks.join("; ")}` : "",
      "Workflow definition:",
      serializedDefinition,
    ].filter(Boolean).join("\n");
  }

  function finiteNumberOr(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  }

  // Both chat review and persistence rebuild the skill from the decoded workflow.
  function buildWorkflowSkillDefinition(input: WorkflowSkillFormattingInput): SkillDefinition {
    const { workflow } = input;
    const output = workflow.expectedOutput ?? "reply";
    return {
      schema: "islemind.skill.v1",
      id: `skill-${workflow.id}`,
      name: workflow.name,
      layer: "advanced",
      version: "1.0.0",
      description: workflow.description ?? `Agentic workflow: ${workflow.name}`,
      tags: [
        "agent-workflow",
        `workflow:${workflow.id}`,
        workflow.enabled ? "workflow-status:enabled" : "workflow-status:disabled",
        `permission:${workflow.permissionCeiling}`,
        `output:${output}`,
        ...workflow.triggerHints.slice(0, 5).map((hint) => `trigger:${hint}`),
      ].map((tag) => tag.slice(0, 80)),
      priority: finiteNumberOr(input.priority, 50),
      systemPrompt: buildWorkflowSkillPrompt(workflow, input.serializedDefinition),
      enabledTools: collectWorkflowToolRefs(workflow),
      expectedReplyFormat: `agent-workflow-output:${output}`,
      stackPolicy: "append",
      createdAt: finiteNumberOr(input.createdAt, workflow.createdAt),
      updatedAt: finiteNumberOr(input.updatedAt, workflow.updatedAt),
    };
  }

  function buildWorkflowApprovalSummary(
    workflow: WorkflowDefinitionRecord,
    validation: Pick<
      WorkflowDefinitionValidationResult,
      "ok" | "errors" | "warnings"
    >,
  ): string {
    const ragProfileRequirements =
      collectWorkflowRagProfileRequirements(workflow);
    const requiredTools = collectWorkflowToolRefs(workflow);
    const lines = [
      `Workflow: ${safePreviewText(workflow.name, WORKFLOW_SKILL_PREVIEW_TEXT_LIMIT) || "Agent workflow"}`,
      `Enabled by default: ${workflow.enabled ? "yes" : "no"}`,
      `Permission ceiling: ${workflow.permissionCeiling}`,
      `Expected output: ${workflow.expectedOutput ?? "reply"}`,
      `Steps: ${workflow.steps.length}`,
      `Required tools: ${requiredTools.join(", ") || "none"}`,
      ragProfileRequirements.length
        ? `RAG profile requirements: ${ragProfileRequirements.join("; ")}`
        : "",
      workflow.acceptanceChecks.length
        ? `Acceptance checks: ${safePreviewList(workflow.acceptanceChecks, WORKFLOW_SKILL_PREVIEW_LIST_ITEM_LIMIT).join("; ")}`
        : "",
      validation.errors.length
        ? `Errors: ${safePreviewList(validation.errors, WORKFLOW_SKILL_PREVIEW_LIST_ITEM_LIMIT).join("; ")}`
        : "",
      validation.warnings.length
        ? `Warnings: ${safePreviewList(validation.warnings, WORKFLOW_SKILL_PREVIEW_LIST_ITEM_LIMIT).join("; ")}`
        : "",
    ].filter(Boolean);
    return safeApprovalSummary(lines.join("\n"));
  }

  return {
    buildWorkflowApprovalSummary,
    buildWorkflowSkillDefinition,
    collectWorkflowToolRefs,
    collectReusableWorkflowToolArguments,
    collectWorkflowRagProfileRequirements,
  };
}
