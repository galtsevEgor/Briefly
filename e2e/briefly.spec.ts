import { test, expect } from "@playwright/test";

test("остаток Groq обновляется после анализа и помещается на мобильном", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  let remaining = 207;
  await page.route("**/api/quota", (route) => route.fulfill({
    json: { remaining, partial: false, nextAt: Date.now() + 850000, retryAt: null },
  }));
  await page.route("**/api/summarize", (route) => {
    remaining--;
    return route.fulfill({ json: { summary: "Обсудили старт.", tasks: [] } });
  });
  await page.goto("/");
  const counter = page.locator(".quota");
  await expect(counter).toContainText("≈ 207");
  await expect(counter).toContainText("Пополнение");
  await page.getByRole("textbox").fill("Обсудили старт.");
  await page.getByText("Получить итоги", { exact: true }).click();
  await expect(counter).toContainText("≈ 206");
  expect(await page.evaluate(() => document.body.scrollWidth)).toBe(320);
  expect(await page.locator(".input").evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true);
});

test("Briefly остаётся светлым при тёмной системной теме", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await expect(page).toHaveTitle(/Briefly/);
  await expect(page.locator("html")).toHaveCSS("color-scheme", /light/);
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(247, 248, 252)");
  await expect(page.getByRole("combobox")).toHaveCount(0);
});

test("пустой ввод, ошибка, повтор и цитата", async ({ page }) => {
  let count = 0;
  await page.route("**/api/summarize", async (route) => {
    count++;
    if (count === 1) return route.fulfill({ status: 502, json: { error: "Ошибка модели" } });
    return route.fulfill({
      json: {
        summary: "Релиз в пятницу.",
        tasks: [
          {
            title: "Проверить форму",
            assignee: "Борис",
            deadline: null,
            quote: "Я проверю форму регистрации.",
          },
        ],
      },
    });
  });
  await page.goto("/");
  const editor = page.getByRole("textbox");
  await editor.fill("   ");
  await page.getByText("Получить итоги", { exact: true }).click();
  await expect(page.locator("#error")).toContainText("Вставьте текст");
  expect(count).toBe(0);
  await editor.fill("");
  await page.getByText("Взять пример").click();
  const before = await editor.inputValue();
  await page.getByText("Получить итоги", { exact: true }).click();
  await expect(page.locator("#error")).toHaveText("Ошибка модели");
  await expect(editor).toHaveValue(before);
  await page.getByText("Повторить").click();
  await expect(page.getByText("Борис", { exact: true })).toBeVisible();
  await expect(page.getByText(/Срок:/)).toHaveCount(0);
  await page.getByText("Цитата из встречи").click();
  await expect(page.locator("blockquote")).toHaveText("Я проверю форму регистрации.");
  expect(count).toBe(2);
  await editor.fill("Другая встреча");
  await expect(page.locator("article")).toHaveCount(0);
});

test("мобильный экран, загрузка и отсутствие поручений", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  let finish!: () => void;
  const loading = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route("**/api/summarize", async (route) => {
    await loading;
    await route.fulfill({ json: { summary: "Обсудили планы.", tasks: [] } });
  });
  await page.goto("/");
  await page.getByRole("textbox").fill("Поговорили о планах.");
  await page.getByText("Получить итоги", { exact: true }).click();
  await expect(page.getByText("Обрабатываем…")).toBeDisabled();
  finish();
  await expect(page.getByText("Задач по итогам встречи нет.")).toBeVisible();
  expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(360);
});

test("заголовок и пример помещаются в одну строку на узких экранах", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => document.fonts.ready);
  for (const width of [320, 375, 801, 1024]) {
    await page.setViewportSize({ width, height: 740 });
    for (const label of [page.locator("h1"), page.getByText("Взять пример", { exact: true })]) {
      const lines = await label.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node.lastChild!);
        return range.getClientRects().length;
      });
      expect(lines, `Ширина ${width}`).toBe(1);
    }
    expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

