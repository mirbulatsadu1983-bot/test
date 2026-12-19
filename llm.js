// Запросы к языковой модели через OpenRouter (API в формате OpenAI Chat Completions).
const API_URL = process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1";
const API_KEY = process.env.OPENROUTER_API_KEY;

// Модель задаётся переменной OPENROUTER_MODEL. Можно указать несколько через запятую:
// первая — основная, остальные — резервные, если основная недоступна.
export const MODELS = (process.env.OPENROUTER_MODEL || "anthropic/claude-opus-5.5")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

export const llmConfigured = Boolean(API_KEY);

export class LLMError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function chat({ messages, tools, maxTokens = 2048 }) {
  const body = {
    // Несколько моделей: OpenRouter пробует их по порядку, если предыдущая вернула ошибку.
    ...(MODELS.length > 1 ? { models: MODELS } : { model: MODELS[0] }),
    messages,
    tools,
    tool_choice: "auto",
    max_tokens: maxTokens,
  };

  const res = await fetch(`${API_URL}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      // Необязательные заголовки статистики OpenRouter (значения только латиницей).
      // Приложение создаётся скрытым: в публичный рейтинг OpenRouter оно не попадёт.
      ...(process.env.SITE_URL
        ? {
            "HTTP-Referer": process.env.SITE_URL,
            "X-OpenRouter-Title": "Arzan Shop",
            "X-OpenRouter-App-Visibility": "hidden",
          }
        : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(55_000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const status = data.error?.code && Number.isInteger(data.error.code) ? data.error.code : res.status;
    throw new LLMError(status, data.error?.message || `OpenRouter HTTP ${res.status}`);
  }
  const choice = data.choices?.[0];
  // Ошибка, случившаяся уже во время генерации, приходит внутри choices.
  if (choice?.error) throw new LLMError(choice.error.code || 502, choice.error.message || "Ошибка модели");
  if (!choice?.message) throw new LLMError(502, "OpenRouter вернул пустой ответ");
  return { message: choice.message, finishReason: choice.finish_reason, model: data.model };
}
