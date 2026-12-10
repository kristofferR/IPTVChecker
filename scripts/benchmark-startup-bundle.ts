import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

interface ChunkInfo {
  file: string;
  rawBytes: number;
  gzipBytes: number;
  staticImports: string[];
}

function formatKB(bytes: number): string {
  return `${(bytes / 1000).toFixed(2)} kB`;
}

function parseStaticImports(code: string): string[] {
  const imports = new Set<string>();
  const re = /(?:from|import)\s*["'`]\.\/([^"'`]+\.js)["'`]/g;
  for (const match of code.matchAll(re)) {
    const file = match[1];
    if (file) imports.add(file);
  }
  return [...imports];
}

function parseDynamicImports(code: string): string[] {
  const imports = new Set<string>();
  const re = /["'`](?:assets\/|\.\/)([^"'`]+\.js)["'`]/g;
  for (const match of code.matchAll(re)) {
    const file = match[1];
    if (file) imports.add(file);
  }
  return [...imports];
}

function collectGraph(roots: string[], chunks: Map<string, ChunkInfo>): ChunkInfo[] {
  const visited = new Set<string>();
  const queue = [...roots];
  const result: ChunkInfo[] = [];

  while (queue.length > 0) {
    const file = queue.shift();
    if (!file || visited.has(file)) continue;
    const chunk = chunks.get(file);
    if (!chunk) continue;
    visited.add(file);
    result.push(chunk);
    for (const dep of chunk.staticImports) {
      if (!visited.has(dep)) queue.push(dep);
    }
  }

  return result.sort((a, b) => b.rawBytes - a.rawBytes);
}

async function measureReactFloor(): Promise<{ rawBytes: number; gzipBytes: number }> {
  const build = await Bun.build({
    entrypoints: [
      "node_modules/react/index.js",
      "node_modules/react/jsx-runtime.js",
      "node_modules/react-dom/client.js",
    ],
    minify: true,
    splitting: true,
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  let rawBytes = 0;
  let gzipBytes = 0;
  for (const output of build.outputs) {
    const buf = new Uint8Array(await output.arrayBuffer());
    rawBytes += buf.length;
    gzipBytes += gzipSync(buf, { level: 9 }).length;
  }
  return { rawBytes, gzipBytes };
}

const LOCALE_CHUNK_RE = /^(ar|de|es|fa|fr|id|it|pl|pt-BR|ru|tr|uk|vi|zh-CN)-[^.]+\.js$/;

async function main() {
  const skipBuild = process.argv.includes("--skip-build");
  const asJson = process.argv.includes("--json");

  let buildMs = 0;
  let transformedModules: number | null = null;

  if (!skipBuild) {
    const start = performance.now();
    const proc = Bun.spawn(["bun", "run", "build"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    buildMs = Math.round(performance.now() - start);
    if (exitCode !== 0) {
      console.error(stdout);
      console.error(stderr);
      process.exit(exitCode);
    }
    const modMatch = stdout.match(/(\d+)\s+modules transformed/);
    if (modMatch?.[1]) {
      transformedModules = Number.parseInt(modMatch[1], 10);
    }
  }

  const distDir = join(process.cwd(), "dist");
  const assetsDir = join(distDir, "assets");
  const indexHtml = readFileSync(join(distDir, "index.html"), "utf8");

  const entryMatch = indexHtml.match(/<script[^>]+src="\/assets\/([^"]+\.js)"/);
  if (!entryMatch?.[1]) {
    throw new Error("Could not locate entry script in dist/index.html");
  }
  const entryChunkFile = entryMatch[1];

  const cssMatch = indexHtml.match(/<link[^>]+rel="stylesheet"[^>]+href="\/assets\/([^"]+\.css)"/);
  const cssFile = cssMatch?.[1] ?? null;
  const cssBytes = cssFile ? readFileSync(join(assetsDir, cssFile)) : null;

  const chunks = new Map<string, ChunkInfo>();
  for (const file of readdirSync(assetsDir)) {
    if (!file.endsWith(".js")) continue;
    const content = readFileSync(join(assetsDir, file));
    const text = content.toString("utf8");
    chunks.set(file, {
      file,
      rawBytes: content.length,
      gzipBytes: gzipSync(content, { level: 9 }).length,
      staticImports: parseStaticImports(text),
    });
  }

  const entryCode = readFileSync(join(assetsDir, entryChunkFile), "utf8");
  const entryDynamicRefs = parseDynamicImports(entryCode);
  const appChunk = entryDynamicRefs.find((file) => /^App-[^.]+\.js$/.test(file));
  const errorBoundaryChunk = entryDynamicRefs.find((file) =>
    /^ErrorBoundary-[^.]+\.js$/.test(file),
  );
  const settingsChunk = entryDynamicRefs.find((file) => /^SettingsWindow-[^.]+\.js$/.test(file));
  const logChunk = entryDynamicRefs.find((file) => /^LogWindow-[^.]+\.js$/.test(file));
  const suggestionsChunk = entryDynamicRefs.find((file) => /^suggestions-[^.]+\.js$/.test(file));

  const mainRoots = [entryChunkFile];
  if (errorBoundaryChunk) mainRoots.push(errorBoundaryChunk);
  if (appChunk) mainRoots.push(appChunk);

  const coldStartChunks = collectGraph(mainRoots, chunks);
  const coldStartSet = new Set(coldStartChunks.map((c) => c.file));
  const deferredChunks = [...chunks.values()]
    .filter((c) => !coldStartSet.has(c.file))
    .sort((a, b) => b.rawBytes - a.rawBytes);

  const totalColdEnRaw = coldStartChunks.reduce((sum, c) => sum + c.rawBytes, 0);
  const totalColdEnGzip = coldStartChunks.reduce((sum, c) => sum + c.gzipBytes, 0);

  // Measure locale-specific blocking totals (English baseline + each locale catalog chunk).
  const localeChunks = new Map<string, ChunkInfo>();
  for (const chunk of chunks.values()) {
    const match = chunk.file.match(LOCALE_CHUNK_RE);
    if (match?.[1]) {
      localeChunks.set(match[1], chunk);
    }
  }
  const localeTotals: Record<
    string,
    {
      rawBytes: number;
      gzipBytes: number;
      localeChunkRawBytes: number;
      localeChunkGzipBytes: number;
    }
  > = {
    en: {
      rawBytes: totalColdEnRaw,
      gzipBytes: totalColdEnGzip,
      localeChunkRawBytes: 0,
      localeChunkGzipBytes: 0,
    },
  };
  for (const [code, localeChunk] of [...localeChunks.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const graph = collectGraph([...mainRoots, localeChunk.file], chunks);
    localeTotals[code] = {
      rawBytes: graph.reduce((sum, c) => sum + c.rawBytes, 0),
      gzipBytes: graph.reduce((sum, c) => sum + c.gzipBytes, 0),
      localeChunkRawBytes: localeChunk.rawBytes,
      localeChunkGzipBytes: localeChunk.gzipBytes,
    };
  }

  const suggestionsInfo = suggestionsChunk ? (chunks.get(suggestionsChunk) ?? null) : null;
  const reactFloor = await measureReactFloor();
  const nonReactEstimateRaw = Math.max(0, totalColdEnRaw - reactFloor.rawBytes);
  const nonReactEstimateGzip = Math.max(0, totalColdEnGzip - reactFloor.gzipBytes);

  const settingsGraph = settingsChunk ? collectGraph([entryChunkFile, settingsChunk], chunks) : [];
  const logGraph = logChunk ? collectGraph([entryChunkFile, logChunk], chunks) : [];

  const summary = {
    buildMs,
    transformedModules,
    css:
      cssFile && cssBytes
        ? {
            file: cssFile,
            rawBytes: cssBytes.length,
            gzipBytes: gzipSync(cssBytes, { level: 9 }).length,
          }
        : null,
    cold_start_en_js: {
      roots: mainRoots,
      chunkCount: coldStartChunks.length,
      totalRawBytes: totalColdEnRaw,
      totalGzipBytes: totalColdEnGzip,
      reactRuntimeBaselineRawBytes: reactFloor.rawBytes,
      reactRuntimeBaselineGzipBytes: reactFloor.gzipBytes,
      non_react_js_estimate: {
        rawBytes: nonReactEstimateRaw,
        gzipBytes: nonReactEstimateGzip,
        note: "Estimated by subtracting standalone Bun-bundled React+ReactDOM production size from cold_start_en_js total.",
      },
      chunks: coldStartChunks.map((c) => ({
        file: c.file,
        rawBytes: c.rawBytes,
        gzipBytes: c.gzipBytes,
      })),
    },
    cold_start_by_locale_js: localeTotals,
    first_run_suggestion_chunk: suggestionsInfo
      ? {
          file: suggestionsInfo.file,
          rawBytes: suggestionsInfo.rawBytes,
          gzipBytes: suggestionsInfo.gzipBytes,
        }
      : null,
    secondaryWindows: {
      settingsRawBytes: settingsGraph.reduce((s, c) => s + c.rawBytes, 0),
      settingsGzipBytes: settingsGraph.reduce((s, c) => s + c.gzipBytes, 0),
      logRawBytes: logGraph.reduce((s, c) => s + c.rawBytes, 0),
      logGzipBytes: logGraph.reduce((s, c) => s + c.gzipBytes, 0),
    },
    deferredChunkCount: deferredChunks.length,
    deferredTotalRawBytes: deferredChunks.reduce((s, c) => s + c.rawBytes, 0),
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log("=== Startup Bundle Benchmark ===");
  if (!skipBuild) {
    console.log(`Build time:                  ${(buildMs / 1000).toFixed(2)}s`);
    console.log(`Transformed modules:         ${transformedModules ?? "unknown"}`);
  }
  console.log(
    `cold_start_en_js total:      ${formatKB(totalColdEnRaw)} raw | ${formatKB(totalColdEnGzip)} gzip (${coldStartChunks.length} chunks)`,
  );
  console.log(
    `React runtime baseline (Bun): ${formatKB(reactFloor.rawBytes)} raw | ${formatKB(reactFloor.gzipBytes)} gzip`,
  );
  console.log(
    `non_react_js_estimate (en):  ${formatKB(nonReactEstimateRaw)} raw | ${formatKB(nonReactEstimateGzip)} gzip`,
  );
  if (suggestionsInfo) {
    console.log(
      `First-run suggestion chunk:  ${formatKB(suggestionsInfo.rawBytes)} raw | ${formatKB(suggestionsInfo.gzipBytes)} gzip (${suggestionsInfo.file})`,
    );
  }
  if (summary.css) {
    console.log(
      `Initial CSS:                 ${formatKB(summary.css.rawBytes)} raw | ${formatKB(summary.css.gzipBytes)} gzip (${summary.css.file})`,
    );
  }
  console.log(
    `SettingsWindow JS (en):      ${formatKB(summary.secondaryWindows.settingsRawBytes)} raw | ${formatKB(summary.secondaryWindows.settingsGzipBytes)} gzip`,
  );
  console.log(
    `LogWindow JS (en):           ${formatKB(summary.secondaryWindows.logRawBytes)} raw | ${formatKB(summary.secondaryWindows.logGzipBytes)} gzip`,
  );

  console.log("\nCold-start blocking JS by launch locale (from Vite output):");
  for (const code of ["en", "zh-CN", "de", "es", "fr", "ar", "ru"]) {
    const entry = localeTotals[code];
    if (!entry) continue;
    const extra =
      entry.localeChunkRawBytes > 0
        ? ` (+${formatKB(entry.localeChunkRawBytes)} / +${formatKB(entry.localeChunkGzipBytes)} locale)`
        : " (English baseline)";
    console.log(
      `  ${code.padEnd(7)} ${formatKB(entry.rawBytes).padStart(10)} raw | ${formatKB(entry.gzipBytes).padStart(10)} gzip${extra}`,
    );
  }

  console.log("\nCold-start chunks (main window, en):");
  for (const chunk of coldStartChunks) {
    console.log(
      `  ${chunk.file.padEnd(42)} ${formatKB(chunk.rawBytes).padStart(10)} raw | ${formatKB(chunk.gzipBytes).padStart(10)} gzip`,
    );
  }

  console.log(`\nDeferred chunks (${deferredChunks.length} total, top 15 by size):`);
  for (const chunk of deferredChunks.slice(0, 15)) {
    console.log(
      `  ${chunk.file.padEnd(42)} ${formatKB(chunk.rawBytes).padStart(10)} raw | ${formatKB(chunk.gzipBytes).padStart(10)} gzip`,
    );
  }
}

await main();
