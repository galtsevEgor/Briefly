import { MAX_CHARS, validateText } from "../../../meeting";
import {
  BalanceError,
  BusyError,
  ConfigurationError,
  QuotaExhaustedError,
  createAnalyzer,
} from "../../../server/providers";

export const maxDuration = 60;

function error(message: string, status: number) {
  return Response.json({ error: message }, { status });
}

export async function POST(request: Request) {
  if (Number(request.headers.get("content-length")) > MAX_CHARS * 6 + 100) {
    return error("Слишком большой запрос. Сократите текст встречи.", 413);
  }
  const body = await request.json().catch(() => null);
  const text = typeof body?.text === "string" ? body.text : "";
  const invalid = validateText(text);
  if (invalid) return error(invalid, 400);

  const timeout = AbortSignal.timeout(50_000);
  try {
    const analyzer = createAnalyzer();
    const result = await analyzer.analyze(text.trim(), AbortSignal.any([request.signal, timeout]));
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (cause) {
    if (cause instanceof ConfigurationError)
      return error("Нет доступа к модели. Проверьте настройки сервера и ключ API.", 503);
    if (cause instanceof QuotaExhaustedError)
      return error("Лимиты всех подключённых нейросетей закончились. Попробуйте позже.", 429);
    if (cause instanceof BalanceError)
      return error("Недостаточно средств или бесплатной квоты для обработки встречи.", 503);
    if (cause instanceof BusyError)
      return error("Лимит запросов к нейросети закончился. Попробуйте чуть позже.", 429);
    if (timeout.aborted)
      return error("Ответ занял слишком много времени. Попробуйте ещё раз.", 504);
    return error("Не удалось обработать встречу. Повторите попытку.", 502);
  }
}
