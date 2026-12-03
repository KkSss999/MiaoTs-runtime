import { checkOfficialToolDependency, toolUnavailableReason } from '../foundation/contracts/index';
import type { ToolCallAudit } from '../agent/miao-agent';
import type { HarnessPlan } from '../harness';
import type { HarnessRuntimeAuthority } from '../harness/authority';
import type { AgentManagerOptions } from './agent-manager';

interface ToolCallPolicyPorts {
  harness: Pick<HarnessRuntimeAuthority, 'beforeTool' | 'afterTool' | 'rejectTool'>;
  plan(sessionId: string): HarnessPlan | undefined;
  isResearch(sessionId: string): boolean;
  researchToolAllowed(name: string, args: unknown): boolean;
  allowUnofficialTools: boolean;
  onBefore?: AgentManagerOptions['onBeforeToolCall'];
  onAfter?: AgentManagerOptions['onAfterToolCall'];
}

/** Single fail-closed execution gate; records only calls admitted to Harness auditing. */
export class ToolCallPolicy {
  private readonly toolAudits: ToolCallAudit[] = [];
  private readonly harness: ToolCallPolicyPorts['harness'];
  constructor(private readonly port: ToolCallPolicyPorts) {
    this.harness = port.harness;
  }
  audits(): ToolCallAudit[] {
    return [...this.toolAudits];
  }
  private deny(audit: ToolCallAudit, reason: string, code = 'TOOL_POLICY_BLOCKED') {
    this.harness.rejectTool(audit, code);
    return { block: true, reason };
  }
  before: NonNullable<AgentManagerOptions['onBeforeToolCall']> = (audit) => {
    if (audit.blocked)
      return this.deny(
        audit,
        'Rejected before tool dispatch.',
        audit.rejectionCode ?? 'TOOL_PRE_DISPATCH_REJECTED',
      );
    const unavailable = toolUnavailableReason(audit.toolName, audit.args);
    if (unavailable) return this.deny(audit, unavailable);
    const plan = this.port.plan(audit.sessionId);
    if (!this.port.allowUnofficialTools && !plan?.toolNames.includes(audit.toolName))
      return this.deny(audit, 'TOOL_UNAVAILABLE: tool is not bound to the current Harness.');
    const bound = plan?.capabilityBindings.find((binding) => binding.name === audit.toolName);
    if (
      bound &&
      checkOfficialToolDependency(audit.toolName, {
        id: bound.contractId,
        contractVersion: bound.contractVersion,
        implementationVersion: bound.implementationVersion,
        resultSchemaId: bound.resultSchemaId,
        resultVersion: bound.resultVersion,
      }).length
    )
      return this.deny(audit, 'TOOL_DEPENDENCY_MISMATCH: refresh the official capability binding.');
    if (
      bound?.inputSchemaFingerprint &&
      bound.inputSchemaFingerprint !== audit.inputSchemaFingerprint
    )
      return this.deny(
        audit,
        'TOOL_CONTRACT_CHANGED: refresh the current Harness before executing.',
      );
    if (
      this.port.isResearch(audit.sessionId) &&
      !this.port.researchToolAllowed(audit.toolName, audit.args)
    )
      return this.deny(
        audit,
        'RESEARCH_READ_ONLY: this experiment only permits browsing and reading evidence',
      );
    this.toolAudits.push(audit);
    const recorded = this.harness.beforeTool(audit);
    if (recorded?.block) {
      if (recorded.reason !== 'TOOL_INVOCATION_ALREADY_RECORDED')
        this.harness.rejectTool(audit, 'HARNESS_ADMISSION_REJECTED');
      return recorded;
    }
    const explicit = this.port.onBefore?.(audit);
    if (explicit?.block)
      return this.deny(audit, explicit.reason ?? 'Blocked by host policy.', 'HOST_POLICY_BLOCKED');

    return undefined;
  };

  after: NonNullable<AgentManagerOptions['onAfterToolCall']> = (audit) => {
    this.toolAudits.push(audit);
    this.harness.afterTool(audit);
    this.port.onAfter?.(audit);
  };
}
