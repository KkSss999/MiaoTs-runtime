import type { Context, Model } from '../foundation/contracts/model-protocol';
export type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context as ModelContext,
  ImageContent,
  Message as ModelMessage,
  Model,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
  ToolResultMessage,
  UserMessage,
  Usage as ProviderUsage,
} from '../foundation/contracts/model-protocol';
export type {
  AgentMessage,
  AgentTool,
  AgentToolResult,
} from '../foundation/contracts/agent-protocol';

/** Public capability view given to Context providers; transport credentials never cross this boundary. */
export type ContextModelDescriptor = Readonly<
  Pick<Model, 'id' | 'name' | 'provider' | 'api' | 'reasoning' | 'contextWindow' | 'maxTokens'>
> & {
  readonly input: readonly ('text' | 'image')[];
};
export function toContextModelDescriptor(model: Model): ContextModelDescriptor {
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    api: model.api,
    reasoning: model.reasoning,
    input: [...model.input],
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
}

export interface ModelIdentity {
  providerId: string;
  modelId: string;
  api?: string;
}
/** Undefined optional capabilities remain unknown; a protocol name is not a capability proof. */
export interface ModelCapabilities {
  input: readonly ('text' | 'image')[];
  output?: readonly ('text' | 'image')[];
  contextWindow: number;
  maxOutputTokens: number;
  tools?: boolean;
  reasoning?: boolean;
}
export interface TokenizerIdentity {
  readonly id: string;
  readonly providerId?: string;
  readonly modelId?: string;
}
/** Verified text tokens only; compatible with existing model tokenizer adapters. */
export interface TextTokenCounter extends TokenizerIdentity {
  count(text: string): number;
}
/** Remote text counters keep cancellation explicit without pretending to count request framing. */
export interface AsyncTextTokenCounter extends TokenizerIdentity {
  countText(text: string, signal?: AbortSignal): number | Promise<number>;
}
/** Counts the complete provider request, including schemas/framing and supported modalities. */
export interface RequestTokenCounter extends TokenizerIdentity {
  readonly providerId: string;
  readonly modelId: string;
  countRequest(context: Context, signal?: AbortSignal): number | Promise<number>;
}
export type ModelTokenizerResolver = (model: ModelIdentity) => TextTokenCounter;
export type RequestTokenizerResolver = (
  model: Model,
) => RequestTokenCounter | undefined | Promise<RequestTokenCounter | undefined>;
