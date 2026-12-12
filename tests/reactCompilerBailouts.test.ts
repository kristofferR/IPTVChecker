import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { transformSync } from "@babel/core";

describe("React Compiler bailout gate", () => {
  test("has zero avoidable compiler bailouts across App.tsx and src/components/*.tsx", () => {
    const files = [
      "src/App.tsx",
      ...readdirSync("src/components")
        .filter((file) => file.endsWith(".tsx"))
        .sort()
        .map((file) => join("src/components", file)),
    ];

    const avoidableBailouts: Array<{ file: string; line: number | null; reason: string }> = [];

    for (const file of files) {
      const code = readFileSync(file, "utf8");
      transformSync(code, {
        filename: file,
        babelrc: false,
        configFile: false,
        code: false,
        sourceMaps: false,
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [
          [
            "babel-plugin-react-compiler",
            {
              logger: {
                logEvent(
                  _filename: string,
                  event: {
                    kind: string;
                    detail?: {
                      category?: string;
                      reason?: string;
                      loc?: { start?: { line?: number } };
                      options?: {
                        category?: string;
                        reason?: string;
                        details?: Array<{ loc?: { start?: { line?: number } } }>;
                      };
                    };
                    fnLoc?: { start?: { line?: number } };
                  },
                ) {
                  if (event.kind !== "CompileError") return;
                  const category = event.detail?.category ?? event.detail?.options?.category;
                  // TanStack Virtual's useVirtualizer intentionally opts out via IncompatibleLibrary.
                  if (category === "IncompatibleLibrary") return;
                  avoidableBailouts.push({
                    file,
                    line:
                      event.detail?.loc?.start?.line ??
                      event.detail?.options?.details?.[0]?.loc?.start?.line ??
                      event.fnLoc?.start?.line ??
                      null,
                    reason: event.detail?.reason ?? event.detail?.options?.reason ?? "unknown",
                  });
                },
              },
            },
          ],
        ],
      });
    }

    expect(avoidableBailouts).toEqual([]);
  }, 30_000);
});
