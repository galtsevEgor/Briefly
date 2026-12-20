import assert from "node:assert/strict";
import test from "node:test";
import { tsImport } from "tsx/esm/api";
import { newMeetings } from "./meetings-21-40.mjs";
import { freshMeetings } from "./meetings-41-50.mjs";
import { hardMeetings } from "./meetings-51-60.mjs";
import { challengeMeetings } from "./meetings-61-80.mjs";
import { releaseMeetings } from "./meetings-81-90.mjs";
import { mixedMeetings } from "./meetings-91-100.mjs";
import { checkMeeting } from "./quality.mjs";

const { MeetingAnalyzer } = await tsImport("../src/server/analyzer.ts", import.meta.url);

// Simulate model mistakes using the full fixtures and the live evaluator's checks.
// The logs contain final results, not the model's original sentence numbers.
const cases = [
  [
    21,
    newMeetings[0],
    [
      ["Забрать афиши", "Олег", "до 15:00", "Олег заберёт", "Да, заберу"],
      ["Оплатить доставку", "Мила", "завтра", "Мила оплатит"],
    ],
  ],
  [
    35,
    newMeetings[14],
    [
      ["Расставить стулья в читальном зале", "Олег", "в пятницу"],
      [
        "Отправить напоминание читателям",
        "Борис",
        "завтра",
        "Организаторы только",
        "кому достанется",
      ],
    ],
  ],
  [
    50,
    freshMeetings[9],
    [
      [
        "Созвониться с техподдержкой клиента",
        "Алина",
        "сегодня в 16:00",
        "Я созвонюсь",
        "доступ в тестовый",
      ],
    ],
  ],
  [
    54,
    hardMeetings[3],
    [
      ["Распечатать карты", "Вера", null],
      ["Распечатать талоны", "Вера", "к открытию"],
      ["Разослать схему водителям", "Лев", "сегодня вечером", "Я разошлю"],
    ],
  ],
  [
    59,
    hardMeetings[8],
    [
      ["Отправлять ночную сводку", "Антон", null, "Я буду отправлять"],
      ["Отправить ночную сводку", "Майя", "в эту пятницу", "Тогда я отправлю"],
    ],
  ],
  [
    66,
    challengeMeetings[5],
    [["Сверить цены", "Света", "до среды", "Кто возьмётся", "по сверке срок"]],
  ],
  [
    71,
    challengeMeetings[10],
    [
      ["Обновлять таблицу каждую среду", "Семён", null, "Я буду обновлять"],
      ["Проверять остатки по понедельникам", "Зоя", null, "А я буду проверять"],
    ],
  ],
  [
    75,
    challengeMeetings[14],
    [
      ["Вычитать черновик", "Яков", "до вторника", "Я вычитаю"],
      ["Отправить текст редактору после вычитки", "Мира", null, "Я отправлю текст"],
      ["Обновить индекс", "Тая", "в пятницу", "Я обновлю индекс"],
    ],
  ],
  [
    79,
    challengeMeetings[18],
    [
      ["Заказать рамки", "Захар", "до пятницы", "рамки до пятницы"],
      ["Запросить образец стекла", "Лена", "завтра", "Я запрошу образец"],
    ],
  ],
  [
    81,
    releaseMeetings[0],
    [
      ["Выпустить приложение", null, "в четверг", "Договорились выпустить"],
      ["Проверить восстановление пароля", "Артур", "в четверг", "Я проверю"],
      ["Обновить скриншоты для магазина", "Мария", null, "Я обновлю"],
    ],
  ],
  [
    85,
    releaseMeetings[4],
    [
      [
        "Выпустить тестовую версию для аудиторов",
        null,
        "до среды",
        "Отдельная задача",
        "Оставляем задачу",
      ],
    ],
  ],
  [
    90,
    releaseMeetings[9],
    [
      ["Сверить контрольные суммы", "Лидия", "до 11:00", "Я сверю"],
      ["Перенести ночное окно", "Тимур", "на субботу", "Я перенесу"],
      ["Изменить дату ночного окна в календаре", "Тимур", "до 14:00", "Я изменю дату"],
    ],
  ],
  [
    92,
    mixedMeetings[1],
    [
      ["Отправить отчёт Ирине", "Нина", "до 01:30 по Москве", "Я отправлю отчёт Ирине до"],
      ["Сверить номера заявок", "Ирина", null, "Я сверю номера"],
    ],
  ],
  [
    95,
    mixedMeetings[4],
    [
      ["Забрать образцы партии А-17 со склада", "Антон", "до 15:00", "Я берусь", "до 15:00"],
      ["Проверить пломбы у А-71", "Майя", "в конце смены", "Я проверю пломбы"],
    ],
  ],
  [
    96,
    mixedMeetings[5],
    [
      ["Подготовить смету", "Саша Миронова", "до вторника", "Я подготовлю смету"],
      ["Согласовать смету с бухгалтерией", "Саша Михайлова", null, "Я согласую смету"],
    ],
  ],
  [
    98,
    mixedMeetings[7],
    [
      ["Опубликовать дайджест", "Кирилл", "в первый четверг июня", "Я опубликую"],
      ["Публиковать дайджест каждую пятницу", "Яна", null, "я буду публиковать"],
    ],
  ],
  [
    99,
    mixedMeetings[8],
    [
      [
        "Заменить указатели у западного входа",
        null,
        "до открытия выставки",
        "Заменить указатели",
        "Обе пока",
      ],
      ["Перевести аудиогид на польский", "Борис", "к понедельнику", "Я переведу аудиогид"],
    ],
  ],
];

for (const [id, scenario, proposals] of cases) {
  test("№ " + id + " — " + scenario.name, async () => {
    let calls = 0;
    class FixtureAnalyzer extends MeetingAnalyzer {
      async generate({ text, instructions }) {
        calls++;
        const lines = text.split("\n");
        function number(fragment) {
          if (!fragment) return 0;
          const index = lines.findIndex((line) => line.includes(fragment));
          assert.ok(index >= 0, fragment);
          return index + 1;
        }
        const tasks = proposals.map(([title, assignee, deadline, start, end = start]) => ({
          title,
          assignee,
          deadline,
          sourceStart: number(start),
          sourceEnd: number(end),
        }));
        let summary = "Обсудили поручения.";
        if (id === 81) summary = "Приложение выйдет в четверг.";
        if (id === 54) summary = "Вера отменила печать карт.";
        if (id === 79) {
          summary = "Захар закажет рамки без срока. Лена завтра запросит образец стекла.";
          if (calls === 1) tasks.pop();
          else assert.match(instructions, /Сверь обещание в строке/);
        }
        return JSON.stringify({ summary, tasks });
      }
    }
    const meeting = await new FixtureAnalyzer().analyze(
      scenario.text,
      new AbortController().signal,
    );
    assert.equal(calls, id === 79 ? 2 : 1);
    assert.deepEqual(checkMeeting(scenario, meeting), []);
    if (id === 79) assert.match(meeting.tasks[0].quote, /Срок не установлен/);
    if (id === 98) assert.equal(meeting.tasks[1].title, "Публиковать дайджест");
  });
}
