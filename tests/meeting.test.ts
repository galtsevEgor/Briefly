import { afterEach, expect, it, vi } from "vitest";
import {
  checkEnglish,
  checkMeeting,
  checkMuseumSummary,
  checkQuote,
  checkRussian,
} from "../scripts/quality.mjs";
import { POST } from "../src/app/api/summarize/route";
import { MAX_CHARS, asText, asCsv, asMarkdown } from "../src/meeting";
import { ConfigurationError, createAnalyzer } from "../src/server/providers";

const text = "Релиз в пятницу.\nАня подготовит макет.";
const numberedText = "[1] Релиз в пятницу.\n[2] Аня подготовит макет.";
const task = {
  title: "Подготовить макет",
  assignee: "Аня",
  deadline: null,
  quote: "Аня подготовит макет.",
};
const result = { summary: "Релиз в пятницу.", tasks: [task] };
const sourceTask = {
  title: task.title,
  assignee: task.assignee,
  deadline: null,
  sourceStart: 2,
  sourceEnd: 2,
};
const modelResult = { summary: result.summary, tasks: [sourceTask] };
const signal = new AbortController().signal;
const request = (text: string) =>
  new Request("http://localhost/api/summarize", {
    method: "POST",
    body: JSON.stringify({ text, provider: "openai", model: "ignored" }),
  });

function mockAPI(body: unknown, status = 200) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function mockCompletion(content: string) {
  return mockAPI({
    status: "completed",
    output: [
      { type: "reasoning" },
      { type: "message", content: [{ type: "output_text", text: content }] },
    ],
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["", "   \n\t", "д".repeat(MAX_CHARS + 1)])(
  "rejects invalid text before calling the provider %#",
  async (value) => {
    const api = mockAPI({});
    expect((await POST(request(value))).status).toBe(400);
    expect(api).not.toHaveBeenCalled();
  },
);

it.each([
  ["vercel", "https://ai-gateway.vercel.sh/v1/responses", "openai/gpt-5.2"],
  ["openai", "https://api.openai.com/v1/responses", "gpt-6.2-sol"],
  ["deepseek", "https://api.deepseek.com/responses", "deepseek-v4-pro"],
])(
  "uses server settings for %s and skips non-message output",
  async (provider, endpoint, model) => {
    vi.stubEnv("AI_PROVIDER", provider);
    vi.stubEnv("AI_MODEL", model);
    vi.stubEnv("AI_GATEWAY_API_KEY", "vercel-test");
    vi.stubEnv("DEEPSEEK_API_KEY", "deepseek-test");
    vi.stubEnv("OPENAI_API_KEY", "openai-test");
    const api = mockCompletion(JSON.stringify(modelResult));
    const response = await POST(request(text));
    expect(await response.json()).toEqual(result);
    const [url, init] = api.mock.calls[0];
    expect(url).toBe(endpoint);
    expect(init.headers).toMatchObject({
      Authorization: `Bearer ${provider}-test`,
    });
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      input: numberedText,
      model,
      text: { format: { type: "json_schema" } },
    });
    if (provider !== "deepseek") {
      expect(body.store).toBe(false);
      expect(body.text.format.strict).toBe(true);
    } else {
      expect(body).not.toHaveProperty("store");
      expect(body.text.format).not.toHaveProperty("strict");
    }
    expect(asText(result)).toContain("Аня — Подготовить макет");
    expect(asText(result)).not.toContain("Срок");
  },
);

it.each([
  ["vaaya", "https://vaaya.ai/api/llm/v1/chat/completions", "deepseek/deepseek-v4-flash:free"],
  [
    "gonka",
    "https://proxy.gonkabroker.com/v1/chat/completions",
    "deepseek-ai/DeepSeek-V4-Flash-0731",
  ],
  ["groq", "https://api.groq.com/openai/v1/chat/completions", "openai/gpt-oss-120b"],
])("requests a structured meeting through %s", async (provider, endpoint, model) => {
  vi.stubEnv("AI_PROVIDER", provider);
  vi.stubEnv("AI_MODEL", model);
  vi.stubEnv("VAAYA_API_KEY", "vaaya-test");
  vi.stubEnv("GONKA_API_KEY", "gonka-test");
  vi.stubEnv("GROQ_API_KEY", "groq-test");
  const json = JSON.stringify(modelResult);
  const content = provider === "vaaya" ? "```json\n" + json + "\n```" : json;
  const api = mockAPI({
    choices: [{ finish_reason: "stop", message: { content } }],
  });
  const response = await POST(request(text));
  expect(await response.json()).toEqual(result);
  expect(api).toHaveBeenCalledTimes(1);
  const [url, init] = api.mock.calls[0];
  expect(url).toBe(endpoint);
  expect(init.headers).toMatchObject({
    Authorization: `Bearer ${provider}-test`,
  });
  const body = JSON.parse(String(init.body));
  expect(body).toMatchObject({
    model,
    ...(provider === "groq" ? { max_completion_tokens: 4096 } : { max_tokens: 4096 }),
    messages: [
      { role: "system", content: expect.any(String) },
      { role: "user", content: numberedText },
    ],
  });
  expect(body.messages[0].content).not.toContain(task.quote);
  expect(body.messages[0].content).toContain("sourceStart");
  if (provider === "vaaya") {
    expect(body).not.toHaveProperty("response_format");
    expect(body.messages[0].content).toContain('"required":["summary","tasks"]');
  } else {
    expect(body.response_format).toMatchObject({
      type: "json_schema",
      json_schema: {
        strict: true,
        schema: { required: ["summary", "tasks"] },
      },
    });
  }
});

it("defaults Groq to gpt-oss-120b and falls back to prompt JSON for non-strict Groq models", async () => {
  const json = JSON.stringify(modelResult);
  const defaultApi = mockAPI({
    choices: [{ finish_reason: "stop", message: { content: json } }],
  });
  const defaultGroq = createAnalyzer({
    AI_PROVIDER: "groq",
    GROQ_API_KEY: "groq-test",
  });
  expect(await defaultGroq.analyze(text, signal)).toEqual(result);
  const defaultBody = JSON.parse(String(defaultApi.mock.calls[0][1].body));
  expect(defaultBody).toMatchObject({
    model: "openai/gpt-oss-120b",
    max_completion_tokens: 4096,
    response_format: { type: "json_schema", json_schema: { strict: true } },
  });

  const customApi = mockAPI({
    choices: [
      {
        finish_reason: "stop",
        message: { content: "```json\n" + json + "\n```" },
      },
    ],
  });
  const customGroq = createAnalyzer({
    AI_PROVIDER: "groq",
    AI_MODEL: "qwen/qwen3.8-27b",
    GROQ_API_KEY: "groq-test",
  });
  expect(await customGroq.analyze(text, signal)).toEqual(result);
  const customBody = JSON.parse(String(customApi.mock.calls[0][1].body));
  expect(customBody.model).toBe("qwen/qwen3.8-27b");
  expect(customBody).not.toHaveProperty("response_format");
  expect(customBody.messages[0].content).toContain('"required":["summary","tasks"]');
});

it.each([
  {
    finish_reason: "length",
    message: { content: JSON.stringify(modelResult) },
  },
  {
    finish_reason: "stop",
    message: { content: JSON.stringify(modelResult), refusal: "refused" },
  },
  {
    finish_reason: "stop",
    message: { content: "Ответ: " + JSON.stringify(modelResult) },
  },
  { finish_reason: "stop", message: { content: '{"summary":"нет задач"}' } },
])("rejects incomplete or invalid chat responses %#", async (choice) => {
  const chat = createAnalyzer({ AI_PROVIDER: "vaaya", VAAYA_API_KEY: "test" });
  mockAPI({ choices: [choice] });
  await expect(chat.analyze(text, signal)).rejects.toThrow();
});

