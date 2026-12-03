import type { MiaoSkillInfo, OfficialToolContract } from '../foundation/contracts/index';

/** Consumer-defined role key; MiaoTs does not own product role names. */
export type HarnessRole = string;

/** Supplied by the host's registry, never inferred from model text or tool names. */
export interface HarnessIdentity {
  sessionId: string;
  workspaceId: string;
  agentId: string | null;
  storeId: string | null;
  role: HarnessRole;
  /** In-memory hint used only to select an existing pinned legacy catalog. */
  legacyRole?: HarnessRole;
  /** Durable direct relation for a temporary child; the Host must still authorize every effect. */
  temporaryParent?: { agentId: string; sessionId: string };
}

export interface HarnessProfile {
  id: string;
  version: number;
  role: HarnessRole;
  instructions: string;
}

/** Inspectable assembly without skill contents, credentials, memories or callbacks. */
export interface HarnessPlan {
  content?: {
    state: 'preview' | 'sealed';
    revision: string;
    taskId?: string;
    sources: readonly import('./content').HarnessSourceReference[];
    excluded: readonly { id: string; reason: string }[];
    contexts: readonly string[];
    /** Old pinned product catalogs already contain their historical base instructions. */
    legacyComposition?: boolean;
  };
  identity: HarnessIdentity;
  profile: HarnessProfile;
  toolNames: readonly string[];
  toolContracts: readonly OfficialToolContract[];
  capabilityBindings: readonly {
    name: string;
    contractId: string;
    contractVersion: number;
    implementationVersion: number;
    resultSchemaId: string;
    resultVersion: number;
    inputSchemaFingerprint: string | null;
  }[];
  modules: readonly { id: string; version: number; dependencies: readonly string[] }[];
  unknownToolNames: readonly string[];
  excludedTools: readonly { name: string; reason: string }[];
  skills: readonly (MiaoSkillInfo & { version: number })[];
  capabilities: readonly { name: string; tools: readonly string[] }[];
  limitations: readonly string[];
  /** Optional catalogue text supplied by an installed Skills contribution. */
  skillInstructions?: string;
  /** Pinned consumer text replacing only the caller's base framework preamble. */
  baseInstructionsOverride?: string;
}
