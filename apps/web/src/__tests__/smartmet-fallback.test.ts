import { describe, expect, it } from "vitest";
import { smartmetFallbackInfo } from "@/lib/admin/dashboard";

describe("smartmetFallbackInfo (админка: прогноз с резервного сервера)", () => {
  it("основной сервер или старые запуски без source - ничего", () => {
    expect(smartmetFallbackInfo(null)).toBeNull();
    expect(smartmetFallbackInfo({ url: "https://data.meteo.tj/" })).toBeNull();
    expect(smartmetFallbackInfo({ source: "primary" })).toBeNull();
  });
  it("резервный: хост основного, причина и его прогон", () => {
    expect(
      smartmetFallbackInfo({
        source: "fallback",
        primaryUrl: "https://data.meteo.tj/",
        primaryIssue: "stale",
        primaryOrigin: "2026-11-30T00:00:00.000Z",
      }),
    ).toEqual({
      primary: "data.meteo.tj",
      issue: "stale",
      primaryOrigin: new Date("2026-11-30T00:00:00.000Z"),
    });
  });
  it("неизвестная причина - «не отвечает», без адреса - «-»", () => {
    expect(smartmetFallbackInfo({ source: "fallback", primaryIssue: "x" })).toEqual({
      primary: "-",
      issue: "failed",
      primaryOrigin: null,
    });
  });
});