it.each([401, 402, 403, 429])("stops after a chat access or quota error %i", async (status) => {
  vi.stubEnv("AI_PROVIDER", "vaaya");
  vi.stubEnv("AI_MODEL", undefined);
  vi.stubEnv("VAAYA_API_KEY", "vaaya-test");
  vi.stubEnv("GONKA_API_KEY", "gonka-test");
  const api = mockAPI({ error: "internal details" }, status);
  const response = await POST(request(text));
  expect(response.status).toBe(status === 429 ? 429 : 503);
  const message = await response.text();
  expect(message).not.toContain("internal details");
  if (status === 402) expect(message).toContain("квоты");
  expect(api).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(api.mock.calls[0][1].body)).model).toBe(
    "deepseek/deepseek-v4-flash:free",
  );
});

const analyzer = createAnalyzer({
  AI_PROVIDER: "deepseek",
  AI_MODEL: "selected",
  DEEPSEEK_API_KEY: "test-only",
});

it("keeps the unnumbered v2 control and discards invented quotes and deadlines", async () => {
  const api = mockCompletion(
    JSON.stringify({
      ...result,
      tasks: [{ ...task, quote: "Я сделаю всё", deadline: "в среду" }],
    }),
  );
  const actual = await analyzer.analyze(text, signal, "v2");
  expect(actual.tasks).toEqual([{ ...task, quote: null }]);
  const body = JSON.parse(String(api.mock.calls[0][1].body));
  expect(body.input).toBe(text);
  expect(body.instructions).not.toContain("sourceStart");
  expect(body.text.format.schema.properties.tasks.items.required).toContain("quote");
});

it("recovers an exact span across blank lines, timestamps and speaker changes", async () => {
  const quote = "[10:00] Ира: Кто сделает макет?\r\n\r\nАня: Я  возьмусь.\r\nИра: До среды.";
  const raw = {
    ...sourceTask,
    sourceStart: 2,
    sourceEnd: 4,
    deadline: "До среды",
  };
  const api = mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  const meeting = await analyzer.analyze("Привет\r\n" + quote + "\r\nСпасибо", signal);
  expect(meeting.tasks).toEqual([{ ...task, quote, deadline: "До среды" }]);
  expect(JSON.parse(String(api.mock.calls[0][1].body)).input).toContain("[2] [10:00] Ира:");
});

it.each([
  [0, 1],
  [-1, 1],
  [2, 1],
  [1, 7],
  [1, 9],
])("drops invalid source span %i..%i", async (sourceStart, sourceEnd) => {
  const raw = { ...sourceTask, sourceStart, sourceEnd, deadline: "в среду" };
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  const meeting = await analyzer.analyze(text + "\n3\n4\n5\n6\n7", signal);
  expect(meeting.tasks).toEqual([{ ...task, quote: null }]);
});

it("rejects model-supplied quote text in numbered output", async () => {
  mockCompletion(
    JSON.stringify({
      ...modelResult,
      tasks: [{ ...sourceTask, quote: "Подделка" }],
    }),
  );
  await expect(analyzer.analyze(text, signal)).rejects.toThrow();
});

it("keeps Vaaya's entire system message in English for an English transcript", async () => {
  const chat = createAnalyzer({ AI_PROVIDER: "vaaya", VAAYA_API_KEY: "test" });
  const content = JSON.stringify({
    summary: "The review is complete.",
    tasks: [],
  });
  const api = mockAPI({
    choices: [{ finish_reason: "stop", message: { content } }],
  });
  await chat.analyze("Jo: We finished the review.", signal);
  const system = JSON.parse(String(api.mock.calls[0][1].body)).messages[0].content;
  expect(system).not.toMatch(/\p{Script=Cyrillic}/u);
  expect(system).toContain("every title");
  expect(system).toContain("sourceStart");
  expect(system).toContain("explicitly confirmed");
});

it("keeps mixed Russian speech on the Russian prompt and preserves the V3 control", async () => {
  const api = mockCompletion(JSON.stringify(modelResult));
  const mixed = "В README не хватает примеров.\nАня подготовит макет.";
  await analyzer.analyze(mixed, signal);
  await analyzer.analyze(mixed, signal, "v3");
  const [current, control] = api.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
  expect(current.input).toEqual(control.input);
  expect(current.instructions).toContain("глаголами будущего времени");
  expect(control.instructions).not.toContain("глаголами будущего времени");
});

it("checks summary and title language independently on English fixtures", () => {
  expect(checkEnglish("Maya will call.", [{ title: "Call the finalists" }])).toEqual([]);
  expect(checkEnglish("Майя позвонит.", [{ title: "Call the finalists" }])).toHaveLength(1);
  expect(checkEnglish("Maya will call.", [{ title: "Позвонить финалистам" }])).toHaveLength(1);
});

it("flags premature approval in the museum summary without rejecting the website update", () => {
  expect(checkMuseumSummary("Утверждены пресс-релиз и фотографии.")).toHaveLength(1);
  expect(checkMuseumSummary("Фотографии отправлены.")).toHaveLength(1);
  expect(
    checkMuseumSummary("Почти всё готово, Лев подготовит пресс‑релиз, Нина отправит фотографии."),
  ).toEqual([]);
  expect(checkMuseumSummary("Сайт обновят, пресс‑релиз утверждён.")).toHaveLength(1);
  expect(checkMuseumSummary("Сайт готов. Лев подготовит пресс-релиз, Нина отправит фото.")).toEqual(
    [],
  );
});

it("indexes sentences in a long single paragraph without rewriting the quote", async () => {
  mockCompletion(JSON.stringify(modelResult));
  const meeting = await analyzer.analyze("Слово ".repeat(60) + "здесь.  " + task.quote, signal);
  expect(meeting.tasks).toEqual([task]);
});

it("separates two tasks in a short turn without leaking the cancelled neighbour", async () => {
  const first = "Света: Глеб отправит приглашения в среду.";
  const second = "Лиза закажет кофе во вторник.";
  const input = first + "  " + second;
  const raw = {
    ...sourceTask,
    title: "Отправить приглашения",
    assignee: "Глеб",
    deadline: "в среду",
    sourceStart: 1,
    sourceEnd: 1,
  };
  const api = mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  const current = await analyzer.analyze(input, signal);
  const control = await analyzer.analyze(input, signal, "v4");
  expect(current.tasks[0].quote).toBe(first);
  expect(control.tasks[0].quote).toBe(input);
  expect(JSON.parse(String(api.mock.calls[0][1].body)).input).toBe(`[1] ${first}\n[2] ↳ ${second}`);
  const scenario = {
    text: input,
    excludeFromQuote: /кофе/,
    requireInQuote: /приглашения/,
  };
  expect(checkQuote(scenario, current.tasks[0])).toEqual([]);
  expect(checkQuote(scenario, control.tasks[0])).toHaveLength(1);
});