test("горячие клавиши и длинный список задач", async ({ page }) => {
  await page.route("**/api/summarize", (route) =>
    route.fulfill({
      json: {
        summary: "Согласовали правки.",
        tasks: Array.from({ length: 10 }, (_, i) => ({
          title: `Проверить пункт ${i + 1}`,
          assignee: "Аня",
          deadline: "до среды",
          quote: null,
        })),
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Как это работает" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  const editor = page.getByRole("textbox");
  await editor.fill("Аня проверит все десять пунктов до среды.");
  await editor.press("Control+Enter");
  await expect(page.locator("article")).toHaveCount(10);
  await page.locator("article").last().scrollIntoViewIfNeeded();
  await expect(editor).toBeInViewport();
  expect(await page.locator(".output .body").evaluate((node) => node.scrollTop)).toBe(0);
});

test("исчерпание квот сохраняет текст и позволяет повторить запрос", async ({ page }) => {
  await page.route("**/api/summarize", (route) =>
    route.fulfill({
      status: 429,
      json: { error: "Лимиты всех подключённых нейросетей закончились. Попробуйте позже." },
    }),
  );
  await page.goto("/");
  await page.getByRole("textbox").fill("Текст для повторного запроса.");
  await page.getByText("Получить итоги", { exact: true }).click();
  await expect(page.locator("#error")).toContainText("Лимиты всех");
  await expect(page.getByRole("textbox")).toHaveValue("Текст для повторного запроса.");
  await expect(page.getByRole("button", { name: "Повторить" })).toBeEnabled();
});

for (const [contentType, body] of [
  ["text/html", "Too many requests"],
  ["application/json", JSON.stringify({ error: { code: "429", message: "Too Many Requests" } })],
]) {
  test("ограничение частоты запросов до обработки сервером — " + contentType, async ({ page }) => {
    await page.route("**/api/summarize", (route) =>
      route.fulfill({ status: 429, contentType, body }),
    );
    await page.goto("/");
    await page.getByRole("textbox").fill("Новый запрос.");
    await page.getByText("Получить итоги", { exact: true }).click();
    await expect(page.locator("#error")).toContainText("Подождите минуту");
    await expect(page.getByRole("textbox")).toHaveValue("Новый запрос.");
    await expect(page.getByRole("button", { name: "Повторить" })).toBeEnabled();
  });
}

test("подсветка длинного текста и экспорт Markdown и CSV", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const quote = "Инга: Я проверю цены до понедельника.";
  await page.route("**/api/summarize", (route) =>
    route.fulfill({
      json: {
        summary: "Обсудили цены.",
        tasks: [{ title: "Проверить цены", assignee: "Инга", deadline: "до понедельника", quote }],
      },
    }),
  );
  await page.goto("/");
  const area = page.getByRole("textbox");
  const input = "Посторонняя реплика.\n".repeat(100) + quote + "\nКонец.";
  await area.fill(input);
  await area.evaluate((node) => (node.scrollTop = 0));
  await page.getByText("Получить итоги", { exact: true }).click();
  await page.getByRole("button", { name: "Проверить цены" }).click();
  await expect(page.locator("mark")).toHaveText(quote);
  await expect(page.locator("mark")).toBeInViewport();
  expect(await area.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await expect(area).toHaveValue(input);
  await page.getByText("Копировать Markdown").click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
    "- [ ] Проверить цены",
  );
  const download = page.waitForEvent("download");
  await page.getByText("Скачать CSV").click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("briefly-tasks.csv");
  expect(await file.failure()).toBeNull();
  await page.getByText("Снять выделение").click();
  await expect(page.locator("mark")).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.getByRole("button", { name: "Проверить цены" }).click();
  await expect(page.locator("mark")).toBeInViewport();
  expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(320);
  await area.fill("Изменено");
  await expect(page.locator("mark")).toHaveCount(0);
  await expect(page.getByText("Скачать CSV")).toHaveCount(0);
});
