export function checkQuote({ text, excludeFromQuote, requireInQuote }, { quote, title, deadline }) {
  if (!quote?.trim() || !text.includes(quote)) return [`Нет дословной цитаты для «${title}»`];
  const problems = [];
  if (excludeFromQuote?.test(quote)) problems.push(`Лишний контекст в цитате «${title}»`);
  if (requireInQuote && !requireInQuote.test(quote)) problems.push(`Неполная цитата «${title}»`);
  if (deadline && !quote.includes(deadline)) problems.push(`В цитате «${title}» нет срока`);
  return problems;
}

// These English fixtures contain no Cyrillic names or technical terms.
export function checkEnglish(summary, tasks) {
  const problems = [];
  const translated = (value) => /\p{Script=Cyrillic}/u.test(value) || !/[a-z]/i.test(value);
  if (translated(summary)) problems.push("Ожидалось резюме на английском");
  for (const { title } of tasks) {
    if (translated(title)) problems.push(`Ожидался английский заголовок «${title}»`);
  }
  return problems;
}

// The remaining fixtures are Russian, sometimes with English technical terms.
export function checkRussian(summary, tasks) {
  const problems = [];
  const cyrillic = /\p{Script=Cyrillic}/u;
  if (!cyrillic.test(summary)) problems.push("Ожидалось резюме на русском");
  for (const { title } of tasks) {
    if (!cyrillic.test(title)) problems.push(`Ожидался русский заголовок «${title}»`);
  }
  return problems;
}

// In this fixture only the website update is complete. Flag suspect claims for review.
export function checkMuseumSummary(summary) {
  const material = /пресс[ \p{Pd}]?релиз|фото|снимк|материал/iu;
  const finished =
    /(?:^|[^а-яё])(?:утвержден[аоы]?|утверждён|одобрен[аоы]?|готов[аоы]?|подготовлен[аоы]?|отправлен[аоы]?|утвердили|одобрили|подготовили|отправили)(?![а-яё])/iu;
  const suspect = summary
    .split(/[.!?;\n]|,\s+(?=(?:а |но )?(?:Лев|Нина|сайт|пресс|фото|снимк|материал))/iu)
    .some((part) => material.test(part) && finished.test(part));
  return suspect
    ? ["Проверьте, не выданы ли будущие действия за готовые или одобренные материалы"]
    : [];
}

export function checkMeeting(scenario, { summary, tasks }) {
  const { expected, check } = scenario;
  const unmatched = [...tasks];
  const problems = check?.(summary, tasks) ?? [];
  if (check !== checkEnglish) problems.push(...checkRussian(summary, tasks));
  if (!summary?.trim()) problems.push("Нет резюме");
  if (/^(?:Не удалось подтвердить резюме|Could not verify the summary)/iu.test(summary))
    problems.push("Вместо резюме показано предупреждение");
  for (const [title, assignee, deadline, evidence] of expected) {
    const index = unmatched.findIndex(
      (task) => title.test(task.title) && task.assignee === assignee && task.deadline === deadline,
    );
    if (index < 0)
      problems.push(`Нет совпадения для ${title}, исполнитель ${assignee}, срок ${deadline}`);
    else {
      const [task] = unmatched.splice(index, 1);
      problems.push(...checkQuote({ ...scenario, ...evidence }, task));
    }
  }
  for (const task of unmatched) {
    problems.push(`Вне эталона «${task.title}»`);
    problems.push(...checkQuote(scenario, task));
  }
  return problems;
}
