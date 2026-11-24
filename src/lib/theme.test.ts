import { beforeEach, describe, expect, it } from "vitest";
import {
  applyAppearance,
  onAppearanceChanged,
  resolveTheme,
  type AppearanceSettings,
} from "./theme";

describe("theme", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-accent");
    document.documentElement.removeAttribute("data-density");
  });

  it("resolves system theme", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  it("applies appearance attributes", () => {
    applyAppearance({ theme: "light", accent: "purple", density: "comfortable" });
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.accent).toBe("purple");
    expect(document.documentElement.dataset.density).toBe("comfortable");
  });

  it("notifies appearance listeners after applying", () => {
    const seen: AppearanceSettings[] = [];
    const unsubscribe = onAppearanceChanged((settings) => {
      seen.push(settings);
    });

    const first: AppearanceSettings = {
      theme: "light",
      accent: "purple",
      density: "comfortable",
    };
    applyAppearance(first);

    expect(seen).toEqual([first]);
    expect(document.documentElement.dataset.theme).toBe("light");

    const second: AppearanceSettings = {
      theme: "dark",
      accent: "green",
      density: "compact",
    };
    applyAppearance(second);
    expect(seen).toEqual([first, second]);

    unsubscribe();
    applyAppearance(first);
    expect(seen).toHaveLength(2);
  });
});
