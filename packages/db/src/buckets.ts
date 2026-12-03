import { type AnyColumn, type SQL, type SQLWrapper, sql } from "drizzle-orm";

/**
 * Час значения для часовых средних: интервал (t − 1 ч, t] с меткой t - концом часа, как в отчётах
 * Envista и бюллетенях Агентства («12:00» - среднее за 11:00-12:00). Время измерения - конец его
 * интервала осреднения, поэтому значение ровно на часе остаётся в своём часе, а значение внутри часа
 * относится к часу, который оно завершает: получасовые средние «11:30» и «12:00» дают час «12:00».
 * Незавершённый текущий час получает метку в будущем: его отсекают условием «время ≤ начала текущего часа».
 */
export function hourEndBucket(time: AnyColumn | SQLWrapper): SQL<Date> {
  return sql<Date>`time_bucket(interval '1 hour', ${time} - interval '1 microsecond') + interval '1 hour'`;
}

/** Начало часа, в котором лежит момент (UTC; в Таджикистане смещение целое, местные часы совпадают). */
export function floorToHour(d: Date): Date {
  return new Date(Math.floor(d.getTime() / 3_600_000) * 3_600_000);
}
