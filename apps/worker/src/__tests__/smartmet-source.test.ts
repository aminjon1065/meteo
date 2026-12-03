import { describe, expect, it } from "vitest";
import {
  FALLBACK_ALERT_AFTER_MS,
  nextSourceState,
  type SmartmetSourceState,
  serverHost,
} from "../smartmet-source";

const t0 = new Date("2026-12-03T07:00:00Z");
const after = (ms: number) => new Date(t0.getTime() + ms);

describe("nextSourceState", () => {
  it("первый запуск: запоминается сервер, писем нет", () => {
    expect(nextSourceState(null, "primary", t0)).toEqual({
      state: { kind: "primary", since: t0.toISOString(), alertedAt: null },
      notify: null,
    });
    expect(nextSourceState(null, "fallback", t0).notify).toBeNull();
  });

  it("основной без изменений - тот же объект (запись не нужна)", () => {
    const prev: SmartmetSourceState = { kind: "primary", since: t0.toISOString(), alertedAt: null };
    const next = nextSourceState(prev, "primary", after(FALLBACK_ALERT_AFTER_MS * 5));
    expect(next.state).toBe(prev);
    expect(next.notify).toBeNull();
  });

  it("резервный: письмо только после часа подряд и только одно", () => {
    const start = nextSourceState(
      { kind: "primary", since: "2026-12-01T00:00:00.000Z", alertedAt: null },
      "fallback",
      t0,
    );
    expect(start.notify).toBeNull();
    const early = nextSourceState(start.state, "fallback", after(FALLBACK_ALERT_AFTER_MS - 1));
    expect(early.notify).toBeNull();
    expect(early.state).toBe(start.state);
    const hour = nextSourceState(start.state, "fallback", after(FALLBACK_ALERT_AFTER_MS));
    expect(hour.notify).toBe("fallback");
    expect(hour.state.alertedAt).toBe(after(FALLBACK_ALERT_AFTER_MS).toISOString());
    expect(hour.state.since).toBe(t0.toISOString());
    const later = nextSourceState(hour.state, "fallback", after(FALLBACK_ALERT_AFTER_MS * 3));
    expect(later.notify).toBeNull();
  });

  it("короткий переход на резервный и обратно - без писем", () => {
    const fb = nextSourceState(null, "fallback", t0).state;
    expect(nextSourceState(fb, "primary", after(15 * 60_000)).notify).toBeNull();
  });

  it("возврат на основной после письма - письмо о восстановлении", () => {
    const alerted: SmartmetSourceState = {
      kind: "fallback",
      since: t0.toISOString(),
      alertedAt: after(FALLBACK_ALERT_AFTER_MS).toISOString(),
    };
    const back = nextSourceState(alerted, "primary", after(FALLBACK_ALERT_AFTER_MS * 4));
    expect(back.notify).toBe("primary");
    expect(back.state).toEqual({
      kind: "primary",
      since: after(FALLBACK_ALERT_AFTER_MS * 4).toISOString(),
      alertedAt: null,
    });
  });
});

describe("serverHost", () => {
  it("хост без схемы и пути", () => {
    expect(serverHost("https://data.meteo.tj/")).toBe("data.meteo.tj");
    expect(serverHost("http://smartmet:8080")).toBe("smartmet:8080");
    expect(serverHost(null)).toBe("-");
  });
});
