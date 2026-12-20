import { z } from "zod";
import type { Meeting } from "../meeting";
import {
  acknowledgesCancellation,
  contextualQuote,
  datedEvidence,
  declaredCancellation,
  deferredIdea,
  findRetraction,
  summaryConflicts,
  narrowQuote,
} from "./evidence";
import { maxSourceLines, mostlyCyrillic, v2, v3, v4, v5, v6, v7, v8 } from "./prompts";
import {
  clarifiedReschedule,
  inconsistencies,
  latestTiming,
  misattributedExample,
  missingPromise,
  obsolete,
  originalNames,
  relativeDeadline,
  releaseCalendar,
} from "./review";

const taskFields = {
  title: z.string(),
  assignee: z.string().nullable(),
  deadline: z.string().nullable(),
};
const legacy = z.strictObject({
  summary: z.string(),
  tasks: z.array(z.strictObject({ ...taskFields, quote: z.string().nullable() })),
});
const numbered = z.strictObject({
  summary: z.string(),
  tasks: z.array(z.strictObject({ sourceStart: z.int(), sourceEnd: z.int(), ...taskFields })),
});

function schemaFor(answer: z.ZodType) {
  const { $schema, ...schema } = z.toJSONSchema(answer);
  return schema;
}

const legacySchema = schemaFor(legacy);
const numberedSchema = schemaFor(numbered);

export interface ModelRequest {
  instructions: string;
  schema: object;
  text: string;
}

const normalize = (value: string) => value.replace(/\s+/g, " ").trim();

// Offsets keep the original spacing and punctuation even for multi-line evidence.
function indexTranscript(text: string, bySentence: boolean) {
  const lines: { start: number; end: number; continuation?: boolean }[] = [];
  const turns: { text: string; first: number; last: number }[] = [];
  const sentences = new Intl.Segmenter("ru", { granularity: "sentence" });
  for (const match of text.matchAll(/[^\r\n\u2028\u2029]+/gu)) {
    const line = match[0];
    if (!line.trim()) continue;
    const first = lines.length + 1;
    if (!bySentence && line.length <= 300) {
      lines.push({ start: match.index, end: match.index + line.length });
    } else {
      for (const { index, segment } of sentences.segment(line)) {
        const start = match.index + index;
        lines.push({
          start,
          end: start + segment.length,
          continuation: bySentence && index > 0,
        });
      }
    }
    turns.push({ text: line.trim(), first, last: lines.length });
  }
  return {
    turns,
    input: lines
      .map(
        ({ start, end, continuation }, i) =>
          `[${i + 1}] ${continuation ? "↳ " : ""}${text.slice(start, end).trim()}`,
      )
      .join("\n"),
    quote(first: number, last: number, extendAcceptance = false) {
      const limit = maxSourceLines + (extendAcceptance ? 2 : 0);
      if (first < 1 || last < first || last > lines.length || last - first >= limit) return null;
      return text.slice(lines[first - 1].start, lines[last - 1].end).trim();
    },
  };
}

const prompts = { v2: () => v2, v3: () => v3, v4, v5, v6, v7, v8 };

function translated(text: string, result: z.infer<typeof numbered>) {
  if (!mostlyCyrillic(text)) return false;
  const latinOnly = (s: string) => /[a-z]/i.test(s) && !/\p{Script=Cyrillic}/u.test(s);
  return (
    latinOnly(result.summary) ||
    result.tasks.some(
      ({ title, assignee }) =>
        latinOnly(title) || (assignee && latinOnly(assignee) && !text.includes(assignee.trim())),
    )
  );
}

export abstract class MeetingAnalyzer {
  protected abstract generate(request: ModelRequest, signal: AbortSignal): Promise<string>;

  async analyze(
    text: string,
    signal: AbortSignal,
    version: keyof typeof prompts = "v8",
  ): Promise<Meeting> {
    const reviewed = version === "v7" || version === "v8";
    const contextual = version === "v6" || reviewed;
    const source = version === "v2" ? null : indexTranscript(text, version === "v5" || contextual);
    const instructions = prompts[version](text);
    const schema = source ? numberedSchema : legacySchema;
    const request = { instructions, schema, text: source?.input ?? text };
    const raw = await this.generate(request, signal);
    const result = reviewed
      ? await this.review(text, source!, request, raw, signal, version === "v8")
      : (source ? numbered : legacy).parse(JSON.parse(raw));
    const original = normalize(text);
    if (!result.summary.trim() || result.tasks.some((task) => !task.title.trim())) {
      throw new Error("Empty model output");
    }
    return {
      summary: result.summary.trim(),
      tasks: result.tasks
        .filter((task) => {
          if (version !== "v6" || !("sourceStart" in task)) return true;
          const change = findRetraction(source!, task, result.tasks);
          return !change || !acknowledgesCancellation(result.summary, change.stem, true);
        })
        .map((task) => {
          const normalized = task.deadline && normalize(task.deadline);
          const due = reviewed
            ? normalized?.replace(/^(?:нужно|срок)\s+(?=(?:до|к|в|на|после)\s)/iu, "")
            : normalized;
          const details = {
            title: task.title.trim(),
            assignee: task.assignee?.trim() || null,
            deadline: due && original.includes(due) ? due : null,
          };
          if ("quote" in task) {
            const excerpt = task.quote && normalize(task.quote);
            return {
              ...details,
              quote: excerpt && original.includes(excerpt) ? excerpt : null,
            };
          }
          if (contextual) {
            let quote = contextualQuote(
              source!,
              task.sourceStart,
              task.sourceEnd,
              details,
              result.tasks,
              reviewed,
            );
            if (version === "v8") quote = datedEvidence(source!, details, quote);
            if (version === "v8") {
              details.deadline =
                relativeDeadline(quote, details, source!, task.sourceEnd) ?? details.deadline;
              if (details.deadline && details.title.endsWith(" " + details.deadline)) {
                const title = details.title.slice(0, -details.deadline.length).trim();
                if (title.includes(" ")) details.title = title;
              }
            }
            return { ...details, quote };
          }
          const quote = source!.quote(task.sourceStart, task.sourceEnd);
          return {
            ...details,
            quote: version === "v5" && quote ? narrowQuote(quote, details, result.tasks) : quote,
          };
        }),
    };
  }

