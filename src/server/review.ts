import type { Task } from "../meeting";
import type { Transcript as Source } from "./evidence";

type Proposal = Omit<Task, "quote"> & { sourceStart: number; sourceEnd: number };

// Only recognize standalone product milestones. Leave mixed instructions,
// personal promises and explicit unassigned tasks to the normal review.
function releaseDate(sentence: string) {
  if (/задач|поруч|нужно|надо|ответствен|\b(?:task|assign|owner)\b/iu.test(sentence)) return null;
  const line = sentence.replace(/^(?:\[[^\]]+\]\s*)?[\p{L} .-]{1,48}:\s*/u, "");
  const date = line.match(
    /\s((?:в|на) (?:понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье)|сегодня|завтра|(?:on|for) (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|today|tomorrow)[.!]?$/iu,
  );
  if (!date) return null;
  const plan = line.slice(0, date.index);
  const product =
    /^(?:мы )?(?:договорились|решили|согласовали) (?:выпустить|выпуск) (?:\p{L}+ ){0,2}(?:версию|версии|обновление|обновления|приложение|приложения)$/iu;
  const release =
    /^(?:согласовали )?релиз(?: (?:продукта|платформы|приложения|версии|обновления))?$/iu;
  const shipping =
    /^(?:(?:we )?(?:agreed|decided) to (?:ship|release|launch) (?:the )?(?:new )?(?:version|app|update)|(?:the )?release)$/iu;
  return product.test(plan) || release.test(plan) || shipping.test(plan) ? date[1] : null;
}

export function releaseCalendar(source: Source) {
  const decisions = new Set<number>();
  const dates = new Set<string>();
  const other: string[] = [];
  for (const turn of source.turns) {
    for (let i = turn.first; i <= turn.last; i++) {
      const line = source.quote(i, i)!;
      const date = releaseDate(line);
      if (!date) {
        other.push(line);
        continue;
      }
      decisions.add(i);
      dates.add(date.toLowerCase());
    }
  }
  // The same date may also be an explicitly accepted deadline.
  const rest = other.join("\n").toLowerCase();
  return (task: Proposal) => {
    if (
      !task.assignee &&
      task.sourceStart === task.sourceEnd &&
      decisions.has(task.sourceStart) &&
      /^(?:выпустить|выпуск|релиз|провести релиз|запустить|ship|release|launch)(?:\s|$)/iu.test(
        task.title.trim(),
      )
    )
      return null;
    const due = task.deadline?.trim().toLowerCase();
    return due && dates.has(due) && !rest.includes(due) ? { ...task, deadline: null } : task;
  };
}

// A calendar edit can be the clarified wording of an earlier promise to
// reschedule. Keep both if ownership, event or the link between them is unclear.
export function clarifiedReschedule(source: Source, task: Proposal, tasks: Proposal[]) {
  if (!task.assignee || !/^перенести /iu.test(task.title)) return false;
  const pledge = source.quote(task.sourceStart, task.sourceEnd);
  const event = pledge?.match(/^([^:]+): Я перенесу ([\p{L}\d -]+) на [^?!,;]+[.!]?$/iu);
  if (!event || event[1] !== task.assignee) return false;
  const stems = (name: string) =>
    name
      .toLowerCase()
      .trim()
      .split(/\s+/u)
      .map((word) => word.replace(/(?:ого|ой|ое|ую|ия|ие|[ауоы])$/u, ""));
  const original = stems(event[2]);
  if (original.some((stem) => stem.length < 3)) return false;
  return tasks.some((later) => {
    if (
      later.assignee !== task.assignee ||
      later.sourceStart <= task.sourceEnd ||
      !later.deadline ||
      !/^(?:изменить|поменять|исправить) дату /iu.test(later.title)
    )
      return false;
    const turn = source.turns.find(
      (t) => t.first <= later.sourceStart && t.last >= later.sourceEnd,
    );
    if (!turn?.text.startsWith(task.assignee + ": ") || !turn.text.includes(later.deadline))
      return false;
    const edit = turn.text.match(
      /:\s*Уточняю задачу[.:]\s*Я (?:изменю|поменяю|исправлю) дату (.+?) в календаре ([^.!?]+)[.!]?$/iu,
    );
    return edit?.[2] === later.deadline && stems(edit[1]).join(" ") === original.join(" ");
  });
}