it("keeps a corrected time and original spacing without surrounding conversation", async () => {
  const quote = "Я отправлю смету к 14:00...  Ой, точнее, к 16:30.";
  const raw = {
    ...sourceTask,
    title: "Отправить смету",
    assignee: "Вика",
    deadline: "к 16:30",
    sourceStart: 2,
    sourceEnd: 3,
  };
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  const input = `[09:01] Вика: Всем привет! ${quote} До встречи!`;
  const meeting = await analyzer.analyze(input, signal);
  expect(meeting.tasks[0].quote).toBe(quote);
  const scenario = {
    text: input,
    excludeFromQuote: /привет|встречи/,
    requireInQuote: /смету/,
  };
  expect(checkQuote(scenario, meeting.tasks[0])).toEqual([]);
  expect(checkQuote(scenario, { ...raw, quote: "Ой, точнее, к 16:30." })).toHaveLength(1);
  expect(checkQuote(scenario, { ...raw, quote: "Я отправлю смету к 14:00..." })).toHaveLength(1);
});

it("keeps English speaker context in the request and returns only the original sentence", async () => {
  const quote = "I'll send the notes.";
  const raw = { ...sourceTask, title: "Send the notes", assignee: "Jo" };
  const api = mockCompletion(JSON.stringify({ summary: "Jo will send the notes.", tasks: [raw] }));
  const meeting = await analyzer.analyze(`Jo: We're done. ${quote} Thanks!`, signal);
  expect(meeting.tasks[0].quote).toBe(quote);
  const request = JSON.parse(String(api.mock.calls[0][1].body));
  expect(request.input).toBe(`[1] Jo: We're done.\n[2] ↳ ${quote}\n[3] ↳ Thanks!`);
  expect(request.instructions).not.toMatch(/\p{Script=Cyrillic}/u);
});

it("separates two independently assigned actions even when the model includes a release date", async () => {
  const tasks = [
    { ...sourceTask, sourceStart: 1 },
    {
      ...sourceTask,
      sourceStart: 1,
      assignee: "Борис",
      title: "Проверить форму",
    },
  ];
  mockCompletion(JSON.stringify({ summary: "Релиз в пятницу.", tasks }));
  const input = "Релиз в пятницу. Аня подготовит макет, Борис проверит форму.";
  const meeting = await analyzer.analyze(input, signal);
  expect(meeting.tasks.map((item) => item.quote)).toEqual([
    "Аня подготовит макет",
    "Борис проверит форму.",
  ]);
});

it("keeps an agreed product release in the summary without inventing work or deadlines", async () => {
  const input =
    "Договорились выпустить первую версию в пятницу. Аня подготовит макет, Борис проверит форму.";
  const tasks = [
    {
      ...sourceTask,
      sourceStart: 1,
      sourceEnd: 1,
      title: "Выпустить первую версию",
      assignee: null,
    },
    sourceTask,
    { ...sourceTask, title: "Проверить форму", assignee: "Борис" },
  ].map((item) => ({ ...item, deadline: "в пятницу" }));
  mockCompletion(JSON.stringify({ summary: result.summary, tasks }));
  expect(await analyzer.analyze(input, signal)).toEqual({
    summary: result.summary,
    tasks: [
      { ...task, quote: "Аня подготовит макет" },
      {
        title: "Проверить форму",
        assignee: "Борис",
        deadline: null,
        quote: "Борис проверит форму.",
      },
    ],
  });
});

it.each([
  ["Ира: Я выпущу версию в пятницу.", "Ира", "в пятницу"],
  ["Задача — выпустить версию в пятницу.", null, "в пятницу"],
  ["Договорились выпустить версию в тестовую среду.", null, null],
  ["Договорились выпустить версию в пятницу, за выкладку отвечает Ира.", "Ира", "в пятницу"],
])("preserves an actual rollout instruction %#", async (input, assignee, deadline) => {
  const raw = { title: "Выпустить версию", assignee, deadline, sourceStart: 1, sourceEnd: 1 };
  mockCompletion(JSON.stringify({ summary: input, tasks: [raw] }));
  expect((await analyzer.analyze(input!, signal)).tasks).toMatchObject([{ assignee, deadline }]);
});

it("preserves a deadline explicitly repeated outside a release decision", async () => {
  const input = "Лида: Решили выпустить приложение в четверг.\nАня: Я подготовлю макет в четверг.";
  const raw = { ...sourceTask, deadline: "в четверг" };
  mockCompletion(JSON.stringify({ summary: "Выход в четверг.", tasks: [raw] }));
  expect((await analyzer.analyze(input, signal)).tasks[0].deadline).toBe("в четверг");
});

it("quotes an explicit assignment without rejected candidates", async () => {
  const first = "Ира: Задача — подготовить макет до среды.";
  const input = first + "\nИра: Может, Пётр?\nОля: Нет, пока без исполнителя.";
  const raw = { ...sourceTask, sourceStart: 1, sourceEnd: 3, assignee: null, deadline: "до среды" };
  mockCompletion(JSON.stringify({ summary: "Макет пока без исполнителя.", tasks: [raw] }));
  expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(first);
});

it.each([
  ["Lee: I'll publish the notes after sign-off.", "after sign-off"],
  ["Lee: I'll publish the notes after sign-off.\nJo: Deadline cancelled.", null],
  ["Lee: I'll publish the draft after sign-off.", null],
  ["Jo: I'll publish the notes after sign-off.", null],
])("only restores relative timing from the speaker's matching promise %#", async (input, due) => {
  const raw = {
    ...sourceTask,
    title: "Publish notes",
    assignee: "Lee",
    sourceStart: 1,
    sourceEnd: 1,
  };
  mockCompletion(JSON.stringify({ summary: "Lee will publish notes.", tasks: [raw] }));
  expect((await analyzer.analyze(input!, signal)).tasks[0].deadline).toBe(due);
});

it.each([
  ["Олег", "Уточняю задачу.", "утреннего окна"],
  ["Олег", "Есть ещё задача.", "ночного окна"],
  ["Саша", "Уточняю задачу.", "ночного окна"],
])(
  "keeps rescheduling and calendar edits separate without a unique match %#",
  async (owner, intro, event) => {
    const input = [
      "Олег: Я перенесу ночное окно на вторник.",
      owner + ": " + intro + " Я изменю дату " + event + " в календаре до 12:00.",
    ].join("\n");
    const tasks = [
      {
        title: "Перенести ночное окно",
        assignee: "Олег",
        deadline: null,
        sourceStart: 1,
        sourceEnd: 1,
      },
      {
        title: "Изменить дату " + event,
        assignee: owner,
        deadline: "до 12:00",
        sourceStart: 3,
        sourceEnd: 3,
      },
    ];
    mockCompletion(JSON.stringify({ summary: "Согласовали изменения.", tasks }));
    expect((await analyzer.analyze(input, signal)).tasks).toHaveLength(2);
  },
);

it("recovers the request before a short acceptance, including clarification and deadline", async () => {
  const input =
    "Лена: Кто возьмёт сверку накладных?\r\nИлья: Каких?\r\nЛена: За апрель.\r\nИлья: Я берусь.\r\nЛена: Срок до среды.";
  const raw = {
    title: "Сверить накладные за апрель",
    assignee: "Илья",
    deadline: "до среды",
    sourceStart: 4,
    sourceEnd: 5,
  };
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(input);
  expect((await analyzer.analyze(input, signal, "v5")).tasks[0].quote).toBe(
    "Илья: Я берусь.\r\nЛена: Срок до среды.",
  );
});

it("distinguishes an action question from a clarification about the same object", async () => {
  const input = [
    "Кто проверит целостность копии?",
    "Лена: Речь про копию базы или файлы?",
    "Игорь: Про копию базы.",
    "Лена: Я берусь.",
    "Игорь: Нужно к 16:30.",
  ].join("\n");
  const raw = {
    title: "Проверить целостность копии базы",
    assignee: "Лена",
    deadline: "к 16:30",
    sourceStart: 4,
    sourceEnd: 5,
  };
  mockCompletion(JSON.stringify({ summary: "Лена проверит копию.", tasks: [raw] }));
  expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(input);
  expect((await analyzer.analyze(input, signal, "v6")).tasks[0].quote).toBe(
    input.split("\n").slice(3).join("\n"),
  );
});

