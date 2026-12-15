export type RunMode = "fast" | "worker";

export interface ProviderRequest {
  prompt: string;
  mode: RunMode;
  cwd: string;
  timeoutMs?: number;
}

export interface ProviderResult {
  text: string;
  providerId: string;
  model: string;
  durationMs: number;
  tokensUsed: number;
}

export interface ModelProvider {
  id: string;
  type: string;
  run(req: ProviderRequest): Promise<ProviderResult>;
}
