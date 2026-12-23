import { appConfig } from "../config";
import { countLines } from "./count_line";
import { isEnglish, isJapanese, isThai } from "./lang";
import { Logger } from "./logger";
import { extractLinesFromHtml } from "./text";

export function isAlphabet(c: string): boolean {
  const char = c[0];
  if (!char) return false;
  return /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Thai}\p{Script=Latin}0-9]/u.test(
    char,
  );
}

function isWordChar(ch: string): boolean {
  return /[\p{L}\p{N}]/u.test(ch);
}

// Count `"` and `'` as quotes, but ignore in-word apostrophes ("昼's", "don't"):
// a real quote sits next to a space/punctuation/tag, an apostrophe has word chars on both sides.
// shortcut: a leading apostrophe before digits ("'80s") is still counted; harmless edge, upgrade if it bites.
// excludeApostrophes skips `'` entirely (used as a fallback comparison so A' vs A' never trips it).
function countQuotes(line: string, excludeApostrophes = false): number {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      count++;
    } else if (ch === "'" && !excludeApostrophes) {
      const prev = line[i - 1] ?? "";
      const next = line[i + 1] ?? "";
      if (!(isWordChar(prev) && isWordChar(next))) count++;
    }
  }
  return count;
}

export function validate(
  before: string,
  after: string,
  context?: string,
): string | null {
  const label = context ? ` for ${context}` : "";

  if (
    countLines(before) !== countLines(after) &&
    appConfig.validation.lineCount
  ) {
    const msg = `Line count mismatch${label}`;
    Logger.error(msg);
    Logger.error(
      `output text (first 10 lines): ${after.split("\n").slice(0, 10).join("\n")}`,
    );
    return msg;
  }

  if (
    !isThai(after) &&
    (isJapanese(after) || isEnglish(after)) &&
    appConfig.validation.isThai
  ) {
    const msg = `Output does not appear to be in Thai${label}`;
    Logger.error(msg);
    Logger.error(
      `output text (first 10 lines): ${after.split("\n").slice(0, 10).join("\n")}`,
    );
    return msg;
  }

  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");

  for (let i = 0; i < Math.min(beforeLines.length, afterLines.length); i++) {
    const beforeLine = beforeLines[i];
    const afterLine = afterLines[i];
    if (beforeLine === undefined || afterLine === undefined) continue;
    const beforeChar = beforeLine.match(/<p[^>]*>\s*(.)/)?.[1];
    const afterChar = afterLine.match(/<p[^>]*>\s*(.)/)?.[1];

    // Bad character check — extract text content from <p> tag and test against BAD_CHAR_RE
    if (appConfig.validation.badCharacter) {
      const afterText = afterLine.replace(/<[^>]+>/g, "").trim();
      const matches = afterText.match(BAD_CHAR_RE);
      if (matches) {
        const uniqueChars = [...new Set(matches)]
          .map(
            (c) =>
              `"${c}" (U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")})`,
          )
          .join(", ");
        Logger.warn(`Line ${i + 1}${label}: ${uniqueChars}`);
        Logger.info(`  ${afterText}`);
        const msg = `Bad character(s) found at line ${i + 1}${label}`;
        Logger.error(msg);
        return msg;
      }
    }

    if (appConfig.validation.quoteCount) {
      const beforeCount = countQuotes(beforeLine);
      const afterCount = countQuotes(afterLine);
      // fallback comparison: ignore apostrophes entirely (A' vs A' with a trailing space)
      const beforeNoApostrophes = countQuotes(beforeLine, true);
      const afterNoApostrophes = countQuotes(afterLine, true);
      // strict: counts must match exactly; non-strict: only zero vs non-zero must match
      const matches = appConfig.validation.quoteStrictCount
        ? beforeCount === afterCount ||
          beforeNoApostrophes === afterNoApostrophes
        : (beforeCount === 0) === (afterCount === 0) ||
          (beforeNoApostrophes === 0) === (afterNoApostrophes === 0);
      if (!matches) {
        const msg = `Bracket/quote count mismatch at line ${i + 1}${label}: original has ${beforeCount}, translated has ${afterCount}\n  Original: ${beforeLine}\n  Translated: ${afterLine}`;
        Logger.error(msg);
        return msg;
      }
    }

    const countParens = (s: string) => (s.match(/[()（）]/g) || []).length;
    if (
      countParens(afterLine) > countParens(beforeLine) &&
      appConfig.validation.parenthesesCount
    ) {
      const msg = `Parenthesis count mismatch at line ${i + 1}${label}: original has ${countParens(beforeLine)}, translated has ${countParens(afterLine)}\n  Original: ${beforeLine}\n  Translated: ${afterLine}`;
      Logger.error(msg);
      return msg;
    }

    if (
      beforeChar !== undefined &&
      afterChar !== undefined &&
      isAlphabet(beforeChar) !== isAlphabet(afterChar) &&
      appConfig.validation.startCharacter
    ) {
      const msg = `Starting character mismatch after <p> at line ${i + 1}${label}: expected '${beforeChar}' (isAlphabet=${isAlphabet(beforeChar)}), got '${afterChar}' (isAlphabet=${isAlphabet(afterChar)})`;
      Logger.error(msg);
      Logger.error(
        `output text (first 10 lines): ${after.split("\n").slice(0, 10).join("\n")}`,
      );
      return msg;
    }
  }

  return null;
}

