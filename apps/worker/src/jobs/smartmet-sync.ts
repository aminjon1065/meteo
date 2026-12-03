import {
  buildDailyUrl,
  buildHourlyUrl,
  buildOriginProbeUrl,
  chooseSmartmetSource,
  type DailyPoint,
  DUSHANBE_OFFSET_MINUTES,
  type HourlyPoint,
  maskUrl,
  nightVariant,
  parseDaily,
  parseHourly,
  parseOriginTime,
  type SmartmetPrimaryIssue,
  type SmartmetProbe,
  type SmartmetSourceChoice,
  type SmartmetSourceKind,
  summarizeError,
} from "@meteo/core";
import { eq, lt, sql } from "@meteo/db";
import {
  type ForecastParams,
  forecastLocations,
  forecastPoints,
  forecastRuns,
} from "@meteo/db/schema";
import { db } from "../db";
import { env } from "../env";
import { withLock } from "../lock";
import { logger } from "../logger";
import { checkModelFreshness } from "../model-freshness";
import { fetchWithRetry, runIntegration } from "../resilience";
import { trackSmartmetSource } from "../smartmet-source";
import type { JobDefinition } from "./types";

interface SmartmetSyncData {
  /** Ограничить синхронизацию отдельными точками (slug). */
  slugs?: string[];
  /** Ручной запуск: игнорировать разомкнутую цепь circuit breaker. */
  force?: boolean;
}

const REQUEST_TIMEOUT_MS = 10_000;
const PARALLEL = 3;
const HOUR = 3_600_000;

/** Сервер SmartMet (плагин timeseries): основной - SMARTMET_URL, резервный - SMARTMET_FALLBACK_URL. */
interface SmartmetServer {
  kind: SmartmetSourceKind;
  url: string;
  producer?: string;
  apiKey?: string;
}

function configuredServers(): { primary: SmartmetServer; fallback: SmartmetServer | null } {
  return {
    primary: {
      kind: "primary",
      url: env.SMARTMET_URL,
      producer: env.SMARTMET_PRODUCER,
      apiKey: env.SMARTMET_API_KEY,
    },
    fallback: env.SMARTMET_FALLBACK_URL
      ? {
          kind: "fallback",
          url: env.SMARTMET_FALLBACK_URL,
          producer: env.SMARTMET_FALLBACK_PRODUCER,
        }
      : null,
  };
}

async function fetchJson(url: string, retries = 2): Promise<unknown> {
  const res = await fetchWithRetry(
    url,
    { headers: { accept: "application/json", "user-agent": "meteoportal-worker/0.1 (+meteo.tj)" } },
    {
      retries,
      baseDelayMs: 1_000,
      maxDelayMs: 8_000,
      timeoutMs: REQUEST_TIMEOUT_MS,
      label: "smartmet",
    },
  );
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`SmartMet HTTP ${res.status} для ${maskUrl(url)}`);
  }
  return res.json();
}

/** Пробный запрос: отвечает ли сервер и какой у него последний прогон. */
async function probeServer(
  server: SmartmetServer,
  point: { lat: number; lon: number },
): Promise<SmartmetProbe> {
  try {
    const rows = await fetchJson(
      buildOriginProbeUrl({
        baseUrl: server.url,
        producer: server.producer,
        apiKey: server.apiKey,
        ...point,
      }),
      1,
    );
    return { ok: true, originTime: parseOriginTime(rows) };
  } catch (error) {
    return { ok: false, originTime: null, error: summarizeError(error) };
  }
}

/** Местная полночь (UTC+5) текущих суток в UTC. */
function localMidnightUtc(now: Date): Date {
  const shifted = new Date(now.getTime() + DUSHANBE_OFFSET_MINUTES * 60_000);
  const day = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  return new Date(day - DUSHANBE_OFFSET_MINUTES * 60_000);
}

function localHour(d: Date): number {
  return new Date(d.getTime() + DUSHANBE_OFFSET_MINUTES * 60_000).getUTCHours();
}

function hourlyParams(p: HourlyPoint): ForecastParams {
  return {
    t: p.t,
    ws: p.ws,
    wd: p.wd,
    gust: p.gust,
    rh: p.rh,
    p: p.p,
    dew: p.dew,
    precip: p.precip,
    cloud: p.cloud,
    symbol: nightVariant(p.symbol, localHour(p.time)),
  };
}

function dailyParams(p: DailyPoint): ForecastParams {
  return {
    tmax: p.tmax,
    tmin: p.tmin,
    precipSum: p.precipSum,
    ws: p.wsMax,
    cloud: p.cloud,
    symbol: p.symbol,
  };
}

