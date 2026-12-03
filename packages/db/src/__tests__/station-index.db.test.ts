/**
 * Индекс станции в базе: строка индекса за час появляется только при измерениях в этом часе; час -
 * интервал (t − 1 ч, t] с меткой t (конец часа, как в Envista), незавершённый текущий час не считается.
 * Нужна база с миграциями и сидом (пороги оперативной шкалы):
 * TEST_DATABASE_URL=postgres://meteo:meteo@localhost:5432/meteo pnpm --filter @meteo/db test
 * Без TEST_DATABASE_URL тесты пропускаются; свои строки тест удаляет за собой.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createDb } from "../client";
import * as s from "../schema";
import { computeStationIndexes } from "../services/station-index";

const url = process.env.TEST_DATABASE_URL;
const H = 3_600_000;
const run = `t${Date.now().toString(36)}`;

describe.skipIf(!url)("computeStationIndexes", () => {
  const db = url ? createDb(url) : (null as never);
  const stationIds: number[] = [];

  afterAll(async () => {
    if (!url || stationIds.length === 0) return;
    await db.delete(s.stationIndex).where(inArray(s.stationIndex.stationId, stationIds));
    await db.delete(s.measurements).where(inArray(s.measurements.stationId, stationIds));
    await db.delete(s.stations).where(inArray(s.stations.id, stationIds));
  });

  async function createStation(): Promise<number> {
    const n = `${run}-${stationIds.length}`;
    const [station] = await db
      .insert(s.stations)
      .values({
        code: `IDX-${n}`.slice(0, 32),
        slug: `idx-${n}`,
        name: { tg: n, ru: n, en: n },
        geom: { x: 68.78, y: 38.56 },
      })
      .returning({ id: s.stations.id });
    if (!station) throw new Error("станция не создана");
    stationIds.push(station.id);
    return station.id;
  }

  async function pollutantIds(): Promise<{ pm25: number; co: number }> {
    const pollutants = await db
      .select({ id: s.pollutants.id, code: s.pollutants.code })
      .from(s.pollutants)
      .where(inArray(s.pollutants.code, ["PM25", "CO"]));
    const id = Object.fromEntries(pollutants.map((p) => [p.code, p.id]));
    if (id.PM25 === undefined || id.CO === undefined) throw new Error("нет PM25/CO в справочнике");
    return { pm25: id.PM25, co: id.CO };
  }

  async function storedIndex(stationId: number) {
    const [scale] = await db
      .select({ id: s.indexScales.id })
      .from(s.indexScales)
      .where(eq(s.indexScales.code, "NATIONAL_OPERATIONAL"));
    if (!scale) throw new Error("нет шкалы NATIONAL_OPERATIONAL");
    const rows = await db
      .select({ time: s.stationIndex.time, subIndices: s.stationIndex.subIndices })
      .from(s.stationIndex)
      .where(and(eq(s.stationIndex.stationId, stationId), eq(s.stationIndex.scaleId, scale.id)));
    return rows.sort((a, b) => a.time.getTime() - b.time.getTime());
  }

  it("не создаёт строку за час без измерений (только CO из 8-часового окна)", async () => {
    const stationId = await createStation();
    const { pm25, co } = await pollutantIds();

    // Три часа данных (PM2.5 и CO) в середине часа, последнее - около 2,5 часа назад; затем пересчёт
    // «до последнего + 1 ч», как после ручного ввода или импорта. Значение «hh:30» относится к часу,
    // который оно завершает, - с меткой hh+1:00.
    const last = new Date(Math.floor(Date.now() / H) * H - 3 * H);
    const rows = [0, 1, 2].flatMap((k) => {
      const time = new Date(last.getTime() - k * H + 30 * 60_000);
      return [
        { time, stationId, pollutantId: pm25, value: 30, qcFlag: 1 },
        { time, stationId, pollutantId: co, value: 1, qcFlag: 1 },
      ];
    });
    await db.insert(s.measurements).values(rows);
    await computeStationIndexes(db, {
      stationIds: [stationId],
      since: new Date(last.getTime() - 24 * H),
      until: new Date(last.getTime() + 30 * 60_000 + H),
    });

    const stored = await storedIndex(stationId);
    expect(stored.map((r) => r.time.getTime())).toEqual([
      last.getTime() - H,
      last.getTime(),
      last.getTime() + H,
    ]);
    expect(Object.keys(stored.at(-1)?.subIndices ?? {})).toContain(String(pm25));
  });

  it("час - среднее получасовых значений с метками внутри часа и на его конце", async () => {
    const stationId = await createStation();
    const { pm25 } = await pollutantIds();
    // Получасовые средние Envista: «11:30» (11:01-11:30) и «12:00» (11:31-12:00) - час «12:00»;
    // «12:30» - уже следующий час «13:00».
    const end = new Date(Math.floor(Date.now() / H) * H - 4 * H);
    const at = (min: number) => new Date(end.getTime() + min * 60_000);
    await db.insert(s.measurements).values([
      { time: at(-30), stationId, pollutantId: pm25, value: 20, qcFlag: 1, averagingMin: 30 },
      { time: at(0), stationId, pollutantId: pm25, value: 40, qcFlag: 1, averagingMin: 30 },
      { time: at(30), stationId, pollutantId: pm25, value: 90, qcFlag: 1, averagingMin: 30 },
    ]);
    await computeStationIndexes(db, {
      stationIds: [stationId],
      since: new Date(end.getTime() - 2 * H),
      until: new Date(end.getTime() + 2 * H),
    });

    const stored = await storedIndex(stationId);
    expect(stored.map((r) => r.time.getTime())).toEqual([end.getTime(), end.getTime() + H]);
    const sub = (row: (typeof stored)[number] | undefined) =>
      (row?.subIndices as Record<string, { value: number }> | undefined)?.[String(pm25)]?.value;
    expect(sub(stored[0])).toBe(30);
    expect(sub(stored[1])).toBe(90);
  });

  it("незавершённый текущий час не считается, даже если пересчёт просили до его конца", async () => {
    const stationId = await createStation();
    const { pm25 } = await pollutantIds();
    const hourStart = Math.floor(Date.now() / H) * H;
    const earlier = new Date(hourStart); // конец прошлого часа - час завершён
    const current = new Date(hourStart + 1_000); // уже идущий час
    await db.insert(s.measurements).values([
      { time: earlier, stationId, pollutantId: pm25, value: 25, qcFlag: 1 },
      { time: current, stationId, pollutantId: pm25, value: 25, qcFlag: 1 },
    ]);
    await computeStationIndexes(db, {
      stationIds: [stationId],
      since: new Date(hourStart - 3 * H),
      until: new Date(current.getTime() + H),
    });

    const stored = await storedIndex(stationId);
    expect(stored.map((r) => r.time.getTime())).toEqual([hourStart]);
  });
});
