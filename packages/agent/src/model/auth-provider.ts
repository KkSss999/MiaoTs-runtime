/**
 * Credential access for the Agent Runtime.
 *
 * API keys never reach the Renderer. The runtime resolves them through this
 * abstraction, which in Gate 3 is backed by environment variables and can later
 * be backed by the secure credential store in Main.
 */
export interface AgentAuthProvider {
  getApiKey(provider: string): Promise<string | undefined> | string | undefined;
}

/** Provider id -> environment variable name. */
export const PROVIDER_API_KEY_ENV: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  moonshotai: 'MOONSHOT_API_KEY',
  google: 'GOOGLE_API_KEY',
  groq: 'GROQ_API_KEY',
  xai: 'XAI_API_KEY',
};

export class EnvAuthProvider implements AgentAuthProvider {
  private readonly overrides = new Map<string, string>();

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  /** Inject a credential resolved elsewhere (e.g. Main's credential store). */
  setApiKey(provider: string, apiKey: string | undefined): void {
    if (apiKey === undefined) this.overrides.delete(provider);
    else this.overrides.set(provider, apiKey);
  }

  getApiKey(provider: string): string | undefined {
    const override = this.overrides.get(provider);
    if (override) return override;
    const envName = PROVIDER_API_KEY_ENV[provider];
    if (envName && this.env[envName]) return this.env[envName];
    // Provider-specific uppercase environment convention.
    const upper = `${provider.toUpperCase()}_API_KEY`;
    return this.env[upper];
  }

  isConfigured(provider: string): boolean {
    return Boolean(this.getApiKey(provider));
  }
}

/** Deterministic provider for tests. */
export class StaticAuthProvider implements AgentAuthProvider {
  constructor(private readonly keys: Record<string, string | undefined>) {}

  getApiKey(provider: string): string | undefined {
    return this.keys[provider];
  }
}
