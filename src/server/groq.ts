import { createHash } from "node:crypto";
import { getCache } from "@vercel/functions";
import { z } from "zod";

export const defaultGroqModel = "openai/gpt-oss-120b";
const day = 86_400_000;
const sample = z.object({
  at: z.number(),
  limit: z.number().int().positive().nullable(),
  left: z.number().int().nonnegative().nullable(),
  fullAt: z.number().nullable(),
  retryAt: z.number().nullable(),
});
type Sample = z.infer<typeof sample>;
type Slot = { key: string; group: string; id: string };
type Env = Record<string, string | undefined>;

export function groqSlots(env: Env, model: string) {
  const groups = env.GROQ_QUOTA_GROUPS?.split(",");
  const slots: Slot[] = [];
  for (const [i, name] of ["GROQ_API_KEY", "GROQ_API_KEY_2", "GROQ_API_KEY_3"].entries()) {
    const key = env[name]?.trim();
    if (!key || slots.some((slot) => slot.key === key)) continue;
    // A key change must invalidate its old measurements. Never pass the key to the cache.
    const id = createHash("sha256").update(JSON.stringify([model, key])).digest("hex");
    slots.push({ key, id, group: groups?.[i]?.trim() || "shared" });
  }
  return slots;
}

const cache = getCache({ namespace: "briefly-groq-v1" });
// Local Next.js route bundles share one process, but not necessarily one module instance.
const runtime = globalThis as typeof globalThis & { brieflyGroq?: Map<string, Sample> };
const memory = (runtime.brieflyGroq ??= new Map<string, Sample>());

async function read(slot: Slot) {
  let value = memory.get(slot.id);
  if (process.env.VERCEL === "1") {
    const stored = sample.safeParse(await cache.get(slot.id).catch(() => null));
    if (stored.success && (!value || stored.data.at > value.at)) value = stored.data;
  }
  return value && Date.now() - value.at < day ? value : undefined;
}

function duration(raw: string | null) {
  if (!raw || !/^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/.test(raw)) return null;
  const units: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: day };
  let ms = 0;
  for (const part of raw.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) {
    ms += Number(part[1]) * units[part[2]];
  }
  return ms > 0 && ms <= day ? ms : null;
}

function measure(response: Response, previous?: Sample): Sample {
  const at = Date.now();
  const headers = response.headers;
  const number = (name: string) => {
    const raw = headers.get(name);
    return raw && /^\d+$/.test(raw) && Number.isSafeInteger(+raw) ? +raw : null;
  };
  const limit = number("x-ratelimit-limit-requests") || previous?.limit || null;
  const left = number("x-ratelimit-remaining-requests");
  const reset = duration(headers.get("x-ratelimit-reset-requests"));
  const retry = headers.get("retry-after");
  const until = retry && /^\d+(\.\d+)?$/.test(retry) ? at + Number(retry) * 1000 : Date.parse(retry || "");
  const limited = response.status === 429 || response.status === 402;
  return {
    at, limit,
    left: left !== null && limit && left <= limit ? left : null,
    fullAt: reset ? at + reset : null,
    retryAt: limited && until > at && until <= at + day ? until : null,
  };
}

// Groq reports time to refill the entire daily bucket, not time to its first slot.
function estimate(s: Sample, now: number) {
  let remaining = s.left;
  let nextAt: number | null = null;
  if (s.limit && remaining !== null && remaining < s.limit && s.fullAt) {
    const interval = day / s.limit;
    const missing = Math.max(0, Math.ceil((s.fullAt - now) / interval));
    remaining = Math.max(remaining, s.limit - missing);
    if (missing) nextAt = Math.round(s.fullAt - (missing - 1) * interval);
  }
  // A token/minute cooldown can expire earlier than the daily request refill.
  const retryAt = s.retryAt && s.retryAt > now ? s.retryAt : null;
  return { remaining, nextAt: remaining === 0 && retryAt ? retryAt : nextAt, retryAt };
}

export async function groqQuota(env: Env = process.env) {
  const primary = env.AI_PROVIDER?.trim() === "groq";
  if (!primary && env.AI_FALLBACK_PROVIDER?.trim() !== "groq") return null;
  const model = primary ? env.AI_MODEL : env.AI_FALLBACK_MODEL;
  const slots = groqSlots(env, model?.trim() || defaultGroqModel);
  if (!slots.length) return null;
  const samples = await Promise.all(slots.map(read));
  const groups = new Map<string, Sample>();
  slots.forEach(({ group }, i) => {
    const s = samples[i];
    if (s && s.at >= (groups.get(group)?.at ?? 0)) groups.set(group, s);
  });
  const now = Date.now();
  const values = Array.from(groups.values(), (s) => estimate(s, now));
  const known = values.flatMap((v) => v.remaining === null ? [] : [v.remaining]);
  const times = values.flatMap((v) => v.nextAt && v.nextAt > now ? [v.nextAt] : []);
  const retries = values.flatMap((v) => v.retryAt ? [v.retryAt] : []);
  const total = new Set(slots.map((s) => s.group)).size;
  return {
    remaining: known.length ? known.reduce((sum, n) => sum + n, 0) : null,
    partial: known.length < total,
    nextAt: times.length ? Math.min(...times) : null,
    retryAt: retries.length === total ? Math.min(...retries) : null,
  };
}

export async function withGroqKeys(
  slots: Slot[], signal: AbortSignal, send: (key: string) => Promise<Response>,
): Promise<Response | null> {
  const entries = await Promise.all(slots.map(async (slot) => ({ slot, last: await read(slot) })));
  // Try a zero balance last: estimates may be stale, unlike an explicit Retry-After.
  const now = Date.now();
  const empty = (last?: Sample) => last && estimate(last, now).remaining === 0 ? 1 : 0;
  entries.sort((a, b) => empty(a.last) - empty(b.last) || (a.last?.at ?? 0) - (b.last?.at ?? 0));
  let failure: Response | null = null;
  for (const { slot, last } of entries) {
    signal.throwIfAborted();
    if (last?.retryAt && last.retryAt > Date.now()) continue;
    const response = await send(slot.key);
    if (response.ok || [401, 402, 429].includes(response.status)) {
      const value = measure(response, last);
      memory.set(slot.id, value);
      if (process.env.VERCEL === "1") {
        await cache.set(slot.id, value, { ttl: day / 1000, name: "Groq quota" }).catch(() => {});
      }
    }
    if (![401, 402, 429].includes(response.status)) return response;
    await response.body?.cancel().catch(() => {});
    if (!failure || response.status !== 401) failure = response;
  }
  return failure;
}
