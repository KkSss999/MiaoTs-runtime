// Framework dependency slice; preserves legacy persisted shapes during adoption.
/**
 * Provider / runtime error classification.
 *
 * The Renderer must never have to parse a raw provider string to decide how to
 * present a failure.
 */
export const AGENT_ERROR_CODES = [
  'AGENT_WRITE_IN_PROGRESS',
  'AGENT_QUEUE_FULL',
  'AGENT_INPUT_NOT_FOUND',
  'AGENT_INPUT_DELIVERED',
  'AGENT_BUSY',
  'HARNESS_CONFIGURATION_ERROR',
  'AUTH_ERROR',
  'RATE_LIMITED',
  'MODEL_NOT_FOUND',
  'MODEL_IMAGE_UNSUPPORTED',
  'PROVIDER_REQUEST_REJECTED',
  'PROVIDER_UNAVAILABLE',
  'REQUEST_TOO_LARGE',
  'MODEL_PROTOCOL_MISMATCH',
  'EMPTY_RESPONSE',
  'TRUNCATED_RESPONSE',
  'NETWORK_ERROR',
  'CONTEXT_TOO_LARGE',
  'ABORTED',
  'TOOL_ERROR',
  'RUNTIME_ERROR',
  'INVALID_COMMAND',
  'SESSION_NOT_FOUND',
  'UNKNOWN',
] as const;

export type AgentErrorCode = (typeof AGENT_ERROR_CODES)[number];

export function isAgentErrorCode(value: unknown): value is AgentErrorCode {
  return typeof value === 'string' && AGENT_ERROR_CODES.some((code) => code === value);
}