it.each([
  "Кто подготовит макет сайта?\nКто подготовит макет плаката?",
  "Кто подготовит макет?\nРаз.\nДва.\nТри.\nЧетыре.\nПять.",
  "Кто подготовит презентацию?",
])(
  "does not expand a short acceptance into ambiguous, distant or unrelated context %#",
  async (context) => {
    const index = context.split("\n").length + 1;
    const raw = { ...sourceTask, sourceStart: index, sourceEnd: index };
    mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
    const meeting = await analyzer.analyze(context + "\nАня: Я берусь.", signal);
    expect(meeting.tasks[0].quote).toBe("Аня: Я берусь.");
  },
);

it.each([
  [1, 1],
  [3, 3],
  [1, 3],
])(
  "finds the unchanged assignment without its reassigned neighbour %i..%i",
  async (sourceStart, sourceEnd) => {
    const input =
      "Вера: Рома проверит склад, Маша проверит кассу.\nСклад передали Тане.\nУ Маши без изменений.";
    const raw = {
      ...sourceTask,
      title: "Проверить кассу",
      assignee: "Маша",
      sourceStart,
      sourceEnd,
    };
    mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
    expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe("Маша проверит кассу.");
  },
);

it.each([
  "Игорь: Это поручение отменено.",
  "Игорь: Я берусь.",
  "Игорь: Кто подготовит макет второго экрана?",
])(
  "does not attach a dated acceptance across a competing or revoked request %#",
  async (change) => {
    const selected = "Аня: Я берусь.\nЛев: До пятницы.";
    const input = [
      "Кто подготовит макет?",
      "Уточнение.",
      change,
      "Понятно.",
      "Хорошо.",
      selected,
    ].join("\n");
    const raw = { ...sourceTask, sourceStart: 6, sourceEnd: 7, deadline: "До пятницы" };
    mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
    expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(selected);
  },
);

it.each(["Аня", "Даша"])(
  "validates the speaker before rebuilding an oversized range for %s",
  async (owner) => {
    const input =
      "Лев: Кто подготовит макет?\nАня: Куда?\nЛев: В архив. Только новый. В папку.\nАня: Я берусь.\nЛев: До пятницы.";
    const raw = {
      ...sourceTask,
      sourceStart: 1,
      sourceEnd: 7,
      deadline: "До пятницы",
      assignee: owner,
    };
    mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
    expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(
      owner === "Аня" ? input : null,
    );
  },
);

it("finds the original promise when a namesake's deadline changed", async () => {
  const promise = "Chris Bell: I'll review the budget by Wednesday.";
  const input = [
    promise,
    "Chris Wells: I'll review the appendix with no deadline.",
    "Chris Bell: My Wednesday deadline has not changed.",
  ].join("\n");
  const raw = {
    title: "review the budget",
    sourceStart: 3,
    sourceEnd: 3,
    assignee: "Chris Bell",
    deadline: "by Wednesday",
  };
  mockCompletion(JSON.stringify({ summary: "Chris Bell will review the budget.", tasks: [raw] }));
  expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(promise);
});

it("does not copy a later withdrawal about a different action by the same owner", async () => {
  const first = "Аня: Я подготовлю макет.";
  const input = first + "\nОлег: Что с письмом?\nАня: По письму срок снимаем.";
  const raw = { ...sourceTask, sourceStart: 1, sourceEnd: 1 };
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(first);
});

it("uses the renewed commitment after a deadline withdrawal", async () => {
  const input =
    "Аня: Я подготовлю макет к среде.\nЛена: Срок снимаем. Задача остаётся.\nАня: Да, макет подготовлю я.";
  const raw = { ...sourceTask, sourceStart: 1, sourceEnd: 1 };
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  expect((await analyzer.analyze(input, signal)).tasks[0]).toEqual({
    ...task,
    quote: "Аня: Да, макет подготовлю я.",
  });
});

it("keeps a withdrawal in the quote when no later confirmation supports the same owner", async () => {
  const input = "Аня подготовит макет к среде.\nСрок снимаем.";
  mockCompletion(
    JSON.stringify({
      ...modelResult,
      tasks: [{ ...sourceTask, sourceStart: 1 }],
    }),
  );
  const meeting = await analyzer.analyze(input + "\nИра: Я подготовлю макет.", signal);
  expect(meeting.tasks[0].quote).toBe(input);
});

it("instructs the model to reconcile late cancellations separately from withdrawn deadlines", async () => {
  const api = mockCompletion(JSON.stringify({ summary: "Доставку отменили.", tasks: [] }));
  await analyzer.analyze("Я закажу доставку.\nВстреча завтра.\nДоставку отменяем.", signal);
  const { instructions } = JSON.parse(String(api.mock.calls[0][1].body));
  expect(instructions).toContain("Отменённое действие исключи из tasks");
  expect(instructions).toContain("Если сняли только срок");
});

it("keeps the original date withdrawal even when only the first commitment was selected", async () => {
  const input = "Аня подготовит макет к среде.\nСрок снимаем.";
  mockCompletion(
    JSON.stringify({
      ...modelResult,
      tasks: [{ ...sourceTask, sourceStart: 1, sourceEnd: 1 }],
    }),
  );
  expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(input);
});

it.each([
  ["Ева: По афишам. Тираж получен, печать отменяем.", "Печать отменена.", 0],
  ["Ева: По афишам. Печать отменяем.\nЕва: Печать всё-таки нужна.", "Печать отменена.", 1],
  ["Ева: По афишам. Печать отменяем.", "Печать не отменена.", 1],
  ["Ева: По афишам. Печать не отменяем.", "Печать отменена.", 1],
  ["Ева: По афишам. Доставку отменяем.", "Доставка отменена.", 1],
  ["Ева: По афишам. Печать отменяем?", "Печать отменена.", 1],
  ["Ева: По билетам. Печать отменяем.", "Печать отменена.", 1],
  ["Маша: По афишам. Печать отменяем.", "Печать отменена.", 1],
])(
  "requires corroboration before removing a retracted commitment %#",
  async (later, summary, count) => {
    const raw = {
      title: "Распечатать афиши",
      assignee: "Ева",
      deadline: "до обеда",
      sourceStart: 1,
      sourceEnd: 1,
    };
    mockCompletion(JSON.stringify({ summary, tasks: [raw] }));
    const input = "[09:00] Ева: Я распечатаю афиши до обеда.\nЛена: Стулья готовы.\n" + later;
    expect((await analyzer.analyze(input, signal, "v6")).tasks).toHaveLength(count);
    const current = await analyzer.analyze(input, signal);
    expect(current.tasks).toHaveLength(summary === "Печать не отменена." ? 0 : count);
    expect((await analyzer.analyze(input, signal, "v5")).tasks).toHaveLength(1);
  },
);

