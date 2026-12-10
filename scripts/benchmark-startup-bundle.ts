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

  const mainRoots = [entryChunkFile];
  if (errorBoundaryChunk) mainRoots.push(errorBoundaryChunk);
  if (appChunk) mainRoots.push(appChunk);

  const coldStartChunks = collectGraph(mainRoots, chunks);
  const coldStartSet = new Set(coldStartChunks.map((c) => c.file));
  const deferredChunks = [...chunks.values()]
    .filter((c) => !coldStartSet.has(c.file))
    .sort((a, b) => b.rawBytes - a.rawBytes);

  const totalColdRaw = coldStartChunks.reduce((sum, c) => sum + c.rawBytes, 0);
  const totalColdGzip = coldStartChunks.reduce((sum, c) => sum + c.gzipBytes, 0);

  const reactFloor = await measureReactFloor();
  const nonReactRaw = Math.max(0, totalColdRaw - reactFloor.rawBytes);
  const nonReactGzip = Math.max(0, totalColdGzip - reactFloor.gzipBytes);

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
    coldStart: {
      roots: mainRoots,
      chunkCount: coldStartChunks.length,
      totalRawBytes: totalColdRaw,
      totalGzipBytes: totalColdGzip,
      reactFloorRawBytes: reactFloor.rawBytes,
      reactFloorGzipBytes: reactFloor.gzipBytes,
      nonReactRawBytes: nonReactRaw,
      nonReactGzipBytes: nonReactGzip,
      chunks: coldStartChunks.map((c) => ({
        file: c.file,
        rawBytes: c.rawBytes,
        gzipBytes: c.gzipBytes,
      })),
    },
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
    console.log(`Build time:          ${(buildMs / 1000).toFixed(2)}s`);
    console.log(`Transformed modules: ${transformedModules ?? "unknown"}`);
  }
  console.log(
    `Cold-start JS total: ${formatKB(totalColdRaw)} raw | ${formatKB(totalColdGzip)} gzip (${coldStartChunks.length} chunks)`,
  );
  console.log(
    `React runtime floor: ${formatKB(reactFloor.rawBytes)} raw | ${formatKB(reactFloor.gzipBytes)} gzip`,
  );
  console.log(`Non-React cold JS:   ${formatKB(nonReactRaw)} raw | ${formatKB(nonReactGzip)} gzip`);
  if (summary.css) {
    console.log(
      `Initial CSS:         ${formatKB(summary.css.rawBytes)} raw | ${formatKB(summary.css.gzipBytes)} gzip (${summary.css.file})`,
    );
  }
  console.log(
    `SettingsWindow JS:   ${formatKB(summary.secondaryWindows.settingsRawBytes)} raw | ${formatKB(summary.secondaryWindows.settingsGzipBytes)} gzip`,
  );
  console.log(
    `LogWindow JS:        ${formatKB(summary.secondaryWindows.logRawBytes)} raw | ${formatKB(summary.secondaryWindows.logGzipBytes)} gzip`,
  );

  console.log("\nCold-start chunks (main window):");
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