/**
 * Синхронизация прогноза SmartMet (timeseries) для всех активных точек прогноза:
 * часовой ряд (72 ч) и суточные агрегаты (10 дней) → forecast_points (upsert).
 * Если задан резервный сервер (SMARTMET_FALLBACK_URL), перед синхронизацией оба сервера опрашиваются
 * коротким запросом: основной используется, пока отвечает и его прогон не старше SMARTMET_MAX_RUN_AGE_H,
 * иначе - резервный (chooseSmartmetSource). Если на выбранном сервере не удалась ни одна точка,
 * запуск повторяется на другом. Каждый запуск пишет строку в forecast_runs со статусом
 * ok / partial / failed и сервером в meta. Запросы повторяются при сетевых сбоях; при серии неудачных
 * запусков circuit breaker приостанавливает синхронизацию, а администраторы получают письмо
 * (см. ../resilience.ts); о долгой работе с резервного - отдельное письмо (../smartmet-source.ts).
 */
export const smartmetSync: JobDefinition<SmartmetSyncData> = {
  name: "smartmet-sync",
  schedule: { every: 15 * 60_000 },
  async run(job) {
    const data = job.data ?? {};
    const result = await withLock("smartmet-sync", 5 * 60, () =>
      runIntegration("smartmet", job, () => syncSmartmet(data), {
        force: data.force,
        source: (r) => r.url,
        summarize: (r) => ({
          locations: r.locations,
          failed: r.failed,
          points: r.points,
          status: r.status,
          source: r.source,
        }),
      }),
    );
    if (result === null) {
      logger.info("smartmet-sync already running, skipped");
      return { skipped: true, reason: "locked" };
    }
    return result;
  },
};

interface LocationRow {
  id: number;
  slug: string;
  geom: { x: number; y: number };
}

/** Сведения об основном сервере для meta запуска (когда настроен резервный). */
interface PrimaryContext {
  primaryUrl: string | null;
  primaryIssue: SmartmetPrimaryIssue | null;
  primaryOrigin: Date | null;
  primaryError: string | null;
}

interface ServerRun {
  runId: number;
  status: "ok" | "partial" | "failed";
  locations: number;
  failed: number;
  points: number;
  originTime: Date | null;
  firstError: string | null;
}

async function syncSmartmet(data: SmartmetSyncData) {
  const locations: LocationRow[] = await db
    .select({
      id: forecastLocations.id,
      slug: forecastLocations.slug,
      geom: forecastLocations.geom,
    })
    .from(forecastLocations)
    .where(eq(forecastLocations.active, true));
  const selected = data.slugs?.length
    ? locations.filter((l) => data.slugs?.includes(l.slug))
    : locations;
  const now = new Date();
  const { primary, fallback } = configuredServers();

  // Выбор сервера: без резервного - всегда основной, как раньше (без пробных запросов).
  let choice: SmartmetSourceChoice = { use: "primary", primaryIssue: null };
  const probes: Partial<Record<SmartmetSourceKind, SmartmetProbe>> = {};
  const probePoint = selected[0] ? { lat: selected[0].geom.y, lon: selected[0].geom.x } : null;
  if (fallback && probePoint) {
    const [p, f] = await Promise.all([
      probeServer(primary, probePoint),
      probeServer(fallback, probePoint),
    ]);
    probes.primary = p;
    probes.fallback = f;
    choice = chooseSmartmetSource(p, f, now, env.SMARTMET_MAX_RUN_AGE_H);
    if (!choice.use) {
      throw new Error(
        `SmartMet: не отвечают ни основной, ни резервный сервер (${p.error ?? "?"}; ${f.error ?? "?"})`,
      );
    }
    if (choice.use === "fallback") {
      logger.warn(
        {
          issue: choice.primaryIssue,
          primaryOrigin: p.originTime,
          primaryError: p.error,
          fallbackOrigin: f.originTime,
        },
        "smartmet: primary server unusable, syncing from fallback",
      );
    }
  }

  const context: PrimaryContext = {
    primaryUrl: fallback ? maskUrl(primary.url) : null,
    primaryIssue: choice.primaryIssue,
    primaryOrigin: probes.primary?.originTime ?? null,
    primaryError: probes.primary?.error ?? null,
  };
  let server = choice.use === "fallback" && fallback ? fallback : primary;
  let run = await syncFromServer(server, selected, now, context);

  // Ни одной точки с выбранного сервера - пробуем другой, если он ответил на пробный запрос.
  const other = server.kind === "primary" ? fallback : primary;
  if (run.status === "failed" && other && probes[other.kind]?.ok) {
    logger.warn(
      { from: server.kind, to: other.kind, err: run.firstError },
      "smartmet: all locations failed, retrying on the other server",
    );
    if (server.kind === "primary") {
      context.primaryIssue = "failed";
      context.primaryError = run.firstError;
    }
    server = other;
    run = await syncFromServer(server, selected, now, context);
  }

  // Чистим прошлое: точки старше 48 ч и записи о запусках старше 7 дней.
  await db
    .delete(forecastPoints)
    .where(lt(forecastPoints.time, new Date(now.getTime() - 48 * HOUR)));
  await db
    .delete(forecastRuns)
    .where(lt(forecastRuns.fetchedAt, new Date(now.getTime() - 7 * 24 * HOUR)));

  const summary = {
    runId: run.runId,
    status: run.status,
    locations: run.locations,
    failed: run.failed,
    points: run.points,
    source: server.kind,
    url: maskUrl(server.url),
  };
  if (run.status === "failed")
    throw new Error(`SmartMet: все точки завершились ошибкой (${run.firstError})`);

  await trackSmartmetSource(
    {
      kind: server.kind,
      primaryUrl: primary.url,
      fallbackUrl: fallback?.url ?? null,
      primaryIssue: context.primaryIssue,
      primaryOrigin: context.primaryOrigin,
      primaryError: context.primaryError,
    },
    now,
  ).catch((error) => {
    logger.warn({ err: summarizeError(error) }, "smartmet source tracking failed");
  });

  // Загрузка GFS могла остановиться, а сервер — отдавать старый прогон: проверяем его возраст.
  const modelStale = await checkModelFreshness(run.originTime, now, server.producer ?? null).catch(
    (error) => {
      logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "model freshness check failed",
      );
      return false;
    },
  );
  logger.info({ ...summary, modelStale }, "smartmet synced");
  return { ...summary, modelStale };
}