it("uses the speaker's late correction even if the summary repeats an obsolete promise", async () => {
  const input =
    "Ева: Я распечатаю программу до обеда.\nЯн: Я расставлю стулья.\nЕва: По программе. Буклеты прислали, печать отменяем.";
  const tasks = [
    {
      ...sourceTask,
      assignee: "Ева",
      title: "Распечатать программу",
      deadline: "до обеда",
      sourceStart: 1,
      sourceEnd: 1,
    },
    { ...sourceTask, assignee: "Ян", title: "Расставить стулья" },
  ];
  const api = mockCompletion(
    JSON.stringify({
      summary: "Ева распечатает программу. Доставка отменена.",
      tasks,
    }),
  );
  const meeting = await analyzer.analyze(input, signal);
  expect(api).toHaveBeenCalledTimes(2);
  expect(meeting.tasks.map((t) => t.assignee)).toEqual(["Ян"]);
  expect(meeting.summary).toContain("печать отменяем");
  expect(meeting.summary).not.toContain("распечатает");
});

it.each([
  { summary: "The release is on Friday.", tasks: [] },
  {
    summary: result.summary,
    tasks: [{ ...sourceTask, title: "Prepare mockup" }],
  },
  { summary: result.summary, tasks: [{ ...sourceTask, assignee: "Anya" }] },
])("requests a single correction for translated output %#", async (bad) => {
  const api = mockCompletion(JSON.stringify(modelResult));
  api.mockResolvedValueOnce(
    Response.json({
      status: "completed",
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: JSON.stringify(bad) }],
        },
      ],
    }),
  );
  expect(await analyzer.analyze(text, signal)).toEqual(result);
  expect(api).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(api.mock.calls[1][1].body)).instructions).toContain("Проверь язык");
});

it.each([
  ["Вернёмся к этой идее весной.", null, 0],
  ["Вернёмся к этой идее 3 мая на совете.", null, 1],
  ["Оля: Вернёмся к этой идее весной.", "Оля", 1],
])("distinguishes deferral from assigned follow-up %#", async (input, assignee, count) => {
  const raw = {
    ...sourceTask,
    sourceStart: 1,
    sourceEnd: 1,
    assignee,
    title: "Вернуться к обсуждению",
  };
  mockCompletion(JSON.stringify({ summary: "Обсудили идею.", tasks: [raw] }));
  expect((await analyzer.analyze(input, signal)).tasks).toHaveLength(count);
});

it("checks a stale summary independently of its correct task list", async () => {
  const input =
    "Ева: Я распечатаю программу до обеда.\nЕва: Уточнение по программе. Буклеты уже пришли, печать отменяем.";
  const api = mockCompletion(
    JSON.stringify({
      summary: "Программа будет распечатана Евой до обеда, печать буклетов отменена.",
      tasks: [],
    }),
  );
  const meeting = await analyzer.analyze(input, signal);
  expect(api).toHaveBeenCalledTimes(2);
  expect(meeting.summary).toContain("печать отменяем");
  expect(meeting.summary).not.toContain("будет распечатана");
});

it("keeps a separate print job in the summary", async () => {
  const input = "Ева: Я распечатаю карты.\nЕва: По картам. Печать отменяем.";
  const api = mockCompletion(
    JSON.stringify({ summary: "Печать карт отменена, Ева распечатает талоны.", tasks: [] }),
  );
  await analyzer.analyze(input, signal);
  expect(api).toHaveBeenCalledTimes(1);
});

it("bounds retries and rejects a second translation", async () => {
  const api = mockCompletion(JSON.stringify({ summary: "The launch is on Friday.", tasks: [] }));
  await expect(analyzer.analyze(text, signal)).rejects.toThrow("language");
  expect(api).toHaveBeenCalledTimes(2);
});

it("preserves a Latin speaker name and strips just the modal deadline prefix", async () => {
  const input = "Denis: Я проверю API.\nАня: Отлично, нужно до среды.";
  const api = mockCompletion(
    JSON.stringify({
      summary: "Denis проверит API.",
      tasks: [
        {
          ...sourceTask,
          sourceStart: 1,
          title: "Проверить API",
          assignee: "Denis",
          deadline: "нужно до среды",
        },
      ],
    }),
  );
  const actual = await analyzer.analyze(input, signal);
  expect(api).toHaveBeenCalledTimes(1);
  expect(actual.tasks[0]).toMatchObject({
    assignee: "Denis",
    deadline: "до среды",
    quote: input,
  });
  expect(checkRussian(actual.summary, actual.tasks)).toEqual([]);
  expect(checkRussian("Denis will test the API.", [{ title: "Test API" }])).toHaveLength(2);
});

it("isolates a reassignment with a short object and explicit deadline", async () => {
  const input = "Вера: Дима освобождён. Лена забронирует зал в четверг.\nЛена: Подтверждаю.";
  const raw = {
    title: "Забронировать зал",
    assignee: "Лена",
    deadline: "в четверг",
    sourceStart: 1,
    sourceEnd: 3,
  };
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(
    "Лена забронирует зал в четверг.",
  );
});

it("recovers a missing range only for a unique dated promise by the same speaker", async () => {
  const raw = {
    title: "Отправить готовый макет заказчику",
    assignee: "Аня",
    deadline: "до обеда",
    sourceStart: 0,
    sourceEnd: 0,
  };
  const quote = "Я отправлю готовый макет до обеда.";
  const input = "Аня: Всё готово. " + quote;
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(quote);
  for (const other of [
    input + "\n" + input,
    input.replace("Аня", "Маша"),
    input.replace("до обеда", "завтра"),
  ]) {
    expect((await analyzer.analyze(other, signal)).tasks[0].quote).toBeNull();
  }
});

it("recovers a dated promise with extra context only with an unambiguous confirmation", async () => {
  const raw = {
    title: "Расставить стулья в читальном зале",
    assignee: "Олег",
    deadline: "в пятницу",
    sourceStart: 0,
    sourceEnd: 0,
  };
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  const promise = "[09:08] Олег: Колонки проверил вчера. Я расставлю стулья в пятницу.";
  const confirmation = "[09:15] Олег: Подтверждаю, стулья расставлю в пятницу.";
  const read = async (...lines: string[]) =>
    (await analyzer.analyze(lines.join("\n"), signal)).tasks[0].quote;
  expect(await read(promise, confirmation)).toBe(confirmation);
  expect(await read(promise, promise, confirmation)).toBeNull();
  expect(await read(confirmation, promise)).toBeNull();
  expect(await read(promise, confirmation.replace("Олег", "Пётр"))).toBeNull();
  expect(await read(promise, confirmation.replace("расставлю", "расставит Пётр"))).toBeNull();
});

it("replaces an unrelated question only with a unique promise covering the title and date", async () => {
  const raw = {
    title: "Отправить напоминание читателям",
    assignee: "Борис",
    deadline: "завтра",
    sourceStart: 1,
    sourceEnd: 2,
  };
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  const wrong = "Ева: Печать отменяем.\nСофия: Кто займётся рассылкой?";
  const promise = "[09:14] Борис: Я отправлю напоминание читателям завтра.";
  const read = async (suffix: string) =>
    (await analyzer.analyze(wrong + "\n" + suffix, signal)).tasks[0].quote;
  expect(await read(promise)).toBe(promise);
  expect(await read(promise + "\n" + promise)).not.toBe(promise);
  expect(await read(promise.replace("Борис", "Роман"))).not.toContain("Роман");
});

it("recognises a self-contained commitment after interruptions in a broad range", async () => {
  const raw = {
    ...sourceTask,
    title: "Распечатать бейджи",
    assignee: "Женя",
    sourceStart: 1,
    sourceEnd: 6,
  };
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  const input =
    "Саша: Кто распечатает бейджи?\nЖеня: Пропал звук.\nСаша: Слышно?\nЖеня: Да. Печать бейджей беру на себя.\nСаша: Отлично.";
  const meeting = await analyzer.analyze(input, signal);
  expect(meeting.tasks[0].quote).toBe("Печать бейджей беру на себя.");
});

