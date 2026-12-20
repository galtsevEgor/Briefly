import type { Task } from "../meeting";
import { maxSourceLines } from "./prompts";

const sentences = new Intl.Segmenter("ru", { granularity: "sentence" });
const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
type Action = Omit<Task, "quote">;

function speakerOf(turn: string) {
  return turn
    .match(/^(?:(?:\[[^\]]+\]|[\d:]+)\s*)?([^:\r\n]+):/u)?.[1]
    .trim()
    .toLowerCase();
}

function supports(
  text: string,
  { title, assignee, deadline }: Action,
  speaker = "",
  contextual = false,
) {
  if (!assignee || text.includes("?") || (deadline && !text.includes(deadline))) return false;
  if (/(?:^|\s)(?:если|не|может|if|maybe|not)\s/iu.test(text)) return false;
  // Allow inflection in e.g. «проверить» / «проверит» and «форму» / «формы».
  const terms = words(title).filter((word) => word.length >= (contextual ? 3 : 4));
  if (terms.length < 2) return false;
  const owner = assignee.toLowerCase();
  const tokens = words(text);
  const matches = (term: string) =>
    tokens.some((word) => (term.length < 4 ? word === term : word.startsWith(term.slice(0, 4))));
  if (speaker === owner && /беру на себя|i(?:'ll| will) take on/iu.test(text)) {
    return terms.slice(1).every(matches);
  }
  const named = (" " + text.toLowerCase()).includes(" " + owner + " ");
  const firstPerson =
    speaker === owner &&
    (/(?:^|\s)(?:я|i(?:['’]ll)?)\s/iu.test(text) || (contextual && /\sя[.!]?$/iu.test(text)));
  return (named || firstPerson) && terms.every(matches);
}

// Only trim the edges of a verified slice. Keep the full span when evidence is ambiguous.
export function narrowQuote(quote: string, task: Action, tasks: Action[], contextual = false) {
  if (!task.assignee) return quote;
  const parts = Array.from(sentences.segment(quote));
  const candidates = parts.filter(({ index, segment }) => {
    const start = quote.lastIndexOf("\n", index - 1) + 1;
    const turn = quote.slice(start, index + segment.length);
    return supports(segment, task, speakerOf(turn), contextual);
  });
  if (candidates.length !== 1) return quote;
  const sentence = candidates[0].segment.trim();

  // Split a compound sentence only when both halves independently support distinct owners.
  const clauses = sentence.split(/[,;]\s+/u);
  if (clauses.length === 2) {
    const i = clauses.findIndex((part) => supports(part, task));
    if (
      i !== -1 &&
      tasks.some((other) => other.assignee !== task.assignee && supports(clauses[1 - i], other))
    ) {
      return clauses[i];
    }
  }
  return sentence;
}

export interface Transcript {
  quote(first: number, last: number, extendAcceptance?: boolean): string | null;
  turns: { text: string; first: number; last: number }[];
}

// An open-ended suggestion to revisit an idea is not an assigned review.
export function deferredIdea(
  source: Transcript,
  task: Action & { sourceStart: number; sourceEnd: number },
) {
  if (task.assignee || !/^вернуться\s+к\s/iu.test(task.title.trim())) return false;
  const quote = source.quote(task.sourceStart, task.sourceEnd);
  return (
    !!quote &&
    /(?:^|\s)верн[её]мся к (?:этой |нашей )?идее(?: (?:позже|потом|весной|летом|осенью|зимой))?[.!]?$/iu.test(
      quote,
    )
  );
}

function cancellationStem(text: string) {
  if (/[?«»"]|(?:^|\s)(?:не|если|может|возможно)\s/iu.test(text)) return null;
  const action = text.match(/(?:^|[,.:!]\s+)(\p{L}{5,}) отменяем[.!]?$/iu)?.[1];
  return action?.toLowerCase().slice(0, 5);
}

// A speaker declaring a cancellation has already made the decision. A promise
// to contact someone to cancel a booking would be a separate actionable step.
export function declaredCancellation(source: Transcript, task: Action) {
  if (!task.assignee || task.deadline || !/^отменить\s/iu.test(task.title)) return false;
  const terms = words(task.title).slice(1);
  if (terms.length !== 2 || terms[1].length < 4) return false;
  const [action, object] = terms;
  const last = source.turns.findLast((t) =>
    words(t.text).some((w) => w.startsWith(object.slice(0, 4))),
  );
  if (!last || speakerOf(last.text) !== task.assignee.toLowerCase()) return false;
  const stem = cancellationStem(last.text);
  return !!stem && action.startsWith(stem) && /по\s+\p{L}+[.!]/iu.test(last.text);
}

// Only shorten a multi-turn quote if a single sentence independently identifies
// the owner, action, object and original deadline. Keep questions and corrections.
export function datedEvidence(source: Transcript, task: Action, quote: string | null) {
  const { deadline, assignee } = task;
  // Keep a standalone instruction when a shared discussion of ownership
  // would also include other tasks. Never trim away a timing correction.
  if (
    !assignee &&
    deadline &&
    quote &&
    /без исполнител|не назнач|пока некому/iu.test(quote) &&
    !/отмен|срок|перенос|перенес|поправ|ошиб/iu.test(quote)
  ) {
    const expected = (task.title + " " + deadline).toLowerCase();
    const matches = Array.from(sentences.segment(quote), (s) => s.segment.trim()).filter((line) => {
      const action = line.replace(/^(?:[^:]+:\s*)?(?:отдельная )?задача\s*[:—-]\s*/iu, "");
      return action.replace(/[.!]$/u, "").toLowerCase() === expected;
    });
    if (matches.length === 1) return matches[0];
  }
  // A valid range can still land on an unrelated question just before the promise.
  if (
    quote &&
    deadline &&
    assignee &&
    !quote.includes(deadline) &&
    !quote.toLowerCase().includes(assignee.toLowerCase())
  ) {
    const recovered = recoverDatedQuote(source, task);
    if (recovered && supports(recovered, task, assignee.toLowerCase())) return recovered;
  }
  if (
    !deadline ||
    !assignee ||
    (quote && (!quote.includes("\n") || /срок сня|отмен|ошиб|поправ|перенос/iu.test(quote)))
  )
    return quote;
  if (quote?.includes("?")) {
    const lines = quote.split(/\r?\n/u);
    const [pledge, followup] = lines.slice(-2);
    const [verb, object] = words(task.title);
    if (
      speakerOf(pledge) === assignee.toLowerCase() &&
      /беру на себя[.!]?$/iu.test(pledge) &&
      verb &&
      verb.length >= 4 &&
      object &&
      object.length >= 3 &&
      !/[?]|(?:^|\s)(?:не|если)\s/iu.test(pledge + followup) &&
      [pledge, followup].every((line) => line.toLowerCase().includes(verb.slice(0, 4))) &&
      words(pledge).some((w) => w.startsWith(object.slice(0, 3))) &&
      followup.includes(deadline)
    ) {
      return quote.slice(quote.lastIndexOf(pledge));
    }
    return quote;
  }
  const terms = words(task.title).filter((w) => w.length >= 4);
  if (terms.length < 2) return quote;
  const owner = assignee.toLowerCase();
  const matches: string[] = [];
  const confirmations: string[] = [];
  for (const turn of source.turns) {
    if (!turn.text.includes(deadline)) continue;
    for (let i = turn.first; i <= turn.last; i++) {
      const line = source.quote(i, i)!;
      if (
        !line.includes(deadline) ||
        (quote && !quote.includes(line)) ||
        /[?«»]|(?:^|\s)(?:если|не|или|может|вчера)\s/iu.test(line)
      )
        continue;
      const sameSpeaker = speakerOf(turn.text) === owner;
      const promise = sameSpeaker && /(?:^|\s)я\s/iu.test(line);
      const confirmation = sameSpeaker && /:\s*подтверждаю,\s/iu.test(line);
      const assignment = quote && line.toLowerCase().startsWith(owner + " ");
      if (!promise && !assignment && !confirmation) continue;
      const tokens = words(line);
      const [verb, object, ...rest] = terms;
      const verbStem = verb.replace(/брать$/u, "бер").slice(0, 4);
      if (
        !tokens.some((w) => w.startsWith(verbStem)) ||
        !tokens.some((w) => w.startsWith(object.slice(0, 4)))
      )
        continue;
      if (confirmation) {
        const verbForm = tokens.find((w) => w.startsWith(verbStem) && /[ую]$/u.test(w));
        if (matches.length === 1 && verbForm && words(matches[0]).includes(verbForm))
          confirmations.push(line);
        continue;
      }
      if (
        quote &&
        rest.length &&
        !(promise && rest.length === 1 && /(?:^|\s)(их|его|её)\s/iu.test(line))
      )
        continue;
      matches.push(line);
    }
  }
  if (matches.length !== 1) return quote;
  // If the title adds context beyond the action and object, require separate
  // confirmation by this speaker before recovering an invalid range.
  if (!quote && terms.length > 2) return confirmations.length === 1 ? confirmations[0] : null;
  return matches[0];
}

// A stale promise can remain in the summary even when tasks are correct.
// Only flag the same topic and action, not another job of the same kind.
export function summaryConflicts(source: Transcript, summary: string) {
  const conflicts = [];
  const clauses = summary.toLowerCase().split(/[.!?,;]/u);
  for (const [index, turn] of source.turns.entries()) {
    const stem = cancellationStem(turn.text);
    const owner = speakerOf(turn.text);
    if (!stem || !owner) continue;
    const topic = turn.text
      .match(/(?:^|\s)по\s+(\p{L}{4,})[.,!]/iu)?.[1]
      .toLowerCase()
      .slice(0, 4);
    if (!topic) continue;
    const sameAction = (s: string) =>
      s.toLowerCase().includes(stem) && words(s).some((word) => word.startsWith(topic));
    if (!clauses.some((c) => sameAction(c) && !/отмен|не будет|не стан/iu.test(c))) continue;
    if (source.turns.slice(index + 1).some((t) => sameAction(t.text))) continue;
    const promised = source.turns
      .slice(0, index)
      .some((t) => speakerOf(t.text) === owner && /\sя\s/iu.test(t.text) && sameAction(t.text));
    if (promised) conflicts.push({ ...turn, stem });
  }
  return conflicts;
}

// Require the same speaker, object and action regardless of the model's summary.
export function findRetraction(
  source: Transcript,
  task: Action & { sourceStart: number; sourceEnd: number },
  tasks: Action[],
  recoverMissing = false,
) {
  if (!task.assignee) return false;
  const original = source.quote(task.sourceStart, task.sourceEnd);
  const owner = task.assignee.trim().toLowerCase();
  const [verb, ...objects] = words(task.title).filter((word) => word.length >= 4);
  if (!objects.length) return false;
  let promiseEnd = task.sourceEnd;
  if (!original && recoverMissing) {
    const promises = source.turns.filter(
      (turn) =>
        speakerOf(turn.text) === owner &&
        turn.first === turn.last &&
        /:\s*Я\s/iu.test(turn.text) &&
        supports(turn.text, task, owner),
    );
    if (promises.length !== 1) return false;
    promiseEnd = promises[0].last;
  } else if (!original || speakerOf(original) !== owner || !supports(original, task, owner)) {
    return false;
  }
  const sameObject = (text: string) =>
    objects.every((term) => words(text).some((word) => word.startsWith(term.slice(0, 4))));
  if (tasks.some((other) => other !== task && sameObject(other.title))) return false;
  for (let i = source.turns.length - 1; i >= 0; i--) {
    const turn = source.turns[i];
    if (turn.first <= promiseEnd) break;
    if (!sameObject(turn.text)) continue;
    if (speakerOf(turn.text) !== owner) return false;
    const stem = cancellationStem(turn.text);
    if (!stem) return false;
    if (source.turns.slice(i + 1).some((later) => later.text.toLowerCase().includes(stem)))
      return false;
    if (!verb.includes(stem)) return false;
    return { ...turn, stem };
  }
  return false;
}

export function acknowledgesCancellation(summary: string, stem: string, legacy = false) {
  const cancelled = legacy ? /отмен[её]н/iu : /отмен(?:[её]н|или|яем|ила|ил)/iu;
  return summary
    .split(/[.!?,;]/u)
    .some(
      (clause) =>
        clause.toLowerCase().includes(stem) &&
        cancelled.test(clause) &&
        !/не\s+отмен/iu.test(clause),
    );
}

// Ignore bad indices. Recover evidence only from a unique first-person commitment
// with a literal deadline, matching speaker and several leading title terms.
function recoverDatedQuote(source: Transcript, task: Action) {
  if (!task.deadline || !task.assignee) return null;
  const terms = words(task.title).filter((term) => term.length >= 4);
  if (terms.length < 3) return null;
  const matches: string[] = [];
  for (const turn of source.turns) {
    const speaker = speakerOf(turn.text);
    if (speaker !== task.assignee.toLowerCase() || !turn.text.includes(task.deadline)) continue;
    for (let i = turn.first; i <= turn.last; i++) {
      const line = source.quote(i, i)!;
      if (
        /(?:^|\s)(?:я|i(?:['’]ll)?)\s/iu.test(line) &&
        supports(line, { ...task, title: terms.slice(0, 3).join(" ") }, speaker)
      )
        matches.push(line);
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

// An assignment may share a sentence with a parallel assignment that was later revoked.
function assignment(text: string, task: Action) {
  if (!task.assignee) return null;
  const clauses = text.split(/[,;]\s+(?=\p{Lu})/u);
  if (clauses.length === 2) {
    const verb = words(task.title)[0]?.slice(0, 4);
    const matches = clauses.filter((part) => supports(part, task));
    if (
      verb?.length === 4 &&
      matches.length === 1 &&
      clauses.every((part) => words(part).some((word) => word.startsWith(verb)))
    ) {
      return matches[0];
    }
  }
  return supports(text, task, speakerOf(text)) ? text : null;
}

// Search only in a small neighbourhood. Every result is still one continuous original slice.
export function contextualQuote(
  source: Transcript,
  first: number,
  last: number,
  task: Action,
  tasks: Action[],
  distinguishQuestions = false,
) {
  const slice = source.quote;
  // For an oversized span ending in a short acceptance and a deadline,
  // rebuild the evidence from that pair using the normal ambiguity checks.
  if (
    distinguishQuestions &&
    first >= 1 &&
    last - first >= maxSourceLines &&
    last - first < maxSourceLines + 2 &&
    task.assignee &&
    task.deadline &&
    slice(last, last)?.includes(task.deadline)
  ) {
    const acceptance = slice(last - 1, last - 1)!;
    if (
      speakerOf(acceptance) === task.assignee.toLowerCase() &&
      /:\s*я берусь[.!]?$/iu.test(acceptance)
    )
      first = last - 1;
  }
  const selected = slice(first, last);
  if (!selected) return recoverDatedQuote(source, task);
  if (!task.assignee) return selected;
  const earliest = Math.max(1, last - maxSourceLines + 1);
  const objects = words(task.title)
    .slice(1)
    .filter((word) => word.length >= 4);
  const mentionsObject = (text: string) =>
    objects.some((term) => words(text).some((word) => word.startsWith(term.slice(0, 4))));

  if (
    objects.length &&
    !mentionsObject(selected) &&
    /берусь|беру на себя|давайте я|сделаю|i['’]ll (?:do|take)|count me in/iu.test(selected)
  ) {
    const requests: number[] = [];
    // A clarification can use several sentences in one turn. Only expand a
    // short, dated acceptance, never an arbitrary range supplied by the model.
    const extend =
      distinguishQuestions &&
      task.deadline &&
      selected.includes(task.deadline) &&
      speakerOf(selected) === task.assignee.toLowerCase();
    const start = extend ? Math.max(1, earliest - 2) : earliest;
    for (let i = start; i < first; i++) {
      const line = slice(i, i)!;
      if (line.includes("?") && mentionsObject(line)) requests.push(i);
    }
    const requestQuote = (i: number) => {
      if (i >= earliest) return slice(i, last);
      const question = slice(i, i)!;
      if (!/(?:^|\s)(?:кто|who)\s/iu.test(question)) return selected;
      const between = slice(i + 1, first - 1);
      if (!between || /отмен|отказ|берусь|сделаю|не надо|не нужно/iu.test(between)) return selected;
      return slice(i, last, true);
    };
    if (requests.length === 1) return requestQuote(requests[0]);
    // A clarification can repeat the object without asking for the action.
    if (distinguishQuestions && requests.length > 1) {
      const verb = words(task.title)[0]?.slice(0, 5);
      const actions = requests.filter(
        (i) => verb?.length === 5 && words(slice(i, i)!).some((word) => word.startsWith(verb)),
      );
      if (actions.length === 1 && actions[0] === requests[0]) return requestQuote(actions[0]);
    }
  }

  const removed =
    /срок (?:снимаем|снят|отмен[яё]|не установлен|не определ[её]н)|(?:снимаем|отменяем) срок|deadline (?:is )?(?:removed|withdrawn|cancelled)/iu;
  if (
    /без изменений|по-прежнему|no changes?|as planned|deadline (?:has not changed|is unchanged)/iu.test(
      selected,
    ) &&
    !removed.test(selected)
  ) {
    const matches: string[] = [];
    for (let i = earliest; i <= last; i++) {
      const match = assignment(slice(i, i)!, task);
      if (match) matches.push(match);
    }
    if (matches.length === 1) return matches[0];
  }

  if (!task.deadline) {
    let withdrawal = 0;
    for (let i = first; i < first + maxSourceLines; i++) {
      const line = slice(i, i);
      if (!line) break;
      if (removed.test(line)) withdrawal = i;
      else if (withdrawal && supports(line, task, speakerOf(line), true)) return line;
    }
    if (withdrawal && withdrawal <= last) return selected;
    if (withdrawal === last + 1 && supports(selected, task, speakerOf(selected), true)) {
      return slice(first, withdrawal);
    }
    if (withdrawal > last && supports(selected, task, speakerOf(selected), true)) {
      const change = slice(withdrawal, withdrawal)!;
      const verb = words(task.title)[0]?.slice(0, 5);
      const sameAction = verb?.length === 5 && words(change).some((w) => w.startsWith(verb));
      if (
        speakerOf(change) === task.assignee.toLowerCase() &&
        (mentionsObject(change) || sameAction)
      )
        return slice(first, withdrawal);
    }
  }
  const narrowed = narrowQuote(selected, task, tasks, true);
  return assignment(narrowed, task) ?? narrowed;
}
