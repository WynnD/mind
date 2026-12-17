export type LlmChatOptions = {
  model?: string;
  tier?: "fast" | "thinking";
  maxTokens?: number;
};

export interface LlmClient {
  chatJson(systemPrompt: string, userPrompt: string, opts?: LlmChatOptions): Promise<string>;
}

export interface OpenAiLlmClientOptions {
  baseUrl?: string;
  model?: string;
  thinkingModel?: string;
  apiKey?: string;
  allowedModels?: readonly string[];
  timeoutMs?: number;
}

interface ChatCompletionResponse {
  choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }>;
}

function stripModelWrapper(content: string): string {
  // Reasoning models may emit <think> blocks or fenced JSON around the payload.
  let text = content.replace(/<think[\s\S]*?<\/think>/gi, "").trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence && fence[1] !== undefined) text = fence[1].trim();
  return text;
}

export class OpenAiLlmClient implements LlmClient {
  readonly baseUrl: string;
  readonly model: string;
  readonly thinkingModel: string;
  readonly apiKey: string | undefined;
  readonly allowedModels: readonly string[] | null;
  readonly timeoutMs: number;

  constructor(options?: OpenAiLlmClientOptions) {
    this.baseUrl = options?.baseUrl ?? process.env.LLM_URL ?? "http://127.0.0.1:8080";
    this.model = options?.model ?? process.env.LLM_MODEL ?? "gpt-4o-mini";
    this.thinkingModel = options?.thinkingModel ?? process.env.LLM_THINKING_MODEL ?? this.model;
    this.apiKey = options?.apiKey ?? (process.env.LLM_API_KEY?.trim() || undefined);
    if (options?.allowedModels !== undefined) {
      this.allowedModels = options.allowedModels;
    } else {
      const rawAllowedModels = process.env.LLM_ALLOWED_MODELS;
      this.allowedModels =
        rawAllowedModels !== undefined && rawAllowedModels.trim().length > 0
          ? rawAllowedModels
              .split(",")
              .map((model) => model.trim())
              .filter((model) => model.length > 0)
          : null;
    }
    const envTimeout = Number(process.env.LLM_TIMEOUT_MS);
    this.timeoutMs =
      options?.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 180000);

    this.assertAllowed(this.model);
    this.assertAllowed(this.thinkingModel);
  }

  assertAllowed(model: string): void {
    if (this.allowedModels !== null && !this.allowedModels.includes(model)) {
      throw new Error(`Model not in LLM_ALLOWED_MODELS: ${model}`);
    }
  }

  async chatJson(systemPrompt: string, userPrompt: string, opts?: LlmChatOptions): Promise<string> {
    const model = opts?.model ?? (opts?.tier === "thinking" ? this.thinkingModel : this.model);
    this.assertAllowed(model);

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey !== undefined) headers.Authorization = `Bearer ${this.apiKey}`;

    const trimmedBase = this.baseUrl.replace(/\/+$/, "");
    const endpoint = trimmedBase.endsWith("/v1")
      ? `${trimmedBase}/chat/completions`
      : `${trimmedBase}/v1/chat/completions`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        temperature: 0.01,
        max_tokens: opts?.maxTokens ?? 65536,
        response_format: { type: "json_object" },
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`LLM request failed (${response.status}): ${detail.slice(0, 500)}`);
    }

    const data = (await response.json()) as ChatCompletionResponse;
    const choice = data.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== "string" || content.trim().length === 0) {
      const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "unknown";
      throw new Error(`LLM response did not contain message content (finish_reason: ${finishReason})`);
    }
    return stripModelWrapper(content);
  }
}