it.each([
  ["Ира: Кто проверит форму?\nМаксим: Давайте я.\nИра: Тогда до пятницы.", "до пятницы"],
  ["Ира: Максим, проверь форму, пожалуйста.\nМаксим: Да, сделаю.", null],
  ["Максим проверит форму на сайте. Максим проверит форму в приложении.", null],
  ["Максим проверит форму, если получит доступ.\nИра: Доступ выдан.", null],
])("preserves essential or ambiguous context for %s", async (input, deadline) => {
  const raw = {
    ...sourceTask,
    assignee: "Максим",
    title: "Проверить форму",
    deadline,
    sourceStart: 1,
    sourceEnd: deadline ? 3 : 2,
  };
  mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
  const meeting = await analyzer.analyze(input, signal);
  expect(meeting.tasks[0].quote).toBe(input);
});

it.each(["not JSON", "{}", '{"summary":" ", "tasks":[]}', '{"summary":"A","tasks":[{}]}'])(
  "rejects invalid output %#",
  async (content) => {
    mockCompletion(content);
    await expect(analyzer.analyze(text, signal)).rejects.toThrow();
  },
);

it.each([
  {
    AI_PROVIDER: "vaaya",
    AI_MODEL: "deepseek/deepseek-v4-flash",
    VAAYA_API_KEY: "test",
  },
  { AI_PROVIDER: "vaaya", GONKA_API_KEY: "other" },
  { AI_PROVIDER: "gonka", VAAYA_API_KEY: "other" },
  { AI_PROVIDER: "gonka", AI_MODEL: "other", GONKA_API_KEY: "test" },
  { AI_PROVIDER: "groq", VAAYA_API_KEY: "other" },
  { AI_PROVIDER: "groq", AI_MODEL: " ", GROQ_API_KEY: "test" },
  { AI_PROVIDER: "groq", AI_MODEL: "bad model", GROQ_API_KEY: "test" },
  { AI_PROVIDER: "groq", GROQ_API_KEY: "test", AI_FALLBACK_PROVIDER: "vaaya" },
  {
    AI_PROVIDER: "groq",
    GROQ_API_KEY: "test",
    AI_FALLBACK_PROVIDER: "groq",
    AI_FALLBACK_MODEL: "openai/gpt-oss-120b",
  },
  {
    AI_PROVIDER: "groq",
    GROQ_API_KEY: "test",
    AI_FALLBACK_PROVIDER: "unknown",
  },
  { AI_PROVIDER: "vercel", AI_MODEL: "gpt-5.2", AI_GATEWAY_API_KEY: "test" },
  {
    AI_PROVIDER: "vercel",
    AI_MODEL: "openai/gpt-5.2",
    OPENAI_API_KEY: "other",
  },
  { AI_PROVIDER: "openai", AI_MODEL: "m", DEEPSEEK_API_KEY: "other" },
  { AI_PROVIDER: "deepseek", AI_MODEL: "m", DEEPSEEK_API_KEY: "   " },
  { AI_PROVIDER: "other", AI_MODEL: "m", OPENAI_API_KEY: "other" },
  { AI_PROVIDER: "openai", AI_MODEL: " ", OPENAI_API_KEY: "test" },
])("rejects incomplete or unsupported settings %#", (env) => {
  expect(() => createAnalyzer(env)).toThrow(ConfigurationError);
});

it("returns 503 without contacting another provider if the configured key is missing", async () => {
  vi.stubEnv("AI_PROVIDER", "deepseek");
  vi.stubEnv("AI_MODEL", "selected");
  vi.stubEnv("DEEPSEEK_API_KEY", undefined);
  vi.stubEnv("OPENAI_API_KEY", "other");
  const api = mockAPI({});
  expect((await POST(request(text))).status).toBe(503);
  expect(api).not.toHaveBeenCalled();
});

it.each([429, 500])("does not expose upstream errors %i", async (status) => {
  vi.stubEnv("AI_PROVIDER", "deepseek");
  vi.stubEnv("AI_MODEL", "selected");
  vi.stubEnv("DEEPSEEK_API_KEY", "test-only");
  mockAPI({ error: "internal details" }, status);
  const response = await POST(request(text));
  expect(response.status).toBe(status === 429 ? 429 : 502);
  expect(await response.text()).not.toContain("internal details");
});

it.each([429, 402])(
  "falls back to the secondary provider when the primary hits a limit (%i)",
  async (status) => {
    vi.stubEnv("AI_PROVIDER", "groq");
    vi.stubEnv("AI_MODEL", "openai/gpt-oss-120b");
    vi.stubEnv("GROQ_API_KEY", "groq-test");
    vi.stubEnv("AI_FALLBACK_PROVIDER", "vaaya");
    vi.stubEnv("AI_FALLBACK_MODEL", "deepseek/deepseek-v4-flash:free");
    vi.stubEnv("VAAYA_API_KEY", "vaaya-test");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: "quota reached" }, { status }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify(modelResult) },
            },
          ],
        }),
      );
    vi.stubGlobal("fetch", fetch);
    const response = await POST(request(text));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(fetch.mock.calls[1][0]).toBe("https://vaaya.ai/api/llm/v1/chat/completions");
  },
);

it("returns a clear 429 error when both primary and fallback limits are exhausted", async () => {
  vi.stubEnv("AI_PROVIDER", "groq");
  vi.stubEnv("GROQ_API_KEY", "groq-test");
  vi.stubEnv("AI_FALLBACK_PROVIDER", "vaaya");
  vi.stubEnv("VAAYA_API_KEY", "vaaya-test");
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ error: "groq limit" }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ error: "vaaya limit" }, { status: 429 }));
  vi.stubGlobal("fetch", fetch);
  const response = await POST(request(text));
  expect(response.status).toBe(429);
  const body = await response.json();
  expect(body.error).toContain("Лимиты всех подключённых нейросетей закончились");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("does not trigger fallback on non-limit upstream errors", async () => {
  vi.stubEnv("AI_PROVIDER", "groq");
  vi.stubEnv("GROQ_API_KEY", "groq-test");
  vi.stubEnv("AI_FALLBACK_PROVIDER", "vaaya");
  vi.stubEnv("VAAYA_API_KEY", "vaaya-test");
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: "server" }, { status: 500 }));
  vi.stubGlobal("fetch", fetch);
  const response = await POST(request(text));
  expect(response.status).toBe(502);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("allows falling back to a different model on the same provider", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ error: "limit" }, { status: 429 }))
    .mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify(modelResult) },
          },
        ],
      }),
    );
  vi.stubGlobal("fetch", fetch);
  const fallback = createAnalyzer({
    AI_PROVIDER: "groq",
    AI_MODEL: "openai/gpt-oss-120b",
    AI_FALLBACK_PROVIDER: "groq",
    AI_FALLBACK_MODEL: "openai/gpt-oss-20b",
    GROQ_API_KEY: "groq-test",
  });
  expect(await fallback.analyze(text, signal)).toEqual(result);
  expect(JSON.parse(String(fetch.mock.calls[0][1].body)).model).toBe("openai/gpt-oss-120b");
  expect(JSON.parse(String(fetch.mock.calls[1][1].body)).model).toBe("openai/gpt-oss-20b");
});