// Only restore the spelling of a unique Latin speaker. Never merge two named speakers.
export function originalNames(text: string) {
  const names = new Set(
    Array.from(text.matchAll(/^(?:(?:\[[^\]]+\]|\d+:\d+)\s*)?([a-z]{3,}):/gimu), (m) => m[1]),
  );
  const letters = "абвгдезиклмнопрстуф";
  const equivalents = "abvgdeziklmnoprstuf";
  return (value: string) =>
    value.replace(/\p{L}+/gu, (word) => {
      if (!/^[А-Я][а-я]+$/u.test(word) || text.includes(word)) return word;
      const key = Array.from(word.toLowerCase(), (c) => equivalents[letters.indexOf(c)] ?? c).join(
        "",
      );
      const matches = [...names].filter((n) => n.toLowerCase() === key);
      return matches.length === 1 ? matches[0] : word;
    });
}

// Recover an explicit time only from a single unambiguous promise. A withdrawn
// deadline or a second action makes local recovery unsafe.
export function relativeDeadline(
  quote: string | null,
  task: Omit<Task, "quote">,
  source: Source,
  end: number,
) {
  if (task.deadline && !/^с \p{L}+$/iu.test(task.deadline)) return null;
  // An unassigned instruction can itself be the exact title followed by a deadline.
  if (quote && !task.assignee && !task.deadline && task.title.split(/\s+/u).length >= 2) {
    const timing = quote.match(
      /^([^?!.;\n]+) (до (?:открытия|закрытия|конца|начала) [\p{L}-]+)[.!]?$/iu,
    );
    if (
      timing &&
      timing[1].toLowerCase() === task.title.toLowerCase() &&
      !source.turns.some(
        (t) => t.last > end && /отмен|перенос|срок|снимаем|без даты/iu.test(t.text),
      )
    )
      return timing[2];
  }
  if (
    !quote ||
    !task.assignee ||
    /[?;\n«»]|[.!]\s|(?:^|\s)(?:если|возможно|может|не|или|и|либо)\s/iu.test(quote)
  )
    return null;
  const speaker = quote.match(/^(?:(?:\[[^\]]+\]|\d+:\d+)\s*)?([^:]{1,50}):\s/u)?.[1];
  if (speaker && speaker.toLowerCase() !== task.assignee.toLowerCase()) return null;
  if (speaker && /:\s*I(?:['’]ll| will) /iu.test(quote)) {
    const match = quote.match(
      /:\s*I(?:['’]ll| will) (.+?) ((?:after|before) (?:sign[-‑]off|approval|review|the demo|the meeting))[.!]?$/iu,
    );
    if (
      !match ||
      /\b(?:and|or|if|unless|not)\b/iu.test(match[1]) ||
      source.turns.some(
        (t) =>
          t.last > end && /cancel|withdraw|no deadline|reschedul|postpon|instead/iu.test(t.text),
      )
    )
      return null;
    const action = (s: string) =>
      s
        .toLowerCase()
        .replace(/\bthe\s+/gu, "")
        .trim();
    return action(match[1]) === action(task.title) ? match[2] : null;
  }
  if (!/(?:^|\s)я\s|:\s*(?:понял[аи]?,\s*)?\p{L}{4,}(?:ю|у)\s/iu.test(quote)) return null;
  // Two independent mentions (in the title and the quote) also support an
  // unfamiliar event name, provided it ends the same accepted promise.
  const event = quote.match(/\s(после [\p{L}-]+(?: [\p{L}-]+)?)[.!]?$/iu);
  const timing =
    (event && task.title.endsWith(" " + event[1]) ? event : null) ??
    quote.match(
      /\s(по (?:понедельникам|вторникам|средам|четвергам|пятницам|субботам|воскресеньям))[.!]?$/iu,
    ) ??
    quote.match(
      /\s(кажд(?:ый|ую|ое) (?:понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье|неделю|месяц|день))[.!]?$/iu,
    ) ??
    quote.match(
      /\s((?:к (?:открытию|закрытию|началу|окончанию|старту)|после (?:получения|проверки|подписания|теста|приёмки|согласования|завершения|открытия)|за (?:час|день|неделю) до)(?: [\p{L}-]+){0,2})[.!]?$/iu,
    );
  if (
    !timing ||
    / до$/iu.test(timing[1]) ||
    /(?:^|\s)(?:после|к|до|завтра|сегодня|вчера)\s/iu.test(quote.slice(0, timing.index))
  )
    return null;
  const object = task.title
    .split(/\s+/u)
    .slice(1)
    .some(
      (w) =>
        w.length >= 4 &&
        quote.slice(0, timing.index).toLowerCase().includes(w.slice(0, 4).toLowerCase()),
    );
  const recurring = /^(?:кажд|по )/iu.test(timing[1]);
  if (
    task.deadline &&
    !(
      recurring &&
      task.title.endsWith(" " + timing[1]) &&
      quote.toLowerCase().includes(task.deadline.toLowerCase() + " я буду ")
    )
  )
    return null;
  if (!object) return null;
  for (const turn of source.turns) {
    if (turn.last <= end) continue;
    if (/срок|снимаем|без даты|пока открыто|дату отмен|время отмен/iu.test(turn.text)) return null;
    // A one-off exception does not replace a standing schedule.
    if (
      /перенос/iu.test(turn.text) &&
      !(recurring && /разов|однократ|только (?:на )?эт/iu.test(turn.text))
    )
      return null;
  }
  return timing[1];
}

export function obsolete(source: Source, task: Proposal) {
  const turn = source.turns.find((t) => t.first <= task.sourceStart && task.sourceEnd <= t.last);
  if (!turn) return false;
  const quote = source.quote(task.sourceStart, task.sourceEnd);
  if (!quote) return false;
  if (
    /(?:прошлогодн|прошлого года|стар(?:ом|ого) (?:протокол|письм)|last year['’]s)/iu.test(
      turn.text,
    ) &&
    !/снова|теперь|повторяем|again|this year/iu.test(turn.text) &&
    /[«“"][^»”"]+[»”"][.!]?$/u.test(quote)
  )
    return true;
  return (
    /(?:^|:\s*)верн[её]мся к (?:ней|нему|этому) (?:позже|потом|весной|летом|осенью|зимой)[.!]?$/iu.test(
      quote,
    ) &&
    source.turns.some(
      (t) =>
        t.last === turn.first - 1 && /(?:только|просто|пока) (?:идея|предложение)/iu.test(t.text),
    )
  );
}

// Match an exact repeated commitment followed by an explicit withdrawal.
// The owner, action and object must all survive the change of deadline.
export function latestTiming(source: Source, task: Proposal) {
  if (!task.deadline || !task.assignee) return task;
  const quote = source.quote(task.sourceStart, task.sourceEnd);
  if (!quote) return task;
  const pledge = quote.split(": ").at(-1)?.replace(/[.!]$/u, "");
  if (!pledge?.startsWith("Я ") || !pledge.endsWith(" " + task.deadline)) return task;
  const action = pledge.slice(0, -task.deadline.length).trim();
  if (action.split(" ").length < 3) return task;
  const speaker = task.assignee + ": ";
  const last = source.turns.findLast(
    (t) => t.first > task.sourceEnd && t.text.startsWith(speaker + action),
  );
  if (
    !last ||
    !last.text.startsWith(speaker + action + ". ") ||
    !/^Срок (?:не установлен|снят|не определ[её]н)[.!]?$/iu.test(
      last.text.slice((speaker + action + ". ").length),
    )
  )
    return task;
  return { ...task, sourceStart: last.first, sourceEnd: last.last, deadline: null };
}

// A missing promise is worth a second look. The model still decides whether
// the promise stands, since a later turn can revoke it.
export function missingPromise(source: Source, tasks: Proposal[]) {
  const owners = new Set(tasks.map((task) => task.assignee));
  for (const turn of source.turns) {
    const match = source
      .quote(turn.first, turn.first)
      ?.match(/^(?:\[\d{1,2}:\d{2}\]\s*)?(\p{Lu}\p{L}+): Я (.+)$/u);
    if (!match) continue;
    if (turn.last > turn.first && /^\p{L}{4,}[ую] .+ (?:до|к) \S+[.!]?$/u.test(match[2])) {
      const next = source.quote(turn.first + 1, turn.first + 1);
      if (
        next &&
        /^Я \p{L}{4,}[ую] (?:[\p{L}-]+ ){1,5}после (?:получения|завершения|окончания) [\p{L}-]+[.!]?$/u.test(
          next,
        ) &&
        tasks.filter((t) => t.assignee === match[1]).length < 2
      )
        return (
          "В строках " +
          turn.first +
          " и " +
          (turn.first + 1) +
          " проверь два обещания одного участника с разными сроками. Сохрани каждое действующее поручение отдельно. Уточнение круга получателей само по себе не отменяет отправку."
        );
    }
    if (owners.has(match[1])) continue;
    const handoff = /^\p{L}{4,}[ую] (?:[\p{L}-]+ ){1,5}после получения [\p{L}-]+[.!]?$/u.test(
      match[2],
    );
    const recurring = /^буду (?:[\p{L}-]+ ){2,6}кажд(?:ый|ую|ое) \p{L}+[.!]?$/u.test(match[2]);
    if (handoff || recurring)
      return (
        "Проверь " +
        (handoff ? "обещание получателя" : "постоянное расписание при разовой подмене") +
        " в строке " +
        turn.first +
        ". Если оно осталось в силе, добавь задачу со сроком из этой реплики. Учти возможную отмену."
      );
  }
}

export function misattributedExample(source: Source, summary: string) {
  if (!/предложен|предложил|задани|поруч|задач/iu.test(summary) || /пример|тестов/iu.test(summary))
    return;
  for (const turn of source.turns) {
    if (!/пример (?:ввода|запроса|команды)/iu.test(turn.text)) continue;
    const example = source.quote(turn.first, turn.first)?.match(/«([^»]+)»/u)?.[1];
    if (!example || turn.text.indexOf("«") !== turn.text.lastIndexOf("«")) continue;
    const words = example.toLowerCase().match(/\p{L}{4,}/gu) ?? [];
    if (words.filter((w) => summary.toLowerCase().includes(w.slice(0, 4))).length >= 2)
      return { line: turn.first, example };
  }
}

export function inconsistencies(source: Source, summary: string, tasks: Proposal[]) {
  const issues = new Set<string>();
  const rubles = /₽|(?:^|[\s\d])руб(?:л(?:ей|я|ь|ях|и)|\.)?(?=$|[\s.,])/iu;
  if (rubles.test(summary) && !source.turns.some((t) => rubles.test(t.text)))
    issues.add("В расшифровке не указаны рубли. Сохрани сумму без добавления валюты.");
  // In "if X fails, we'll discuss Y", X is the trigger, not the agenda.
  const discussion = summary.match(/(?:^|\s)(\p{L}{5,}) будет обсуждаться|обсудят (\p{L}{5,})/iu);
  if (discussion) {
    const subject = (discussion[1] ?? discussion[2]).toLowerCase().slice(0, 5);
    const plans = source.turns.filter((t) => /обсудим /iu.test(t.text));
    if (plans.length === 1) {
      const condition = plans[0].text
        .toLowerCase()
        .match(/если (\p{L}{5,}) не [^,.!?]+, обсудим ([^,.!?]+)/u);
      if (condition?.[1].startsWith(subject) && !condition[2].includes(subject))
        issues.add(
          "Сверь условие и предмет будущего обсуждения в реплике, которая начинается со строки " +
            plans[0].first +
            ". Сохрани в резюме, что именно обсудят, если условие выполнится.",
        );
    }
  }
  // Ask the model to verify a missing speaker only when the same action is
  // supported by both a dated first-person promise and the summary.
  for (const turn of source.turns) {
    const pledge = source
      .quote(turn.first, turn.first)
      ?.match(/^(\p{Lu}\p{L}+): Я (\p{L}{4,}[ую]) [^?!«»]+ (?:завтра|сегодня|до \p{L}+)\.?$/u);
    if (!pledge || tasks.some((t) => t.assignee === pledge[1])) continue;
    const clause = summary
      .split(/[.!?;]/u)
      .find((s) => s.includes(pledge[1] + " ") && s.includes(pledge[2].slice(0, 5)));
    if (clause && !/отмен|отказ|уже|не будет|если|снят/iu.test(clause))
      issues.add(
        "Сверь обещание в строке " +
          turn.first +
          " с задачами. Сохрани только действующие поручения и учти снятые сроки.",
      );
  }
  for (const task of tasks) {
    const quote = source.quote(task.sourceStart, task.sourceEnd);
    if (!quote) continue;
    // Testing an operation does not authorize performing it.
    const operation = quote.match(
      /(?:провер\p{L}*|протестир\p{L}*|test|verify)\s+(?:the\s+|возможность\s+)?([\p{L}-]{4,})/iu,
    )?.[1];
    if (operation) {
      const action =
        /(?:выполн\p{L}*|провед\p{L}*|запуст\p{L}*|сдела\p{L}*|execute|perform|run)\s+(?:the\s+)?([\p{L}-]+)/giu;
      const escalated = Array.from((summary + "\n" + task.title).matchAll(action)).some(
        (m) => m[1].toLowerCase() === operation.toLowerCase(),
      );
      if (escalated)
        issues.add(
          "Keep verification distinct from execution. Preserve the exact action in the summary and title.",
        );
    }
    if (!task.assignee) continue;
    const request = source.turns.find((t) => t.last === task.sourceStart - 1);
    if (request && /(?:кто|кому)\s.+\?/iu.test(request.text) && /(?:^|\s)я\s/iu.test(quote)) {
      const subject = request.text
        .match(/([\p{L}]{5,})\?$/u)?.[1]
        ?.slice(0, 5)
        .toLowerCase();
      if (
        subject &&
        summary
          .split(/[.!?;]/u)
          .some(
            (s) =>
              s.toLowerCase().includes(subject) &&
              /остал\p{L}* открыт|оста[её]тся открыт|не реш[её]н|не назначен/iu.test(s),
          )
      )
        issues.add(
          "A volunteer answered the preceding question. Do not call the assignment unresolved.",
        );
    }
  }
  return [...issues];
}
