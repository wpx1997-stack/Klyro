import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeThemeFor, syncWindowTheme, type WindowThemeTarget } from "./window-theme";

afterEach(() => {
  delete document.documentElement.dataset.theme;
  document.documentElement.style.removeProperty("--qs-color-bg-elevated");
});

describe("native window theme", () => {
  it("maps the resolved light theme to the native light window", () => {
    document.documentElement.dataset.theme = "light";
    expect(nativeThemeFor(document.documentElement)).toBe("light");
  });

  it("maps dark and missing themes to the native dark window", () => {
    expect(nativeThemeFor(document.documentElement)).toBe("dark");
    document.documentElement.dataset.theme = "dark";
    expect(nativeThemeFor(document.documentElement)).toBe("dark");
  });

  it("applies the current resolved theme to the window", async () => {
    document.documentElement.dataset.theme = "light";
    const target: WindowThemeTarget = { setTheme: vi.fn(async () => {}) };

    await syncWindowTheme(target, document.documentElement);
    expect(target.setTheme).toHaveBeenCalledWith("light");

    document.documentElement.dataset.theme = "dark";
    await syncWindowTheme(target, document.documentElement);
    expect(target.setTheme).toHaveBeenLastCalledWith("dark");
  });

  it("keeps the app usable when the native theme call fails", async () => {
    const target: WindowThemeTarget = {
      setTheme: vi.fn(async () => {
        throw new Error("not supported");
      }),
    };

    await expect(syncWindowTheme(target, document.documentElement)).resolves.toBeUndefined();
  });

  it("sends the resolved header color to the native chrome", async () => {
    document.documentElement.dataset.theme = "light";
    document.documentElement.style.setProperty(
      "--qs-color-bg-elevated",
      "#eef1f6",
    );
    const target: WindowThemeTarget = { setTheme: vi.fn(async () => {}) };
    const chrome = { setChromeColor: vi.fn(async () => {}) };

    await syncWindowTheme(target, document.documentElement, chrome);

    expect(chrome.setChromeColor).toHaveBeenCalledWith("#eef1f6");
  });

  it("keeps the app usable when the chrome color call fails", async () => {
    document.documentElement.style.setProperty(
      "--qs-color-bg-elevated",
      "#eef1f6",
    );
    const target: WindowThemeTarget = { setTheme: vi.fn(async () => {}) };
    const chrome = {
      setChromeColor: vi.fn(async () => {
        throw new Error("not supported");
      }),
    };

    await expect(
      syncWindowTheme(target, document.documentElement, chrome),
    ).resolves.toBeUndefined();
  });
});
