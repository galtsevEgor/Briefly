"use client";

import { useLayoutEffect, useRef, useState } from "react";
import {
  CalendarDays,
  Check,
  ChevronDown,
  CircleHelp,
  Clipboard,
  CornerDownLeft,
  Copy,
  Download,
  FileText,
  ListChecks,
  LoaderCircle,
  Quote,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  TextQuote,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { asCsv, asMarkdown, asText, MAX_CHARS, validateText, type Meeting } from "../meeting";
import { QuotaStatus } from "./quota";

const example = `Ира: Успеваем выпустить первую версию в пятницу?
Борис: Да, сервер уже готов. Я проверю форму регистрации.
Аня: Тогда я подготовлю макет главной страницы.
Ира: Хорошо, договорились о релизе в пятницу. Аня, ещё отправь, пожалуйста, логотип партнёрам до среды.
Аня: Да, сделаю.
Борис: А может заодно обновить и блог?
Ира: Пока отложим, вернёмся к этому после запуска.`;

function downloadTasks(meeting: Meeting) {
  const url = URL.createObjectURL(new Blob([asCsv(meeting)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "briefly-tasks.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Results({
  meeting,
  showQuote,
  selected,
}: {
  meeting: Meeting;
  showQuote: (index: number, navigate?: boolean) => void;
  selected: number;
}) {
  return (
    <div className="results">
      <h3>Резюме встречи</h3>
      <p>{meeting.summary}</p>
      <h3>
        Задачи <span className="count">{meeting.tasks.length}</span>
      </h3>
      {!meeting.tasks.length && <p>Задач по итогам встречи нет.</p>}
      {meeting.tasks.map((task, index) => (
        <article key={index}>
          <div className="task">
            <span className="task-number" aria-hidden="true">
              {index + 1}
            </span>
            {task.quote ? (
              <button
                className="task-link"
                aria-pressed={index === selected}
                title="Показать в расшифровке"
                onClick={() => showQuote(index)}
              >
                {task.title}
              </button>
            ) : (
              task.title
            )}
          </div>
          {(task.assignee || task.deadline) && (
            <div className="tags">
              {task.assignee && (
                <span>
                  <UserRound />
                  {task.assignee}
                </span>
              )}
              {task.deadline && (
                <span>
                  <CalendarDays />
                  Срок: {task.deadline}
                </span>
              )}
            </div>
          )}
          {task.quote && (
            <details
              onToggle={(event) => {
                if (event.currentTarget.open) showQuote(index, false);
                else if (index === selected) showQuote(-1);
              }}
            >
              <summary>
                <Quote size={14} />
                Цитата из встречи
                <ChevronDown size={14} />
              </summary>
              <blockquote>{task.quote}</blockquote>
            </details>
          )}
        </article>
      ))}
    </div>
  );
}

export default function Home() {
  const [text, setText] = useState("");
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState(-1);
  const mirror = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const results = useRef<HTMLElement>(null);
  const quote = meeting?.tasks[selected]?.quote;
  const pieces = quote ? text.split(quote) : [];
  function revealQuote() {
    const area = editor.current;
    const layer = mirror.current;
    const mark = layer?.querySelector("mark");
    if (!area || !layer || !mark) return;
    area.scrollTop = mark.offsetTop - Math.max(10, (area.clientHeight - mark.offsetHeight) / 2);
    layer.scrollTop = area.scrollTop;
  }
  useLayoutEffect(revealQuote, [selected, quote]);
  function showQuote(index: number, navigate = true) {
    setSelected(index);
    if (index === selected) revealQuote();
    if (navigate && index >= 0 && window.matchMedia("(max-width: 800px)").matches) {
      editor.current?.scrollIntoView({ block: "center" });
    }
  }

  function update(value: string) {
    setSelected(-1);
    setText(value);
    setMeeting(null);
    setError("");
    setNotice("");
    setFailed(false);
  }

  async function clipboard(markdown = false) {
    setNotice("");
    setError("");
    try {
      if (meeting) {
        await navigator.clipboard.writeText(markdown ? asMarkdown(meeting) : asText(meeting));
        setNotice(markdown ? "Markdown скопирован" : "Скопировано");
      } else {
        const pasted = await navigator.clipboard.readText();
        if (pasted.trim()) update(pasted);
        else setError("В буфере обмена нет текста.");
      }
    } catch {
      setError(
        meeting ? "Скопируйте результат вручную." : "Вставьте текст вручную в поле встречи.",
      );
      if (!meeting) editor.current?.focus();
    }
  }

  async function submit() {
    if (loading) return;
    const invalid = validateText(text);
    if (invalid) {
      setError(invalid);
      editor.current?.focus();
      return;
    }
    setError("");
    setFailed(false);
    setLoading(true);
    setSelected(-1);
    setNotice("");
    setMeeting(null);
    try {
      const response = await fetch("/api/summarize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) {
        // The firewall sends HTML or a nested error object. Our API sends a string.
        const data = await response.json().catch(() => null);
        const fallback =
          response.status === 429
            ? "Слишком много запросов. Подождите минуту и попробуйте снова."
            : "Не удалось получить итоги.";
        setError(typeof data?.error === "string" && data.error ? data.error : fallback);
        setFailed(true);
        return;
      }
      setMeeting(await response.json());
      if (window.matchMedia("(max-width: 800px)").matches) {
        requestAnimationFrame(() => results.current?.scrollIntoView({ block: "start" }));
      }
    } catch {
      setError("Связь с сервером прервалась. Проверьте подключение и повторите попытку.");
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <header>
        <div className="wrap bar">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true" />
            Briefly
          </div>
          <button className="help" onClick={() => dialog.current?.showModal()}>
            <CircleHelp />
            Как это работает
          </button>
        </div>
      </header>
      <main className="wrap">
        <div className="intro">
          <h1>Итоги встречи</h1>
          <p>Превратите расшифровку разговора в краткое резюме и список задач</p>
        </div>
        <div className="workspace">
          <section className="input">
            <div className="top">
              <h2>
                <FileText />
                Расшифровка
              </h2>
              {text ? (
                <button
                  disabled={loading}
                  onClick={() => {
                    update("");
                    editor.current?.focus();
                  }}
                >
                  <Trash2 />
                  Очистить
                </button>
              ) : (
                <button className="accent" onClick={() => update(example)}>
                  <TextQuote />
                  Взять пример
                </button>
              )}
            </div>
            <div className="editor">
              {pieces.length > 1 && (
                <div className="mirror" ref={mirror} aria-hidden="true">
                  {pieces.map((piece, i) => (
                    <span key={i}>
                      {i > 0 && <mark>{quote}</mark>}
                      {piece}
                    </span>
                  ))}
                  {"\n"}
                </div>
              )}
              <textarea
                aria-label="Текст встречи"
                aria-describedby="counter error"
                aria-invalid={!!error && !!validateText(text)}
                ref={editor}
                onScroll={(event) => {
                  if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
                }}
                readOnly={loading}
                value={text}
                onChange={(event) => update(event.target.value)}
                placeholder="Вставьте текст встречи сюда…"
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    void submit();
                  }
                }}
              />
            </div>
            <div className="controls">
              {pieces.length > 1 && (
                <button className="clear-mark" onClick={() => setSelected(-1)}>
                  <X />
                  Снять выделение
                </button>
              )}
              {!text && (
                <button className="paste" onClick={() => clipboard()}>
                  <Clipboard />
                  Вставить из буфера
                </button>
              )}
              <small id="counter" className={text.length > MAX_CHARS ? "over" : ""}>
                {text.length.toLocaleString("ru")} / {MAX_CHARS.toLocaleString("ru")}
              </small>
            </div>
            <p role="alert" id="error">
              {error}
            </p>
            <button
              className="primary"
              disabled={loading}
              onClick={submit}
              aria-keyshortcuts="Control+Enter Meta+Enter"
            >
              {loading ? (
                <>
                  <LoaderCircle className="spin" />
                  Обрабатываем…
                </>
              ) : failed ? (
                <>
                  <RotateCcw />
                  Повторить
                </>
              ) : (
                <>
                  <Sparkles />
                  <span>Получить итоги</span>
                  <kbd aria-hidden="true">
                    Ctrl <CornerDownLeft />
                  </kbd>
                </>
              )}
            </button>
            <QuotaStatus loading={loading} />
          </section>
          <section className="output" ref={results}>
            <div className="top">
              <h2>
                <ListChecks />
                Результат
              </h2>
              {meeting && (
                <button onClick={() => clipboard()}>
                  {notice === "Скопировано" ? <Check /> : <Copy />}
                  {notice === "Скопировано" ? notice : "Копировать"}
                </button>
              )}
            </div>
            <div className="body" aria-live="polite" aria-busy={loading}>
              {meeting ? (
                <>
                  <div className="exports">
                    <button onClick={() => clipboard(true)}>
                      <Copy />
                      {notice === "Markdown скопирован" ? notice : "Копировать Markdown"}
                    </button>
                    {!!meeting.tasks.length && (
                      <button onClick={() => downloadTasks(meeting)}>
                        <Download />
                        Скачать CSV
                      </button>
                    )}
                  </div>
                  <Results meeting={meeting} selected={selected} showQuote={showQuote} />
                </>
              ) : (
                <div className="empty">
                  <div className="papers" aria-hidden="true" />
                  <h3>{loading ? "Разбираем встречу…" : "Здесь появятся итоги"}</h3>
                  <p>
                    {loading
                      ? "Выделяем решения и проверяем поручения."
                      : "Резюме встречи и список задач с исполнителями и сроками"}
                  </p>
                </div>
              )}
            </div>
          </section>
        </div>
        <footer>
          <ShieldCheck />
          Текст отправляется модели для обработки. Используйте обезличенные данные.
        </footer>
      </main>
      <dialog ref={dialog} aria-labelledby="help">
        <div className="top">
          <h2 id="help">Как это работает</h2>
          <button aria-label="Закрыть" onClick={() => dialog.current?.close()}>
            <X />
          </button>
        </div>
        <ol>
          <li>Вставьте расшифровку или выберите готовый пример.</li>
          <li>Нажмите «Получить итоги» или Ctrl / ⌘ + Enter. Модель выделит решения и задачи.</li>
          <li>
            Нажмите на задачу с цитатой, чтобы подсветить совпадения в тексте. Модель может
            ошибаться.
          </li>
          <li>
            Скопируйте итоги обычным текстом или в Markdown. Задачи можно скачать в CSV. При
            изменении текста итоги сбросятся.
          </li>
        </ol>
        <button className="primary" onClick={() => dialog.current?.close()}>
          Понятно
        </button>
      </dialog>
    </>
  );
}
