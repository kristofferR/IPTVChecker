import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "@babel/core";
import { LOCALES, type LocaleCode, t } from "../src/i18n";
import en from "../src/i18n/en";
import { LANGUAGE_SUGGESTION_COPY } from "../src/i18n/suggestions";
import type { Message } from "../src/i18n/types";

type Tree = { readonly [key: string]: Message | Tree | undefined };

function messages(tree: Tree, prefix = "", into = new Map<string, Message>()) {
  for (const [key, value] of Object.entries(tree)) {
    if (value === undefined) continue;
    if (typeof value === "string" || "other" in value)
      into.set(`${prefix}${key}`, value as Message);
    else messages(value as Tree, `${prefix}${key}.`, into);
  }
  return into;
}

function placeholders(message: Message): string[] {
  const texts = typeof message === "string" ? [message] : Object.values(message);
  return [
    ...new Set(texts.flatMap((text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))),
  ].sort();
}

const english = messages(en);

describe("t", () => {
  test("fills placeholders and picks English plurals", () => {
    expect(t("common.channels", { count: 1 })).toBe("1 channel");
    expect(t("common.channels", { count: 1200 })).toBe("1,200 channels");
  });

  test("LANGUAGE_SUGGESTION_COPY covers every locale and matches English", () => {
    expect(Object.keys(LANGUAGE_SUGGESTION_COPY).sort()).toEqual(Object.keys(LOCALES).sort());
    expect(LANGUAGE_SUGGESTION_COPY.en).toEqual({
      available: en.languagePrompt.available,
      switchTo: en.languagePrompt.switchTo,
    });
  });

  test("has zero module-scope t()/tRich() calls across src/ (enables parallel startup)", () => {
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path, out);
        else if (path.endsWith(".ts") || path.endsWith(".tsx")) out.push(path);
      }
      return out;
    };

    const hits: Array<{ file: string; line: number; callee: string }> = [];
    for (const file of walk("src")) {
      const code = readFileSync(file, "utf8");
      if (!code.includes("i18n")) continue;
      const ast = parseSync(code, {
        filename: file,
        parserOpts: { plugins: ["typescript", "jsx"] },
      });
      if (!ast) continue;
      const visit = (node: unknown, insideFunction: boolean) => {
        if (!node || typeof node !== "object") return;
        const n = node as {
          type?: string;
          callee?: { type?: string; name?: string };
          loc?: { start?: { line?: number } };
        };
        const nextInside =
          insideFunction ||
          n.type === "FunctionDeclaration" ||
          n.type === "FunctionExpression" ||
          n.type === "ArrowFunctionExpression" ||
          n.type === "ClassMethod" ||
          n.type === "ObjectMethod";
        if (
          !nextInside &&
          n.type === "CallExpression" &&
          n.callee?.type === "Identifier" &&
          (n.callee.name === "t" || n.callee.name === "tRich")
        ) {
          hits.push({ file, line: n.loc?.start?.line ?? 0, callee: n.callee.name });
        }
        for (const value of Object.values(n)) {
          if (Array.isArray(value)) {
            for (const item of value) visit(item, nextInside);
          } else if (value && typeof value === "object" && "type" in value) {
            visit(value, nextInside);
          }
        }
      };
      visit(ast.program, false);
    }

    expect(hits).toEqual([]);
  });
});

describe.each(Object.keys(LOCALES).filter((code) => code !== "en"))("%s", async (code) => {
  const { default: translation } = await LOCALES[code as keyof typeof LOCALES].load();
  const translated = messages(translation as Tree);
  const categories = new Intl.PluralRules(code).resolvedOptions().pluralCategories;

  test("translates every message", () => {
    expect([...english.keys()].filter((key) => !translated.has(key))).toEqual([]);
  });

  test("matches LANGUAGE_SUGGESTION_COPY verbatim", () => {
    expect(LANGUAGE_SUGGESTION_COPY[code as LocaleCode]).toEqual({
      available: translated.get("languagePrompt.available") as string,
      switchTo: translated.get("languagePrompt.switchTo") as string,
    });
  });

  test("keeps placeholders and plural shape", () => {
    const problems: string[] = [];
    for (const [key, message] of translated) {
      const source = english.get(key);
      if (!source) continue;
      if (placeholders(message).join() !== placeholders(source).join()) {
        problems.push(`${key}: placeholders differ`);
      }
      if ((typeof message === "string") !== (typeof source === "string")) {
        problems.push(`${key}: plural mismatch`);
      } else if (typeof message !== "string") {
        const missing = categories.filter((category) => !(category in message));
        if (missing.length) problems.push(`${key}: missing ${missing.join(", ")}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
