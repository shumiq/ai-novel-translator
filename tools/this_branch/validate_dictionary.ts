// Name: Validate Dictionary
// Description: Report dictionary issues (non-Thai, unreadable Thai, inconsistent transliterations, non-name-like names) via a read-only OpenCode agent
import { execSync } from "child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { appConfig, appRoot } from "../../config";
import { readDictionary } from "../../utils/dictionary";
import { isJapanese, isThai } from "../../utils/lang";
import { Logger } from "../../utils/logger";
import { useActiveTitle } from "../../utils/title";
import { BAD_CHAR_RE, MIXED_SCRIPT_RE } from "../../utils/validate";

const titleId = useActiveTitle();

const ioDir = join(appRoot, ".temp");
const instructionPath = join(ioDir, "INSTRUCTION.md");
const outputPath = join(ioDir, "output.txt");
const reportPath = join(appRoot, "validate_dictionary_report.md");
const model = appConfig.model.opencode;

const dictionary = readDictionary();

type Candidate = {
  key: string;
  translations: string[];
  description: string;
  reason: string;
};
const candidates = new Map<string, Candidate>();

function flag(key: string, reason: string) {
  const existing = candidates.get(key);
  if (existing) {
    if (!existing.reason.includes(reason)) existing.reason += `, ${reason}`;
    return;
  }
  const entry = dictionary[key];
  if (!entry) return;
  candidates.set(key, {
    key,
    translations: entry.translations ?? [],
    description: entry.description ?? "",
    reason,
  });
}

// Deterministic checks: Japanese/non-Thai text, bad characters, mixed script,
// and names (entries with a gender, or a description that calls it a "ชื่อ").
for (const [key, entry] of Object.entries(dictionary)) {
  const translations = entry.translations ?? [];
  if (translations.some((t) => isJapanese(t))) flag(key, "Japanese");
  if (translations.some((t) => t.trim() && !isThai(t))) flag(key, "not Thai");
  if (translations.some((t) => t.match(BAD_CHAR_RE))) flag(key, "bad char");
  if (translations.some((t) => t.match(MIXED_SCRIPT_RE)))
    flag(key, "mixed script");
  if (("gender" in entry && entry.gender) || /ชื่อ/.test(entry.description ?? ""))
    flag(key, "name");
}

// Near-duplicate Thai strings across entries: two strings share a single-char
// deletion (roughly edit distance <= 2), e.g. "แรบบิท" vs "ราบบิท".
const deletionIndex = new Map<string, Set<string>>();
for (const [key, entry] of Object.entries(dictionary)) {
  for (const t of entry.translations ?? []) {
    const thai = t.replace(/[^\u0E00-\u0E7F]/g, "");
    if (thai.length < 4) continue;
    for (let i = 0; i < thai.length; i++) {
      const del = thai.slice(0, i) + thai.slice(i + 1);
      let set = deletionIndex.get(del);
      if (!set) deletionIndex.set(del, (set = new Set()));
      set.add(`${key}\u0000${t}`);
    }
  }
}

const similarPairs = new Map<
  string,
  { keys: [string, string]; text: string }
>();
for (const group of deletionIndex.values()) {
  // Groups larger than this are usually shared prefixes/roman numerals, not typos.
  if (group.size < 2 || group.size > 8) continue;
  const items = [...group].map((item) => {
    const sep = item.indexOf("\u0000");
    return { key: item.slice(0, sep), t: item.slice(sep + 1) };
  });
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i]!;
      const b = items[j]!;
      if (a.key === b.key || a.t === b.t) continue;
      const id = [a.t, b.t].sort().join("\u0000");
      if (similarPairs.has(id)) continue;
      similarPairs.set(id, {
        keys: [a.key, b.key],
        text: `- "${a.t}" (${a.key}) ≈ "${b.t}" (${b.key})`,
      });
    }
  }
}
for (const pair of similarPairs.values()) {
  flag(pair.keys[0], "similar transliteration");
  flag(pair.keys[1], "similar transliteration");
}

const esc = (s: string) => s.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
const rowFor = (c: Candidate) =>
  `| ${esc(c.key)} | ${esc(c.translations.join(" / "))} | ${esc(c.description)} | ${esc(c.reason)} |`;

// Batch by size so the agent can review every row carefully.
const BATCH_CHARS = 15000;
const batches: Candidate[][] = [];
let current: Candidate[] = [];
let size = 0;
for (const candidate of candidates.values()) {
  const rowLength = rowFor(candidate).length + 1;
  if (size + rowLength > BATCH_CHARS && current.length > 0) {
    batches.push(current);
    current = [];
    size = 0;
  }
  current.push(candidate);
  size += rowLength;
}
if (current.length > 0) batches.push(current);

if (candidates.size === 0) {
  Logger.done("No dictionary entries to validate.");
  process.exit(0);
}

