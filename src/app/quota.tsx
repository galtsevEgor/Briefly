"use client";

import { useEffect, useState } from "react";
import { Clock3, Gauge } from "lucide-react";

type Quota = {
  remaining: number | null;
  partial: boolean;
  nextAt: number | null;
  retryAt: number | null;
};

export function QuotaStatus({ loading }: { loading: boolean }) {
  const [quota, setQuota] = useState<Quota | null>(null);
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (loading) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    async function refresh() {
      if (running || document.hidden || signal.aborted) return;
      running = true;
      clearTimeout(timer);
      let value: Quota | null = null;
      try {
        const response = await fetch("/api/quota", { signal, cache: "no-store" });
        if (response.ok) value = await response.json();
      } catch {
        // A missed counter refresh must not interrupt meeting analysis.
      }
      running = false;
      if (signal.aborted) return;
      const time = Date.now();
      setNow(time);
      setQuota(value);
      const next = value?.retryAt ?? value?.nextAt;
      const wait = next ? next - time : 60_000;
      if (value) timer = setTimeout(refresh, Math.max(5000, Math.min(60_000, wait + 500)));
    }
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [loading]);

  if (!quota) return null;
  const next = quota.retryAt ?? quota.nextAt;
  const minutes = next ? Math.ceil((next - now) / 60_000) : 0;
  const time = next && new Date(next).toLocaleTimeString("ru", {
    hour: "2-digit", minute: "2-digit",
  });
  return (
    <div className="quota" title="Общий суточный лимит Groq. Одна встреча может потребовать несколько запросов. Резервные сервисы не учитываются.">
      <span>
        <Gauge />
        {quota.remaining === null || (quota.partial && !quota.remaining)
          ? "Лимит Groq уточним после анализа"
          : `Groq · на сегодня ${quota.partial ? "от" : "≈"} ${quota.remaining} запр.`}
      </span>
      {minutes > 0 ? (
        <span>
          <Clock3 />
          {quota.retryAt ? "Повтор" : "Пополнение"} {minutes < 60 ? `через ≈ ${minutes} мин` : `около ${time}`}
        </span>
      ) : null}
    </div>
  );
}
