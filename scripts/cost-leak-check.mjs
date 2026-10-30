#!/usr/bin/env node
/**
 * Fails if private supplier costs or channel commissions appear in public output: the built export
 * (out/: HTML, JS, RSC payloads, JSON, XML) and every git-tracked text file of this PUBLIC repository.
 *
 *   node scripts/cost-leak-check.mjs [outDir]            out/ + git-tracked files
 *   node scripts/cost-leak-check.mjs [outDir] --no-git   out/ only
 *
 * The values come from the gitignored config/private/chania-tours-economics.json (vehicle and guide
 * rates, vehicle + guide combinations, per-guest admission/tasting costs, channel commissions); this
 * script contains none of them and masks them in its output. Without the private config it fails.
 *
 * False positives are avoided by context, not by dropping values:
 *   - rates of 100 or more only match as money: "€N", "N €", "N EUR", "N euro(s)", "EUR N", or as a
 *     config value (`minivan6: N`, `guideCents: N00`), or as cents (N00) next to a cost/cents word;
 *   - small per-guest amounts (e.g. single-digit or teens) only match as money within 80 characters
 *     of an admission/tasting/cost word, so prices, ages, durations and schedule data never match;
 *   - commission percentages only match next to "commission", "net rate" or a channel name;
 *   - ALLOWED_PUBLIC_FACTS lists published official prices that coincide with a private value
 *     (Ancient Aptera's official €10 / reduced €5 admission, which customers must be told). It only
 *     applies to per-guest amounts, and only when the official-price wording is in the same sentence
 *     or HTML text node as the match, so a nearby allowed sentence never hides a real leak.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { leakValues, loadConfig } from "./chania-economics.mjs";

const ROOT = join(import.meta.dirname, "..");
const ARGS = process.argv.slice(2);
const OUT = ARGS.find((a) => !a.startsWith("--")) ?? join(ROOT, "out");
const SCAN_GIT = !ARGS.includes("--no-git");

const TEXT_EXT = new Set([".html", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".json", ".txt", ".xml", ".md", ".css", ".sql", ".toml", ".jsonc", ".yml", ".yaml", ".sh", ".csv", ""]);
const GIT_SKIP = [/^package-lock\.json$/, /^config\/[^/]+\.example\.json$/, /^public\/images\//, /^image-sources\//];

/** Published official prices that equal a private value. Each needs a source and stays customer-facing. */
const ALLOWED_PUBLIC_FACTS = [
  { reason: "Ancient Aptera official admission (odysseus.culture.gr obj_id=15825)", near: /Aptera[^<>\n]{0,160}admission|admission[^<>\n]{0,160}Aptera|full ticket|reduced €5/i },
];

/** The sentence / text node around a match: bounded by tags, newlines, quotes or sentence ends. */
function sentenceAround(text, start, end) {
  const left = Math.max(text.lastIndexOf("<", start), text.lastIndexOf(">", start), text.lastIndexOf("\n", start), text.lastIndexOf('"', start - 1), text.lastIndexOf(". ", start));
  const ends = ["<", "\n", '"', ". "].map((c) => text.indexOf(c, end)).filter((i) => i >= 0);
  return text.slice(left + 1, ends.length ? Math.min(...ends) : text.length);
}

const COST_WORDS = /admission|entry|ticket|tasting|wine|honey|olive|per ?person|\/pp|\bpp\b|supplier|cost|net\b|rate|guide|vehicle|minivan|sprinter|transport/i;
const CENTS_WORDS = /cents|amount|cost|rate|price|net|guide|vehicle|minivan|sprinter/i;
const COMMISSION_WORDS = /commission|net rate|viator|getyourguide|\bgyg\b|\bota\b/i;

let values;
try {
  values = leakValues(loadConfig());
} catch (err) {
  console.error(`cost-leak-check: ${err.message}`);
  console.error("cost-leak-check: the private cost config is required to check for leaks; refusing to pass without it.");
  process.exit(1);
}

const esc = (n) => String(n).replace(".", "\\.");
const rules = [];
for (const [i, v] of values.distinctive.entries()) {
  const n = esc(v);
  rules.push({ id: `rate#${i + 1}`, re: new RegExp(`€\\s?${n}(?:[.,]00)?(?![\\d])|(?<![\\d.,])${n}(?:[.,]00)?\\s?(?:€|EUR\\b|euros?\\b)|EUR\\s?${n}(?![\\d])`, "gi") });
  rules.push({ id: `rate#${i + 1}-config`, re: new RegExp(`(?:minivan6|sprinter10|sprinter19|vehicle|guide\\w*|transport\\w*)["']?\\s*[:=]\\s*["']?${n}(?:00)?(?![\\d])`, "gi") });
  rules.push({ id: `rate#${i + 1}-cents`, re: new RegExp(`(?<![\\d.,])${n}00(?![\\d])`, "g"), context: CENTS_WORDS });
}
for (const [i, v] of values.small.entries()) {
  const n = esc(v);
  rules.push({ id: `per-guest#${i + 1}`, re: new RegExp(`€\\s?${n}(?:[.,]00)?(?![\\d.,])|(?<![\\d.,€])${n}(?:[.,]00)?\\s?(?:€|EUR\\b)`, "gi"), context: COST_WORDS, allowPublicFacts: true });
}
for (const [i, v] of values.percents.entries()) {
  const n = esc(v);
  rules.push({ id: `commission#${i + 1}`, re: new RegExp(`(?<![\\d.])${n}(?:\\.0)?\\s?%|0?\\.${String(v / 100).split(".")[1] ?? ""}(?![\\d])`, "g"), context: COMMISSION_WORDS });
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (TEXT_EXT.has(extname(name))) yield p;
  }
}

const findings = [];
function scan(label, text) {
  for (const rule of rules) {
    rule.re.lastIndex = 0;
    for (const m of text.matchAll(rule.re)) {
      const start = Math.max(0, m.index - 80);
      const window = text.slice(start, m.index + m[0].length + 80);
      if (rule.context && !rule.context.test(window)) continue;
      if (rule.allowPublicFacts && ALLOWED_PUBLIC_FACTS.some((a) => a.near.test(sentenceAround(text, m.index, m.index + m[0].length)))) continue;
      const line = text.slice(0, m.index).split("\n").length;
      const masked = window.replace(m[0], "▇▇▇").replace(/\s+/g, " ").trim();
      findings.push(`${label}:${line} [${rule.id}] …${masked}…`);
    }
  }
}

let files = 0;
if (existsSync(OUT)) {
  for (const f of walk(OUT)) {
    scan(`out${f.slice(OUT.length)}`, readFileSync(f, "utf8"));
    files += 1;
  }
} else {
  console.error(`cost-leak-check: no export at ${OUT}; build first (or pass an outDir).`);
  process.exit(1);
}
if (SCAN_GIT) {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  for (const rel of tracked) {
    if (GIT_SKIP.some((re) => re.test(rel)) || !TEXT_EXT.has(extname(rel)) || !existsSync(join(ROOT, rel))) continue;
    scan(rel, readFileSync(join(ROOT, rel), "utf8"));
    files += 1;
  }
}

if (findings.length) {
  console.error(`cost-leak-check FAILED: ${findings.length} possible private cost/commission value(s) in public output (values masked):`);
  for (const f of findings.slice(0, 200)) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  `cost-leak-check passed: ${files} files, ${values.distinctive.length} rates, ${values.small.length} per-guest amounts, ${values.percents.length} commission rates — none found in public output.`,
);
