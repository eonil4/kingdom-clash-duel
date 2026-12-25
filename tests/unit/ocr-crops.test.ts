import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  buildNameBoxes,
  buildPowerBox,
  cropBoxFromPercent,
  preprocessForOcr,
  preprocessRawForOcr,
} from "../../scripts/ocr/ocr-enemy-crops.mjs";

describe("configured OCR crop boxes", () => {
  it("builds default and tight name variants and clamps them to image edges", () => {
    const meta = { width: 100, height: 80 };
    const roi = { x: 92, y: -3, width: 16, height: 12 };
    const arena = buildNameBoxes(meta, roi, undefined);
    const tight = buildNameBoxes(meta, roi, undefined, { style: "tight" });
    if (!arena || !tight) throw new Error("Expected valid name crops");

    expect(arena.name.left).toBeGreaterThanOrEqual(0);
    expect(arena.name.top).toBe(0);
    expect(tight.name.left).toBeGreaterThanOrEqual(0);
    expect(tight.name.top).toBe(0);
    for (const boxes of [arena, tight]) {
      for (const box of Object.values(boxes)) {
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.top).toBeGreaterThanOrEqual(0);
        expect(box.left + box.width).toBeLessThanOrEqual(meta.width);
        expect(box.top + box.height).toBeLessThanOrEqual(meta.height);
        expect(box.width).toBeGreaterThanOrEqual(1);
        expect(box.height).toBeGreaterThanOrEqual(1);
      }
    }
    expect(arena.wide.width).toBeGreaterThan(0);
    expect(tight.text.width).toBeGreaterThan(0);
  });

  it("returns no boxes for unscalable ROIs and clamps valid power crops", () => {
    const roi = { x: 95, y: 75, width: 20, height: 20 };

    expect(buildNameBoxes({}, roi, undefined)).toBeUndefined();
    expect(buildPowerBox({}, roi, undefined)).toBeUndefined();
    expect(buildPowerBox({ width: 100, height: 80 }, roi, undefined)).toEqual({
      left: 95,
      top: 75,
      width: 5,
      height: 5,
    });
  });
});

describe("cropBoxFromPercent", () => {
  it("uses fractional coordinates and tolerates missing image dimensions", () => {
    expect(
      cropBoxFromPercent(
        { width: 100, height: 40 },
        { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
      ),
    ).toEqual({ left: 25, top: 10, width: 50, height: 20 });

    expect(cropBoxFromPercent({}, { x: 0.5, y: 0.5, w: 0.5, h: 0.5 })).toEqual({
      left: 0,
      top: 0,
      width: 0,
      height: 0,
    });
  });
});

describe("OCR preprocessing", () => {
  it("applies thresholding and optional negation", async () => {
    const createImage = () =>
      sharp({
        create: {
          width: 12,
          height: 6,
          channels: 4,
          background: { r: 32, g: 48, b: 64, alpha: 0.5 },
        },
      });
    const normal = await preprocessForOcr(createImage(), { width: 24, threshold: 120 });
    const negated = await preprocessForOcr(createImage(), {
      width: 24,
      threshold: 120,
      negate: true,
    });

    const meta = await sharp(negated).metadata();
    expect({ width: meta.width, height: meta.height }).toEqual({ width: 24, height: 12 });
    expect(negated.equals(normal)).toBe(false);
  });

  it("uses the default output width for raw screenshots", async () => {
    const buffer = await preprocessRawForOcr(
      sharp({ create: { width: 12, height: 6, channels: 3, background: "#123" } }),
    );
    const meta = await sharp(buffer).metadata();

    expect({ width: meta.width, height: meta.height }).toEqual({ width: 900, height: 450 });
  });
});
