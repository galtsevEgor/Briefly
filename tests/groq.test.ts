import { afterEach, expect, it, vi } from "vitest";
import { GET } from "../src/app/api/quota/route";
import { POST } from "../src/app/api/summarize/route";
import { defaultGroqModel, groqQuota, groqSlots, withGroqKeys } from "../src/server/groq";

function setup(prefix: string) {
  vi.useFakeTimers();
  const env = {
    AI_PROVIDER: "groq",
    GROQ_API_KEY: prefix + "-a",
    GROQ_API_KEY_2: prefix + "-b",
    GROQ_API_KEY_3: prefix + "-c",
    GROQ_QUOTA_GROUPS: "1,2,3",
  };
  const slots = groqSlots(env, defaultGroqModel);
  const run = (send: (key: string) => Promise<Response>) =>
    withGroqKeys(slots, new AbortController().signal, send);
  return { env, run };
}

function reply(left = 99, reset = "14m24s", status = 200) {
  return Response.json({
    choices: [{ finish_reason: "stop", message: { content: '{"summary":"Обсудили меню.","tasks":[]}' } }],
  }, {
    status,
    headers: {
      "x-ratelimit-limit-requests": "100",
      "x-ratelimit-remaining-requests": String(left),
      "x-ratelimit-reset-requests": reset,
      ...(status === 429 && { "retry-after": "864" }),
    },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("rotates successful calls and counts each measured organization once", async () => {
  const { env, run } = setup("rotate");
  const send = vi.fn(async (_: string) => reply());
  expect(await groqQuota(env)).toMatchObject({ remaining: null, partial: true });
  await run(send);
  expect(await groqQuota(env)).toMatchObject({ remaining: 99, partial: true });
  for (let i = 0; i < 3; i++) {
    vi.advanceTimersByTime(100);
    await run(send);
  }
  expect(send.mock.calls.flat()).toEqual(["rotate-a", "rotate-b", "rotate-c", "rotate-a"]);
  expect(await groqQuota(env)).toMatchObject({ remaining: 297, partial: false });
  expect((await groqQuota({ ...env, GROQ_QUOTA_GROUPS: "1,2,2" }))?.remaining).toBe(198);
  expect((await groqQuota({ ...env, GROQ_QUOTA_GROUPS: "" }))?.remaining).toBe(99);
  expect(groqSlots({ ...env, GROQ_API_KEY_3: env.GROQ_API_KEY }, "test")).toHaveLength(2);
});

it("prefers a positive balance to an older exhausted key until it refills", async () => {
  const { run } = setup("depleted");
  const send = vi.fn(async (_: string) => reply()).mockResolvedValueOnce(reply(0, "24h"));
  for (let i = 0; i < 4; i++) {
    await run(send);
    vi.advanceTimersByTime(100);
  }
  expect(send.mock.calls[3][0]).toBe("depleted-b");
  vi.advanceTimersByTime(864000);
  await run(send);
  expect(send.mock.calls[4][0]).toBe("depleted-a");
});

it("estimates the next request well before the full daily reset", async () => {
  const { env, run } = setup("duration");
  const start = Date.now();
  await run(async () => reply(98, "28m47.5s"));
  expect(await groqQuota(env)).toMatchObject({ remaining: 98, nextAt: start + 863500 });
  vi.advanceTimersByTime(864000);
  expect(await groqQuota(env)).toMatchObject({ remaining: 99, nextAt: start + 1727500 });
  vi.advanceTimersByTime(864000);
  expect(await groqQuota(env)).toMatchObject({ remaining: 100, nextAt: null });
  vi.advanceTimersByTime(86_400_000);
  expect((await groqQuota(env))?.remaining).toBeNull();
});

it("honors retry-after, skips cooling keys and resumes them when due", async () => {
  const { env, run } = setup("cooldown");
  const send = vi.fn(async () => reply(0, "24h0m0s", 429));
  expect((await run(send))?.status).toBe(429);
  expect(await run(send)).toBeNull();
  expect(send).toHaveBeenCalledTimes(3);
  expect(await groqQuota(env)).toMatchObject({ remaining: 0, retryAt: Date.now() + 864000 });
  vi.advanceTimersByTime(864000);
  expect(await groqQuota(env)).toMatchObject({ remaining: 3, retryAt: null });
  expect((await run(async () => reply()))?.status).toBe(200);
});

it("stops on cancellation and never retries an upstream server error", async () => {
  const { env, run } = setup("abort");
  const send = vi.fn(async () => new Response(null, { status: 500 }));
  expect((await run(send))?.status).toBe(500);
  const signal = AbortSignal.abort();
  await expect(withGroqKeys(groqSlots(env, "other"), signal, send)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

it("uses the third Groq credential before Vaaya and exposes only aggregate numbers", async () => {
  const { env } = setup("secure");
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubEnv("AI_MODEL", defaultGroqModel);
  vi.stubEnv("AI_FALLBACK_PROVIDER", "vaaya");
  vi.stubEnv("VAAYA_API_KEY", "other");
  const fetch = vi.fn()
    .mockResolvedValueOnce(reply(0, "24h", 429))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(reply());
  vi.stubGlobal("fetch", fetch);
  const response = await POST(new Request("http://localhost/api/summarize", {
    method: "POST", body: JSON.stringify({ text: "Обсудили меню." }),
  }));
  expect(response.status).toBe(200);
  const quota = await GET();
  expect(quota.headers.get("cache-control")).toBe("no-store");
  expect(await quota.json()).toEqual({
    remaining: 99, partial: true, nextAt: Date.now() + 864000, retryAt: null,
  });
  expect(fetch.mock.calls.map(([, init]) => init.headers.Authorization)).toEqual([
    "Bearer secure-a", "Bearer secure-b", "Bearer secure-c",
  ]);
});
