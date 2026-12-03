/**
 * Какой сервер SmartMet даёт прогноз: основной (SMARTMET_URL, сервер Агентства) или резервный
 * (SMARTMET_FALLBACK_URL, SmartMet портала). Переход на резервный - штатная работа синхронизации, но
 * администраторы должны о нём знать: на основном остановилась загрузка моделей или он недоступен.
 * Письмо уходит, когда резервный используется дольше часа подряд (короткий сбой сети рассылки не даёт),
 * и ещё одно - когда прогноз снова идёт с основного. Состояние - settings «smartmet.source».
 */
import type { SmartmetPrimaryIssue, SmartmetSourceKind } from "@meteo/core";
import { emailOutbox, getSetting, setSetting } from "@meteo/db";
import { db } from "./db";
import { env } from "./env";
import { logger } from "./logger";
import { adminAlertRecipients } from "./resilience";

export const SMARTMET_SOURCE_KEY = "smartmet.source";

/** Через сколько резервной работы подряд уведомлять администраторов. */
export const FALLBACK_ALERT_AFTER_MS = 60 * 60_000;

export interface SmartmetSourceState {
  kind: SmartmetSourceKind;
  /** С какого времени используется этот сервер (ISO). */
  since: string;
  /** Когда отправлено письмо о работе с резервного (только для kind = fallback). */
  alertedAt: string | null;
}

export type SourceNotice = "fallback" | "primary";

/**
 * Следующее состояние по серверу успешного запуска. notify: «fallback» - резервный используется дольше
 * FALLBACK_ALERT_AFTER_MS, письма ещё не было; «primary» - вернулись на основной после такого письма.
 * Без изменений возвращается тот же объект prev (запись в settings не нужна).
 */
export function nextSourceState(
  prev: SmartmetSourceState | null,
  kind: SmartmetSourceKind,
  now: Date,
): { state: SmartmetSourceState; notify: SourceNotice | null } {
  const at = now.toISOString();
  if (!prev || prev.kind !== kind) {
    return {
      state: { kind, since: at, alertedAt: null },
      notify: kind === "primary" && prev?.alertedAt ? "primary" : null,
    };
  }
  if (
    kind === "fallback" &&
    !prev.alertedAt &&
    now.getTime() - Date.parse(prev.since) >= FALLBACK_ALERT_AFTER_MS
  ) {
    return { state: { ...prev, alertedAt: at }, notify: "fallback" };
  }
  return { state: prev, notify: null };
}

export interface SourceDetails {
  kind: SmartmetSourceKind;
  primaryUrl: string;
  fallbackUrl: string | null;
  primaryIssue: SmartmetPrimaryIssue | null;
  primaryOrigin: Date | null;
  primaryError: string | null;
}

/** Хост сервера для писем: без схемы, учётных данных и пути. */
export function serverHost(url: string | null | undefined): string {
  if (!url) return "-";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Вызывается после успешной синхронизации: запоминает сервер и при необходимости ставит письмо. */
export async function trackSmartmetSource(details: SourceDetails, now = new Date()): Promise<void> {
  const prev = await getSetting<SmartmetSourceState>(db, SMARTMET_SOURCE_KEY);
  const { state, notify } = nextSourceState(prev, details.kind, now);
  if (state !== prev) await setSetting(db, SMARTMET_SOURCE_KEY, state);
  if (!notify) return;

  const to = await adminAlertRecipients();
  if (to.length === 0) {
    logger.warn({ notify }, "no admin recipients for smartmet source alert");
    return;
  }
  // Письма одной серии: «fallback» - по началу резервной работы, «primary» - по моменту возврата.
  const since = notify === "fallback" ? (prev?.since ?? state.since) : state.since;
  const payload = {
    kind: notify,
    since,
    primary: serverHost(details.primaryUrl),
    fallback: serverHost(details.fallbackUrl),
    issue: details.primaryIssue,
    primaryOrigin: details.primaryOrigin?.toISOString() ?? null,
    error: details.primaryError,
    dashboardUrl: `${env.PUBLIC_URL}/admin`,
  };
  await db
    .insert(emailOutbox)
    .values(
      to.map((r) => ({
        to: r.email,
        locale: r.locale,
        template: "smartmetSource",
        payload,
        dedupKey: `smartmet-source:${notify}:${since}:${r.email}`,
      })),
    )
    .onConflictDoNothing();
  logger.info({ notify, since, recipients: to.length }, "smartmet source alert queued");
}