const deterministic = [...candidates.values()].filter(
  (c) => c.reason !== "name",
);

Logger.info(
  `Validating ${candidates.size} candidate entry(ies) in ${batches.length} batch(es) with ${model}`,
);

const findings: string[] = [];
for (const [index, batch] of batches.entries()) {
  const batchKeys = new Set(batch.map((c) => c.key));
  const batchPairs = [...similarPairs.values()]
    .filter((p) => batchKeys.has(p.keys[0]) || batchKeys.has(p.keys[1]))
    .map((p) => p.text);

  mkdirSync(ioDir, { recursive: true });
  writeFileSync(
    instructionPath,
    `# Agent Task: Validate Dictionary Entries (Report Only)

## Mode
Handled by the **dictionary-validator** agent. You have only the read and write tools; every other tool is denied. Do not inspect the repository — the tables below are all the context you need.

## Role
You are a Thai localization reviewer for a Japanese/English → Thai novel glossary. Review every dictionary entry below (key, Thai translations, Thai description) and report problems. **Report only — never edit the dictionary.**

## What to look for
1. **Not Thai / bad characters:** Japanese, English, or other-script characters where Thai text belongs; invalid symbols; Thai/Latin glued together without a space.
2. **Unreadable or non-human Thai:** garbled words, broken vowels/tone marks, invented words, machine noise, or Thai no reader could pronounce.
3. **Inconsistent transliterations (important):** the same name or term rendered differently across entries (e.g. \`แรบบิท\` vs \`ราบบิท\`). Check the similar-transliterations section below too. Report both spellings and the single recommended form.
4. **Names must look like names (priority):** character, place, skill and class names should read like proper Thai transliterations — not a sentence, not a leftover description, correct register/gender, consistent across every entry sharing the name. Flag names that are weird, unpronounceable, or not name-like.
5. **Translation quality:** wrong or overly literal meaning vs the description, unnatural Thai, inconsistent terminology (skills, classes, titles), missing or contradictory variants.

## Output
Use the Write tool to overwrite \`.temp/output.txt\` with markdown bullet lines, one per problem:

- \`<key>\` → "<translation>" — <problem>; suggested: "<fix>"

Report only real problems. If this batch is clean, write exactly \`(none)\`. Do NOT output the report in chat.

## Entries (batch ${index + 1}/${batches.length})
| Key | Translations | Description | Flag |
| :--- | :--- | :--- | :--- |
${batch.map(rowFor).join("\n")}
${
  batchPairs.length > 0
    ? `\n## Similar transliterations in this batch\n${batchPairs.join("\n")}\n`
    : ""
}`,
  );

  writeFileSync(outputPath, "(empty)");
  try {
    execSync(
      `opencode run "Validate dictionary entries (report only)" --auto --model ${model} --agent dictionary-validator`,
      {
        cwd: appRoot,
        stdio: "inherit",
        timeout: 1000 * 60 * 10,
        killSignal: "SIGKILL",
      },
    );
  } catch (err) {
    Logger.warn(
      `Batch ${index + 1} run failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let output = "";
  try {
    output = readFileSync(outputPath, "utf-8").trim();
  } catch {
    /* agent wrote no output */
  }
  rmSync(instructionPath, { force: true });
  rmSync(outputPath, { force: true });

  if (!output || output === "(empty)") {
    Logger.warn(`Batch ${index + 1}: agent produced no report.`);
    continue;
  }
  if (output === "(none)") {
    Logger.info(`Batch ${index + 1}: clean.`);
    continue;
  }
  findings.push(`## Batch ${index + 1}\n\n${output}`);
}

const reportLines = [
  "# Dictionary Validation Report",
  "",
  `- Title: ${titleId}`,
  `- Candidates: ${candidates.size}`,
  `- Similar transliteration pairs: ${similarPairs.size}`,
  "",
  "## Deterministic findings",
  "",
  ...(deterministic.length > 0
    ? [
        "| Key | Translations | Flags |",
        "| :--- | :--- | :--- |",
        ...deterministic.map(
          (c) =>
            `| ${esc(c.key)} | ${esc(c.translations.join(" / "))} | ${esc(c.reason)} |`,
        ),
      ]
    : ["None."]),
  "",
  "## Similar transliteration pairs",
  "",
  ...(similarPairs.size > 0
    ? [...similarPairs.values()].map((p) => p.text)
    : ["None."]),
  "",
  "## AI review",
  "",
  ...(findings.length > 0 ? findings : ["No issues reported."]),
];

writeFileSync(reportPath, reportLines.join("\n") + "\n", "utf-8");
Logger.info(`Report written to ${reportPath}`);

if (findings.length > 0) {
  Logger.error(`Dictionary issues reported in ${findings.length} batch(es).`);
  process.exitCode = 1;
} else {
  Logger.done("No dictionary issues reported.");
}