it.each([
  ["Я распечатаю талоны к открытию.", "Распечатать талоны", "к открытию"],
  [
    "Понял, загружу пакет 4.1 после проверки подписи.",
    "Загрузить пакет 4.1",
    "после проверки подписи",
  ],
  ["Я распечатаю талоны к открытию.\nИра: Срок снимаем.", "Распечатать талоны", null],
  ["Я распечатаю талоны и проверю карты к открытию.", "Распечатать талоны", null],
  ["Я распечатаю талоны к открытию.", "Распечатать билеты", null],
  ["Я проверю сумму после получения счёта.", "Проверить сумму", "после получения счёта"],
  ["Я проверю сумму после получения счёта.\nИра: Срок снят.", "Проверить сумму", null],
  ["Я проверю сумму каждую среду.\nИра: Перенос на вторник навсегда.", "Проверить сумму", null],
  [
    "Я проверю сумму каждую среду.\nИра: Перенос на вторник разовый.",
    "Проверить сумму",
    "каждую среду",
  ],
])("recovers only supported relative timing %#", async (line, title, deadline) => {
  mockCompletion(
    JSON.stringify({
      summary: "Обсудили подготовку.",
      tasks: [{ ...sourceTask, title, sourceStart: 1, sourceEnd: 1 }],
    }),
  );
  expect((await analyzer.analyze("Аня: " + line, signal)).tasks[0].deadline).toBe(deadline);
});

it.each(["С июня", "до четверга"])(
  "only replaces a start date with a confirmed schedule (%s)",
  async (deadline) => {
    const input =
      "Аня: С июня я буду проверять макет каждую среду.\nАня: Первую версию проверю до четверга.";
    const raw = {
      ...sourceTask,
      sourceStart: 1,
      sourceEnd: 1,
      title: "Проверять макет каждую среду",
      deadline,
    };
    mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
    const [task] = (await analyzer.analyze(input, signal)).tasks;
    expect(task.deadline).toBe(deadline === "С июня" ? "каждую среду" : deadline);
  },
);

it.each(["", "\nИра: Срок снимаем."])(
  "checks timing in a standalone instruction %#",
  async (change) => {
    const input = "Подготовить макет до открытия офиса." + change;
    const raw = { ...sourceTask, sourceStart: 1, sourceEnd: 1, assignee: null };
    mockCompletion(JSON.stringify({ ...modelResult, tasks: [raw] }));
    expect((await analyzer.analyze(input, signal)).tasks[0].deadline).toBe(
      change ? null : "до открытия офиса",
    );
  },
);

it("rechecks a missing recurring owner when another speaker covers one week", async () => {
  const input = "Аня: Я буду проверять макет каждую среду.\nЛев: Один раз я её подменю.";
  const api = mockCompletion(
    JSON.stringify({ ...modelResult, tasks: [{ ...sourceTask, assignee: "Лев" }] }),
  );
  await analyzer.analyze(input, signal);
  expect(api).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(api.mock.calls[1][1].body)).instructions).toContain(
    "постоянное расписание",
  );
});

it.each([
  ["Обсудили предложение отправить список гостей.", 2],
  ["Обсудили предложенную в опросе задачу отправить список гостей.", 2],
  ["Обсудили снятие задания отправить список гостей.", 2],
  ["Обсудили пример ввода с предложением отправить список гостей.", 1],
  ["Обсудили предложение изменить цвет кнопки.", 1],
] as const)("checks attribution of an example in the summary %#", async (summary, count) => {
  const input = "Аня: «Отправить список гостей». Это пример ввода пользователя.";
  const api = mockCompletion(JSON.stringify({ summary, tasks: [] }));
  const meeting = await analyzer.analyze(input, signal);
  expect(api).toHaveBeenCalledTimes(count);
  expect(meeting.tasks).toEqual([]);
  if (count === 2) {
    expect(meeting.summary).toContain("Не удалось подтвердить");
    const retry = JSON.parse(String(api.mock.calls[1][1].body)).input;
    expect(retry).toContain("[1] Аня: «пример ввода пользователя».");
    expect(retry).toContain("[2] ↳ Это пример ввода пользователя.");
  }
});

it("rechecks a second promise with its own deadline in the same turn", async () => {
  const input =
    "Аня: Я предупрежу участников сегодня до 17:00. Я отправлю запись после завершения показа.";
  const raw = {
    ...sourceTask,
    sourceStart: 1,
    sourceEnd: 1,
    title: "Предупредить участников",
    deadline: "сегодня до 17:00",
  };
  const api = mockCompletion(JSON.stringify({ summary: "Обсудили показ.", tasks: [raw] }));
  await analyzer.analyze(input, signal);
  expect(api).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(api.mock.calls[1][1].body)).instructions).toContain("два обещания");
});

it.each(["", " рублей"])("verifies the currency before reporting amounts %#", async (currency) => {
  const api = mockCompletion(
    JSON.stringify({ summary: "Согласовали 45 тысяч рублей.", tasks: [] }),
  );
  const meeting = await analyzer.analyze("Согласовали 45 тысяч" + currency + ".", signal);
  expect(api).toHaveBeenCalledTimes(currency ? 1 : 2);
  expect(checkMeeting({ expected: [] }, meeting)).toEqual(
    currency ? [] : ["Вместо резюме показано предупреждение"],
  );
});

it("does not turn old minutes or a vague deferral into commitments", async () => {
  const input =
    "Ира: В прошлогоднем протоколе «Аня подготовит макет».\nПётр: Это только идея.\nИра: Вернёмся к ней осенью.";
  const api = mockCompletion(
    JSON.stringify({
      summary: "Аня подготовит макет.",
      tasks: [
        { ...sourceTask, sourceStart: 1, sourceEnd: 1 },
        { ...sourceTask, sourceStart: 3, sourceEnd: 3, assignee: null, title: "Обсудить проект" },
      ],
    }),
  );
  const meeting = await analyzer.analyze(input, signal);
  expect(meeting.tasks).toEqual([]);
  expect(meeting.summary).not.toContain("подготовит макет");
  expect(api).toHaveBeenCalledTimes(2);
});

it("restores original names without merging homonyms", async () => {
  const input = "Mark: Я обновлю календарь.\nDenis: Я проверю макет.";
  mockCompletion(
    JSON.stringify({
      summary: "Марк обновит календарь, Денис проверит макет.",
      tasks: [{ ...sourceTask, assignee: "Денис", title: "Проверить макет" }],
    }),
  );
  const meeting = await analyzer.analyze(input, signal);
  expect(meeting.summary).toBe("Mark обновит календарь, Denis проверит макет.");
  expect(meeting.tasks[0].assignee).toBe("Denis");
  expect((await analyzer.analyze(input + "\nМарк: Я тоже здесь.", signal)).summary).toContain(
    "Марк",
  );
});

it.each([
  ["Я проверю rollback на стенде.", "Проверить rollback", "Аня выполнит rollback на стенде."],
  ["Я отправлю приглашения.", "Отправить приглашения", "Вопрос о рассылке остаётся открытым."],
])("checks the summary against accepted work %#", async (line, title, summary) => {
  const api = mockCompletion(JSON.stringify({ summary, tasks: [{ ...sourceTask, title }] }));
  const meeting = await analyzer.analyze("Ира: Кто возьмёт рассылку?\nАня: " + line, signal);
  expect(api).toHaveBeenCalledTimes(2);
  expect(meeting.summary).not.toContain(summary);
  expect(meeting.tasks[0].title).toBe(title);
});

