export const MAX_CHARS = 30_000;

export interface Task {
  title: string;
  assignee: string | null;
  deadline: string | null;
  quote: string | null;
}

export interface Meeting {
  summary: string;
  tasks: Task[];
}

export function validateText(text: string) {
  if (!text.trim()) return "Вставьте текст встречи, чтобы получить итоги.";
  if (text.length > MAX_CHARS) return "Сократите текст до 30 000 символов и попробуйте ещё раз.";
}

export function asText({ summary, tasks }: Meeting) {
  const list = tasks.map(
    ({ title, assignee, deadline }) =>
      `- ${assignee ? assignee + " — " : ""}${title}${deadline ? " · Срок: " + deadline : ""}`,
  );
  return [
    "Резюме встречи",
    summary,
    "",
    "Задачи",
    ...(list.length ? list : ["Задач по итогам встречи нет."]),
  ].join("\n");
}

// Keep transcript content literal when pasted into a Markdown document.
function markdownText(text: string) {
  return text.replace(/([\\`*_{}\[\]<>#+.!|~()-])/g, "\\$1").replace(/\r?\n/g, " ");
}

export function asMarkdown({ summary, tasks }: Meeting) {
  const lines = ["## Резюме встречи", "", markdownText(summary), "", "## Задачи", ""];
  if (!tasks.length) lines.push("Задач по итогам встречи нет.");
  for (const task of tasks) {
    lines.push("- [ ] " + markdownText(task.title));
    if (task.assignee) lines.push("  - Исполнитель — " + markdownText(task.assignee));
    if (task.deadline) lines.push("  - Срок — " + markdownText(task.deadline));
    if (task.quote) lines.push("  > " + markdownText(task.quote));
  }
  return lines.join("\n");
}

export function asCsv({ tasks }: Meeting) {
  function cell(value: string | null) {
    const raw = value ?? "";
    // Spreadsheet applications can interpret pasted data as a formula even in quotes.
    const safe = /^\s*[=+@-]/u.test(raw) ? "'" + raw : raw;
    return '"' + safe.replaceAll('"', '""') + '"';
  }
  const rows = [
    ["Задача", "Исполнитель", "Срок", "Цитата"],
    ...tasks.map((t) => [t.title, t.assignee, t.deadline, t.quote]),
  ];
  return "\uFEFF" + rows.map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}