/** Синхронизация всех точек с одного сервера: строка forecast_runs и upsert forecast_points. */
async function syncFromServer(
  server: SmartmetServer,
  selected: LocationRow[],
  now: Date,
  context: PrimaryContext,
): Promise<ServerRun> {
  const startLocal = localMidnightUtc(now);
  const currentHour = new Date(Math.floor(now.getTime() / HOUR) * HOUR);
  const base = {
    startTime: currentHour.toISOString(),
    baseUrl: server.url,
    producer: server.producer,
    apiKey: server.apiKey,
    hourlySteps: env.SMARTMET_HOURLY_STEPS,
    dailyDays: env.SMARTMET_DAILY_DAYS,
  };

  const [run] = await db
    .insert(forecastRuns)
    .values({ provider: "smartmet", producer: server.producer ?? null, status: "running" })
    .returning({ id: forecastRuns.id });
  if (!run) throw new Error("Не удалось создать forecast_runs");

  const errors: Array<{ slug: string; error: string }> = [];
  let originTime: Date | null = null;
  let pointsWritten = 0;

  const syncOne = async (loc: LocationRow) => {
    const q = { ...base, lat: loc.geom.y, lon: loc.geom.x };
    const [hourlyRaw, dailyRaw] = await Promise.all([
      fetchJson(buildHourlyUrl(q)),
      fetchJson(buildDailyUrl(q, startLocal.toISOString())),
    ]);
    const hourly = parseHourly(hourlyRaw);
    const daily = parseDaily(dailyRaw).filter((d) => d.tmax !== null || d.tmin !== null);
    if (hourly.length === 0) throw new Error("пустой часовой ряд");
    for (const h of hourly) {
      if (h.originTime && (!originTime || h.originTime > originTime)) originTime = h.originTime;
    }
    const rows = [
      ...hourly.map((h) => ({
        locationId: loc.id,
        time: h.time,
        stepMin: 60,
        runId: run.id,
        params: hourlyParams(h),
      })),
      ...daily.map((d) => ({
        locationId: loc.id,
        time: d.time,
        stepMin: 1440,
        runId: run.id,
        params: dailyParams(d),
      })),
    ];
    await db
      .insert(forecastPoints)
      .values(rows)
      .onConflictDoUpdate({
        target: [forecastPoints.locationId, forecastPoints.time, forecastPoints.stepMin],
        set: {
          runId: sql`excluded.run_id`,
          params: sql`excluded.params`,
        },
      });
    pointsWritten += rows.length;
  };

  for (let i = 0; i < selected.length; i += PARALLEL) {
    const batch = selected.slice(i, i + PARALLEL);
    const results = await Promise.allSettled(batch.map((loc) => syncOne(loc)));
    results.forEach((r, k) => {
      if (r.status === "rejected") {
        const slug = batch[k]?.slug ?? "?";
        const message = r.reason instanceof Error ? r.reason.message : String(r.reason);
        errors.push({ slug, error: message });
        logger.warn({ slug, server: server.kind, err: message }, "smartmet location failed");
      }
    });
  }

  const status =
    errors.length === 0 ? "ok" : errors.length === selected.length ? "failed" : "partial";
  await db
    .update(forecastRuns)
    .set({
      status,
      originTime,
      meta: {
        locations: selected.length,
        failed: errors.length,
        points: pointsWritten,
        url: maskUrl(server.url),
        source: server.kind,
        ...(context.primaryUrl
          ? {
              primaryUrl: context.primaryUrl,
              primaryIssue: context.primaryIssue,
              primaryOrigin: context.primaryOrigin?.toISOString() ?? null,
              primaryError: context.primaryError,
            }
          : {}),
        errors: errors.slice(0, 10),
      },
    })
    .where(eq(forecastRuns.id, run.id));

  return {
    runId: run.id,
    status,
    locations: selected.length,
    failed: errors.length,
    points: pointsWritten,
    originTime,
    firstError: errors[0]?.error ?? null,
  };
}
