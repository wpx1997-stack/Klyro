import { describe, expect, it } from "vitest";
import {
  SFTP_OVERSCAN,
  SFTP_ROW_HEIGHT,
  rowWindow,
} from "./virtual-window";

describe("rowWindow", () => {
  it("computes an overscanned window clamped to the list", () => {
    expect(rowWindow(0, 230, 5000)).toEqual({ start: 0, end: 18 });
    expect(rowWindow(2300, 230, 5000).start).toBe(92);
    expect(rowWindow(5000 * 23, 230, 5000).end).toBe(5000);
  });

  it("returns an empty window for an empty list", () => {
    expect(rowWindow(0, 600, 0)).toEqual({ start: 0, end: 0 });
    expect(rowWindow(-100, 600, 0)).toEqual({ start: 0, end: 0 });
  });

  it("keeps the last row rendered when scrolled to the maximum", () => {
    const count = 5000;
    const viewport = 600;
    const maxScroll = count * SFTP_ROW_HEIGHT - viewport;
    const { start, end } = rowWindow(maxScroll, viewport, count);

    expect(end).toBe(count);
    expect(start).toBeLessThan(count);
    expect(count - start).toBeLessThanOrEqual(
      Math.ceil(viewport / SFTP_ROW_HEIGHT) + SFTP_OVERSCAN,
    );
  });

  it("treats negative scroll offsets as the top", () => {
    expect(rowWindow(-50, 230, 5000)).toEqual({ start: 0, end: 18 });
  });

  it("honours custom row height and overscan", () => {
    expect(rowWindow(100, 100, 100, 10, 0)).toEqual({ start: 10, end: 20 });
  });
});
