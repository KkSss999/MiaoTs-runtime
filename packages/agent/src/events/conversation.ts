import { spillDetail } from '../context/spill';
import { inputTags } from '../sessions/input-tags';
import type { AgentMessage } from '../core';
import type {
  AssistantMessage,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from '../model/native/index';
import {
  classifyAgentError,
  parseMiaoNotice,
  describeMiaoTool,
  describeMiaoToolDetail,
  presentToolCall,
  operationResultStatus,
  operationResultDetail,
  resultStatusMessage,
  type AgentImage,
  type MiaoConversationMessage,
  type MiaoWorkflowRun,
  type MiaoWorkflowStep,
} from '../foundation/contracts/index';

/**
 * Project the stored provider transcript into the conversation people review.
 * Consecutive tool calls share one workflow row. Model prose ends that group,
 * so the next tool call begins a new row at its actual position in the transcript.
 */
export function toConversation(
  messages: readonly AgentMessage[],
  workflow: readonly MiaoWorkflowStep[] = [],
  workflowRuns: readonly MiaoWorkflowRun[] = [],
  _isAskPending: (askId: string) => boolean = () => false,
  _getOwnerRequest?: (askId: string) => { status: string; answer?: string | null } | null,
  startIndex = 0,
): MiaoConversationMessage[] {
  const conversation: MiaoConversationMessage[] = [];
  const storedSteps = new Map(workflow.map((step) => [step.id, step]));
  const exactRunIndices = new Set(workflowRuns.map((run) => run.userMessageIndex));
  const userEntries = new Map<number, MiaoConversationMessage>();
  let steps: MiaoWorkflowStep[] = [];
  let workflowStartIndex: number | undefined;
  let workflowEndIndex: number | undefined;
  let userMessageIndex = -1;
  let userTimestamp = 0;
  let currentUser: MiaoConversationMessage | null = null;
  let lastActivityTimestamp = 0;
  const flushWorkflowGroup = (): void => {
    if (steps.length > 0) {
      conversation.push({
        role: 'assistant',
        text: '',
        sentAt: steps[0]?.startedAt,
        workflow: steps.map((step) => ({
          ...step,
          ...(step.trail ? { trail: { ...step.trail } } : {}),
        })),
        ...(workflowStartIndex !== undefined ? { transcriptStartIndex: workflowStartIndex } : {}),
        ...(workflowEndIndex !== undefined ? { transcriptEndIndex: workflowEndIndex } : {}),
      });
    }
    steps = [];
    workflowStartIndex = undefined;
    workflowEndIndex = undefined;
  };

  const finishUserTurn = (): void => {
    flushWorkflowGroup();
    // Legacy transcripts lack run timing metadata. Their user/assistant
    // timestamps still provide a useful elapsed-time approximation.
    if (
      currentUser &&
      !exactRunIndices.has(userMessageIndex) &&
      userTimestamp > 0 &&
      lastActivityTimestamp >= userTimestamp
    ) {
      currentUser.workflowDurationMs = lastActivityTimestamp - userTimestamp;
    }
    userMessageIndex = -1;
    userTimestamp = 0;
    currentUser = null;
    lastActivityTimestamp = 0;
  };

  for (
    let messageIndex = Math.max(0, Math.trunc(startIndex));
    messageIndex < messages.length;
    messageIndex += 1
  ) {
    const message = messages[messageIndex];
    if (!message) continue;

    if (message.role === 'user') {
      finishUserTurn();
      const entry = projectUser(message as UserMessage, messageIndex);
      if (entry) {
        conversation.push(entry);
        userMessageIndex = messageIndex;
        userTimestamp = message.timestamp;
        currentUser = entry;
        userEntries.set(messageIndex, entry);
      }
      continue;
    }

    if (message.role === 'assistant') {
      const assistant = message as AssistantMessage;
      const entry = projectAssistant(assistant);
      if (entry && entry.text.trim().length > 0) {
        // Prose is the boundary between two groups of tool calls. When a
        // provider turn contains both, the text precedes that turn's calls.
        flushWorkflowGroup();
        conversation.push({
          ...entry,
          transcriptStartIndex: messageIndex,
          transcriptEndIndex: messageIndex,
        });
        lastActivityTimestamp = assistant.timestamp;
      }
      for (const part of assistant.content) {
        if (part.type !== 'toolCall' || steps.some((step) => step.id === part.id)) continue;
        const stored = storedSteps.get(part.id);
        if (workflowStartIndex === undefined) workflowStartIndex = messageIndex;
        workflowEndIndex = messageIndex;
        // The name comes from the tool, not from the record: a step stored
        // before the names were translated still reads in the user's language.
        steps.push(
          stored
            ? {
                ...stored,
                title:
                  presentToolCall(stored.toolName, part.arguments)?.title ??
                  describeMiaoTool(stored.toolName),
              }
            : {
                id: part.id,
                title:
                  presentToolCall(part.name, part.arguments)?.title ?? describeMiaoTool(part.name),
                detail:
                  presentToolCall(part.name, part.arguments)?.detail ??
                  describeMiaoToolDetail(part.name, part.arguments),
                state: 'active',
                toolName: part.name,
                startedAt: assistant.timestamp,
              },
        );
        lastActivityTimestamp = assistant.timestamp;
      }
      continue;
    }

    if (message.role === 'toolResult') {
      const result = message as ToolResultMessage;
      const index = steps.findIndex((step) => step.id === result.toolCallId);
      if (index !== -1) workflowEndIndex = messageIndex;
      const toolName = index !== -1 ? steps[index]?.toolName : undefined;
      const resultStatus = operationResultStatus(result.details, toolName);
      if (index !== -1 && storedSteps.has(result.toolCallId) && resultStatus) {
        steps[index] = { ...steps[index]!, resultStatus };
      }
      if (index !== -1 && !storedSteps.has(result.toolCallId)) {
        const step = steps[index];
        if (step) {
          const endedAt = result.timestamp;
          const error = result.isError
            ? classifyAgentError(joinText(result.content) || 'Tool failed')
            : null;
          const resultDetail = toolName
            ? operationResultDetail(result.details, toolName)
            : undefined;
          const detail = resultDetail
            ? [step.detail, resultDetail].filter(Boolean).join(' · ')
            : step.detail;
          steps[index] = {
            ...step,
            state: result.isError ? 'error' : 'done',
            detail: spillDetail(result.details, detail),
            ...(resultStatus ? { resultStatus } : {}),
            endedAt,
            durationMs: Math.max(0, endedAt - step.startedAt),
            ...(error
              ? { error: resultStatusMessage(resultStatus) ?? error.message, errorCode: error.code }
              : {}),
          };
        }
      }
      if (index !== -1) lastActivityTimestamp = result.timestamp;
    }
  }

  finishUserTurn();
  for (const run of workflowRuns) {
    const user = userEntries.get(run.userMessageIndex);
    if (user && run.endMessageIndex >= run.userMessageIndex) {
      user.workflowDurationMs = run.durationMs;
    }
  }
  return conversation;
}

function projectUser(message: UserMessage, messageIndex: number): MiaoConversationMessage | null {
  const tags = inputTags(message);
  const { id: inputId, delivery: inputDelivery, source, sender } = tags;
  const delivery =
    inputDelivery === 'steer' || inputDelivery === 'queue' ? inputDelivery : undefined;
  const input =
    typeof inputId === 'string'
      ? {
          inputId,
          ...(delivery ? { delivery } : {}),
          ...(source === 'host' || source === 'owner' || source === 'agent' ? { source } : {}),
          ...(sender ? { sender } : {}),
          ...(source === 'owner' && tags.ownerAnswer?.kind === 'owner-answer'
            ? { ownerAnswer: tags.ownerAnswer }
            : {}),
        }
      : {};
  const text =
    typeof message.content === 'string'
      ? message.content
      : message.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n');
  const noticeBody = parseMiaoNotice(text);
  if (noticeBody?.startsWith('上下文快照：') || noticeBody?.startsWith('Context snapshot:'))
    return null;
  // A user turn is usually a bare string, but the provider type also allows a
  // part array once attachments are involved.
  if (typeof message.content === 'string') {
    const notice = parseMiaoNotice(message.content);
    return {
      role: notice === null ? 'user' : 'notice',
      text: notice ?? message.content,
      sentAt: message.timestamp,
      ...input,
      transcriptStartIndex: messageIndex,
      transcriptEndIndex: messageIndex,
    };
  }
  const images: AgentImage[] = [];
  for (const part of message.content) {
    if (part.type === 'image' && supportedMimeType(part.mimeType)) {
      images.push({ mimeType: part.mimeType, data: part.data });
    }
  }
  const visibleText = joinText(message.content);
  const notice = images.length === 0 ? parseMiaoNotice(visibleText) : null;
  return {
    role: notice === null ? 'user' : 'notice',
    text: notice ?? visibleText,
    sentAt: message.timestamp,
    ...input,
    ...(images.length > 0 ? { images } : {}),
    transcriptStartIndex: messageIndex,
    transcriptEndIndex: messageIndex,
  };
}

function supportedMimeType(value: string): value is AgentImage['mimeType'] {
  return (
    value === 'image/png' ||
    value === 'image/jpeg' ||
    value === 'image/webp' ||
    value === 'image/gif'
  );
}

function projectAssistant(message: AssistantMessage): MiaoConversationMessage | null {
  return { role: 'assistant', text: joinText(message.content), sentAt: message.timestamp };
}

function joinText(parts: readonly { type: string; text?: string }[]): string {
  return parts
    .filter((part): part is TextContent => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}
