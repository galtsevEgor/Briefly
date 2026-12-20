import { z } from "zod";
import { MeetingAnalyzer, type ModelRequest } from "./analyzer";
import { defaultGroqModel, groqSlots, withGroqKeys } from "./groq";

export class ConfigurationError extends Error {}
export class BusyError extends Error {}
export class BalanceError extends Error {}
export class QuotaExhaustedError extends BusyError {}

type Credentials = string | ReturnType<typeof groqSlots>;

async function post(url: string, body: object, signal: AbortSignal, credentials: Credentials): Promise<unknown> {
  const send = (key: string) => fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
    signal,
  });
  const response = typeof credentials === "string"
    ? await send(credentials)
    : await withGroqKeys(credentials, signal, send);
  if (!response) throw new BusyError();
  if (response.status === 401 || response.status === 403) throw new ConfigurationError();
  if (response.status === 402) throw new BalanceError();
  if (response.status === 429) throw new BusyError();
  if (!response.ok) throw new Error(`Provider returned ${response.status}`);
  return response.json();
}

const responsesProviders = {
  vercel: { url: "https://ai-gateway.vercel.sh/v1/responses", key: "AI_GATEWAY_API_KEY" },
  deepseek: { url: "https://api.deepseek.com/responses", key: "DEEPSEEK_API_KEY" },
  openai: { url: "https://api.openai.com/v1/responses", key: "OPENAI_API_KEY" },
} as const;

const responseSchema = z.object({
  status: z.literal("completed"),
  output: z.array(
    z.object({
      type: z.string(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
    }),
  ),
});

class ResponsesAnalyzer extends MeetingAnalyzer {
  constructor(
    private provider: keyof typeof responsesProviders,
    private model: string,
    private key: string,
  ) {
    super();
  }

  protected async generate({ text, schema, instructions }: ModelRequest, signal: AbortSignal) {
    const openai =
      this.provider === "openai" ||
      (this.provider === "vercel" && this.model.startsWith("openai/"));
    const response = await post(
      responsesProviders[this.provider].url,
      {
        model: this.model,
        instructions,
        input: text,
        max_output_tokens: 4096,
        ...(openai && { store: false }),
        text: {
          format: { type: "json_schema", name: "meeting", schema, ...(openai && { strict: true }) },
        },
      },
      signal,
      this.key,
    );
    const { output } = responseSchema.parse(response);
    const message = output.find((item) => item.type === "message");
    const content = message?.content?.find((part) => part.type === "output_text");
    if (!content?.text) throw new Error("No output text");
    return content.text;
  }
}

const chatProviders = {
  vaaya: {
    url: "https://vaaya.ai/api/llm/v1/chat/completions",
    key: "VAAYA_API_KEY",
    model: "deepseek/deepseek-v4-flash:free",
    fixedModel: true,
  },
  gonka: {
    url: "https://proxy.gonkabroker.com/v1/chat/completions",
    key: "GONKA_API_KEY",
    model: "deepseek-ai/DeepSeek-V4-Flash-0731",
    fixedModel: true,
  },
  groq: {
    url: "https://api.groq.com/openai/v1/chat/completions",
    key: "GROQ_API_KEY",
    model: defaultGroqModel,
    fixedModel: false,
  },
} as const;

const chatResponse = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.literal("stop"),
        message: z.object({ content: z.string(), refusal: z.null().optional() }),
      }),
    )
    .min(1),
});

class ChatCompletionsAnalyzer extends MeetingAnalyzer {
  constructor(
    private provider: keyof typeof chatProviders,
    private model: string,
    private key: Credentials,
  ) {
    super();
  }