export const BAD_CHAR_RE =
  /[^\u0300\u0301\uFE0E\p{Script=Thai}\p{Script=Latin}0-9 \t!"#%&'()*+,\-./:;<=>?@[\\\]^_`{|}~¡¢$＄£¥¦©®°±·¹²³⁴⁵⁶⁷⁸⁹⁰µ×÷‐–—―ー━｜＼＿…‥‼⁉ ′″‵‶‷‸‹›※‼⁽⁾₀₁₂₃₄₅₆₇₈₉€฿₩₽₹￡℃℉№™℗℠℡ℓ♠♣♥♦♪♩♫♬♡○●◎◇◆□■△▲▽▼★☆✦✧←↑→↓↔↕⇒⇔αβγδεζηθικλμνξοπρςστυφχψωΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ∇∝∞∟∠∡∢∣∥∧∨∩∪∫∬∭∮∵∴≈≒≠≡≣≤≥≦≧≪≫⊂⊃⊆⊇⊥∂√∑∏＊＋✕－／＝＜＞«»＃＆％゛゜゠〜「」〖〗『』【】〔〕〈〉《》◤◢、・•´ˊˋ｀ㅂ╹ᗜ\u2460-\u2473\u3251-\u325F\u32B1-\u32BF\uFF9F\uFF9E─♂♀♰✩▹＾￥⇨†✝｡Д･з﹃дꙪ᎑╮╯╰╭┐˘◉￣˙꒳ㅿ∀ㅅ＠〃¯˃˂о╬﹏￤◁▷▶✓⚠✽❤✿◕‑−｛｝〘〙〚〛｟｠⁅⁆♢⚪◯┣┓┃┛]/gu;

/**
 * Matches a Thai character immediately adjacent to a Latin character
 * (e.g. "textภาษา" or "ภาษาtext"). English and Thai should be separated
 * by a space or symbol, so side-by-side is likely an issue.
 */
export const MIXED_SCRIPT_RE =
  /\p{Script=Latin}\p{Script=Thai}|\p{Script=Thai}\p{Script=Latin}/gu;

/**
 * Check HTML content for characters that fall outside the allowed set.
 * Logs warnings for each issue found, with the line number and characters.
 *
 * @param content - The HTML content (with `<p>` tags) to check.
 * @param context - Optional label for error messages (e.g. file name).
 * @returns `null` if no bad characters found, or an error message string.
 */
export function checkBadCharacters(
  content: string,
  context?: string,
): string | null {
  const label = context ? ` in ${context}` : "";
  if (!isThai(content)) return null;
  const lines = extractLinesFromHtml(content);
  let issues = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const matches = line.match(BAD_CHAR_RE);
    if (matches) {
      const uniqueChars = [...new Set(matches)]
        .map(
          (c) =>
            `"${c}" (U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")})`,
        )
        .join(", ");
      Logger.warn(`${context ?? "content"}:${i + 1}: ${uniqueChars}`);
      Logger.info(`  ${line}`);
      issues++;
    }

    const mixedMatches = line.match(MIXED_SCRIPT_RE);
    if (mixedMatches) {
      const uniquePairs = [...new Set(mixedMatches)].join(", ");
      Logger.warn(
        `${context ?? "content"}:${i + 1}: Thai/English adjacent without separator: ${uniquePairs}`,
      );
      Logger.info(`  ${line}`);
      issues++;
    }
  }

  if (issues > 0) {
    const msg = `Found ${issues} line(s) with bad characters${label}`;
    Logger.error(msg);
    return msg;
  }
  return null;
}