it.each([
  ["При неудаче проверка будет обсуждаться.", 2],
  ["При неудаче обсудят проверку.", 2],
  ["Если проверка не пройдёт, обсудят перенос.", 1],
  ["Перенос пока не подтверждён.", 1],
] as const)("checks the subject of a conditional discussion %#", async (summary, calls) => {
  const api = mockCompletion(JSON.stringify({ summary, tasks: [sourceTask] }));
  const input = "Ира: Если проверка не пройдёт, обсудим перенос.\nАня подготовит макет.";
  const meeting = await analyzer.analyze(input, signal);
  expect(api).toHaveBeenCalledTimes(calls);
  expect(meeting.tasks).toEqual([task]);
  if (calls === 2) expect(meeting.summary).not.toContain(summary);
  else expect(meeting.summary).toBe(summary);
});

it("exports literal Markdown text, including quotes and missing data", () => {
  const output = asMarkdown({ ...result, summary: "<b> [go](link)\n# header" });
  expect(output).toContain("## Резюме встречи\n\n\\<b\\> \\[go\\]\\(link\\) \\# header");
  expect(output).toContain("- [ ] Подготовить макет");
  expect(output).toContain("> Аня подготовит макет");
  expect(output).not.toContain("null");
  expect(asMarkdown({ ...result, tasks: [] })).toContain("Задач по итогам встречи нет.");
});

it("keeps CSV delimiters, quotes and newlines inside a cell and guards formula prefixes", () => {
  const csv = asCsv({
    ...result,
    tasks: [{ ...task, title: " =1+2", assignee: "+123", quote: 'Кто, "я"?\nДа.' }],
  });
  expect(csv.startsWith("\uFEFF")).toBe(true);
  expect(csv).toContain('"\' =1+2","\'+123","","Кто, ""я""?\nДа."\r\n');
});

it("discards collective vague deferral after an explicit idea even if attributed to the speaker", async () => {
  const raw = { ...sourceTask, title: "Вернуться к ней", assignee: "Аня" };
  mockCompletion(JSON.stringify({ summary: "Обсудили идею.", tasks: [raw] }));
  const input = "Лев: Это только идея.\nАня: Вернёмся к ней осенью.";
  expect((await analyzer.analyze(input, signal)).tasks).toEqual([]);
  expect(
    (await analyzer.analyze(input.replace("Вернёмся", "Я вернусь"), signal)).tasks,
  ).toHaveLength(1);
});

it.each([
  [
    "Олег заберёт афиши до 15:00.\nМила оплатит доставку завтра.",
    "Забрать афиши",
    "Олег",
    "до 15:00",
    "Олег заберёт афиши до 15:00.",
  ],
  [
    "Алина: Я созвонюсь с их техподдержкой сегодня в 16:00.\nРоман: Хорошо, доступ у них уже есть.",
    "Созвониться с техподдержкой клиента",
    "Алина",
    "сегодня в 16:00",
    "Алина: Я созвонюсь с их техподдержкой сегодня в 16:00.",
  ],
  [
    "Ира: Кто берёт сверку цен?\nСвета: Сверку цен в евро беру на себя.\nИра: По сверке срок до среды.",
    "Сверить цены",
    "Света",
    "до среды",
    "Света: Сверку цен в евро беру на себя.\nИра: По сверке срок до среды.",
  ],
])("narrows a self-contained dated action %#", async (input, title, assignee, deadline, quote) => {
  mockCompletion(
    JSON.stringify({
      summary: "Задачи распределены.",
      tasks: [{ title, assignee, deadline, sourceStart: 1, sourceEnd: input.split("\n").length }],
    }),
  );
  expect((await analyzer.analyze(input, signal)).tasks[0].quote).toBe(quote);
});

it("keeps the second print job with a recovered quote and drops the declaration of cancellation", async () => {
  const input =
    "Вера: Я распечатаю карты до обеда.\nВера: Я распечатаю талоны к открытию.\nВера: По картам. Печать отменяем.";
  const raw = {
    sourceStart: 0,
    sourceEnd: 0,
    assignee: "Вера",
    deadline: "к открытию",
    title: "Распечатать талоны",
  };
  mockCompletion(
    JSON.stringify({
      summary: "Печать карт отменена.",
      tasks: [raw, { ...raw, title: "Отменить печать карт", deadline: null }],
    }),
  );
  const result = await analyzer.analyze(input, signal);
  expect(result.tasks).toHaveLength(1);
  expect(result.tasks[0].quote).toBe(input.split("\n")[1]);
});

it.each(["каждую среду", "по понедельникам", "после вычитки"])(
  "recovers %s once",
  async (deadline) => {
    const title = "Отправить текст редактору";
    mockCompletion(
      JSON.stringify({
        summary: "Есть поручение.",
        tasks: [{ ...sourceTask, title: title + " " + deadline, sourceStart: 1, sourceEnd: 1 }],
      }),
    );
    const meeting = await analyzer.analyze(
      "Аня: Я отправлю текст редактору " + deadline + ".",
      signal,
    );
    expect(meeting.tasks[0]).toMatchObject({ title, deadline });
  },
);

it("checks a cancellation against a unique earlier promise even when the model lost its indices", async () => {
  const raw = {
    title: "Распечатать карты",
    assignee: "Вера",
    deadline: null,
    sourceStart: 0,
    sourceEnd: 0,
  };
  mockCompletion(JSON.stringify({ summary: "Вера отменила печать карт.", tasks: [raw] }));
  const promise = "[15:01] Вера: Я распечатаю карты до обеда.";
  const later =
    "[15:11] Вера: Уточнение по картам. Всем выдали электронные версии, печать отменяем.";
  const read = async (...lines: string[]) =>
    (await analyzer.analyze(lines.join("\n"), signal)).tasks;
  expect(await read(promise, later)).toHaveLength(0);
  expect(await read(promise, later.replace("Вера", "Галя"))).toHaveLength(1);
  expect(await read(promise, later, promise)).toHaveLength(1);
  expect(await read(promise, later.replace("картам", "талонам"))).toHaveLength(1);
});

it.each([true, false])(
  "rechecks a missing recipient without forcing a cancelled promise (active %s)",
  async (active) => {
    const input =
      "[19:15] Аня: Я проверю макет после получения письма." +
      (active ? "" : "\nАня: Отменяем проверку макета.");
    const raw = { ...sourceTask, sourceStart: 1, sourceEnd: 1, title: "Проверить макет" };
    const summary = "Обсудили проверку макета.";
    const api = mockCompletion(JSON.stringify({ summary, tasks: active ? [raw] : [] }));
    api.mockResolvedValueOnce(
      Response.json({
        status: "completed",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: JSON.stringify({ summary, tasks: [] }) }],
          },
        ],
      }),
    );
    const meeting = await analyzer.analyze(input, signal);
    expect(api).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(api.mock.calls[1][1].body)).instructions).toContain(
      "обещание получателя в строке 1",
    );
    expect(meeting.tasks.map((t) => t.deadline)).toEqual(active ? ["после получения письма"] : []);
  },
);

it("checks a missed dated promise and uses the latest explicit withdrawal", async () => {
  const input =
    "Захар: Я закажу рамки до пятницы.\nЗахар: Я закажу рамки. Срок не установлен.\nЛена: Я запрошу образец стекла завтра.";
  const raw = {
    title: "Заказать рамки",
    assignee: "Захар",
    deadline: "до пятницы",
    sourceStart: 1,
    sourceEnd: 1,
  };
  const api = mockCompletion(
    JSON.stringify({ summary: "Лена завтра запросит образец стекла.", tasks: [raw] }),
  );
  const meeting = await analyzer.analyze(input, signal);
  expect(api).toHaveBeenCalledTimes(2);
  expect(meeting.tasks[0]).toMatchObject({
    deadline: null,
    quote: "Захар: Я закажу рамки. Срок не установлен.",
  });
  expect(meeting.summary).toContain("Не удалось подтвердить");
});
