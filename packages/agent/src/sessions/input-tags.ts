import type {
  AgentInputSender,
  AgentMessageSender,
  AgentOwnerAnswer,
} from '../foundation/contracts/index';
import { LEGACY_INPUT_TAGS } from '../foundation/contracts/legacy-values';

/** Decode old transcript tags without changing or rewriting stored messages. */
export function inputTags(value: object) {
  const tags = value as {
    miaoInputId?: string;
    miaoInputDelivery?: string;
    miaoInputSource?: string;
    miaoInputSender?: AgentInputSender;
    miaoOwnerAnswer?: AgentOwnerAnswer;
    [LEGACY_INPUT_TAGS.id]?: string;
    [LEGACY_INPUT_TAGS.delivery]?: string;
    [LEGACY_INPUT_TAGS.source]?: string;
    [LEGACY_INPUT_TAGS.sender]?: AgentMessageSender;
  };
  return {
    id: tags.miaoInputId ?? tags[LEGACY_INPUT_TAGS.id],
    delivery: tags.miaoInputDelivery ?? tags[LEGACY_INPUT_TAGS.delivery],
    source: tags.miaoInputSource ?? tags[LEGACY_INPUT_TAGS.source],
    sender: tags.miaoInputSender ?? tags[LEGACY_INPUT_TAGS.sender],
    ownerAnswer: tags.miaoOwnerAnswer,
  };
}

/** Historical persisted-input lookup accepted either tag when both were present. */
export function matchesPersistedInput(value: object, id: string): boolean {
  const tags = value as { miaoInputId?: unknown; [LEGACY_INPUT_TAGS.id]?: unknown };
  return tags.miaoInputId === id || tags[LEGACY_INPUT_TAGS.id] === id;
}
