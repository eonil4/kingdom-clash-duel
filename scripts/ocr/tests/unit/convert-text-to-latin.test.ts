import { describe, expect, it } from "vitest";
import {
  convertTextToLatinArtifacts,
  detectAlphabetKind,
  latinTagForArenaOpponentName,
  runConvertTextCli,
  translateLatinNameIfPossible,
  transliterateToLatin,
} from "../../convert-text-to-latin.mjs";

describe("runConvertTextCli", () => {
  it("prints artifacts or a usage error", () => {
    const logs: string[] = [];
    const errors: string[] = [];
    expect(
      runConvertTextCli(["Babka", "MAG"], {
        log: (line) => logs.push(String(line)),
        error: (line) => errors.push(String(line)),
      }),
    ).toBe(0);
    expect(JSON.parse(logs[0])).toHaveProperty("latinRaw");

    expect(
      runConvertTextCli(["--"], {
        log: (line) => logs.push(String(line)),
        error: (line) => errors.push(String(line)),
      }),
    ).toBe(1);
    expect(errors[0]).toContain("Usage:");
  });
});

describe("convert-text-to-latin", () => {
  it("transliterates Cyrillic", () => {
    expect(transliterateToLatin("Яо")).toBe("Yao");
    expect(transliterateToLatin("Дж дж ДЖ Ъь")).toBe("Dzh dzh DZH");
  });

  it("detects cyrillic", () => {
    expect(detectAlphabetKind("Бабка")).toBe("cyrillic");
    expect(detectAlphabetKind("Babka")).toBe("latin");
    expect(detectAlphabetKind("Бабка Babka")).toBe("mixed");
    expect(detectAlphabetKind("123 _")).toBe("unknown");
  });

  it("normalizes the QAZAQ guild tag and handles non-matching names", () => {
    expect(latinTagForArenaOpponentName("QAZAQ CП")).toBe("QAZAQ CN");
    expect(latinTagForArenaOpponentName("QAZAQ СП")).toBe("QAZAQ CN");
    expect(latinTagForArenaOpponentName("QAZAQ CP")).toBe("QAZAQ CN");
    expect(latinTagForArenaOpponentName(" Бабка ")).toBe("Babka");
  });

  it("translates known Latin tokens and ignores unavailable or malformed maps", () => {
    const previous = process.env.OCR_TRANSLATION_MAP;
    try {
      delete process.env.OCR_TRANSLATION_MAP;
      expect(translateLatinNameIfPossible("Babka")).toBe("");

      process.env.OCR_TRANSLATION_MAP = JSON.stringify({ babka: "Grandma", mag: "Guild" });
      expect(translateLatinNameIfPossible("Babka MAG")).toBe("Grandma Guild");
      expect(translateLatinNameIfPossible("Unknown")).toBe("");
      expect(translateLatinNameIfPossible("   ")).toBe("");
      expect(convertTextToLatinArtifacts("Бабка")).toMatchObject({
        nameEnglish: "Grandma",
        nameEnglishToken: "Grandma",
      });

      process.env.OCR_TRANSLATION_MAP = "{invalid";
      expect(translateLatinNameIfPossible("Babka")).toBe("");
      process.env.OCR_TRANSLATION_MAP = "[]";
      expect(translateLatinNameIfPossible("Babka")).toBe("");
      process.env.OCR_TRANSLATION_MAP = JSON.stringify({ babka: " ", mag: 123 });
      expect(translateLatinNameIfPossible("Babka MAG")).toBe("");
    } finally {
      if (previous === undefined) delete process.env.OCR_TRANSLATION_MAP;
      else process.env.OCR_TRANSLATION_MAP = previous;
    }
  });

  it("encodes backslash in latin token via pipeline", () => {
    const art = convertTextToLatinArtifacts(String.raw`Babka\MAG`);
    expect(art.alphabet).toBe("latin");
    expect(art.latinRaw).toBe(String.raw`Babka\MAG`);
    expect(art.nameLatinToken).toBe("Babka%5CMAG");
  });

  it("transliterates Cyrillic name with backslash guild tag", () => {
    const art = convertTextToLatinArtifacts(String.raw`Бабка\MAG`);
    expect(art.alphabet).toBe("mixed");
    expect(art.latinRaw).toBe(String.raw`Babka\MAG`);
    expect(art.nameLatinToken).toBe("Babka%5CMAG");
  });
});

