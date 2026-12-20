import type { Task } from "../meeting";
import type { Transcript as Source } from "./evidence";

type Proposal = Omit<Task, "quote"> & { sourceStart: number; sourceEnd: number };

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
  if (
    !quote ||
    !task.assignee ||
    /[?;\n«»]|[.!]\s|(?:^|\s)(?:если|возможно|может|не|или|и|либо)\s/iu.test(quote)
  )
    return null;
  const speaker = quote.match(/^(?:(?:\[[^\]]+\]|\d+:\d+)\s*)?([^:]{1,50}):\s/u)?.[1];
  if (speaker && speaker.toLowerCase() !== task.assignee.toLowerCase()) return null;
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
      /\s((?:к (?:открытию|закрытию|началу|окончанию|старту)|после (?:проверки|подписания|теста|приёмки|согласования|завершения|открытия)|за (?:час|день|неделю) до)(?: [\p{L}-]+){0,2})[.!]?$/iu,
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
  if (
    !object ||
    source.turns.some(
      (t) =>
        t.last > end &&
        /срок|снимаем|перенос|без даты|пока открыто|дату отмен|время отмен/iu.test(t.text),
    )
  )
    return null;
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

export function inconsistencies(source: Source, summary: string, tasks: Proposal[]) {
  const issues = new Set<string>();
  // Ask the model to verify a missing speaker only when the same action is
  // supported by both a dated first-person promise and the summary.
  for (const turn of source.turns) {
    const pledge = source.quote(turn.first, turn.first)?.match(
      /^(\p{Lu}\p{L}+): Я (\p{L}{4,}[ую]) [^?!«»]+ (?:завтра|сегодня|до \p{L}+)\.?$/u,
    );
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
