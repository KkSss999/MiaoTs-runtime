/** Optional Host isolation/observation policy; it never chooses a runtime action. */
export interface SessionPolicy {
  isolated(sessionId: string): boolean;
  allowsTool(name: string, args: unknown): boolean;
  prompt(sessionId: string, text: string): void;
  forget(sessionId: string): void;
  dispose(): void;
}
export const emptySessionPolicy: SessionPolicy = {
  isolated: () => false,
  allowsTool: () => true,
  prompt: () => {},
  forget: () => {},
  dispose: () => {},
};