export interface MiaoAgentError {
  code: AgentErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

const SAFE_AGENT_ERROR_MESSAGES: Record<AgentErrorCode, string> = {
  AGENT_WRITE_IN_PROGRESS: '正在进行写入，停止前需要确认。',
  AGENT_QUEUE_FULL: '消息队列已满。',
  AGENT_INPUT_NOT_FOUND: '找不到这条待处理消息。',
  AGENT_INPUT_DELIVERED: '这条消息已经送达。',
  AGENT_BUSY: 'Agent 正在处理当前工作，先停止或等它结束。',
  HARNESS_CONFIGURATION_ERROR: '任务配置未准备好，请修复配置文件后重试。',
  AUTH_ERROR: '模型服务认证失败，请检查模型连接。',
  RATE_LIMITED: '模型服务请求过于频繁，请稍后重试。',
  MODEL_NOT_FOUND: '当前会话使用的模型不可用。',
  MODEL_IMAGE_UNSUPPORTED: '当前模型不支持图片输入。',
  PROVIDER_REQUEST_REJECTED: '模型服务拒绝了本次请求，请检查请求内容后重试。',
  PROVIDER_UNAVAILABLE: '模型服务暂时不可用，请稍后重试。',
  REQUEST_TOO_LARGE: '模型服务未能接收本次请求，请求内容过大。请减少附件或缩短上下文后重试。',
  MODEL_PROTOCOL_MISMATCH:
    '模型 API 的请求或响应格式不兼容，本轮未完成。请检查配置或更换模型 API。',
  EMPTY_RESPONSE: '模型结束本轮但没有返回可用内容，本轮未视为完成。',
  TRUNCATED_RESPONSE: '模型回复达到长度上限，内容可能不完整，本轮未视为完成。',
  NETWORK_ERROR: '网络连接异常，本轮未能完成。',
  CONTEXT_TOO_LARGE: '当前上下文超出模型限制，请缩短上下文后重试。',
  ABORTED: '本轮已停止。',
  TOOL_ERROR: '工具执行未能完成，请检查本轮记录。',
  RUNTIME_ERROR: 'Agent 运行中断，请检查本轮记录。',
  INVALID_COMMAND: '请求格式不正确。',
  SESSION_NOT_FOUND: '会话不存在或不可用。',
  UNKNOWN: '未能确定失败原因，请检查本轮记录。',
};

/** Return a persistable error projection without provider text or details. */
export function safeAgentError(errorOrCode: unknown): Pick<MiaoAgentError, 'code' | 'message'> {
  const candidateCode =
    typeof errorOrCode === 'string'
      ? errorOrCode
      : errorOrCode && typeof errorOrCode === 'object'
        ? (errorOrCode as { code?: unknown }).code
        : undefined;
  const code = isAgentErrorCode(candidateCode) ? candidateCode : 'UNKNOWN';
  return { code, message: SAFE_AGENT_ERROR_MESSAGES[code] };
}

/**
 * A terminal turn that delivered nothing, or one the provider cut off, is not success.
 *
 * The event stream and the model-call record ask this question separately, so they share one
 * answer here rather than growing two rules that drift apart.
 */
export function terminalTurnErrorCode(message: {
  stopReason?: string;
  content: ReadonlyArray<{ type: string; text?: string }>;
}): 'EMPTY_RESPONSE' | 'TRUNCATED_RESPONSE' | undefined {
  const reason = String(message.stopReason ?? 'stop');
  const text = message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('')
    .trim();
  if (reason === 'length') return text ? 'TRUNCATED_RESPONSE' : 'EMPTY_RESPONSE';
  // A tool-use turn without prose is legitimate: only a turn with nothing to deliver is empty.
  if (reason !== 'stop' || message.content.some((part) => part.type === 'toolCall') || text)
    return undefined;
  return 'EMPTY_RESPONSE';
}

const CONTEXT_OVERFLOW = /context.*(length|window|too large|overflow)|too many tokens/;

/** Best-effort classification of an unknown thrown value. */
export function classifyAgentError(error: unknown): MiaoAgentError {
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; message?: unknown; details?: unknown };
    if (isAgentErrorCode(candidate.code) && typeof candidate.message === 'string') {
      return {
        code: candidate.code,
        message: candidate.message,
        ...(candidate.details &&
        typeof candidate.details === 'object' &&
        !Array.isArray(candidate.details)
          ? { details: candidate.details as Record<string, unknown> }
          : {}),
      };
    }
  }
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  const provider = parseProviderError(message);
  const haystack = (provider?.message ?? message)
    .replace(/\s*\(request_id:\s*[^)]+\)/gi, '')
    .toLowerCase();
  const transport = /(?:^|\s)Provider HTTP (\d{3}):/i.exec(message)?.[1];
  const httpStatus = provider?.httpStatus ?? (transport ? Number(transport) : undefined);
  const contextOverflow =
    CONTEXT_OVERFLOW.test(haystack) ||
    /^(?:context_length_exceeded|context_window_exceeded)$/.test(provider?.upstreamCode ?? '');

  let code: AgentErrorCode = 'UNKNOWN';
  if (httpStatus === 413)
    // A byte limit is not a token limit, so this must not reach context compaction.
    code = 'REQUEST_TOO_LARGE';
  else if (httpStatus === 401 || httpStatus === 403) code = 'AUTH_ERROR';
  else if (httpStatus === 429) code = 'RATE_LIMITED';
  else if (
    /model_protocol_mismatch/.test(haystack) ||
    (provider &&
      /insufficient tool messages following tool_calls|tool_calls.*must be followed by tool messages/i.test(
        provider.message,
      ))
  )
    code = 'MODEL_PROTOCOL_MISMATCH';
  else if (
    provider &&
    // OpenAI-compatible gateways report an over-long context as a 400 `invalid_request_error`; that is
    // a context problem to repair by compaction, not a request the model service refused.
    !contextOverflow &&
    (provider.upstreamCode === 'invalid_request_error' ||
      /content exists risk/.test(provider.message.toLowerCase()))
  )
    code = 'PROVIDER_REQUEST_REJECTED';
  else if (/execution_wire_limit/.test(haystack)) code = 'RUNTIME_ERROR';
  else if (/abort|cancel/.test(haystack)) code = 'ABORTED';
  else if (contextOverflow) code = 'CONTEXT_TOO_LARGE';
  else if (/api key|unauthor|authentication|\b401\b|\b403\b|invalid.*key/.test(haystack))
    code = 'AUTH_ERROR';
  else if (/rate limit|\b429\b|too many requests/.test(haystack)) code = 'RATE_LIMITED';
  else if (/model.*not found|unknown model|no such model/.test(haystack)) code = 'MODEL_NOT_FOUND';
  else if (
    /network|fetch failed|econnreset|enotfound|timeout|timed\s+out|etimedout|socket/.test(haystack)
  )
    code = 'NETWORK_ERROR';
  else if (/provider|upstream|502|503|504|service unavailable/.test(haystack))
    code = 'PROVIDER_UNAVAILABLE';
  else if (/tool/.test(haystack)) code = 'TOOL_ERROR';

  const userMessage =
    provider?.message.replace(/\s*\(request_id:\s*[^)]+\)/i, '').trim() ?? message;
  return {
    code,
    message: userMessage,
    ...(httpStatus !== undefined || provider?.upstreamCode || provider?.requestId
      ? {
          details: {
            ...(httpStatus !== undefined ? { httpStatus } : {}),
            ...(provider?.upstreamCode ? { upstreamCode: provider.upstreamCode } : {}),
            ...(provider?.requestId ? { requestId: provider.requestId } : {}),
          },
        }
      : {}),
  };
}

interface ParsedProviderError {
  httpStatus?: number;
  upstreamCode?: string;
  requestId?: string;
  message: string;
}

function parseProviderError(value: string): ParsedProviderError | null {
  const status = /(?:^|\s)(\d{3})(?::\s*|\s+)\{/.exec(value)?.[1];
  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');
  if (start === -1 || end <= start) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(value.slice(start, end + 1));
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== 'object') return null;
  const envelope = payload as Record<string, unknown>;
  const record =
    envelope.error && typeof envelope.error === 'object' && !Array.isArray(envelope.error)
      ? (envelope.error as Record<string, unknown>)
      : envelope;
  const message = typeof record.message === 'string' ? record.message : value;
  const requestId =
    typeof record.request_id === 'string'
      ? record.request_id
      : typeof envelope.request_id === 'string'
        ? envelope.request_id
        : /request_id:\s*([\w-]+)/i.exec(message)?.[1];
  const upstreamCode =
    typeof record.code === 'string'
      ? record.code
      : typeof record.type === 'string'
        ? record.type
        : undefined;
  const parsedStatus = status ? Number(status) : undefined;
  return {
    ...(parsedStatus !== undefined ? { httpStatus: parsedStatus } : {}),
    ...(upstreamCode ? { upstreamCode } : {}),
    ...(requestId ? { requestId } : {}),
    message,
  };
}