  protected async generate({ text, schema, instructions }: ModelRequest, signal: AbortSignal) {
    const { url } = chatProviders[this.provider];
    const structured =
      this.provider === "gonka" ||
      (this.provider === "groq" && /^openai\/gpt-oss-(20|120)b$/.test(this.model));
    const format = /\p{Script=Cyrillic}/u.test(instructions)
      ? "Верни только JSON без Markdown и пояснений. Соблюдай схему"
      : "Return only JSON without Markdown or commentary. Follow this schema";
    const system = structured
      ? instructions
      : `${instructions}\n${format} ${JSON.stringify(schema)}`;
    const limit = this.provider === "groq" ? { max_completion_tokens: 4096 } : { max_tokens: 4096 };
    const response = await post(
      url,
      {
        model: this.model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: text },
        ],
        ...limit,
        ...(structured && {
          response_format: {
            type: "json_schema",
            json_schema: { name: "meeting", strict: true, schema },
          },
        }),
      },
      signal,
      this.key,
    );
    const { choices } = chatResponse.parse(response);
    const content = choices[0].message.content.trim();
    if (structured) return content;
    // Some models wrap the entire JSON object in a single Markdown code block.
    return content.match(/^```(?:json)?([\s\S]*)```$/i)?.[1] ?? content;
  }
}

class FallbackAnalyzer extends MeetingAnalyzer {
  constructor(private analyzers: MeetingAnalyzer[]) {
    super();
  }

  protected generate(): Promise<string> {
    throw new Error("FallbackAnalyzer delegates via analyze");
  }

  override async analyze(
    text: string,
    signal: AbortSignal,
    version?: Parameters<MeetingAnalyzer["analyze"]>[2],
  ) {
    let lastError: unknown;
    let allLimits = true;
    for (const analyzer of this.analyzers) {
      try {
        return await analyzer.analyze(text, signal, version);
      } catch (cause) {
        lastError = cause;
        if (signal.aborted) throw cause;
        if (cause instanceof BusyError || cause instanceof BalanceError) continue;
        allLimits = false;
        throw cause;
      }
    }
    if (allLimits) throw new QuotaExhaustedError();
    throw lastError;
  }
}

function createSingleAnalyzer(
  provider: string | undefined,
  rawModel: string | undefined,
  env: Record<string, string | undefined>,
): { analyzer: MeetingAnalyzer; id: string } {
  const name = provider?.trim();
  const model = rawModel?.trim();
  if (name === "vaaya" || name === "gonka" || name === "groq") {
    const settings = chatProviders[name];
    if (settings.fixedModel) {
      const key = env[settings.key]?.trim();
      if (!key) throw new ConfigurationError();
      if (model && model !== settings.model) throw new ConfigurationError();
      return {
        analyzer: new ChatCompletionsAnalyzer(name, settings.model, key),
        id: `${name}:${settings.model}`,
      };
    }
    if (rawModel !== undefined && (!model || /\s/.test(model))) {
      throw new ConfigurationError();
    }
    const chosen = model || settings.model;
    const key = groqSlots(env, chosen);
    if (!key.length) throw new ConfigurationError();
    return {
      analyzer: new ChatCompletionsAnalyzer(name, chosen, key),
      id: `${name}:${chosen}`,
    };
  }
  if (!model || (name !== "vercel" && name !== "openai" && name !== "deepseek")) {
    throw new ConfigurationError();
  }
  if (name === "vercel" && !/^(openai|deepseek|anthropic)\/[^/\s]+$/.test(model)) {
    throw new ConfigurationError();
  }
  const key = env[responsesProviders[name].key]?.trim();
  if (!key) throw new ConfigurationError();
  return { analyzer: new ResponsesAnalyzer(name, model, key), id: `${name}:${model}` };
}

export function createAnalyzer(
  env: Record<string, string | undefined> = process.env,
): MeetingAnalyzer {
  const primary = createSingleAnalyzer(env.AI_PROVIDER, env.AI_MODEL, env);
  const fallbackProvider = env.AI_FALLBACK_PROVIDER?.trim();
  if (!fallbackProvider) return primary.analyzer;
  const fallback = createSingleAnalyzer(fallbackProvider, env.AI_FALLBACK_MODEL, env);
  if (fallback.id === primary.id) throw new ConfigurationError();
  return new FallbackAnalyzer([primary.analyzer, fallback.analyzer]);
}