  private async review(
    text: string,
    source: ReturnType<typeof indexTranscript>,
    request: ModelRequest,
    raw: string,
    signal: AbortSignal,
    verify: boolean,
  ) {
    let result = numbered.parse(JSON.parse(raw));
    const restore = verify ? originalNames(text) : (s: string) => s;
    const calendar = verify ? releaseCalendar(source) : null;
    const corrections = new Map<number, { text: string; stem: string }>();
    for (let attempt = 0; ; attempt++) {
      const summary = restore(result.summary);
      const tasks = result.tasks.flatMap((t) => {
        const proposal = {
          ...(verify ? latestTiming(source, t) : t),
          assignee: t.assignee && restore(t.assignee),
        };
        return calendar ? (calendar(proposal) ?? []) : proposal;
      });
      const historic = verify ? tasks.filter((t) => obsolete(source, t)) : [];
      const active = tasks.filter((task) => {
        if (verify && clarifiedReschedule(source, task, tasks)) return false;
        if (verify && declaredCancellation(source, task)) return false;
        if (historic.includes(task)) return false;
        if (deferredIdea(source, task)) return false;
        const turn = findRetraction(source, task, tasks, verify);
        if (!turn) return true;
        corrections.set(turn.last, turn);
        return false;
      });
      const wrongLanguage = translated(text, { summary, tasks });
      const issues = verify ? inconsistencies(source, summary, active) : [];
      const example = verify && misattributedExample(source, summary);
      if (example)
        issues.push(
          "В строке " +
            example.line +
            " приведён пример ввода. Опиши только принятые решения и текущее состояние работ.",
        );
      const missing = verify && attempt === 0 && missingPromise(source, active);
      if (missing) issues.push(missing);
      if (historic.length)
        issues.push(
          "Remove old quotations and vague deferrals from current commitments in both summary and tasks.",
        );
      const conflicts = summaryConflicts(source, summary);
      for (const change of conflicts) corrections.set(change.last, change);
      const changes = [...corrections.values()];
      const confirmed = changes.every(({ stem }) => acknowledgesCancellation(summary, stem));
      if (!wrongLanguage && confirmed && !conflicts.length && !issues.length)
        return { summary, tasks: active };
      if (attempt === 1) {
        if (wrongLanguage) throw new Error("Inconsistent output language");
        if (issues.length && inconsistencies(source, "", active).length)
          throw new Error("Inconsistent task action");
        if (issues.length && confirmed && !conflicts.length) {
          const excerpts = active
            .map((t) => source.quote(t.sourceStart, t.sourceEnd))
            .filter(Boolean);
          const notice = mostlyCyrillic(text)
            ? "Не удалось подтвердить резюме. Проверьте исходные реплики."
            : "Could not verify the summary. Check the transcript.";
          return { summary: [notice, ...excerpts.slice(0, 2)].join(" "), tasks: active };
        }
        // Never present a cancelled action as planned if both generations missed it.
        return {
          summary: changes.map((change) => change.text).join(" "),
          tasks: active,
        };
      }
      signal.throwIfAborted();
      const guidance = [
        ...issues,
        wrongLanguage &&
          "Проверь язык. Пиши резюме и действия кириллицей на языке встречи. Имена скопируй из реплик.",
        corrections.size > 0 &&
          `В строках ${[...corrections.keys()].join(", ")} отменены ранние поручения. Отрази отмену в резюме и исключи эти поручения из задач.`,
      ]
        .filter(Boolean)
        .join("\n");
      // Hide only the mistaken example on retry. Preserve sentence indices
      // and use the original transcript for all evidence.
      const lines = request.text.split("\n");
      if (example)
        lines[example.line - 1] = lines[example.line - 1].replace(
          "«" + example.example + "»",
          "«пример ввода пользователя»",
        );
      const retry = await this.generate(
        {
          ...request,
          text: lines.join("\n"),
          instructions: request.instructions + "\n" + guidance,
        },
        signal,
      );
      result = numbered.parse(JSON.parse(retry));
    }
  }
}
