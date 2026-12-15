import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

const LANG_BY_EXT = {
  ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx", ".ts": "ts", ".tsx": "tsx",
  ".css": "css", ".scss": "scss", ".sql": "sql", ".html": "html", ".htm": "html",
  ".json": "json", ".yml": "yaml", ".yaml": "yaml", ".md": "markdown", ".sh": "bash",
  ".py": "python", ".java": "java", ".example": "dotenv", ".sample": "dotenv", ".template": "dotenv"
};
const SECRET_ENV_PATTERN = /^\.env(?:\..+)?$/i;
const SAFE_ENV_SUFFIXES = new Set([".example", ".sample", ".template"]);

function isSecretEnvPath(relPath) {
  const name = path.posix.basename(relPath).toLowerCase();
  if (!SECRET_ENV_PATTERN.test(name)) return false;
  const suffix = name.slice(".env".length);
  return suffix === "" || !SAFE_ENV_SUFFIXES.has(suffix);
}

function getFenceLang(relPath) {
  const base = path.basename(relPath).toLowerCase();
  if (base.startsWith(".env")) return "dotenv";
  if (base === "dockerfile") return "dockerfile";
  return LANG_BY_EXT[path.extname(relPath).toLowerCase()] ?? "text";
}

function getGitCommit(rootDir) {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return "";
  }
}

function formatWithLineNumbers(content, startLine = 1, endLine = null) {
  const lines = String(content).split(/\r?\n/);
  const from = Math.max(1, startLine);
  const to = endLine == null ? lines.length : Math.min(lines.length, endLine);
  const slice = lines.slice(from - 1, to);
  const pad = Math.max(3, String(to).length);
  return {
    from, to, lineCount: slice.length,
    text: slice.map((line, index) => `${String(from + index).padStart(pad, "0")} | ${line}`).join("\n")
  };
}

function estimateTokens(text) {
  return Math.ceil(String(text ?? "").length / 4);
}

function cleanRelativePath(input) {
  const normalized = String(input).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
  if (!normalized || normalized === "." || normalized.split("/").some((part) => part === "..")) {
    if (normalized === "") return "";
    throw new Error(`Ruta fuera del proyecto o no válida: ${input}`);
  }
  return normalized;
}

function parseTargetSpec(rawTarget) {
  const clean = String(rawTarget).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
  const match = clean.match(/^(.*):(\d+)-(\d+)$/);
  if (!match) return { targetPath: clean, startLine: null, endLine: null };
  const startLine = Number(match[2]);
  const endLine = Number(match[3]);
  if (startLine < 1 || endLine < startLine) throw new Error(`Rango de líneas no válido: ${rawTarget}`);
  return { targetPath: cleanRelativePath(match[1]), startLine, endLine };
}

function isTypeOrContractFile(relPath, info) {
  const lower = relPath.toLowerCase();
  return lower.includes("/types/") || lower.endsWith(".d.ts") ||
    /(?:^|\/)(?:types?|interfaces?|contracts?|schemas?)\.[tj]sx?$/.test(lower) ||
    Boolean(info?.hasTypes);
}

function resolveOutPath(rootDir, outFile) {
  return path.isAbsolute(outFile) ? outFile : path.join(rootDir, outFile);
}

export function exportPack(analysis, rawTargets, { outFile = "map/PACK_contexto.md", includeDeps = true } = {}) {
  const { rootDir, projectName, files } = analysis.scan;
  const fileMap = new Map(files.map((file) => [file.relPath, file]));
  const selectedEntries = [];
  const selectedKeys = new Set();
  const skipped = [];

  for (const raw of rawTargets) {
    const { targetPath, startLine, endLine } = parseTargetSpec(raw);
    if (isSecretEnvPath(targetPath)) {
      skipped.push(`${targetPath} (bloqueado: .env real)`);
      continue;
    }
    if (fileMap.has(targetPath)) {
      const file = fileMap.get(targetPath);
      if (file.isSecretEnv || !file.isPackable) {
        skipped.push(`${targetPath} (bloqueado: archivo secreto, binario o no textual)`);
        continue;
      }
      if (startLine && endLine > file.lines) throw new Error(`El rango excede ${targetPath} (${file.lines} líneas).`);
      const key = `${targetPath}:${startLine ?? ""}-${endLine ?? ""}`;
      if (!selectedKeys.has(key)) {
        selectedKeys.add(key);
        selectedEntries.push({ file, startLine, endLine });
      }
      continue;
    }
    const matchingFiles = files.filter((file) =>
      targetPath === "" || file.relPath.startsWith(`${targetPath}/`)
    );
    if (!matchingFiles.length) {
      skipped.push(`${raw} (no encontrado)`);
      continue;
    }
    for (const file of matchingFiles) {
      if (isSecretEnvPath(file.relPath) || file.isSecretEnv) {
        skipped.push(`${file.relPath} (bloqueado: .env real)`);
        continue;
      }
      if (!file.isPackable) continue;
      const key = `${file.relPath}:-`;
      if (!selectedKeys.has(key)) {
        selectedKeys.add(key);
        selectedEntries.push({ file, startLine: null, endLine: null });
      }
    }
  }
  if (!selectedEntries.length) {
    throw new Error(`No se pudo empaquetar ningún archivo válido. Revisados: ${rawTargets.join(", ")}`);
  }

  const selectedPaths = new Set(selectedEntries.map(({ file }) => file.relPath));
  const callersSummary = [];
  const autoDepFiles = new Map();
  const touchedRoutes = new Set();
  const touchedEnv = new Set();
  for (const { file } of selectedEntries) {
    const info = analysis.codeFiles.get(file.relPath);
    if (!info) continue;
    for (const route of info.routes) touchedRoutes.add(`${file.relPath} -> ${route}`);
    for (const env of info.envVars) touchedEnv.add(env.name);
    const callers = analysis.reverseDeps.get(file.relPath) ?? [];
    if (callers.length) callersSummary.push({
      target: file.relPath,
      callers: callers.map((caller) => `\`${caller.from}:${caller.line}\``)
    });
    if (!includeDeps) continue;
    for (const imported of info.imports) {
      if (selectedPaths.has(imported.to) || autoDepFiles.has(imported.to)) continue;
      const depFile = fileMap.get(imported.to);
      const depInfo = analysis.codeFiles.get(imported.to);
      if (depFile?.isPackable && !isSecretEnvPath(imported.to) &&
          (imported.isTypeOnly || isTypeOrContractFile(imported.to, depInfo))) {
        autoDepFiles.set(imported.to, depFile);
      }
    }
  }

  const sections = [];
  let totalLines = 0;
  for (const { file, startLine, endLine } of selectedEntries) {
    const formatted = formatWithLineNumbers(file.content, startLine ?? 1, endLine);
    totalLines += formatted.lineCount;
    const range = startLine ? ` (L${formatted.from}-L${formatted.to})` : ` (${file.lines}L)`;
    sections.push(
      `### \`${file.relPath}\`${range}`, `\`\`\`${getFenceLang(file.relPath)}`,
      formatted.text, "```", ""
    );
  }
  if (autoDepFiles.size) {
    sections.push("## Contexto de 1 salto — Tipos / Contratos importados", "");
    for (const [relPath, file] of autoDepFiles) {
      const formatted = formatWithLineNumbers(file.content);
      totalLines += formatted.lineCount;
      sections.push(
        `### \`${relPath}\` (${file.lines}L — auto-incluido)`,
        `\`\`\`${getFenceLang(relPath)}`, formatted.text, "```", ""
      );
    }
  }

  const generatedAt = new Date().toISOString();
  const commit = getGitCommit(rootDir);
  const buildDocument = (tokenCount) => {
    const header = [
      `# Pack de Contexto IA: ${projectName}`, "",
      `- **Generado:** ${generatedAt}`,
      `- **Commit:** ${commit || "No disponible"}`,
      `- **Archivos incluidos:** ${selectedEntries.length} pedidos + ${autoDepFiles.size} contratos/tipos auto-adjuntados`,
      `- **Líneas empaquetadas:** ${totalLines}`,
      `- **Tokens estimados:** ~${tokenCount.toLocaleString("en-US")}`, ""
    ];
    if (skipped.length) header.push("### Omitidos", ...skipped.map((item) => `- ${item}`), "");
    header.push("## Anti-desvío (Callers y Contratos afectados)", "");
    if (callersSummary.length) {
      header.push("**Quién importa estos archivos (NO romper):**");
      for (const item of callersSummary) header.push(`- \`${item.target}\` ← ${item.callers.join(", ")}`);
      header.push("");
    } else header.push("- Ningún archivo interno importa directamente los archivos seleccionados.", "");
    if (touchedRoutes.size) header.push("**Rutas HTTP tocadas:**", ...[...touchedRoutes].map((route) => `- \`${route}\``), "");
    if (touchedEnv.size) header.push(
      `**Variables de entorno referenciadas:** ${[...touchedEnv].sort().map((name) => `\`${name}\``).join(", ")}`, ""
    );
    header.push("## Código fuente numerado", "");
    return [...header, ...sections].join("\n");
  };
  const draft = buildDocument(0);
  const tokensEst = estimateTokens(draft);
  const output = buildDocument(tokensEst);
  const outPath = resolveOutPath(rootDir, outFile);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${output}\n`, "utf8");
  return { outPath, filesCount: selectedEntries.length, autoDepsCount: autoDepFiles.size, totalLines, tokensEst, skipped };
}

export function exportDiff(analysis, { outFile = "map/DIFF_ia.md", stagedOnly = false } = {}) {
  const { rootDir, projectName } = analysis.scan;
  const runGit = (args) => {
    try {
      return execFileSync("git", args, {
        cwd: rootDir, encoding: "utf8", maxBuffer: 10 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
    } catch {
      return "";
    }
  };
  const statusShort = runGit(["status", "-s"]);
  const diffStaged = runGit(["diff", "--cached"]);
  const diffUnstaged = stagedOnly ? "" : runGit(["diff"]);
  const untrackedFiles = (stagedOnly ? "" : runGit(["ls-files", "--others", "--exclude-standard"]))
    .split(/\r?\n/)
    .map((file) => file.trim())
    .filter((file) => file && !file.startsWith("map/") && !isSecretEnvPath(file));
  const changedPaths = statusShort.split(/\r?\n/)
    .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
    .filter((file) => file && !isSecretEnvPath(file));
  const affectedCallers = [];
  for (const relPath of changedPaths) {
    const callers = analysis.reverseDeps.get(relPath);
    if (callers?.length) {
      affectedCallers.push(`- \`${relPath}\` ← ${callers.map((caller) => `\`${caller.from}:${caller.line}\``).join(", ")}`);
    }
  }
  const sections = ["## `git status -s`", "```text", statusShort || "(árbol limpio)", "```", ""];
  if (affectedCallers.length) sections.push("## Callers potencialmente impactados por este diff", ...affectedCallers, "");
  if (diffStaged) sections.push("## Diff en staging (`git diff --cached`)", "```diff", diffStaged, "```", "");
  if (diffUnstaged) sections.push("## Diff sin stage (`git diff`)", "```diff", diffUnstaged, "```", "");
  if (!diffStaged && !diffUnstaged) sections.push("## Diff", "_Sin cambios en archivos rastreados por Git._", "");
  if (untrackedFiles.length) {
    sections.push("## Archivos nuevos (untracked)", "");
    for (const relPath of untrackedFiles) {
      const absolute = path.join(rootDir, relPath);
      const stat = fs.statSync(absolute);
      if (stat.size > 200_000) {
        sections.push(`### \`${relPath}\` _(omitido: ${stat.size} bytes)_`, "");
        continue;
      }
      const content = fs.readFileSync(absolute, "utf8");
      const formatted = formatWithLineNumbers(content);
      sections.push(
        `### \`${relPath}\` (${formatted.lineCount}L — nuevo)`,
        `\`\`\`${getFenceLang(relPath)}`, formatted.text, "```", ""
      );
    }
  }
  const generatedAt = new Date().toISOString();
  const commit = getGitCommit(rootDir);
  const body = sections.join("\n");
  const tokensEst = estimateTokens(body);
  const markdown = [
    `# Auditoría de Diff IA: ${projectName}`, "",
    `- **Generado:** ${generatedAt}`,
    `- **Commit base:** ${commit || "No disponible"}`,
    `- **Archivos tocados:** ${changedPaths.length}`,
    `- **Nuevos incluidos:** ${untrackedFiles.length}`,
    `- **Tokens estimados:** ~${tokensEst.toLocaleString("en-US")}`, "", body
  ].join("\n");
  const outPath = resolveOutPath(rootDir, outFile);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${markdown}\n`, "utf8");
  return { outPath, changedCount: changedPaths.length, untrackedCount: untrackedFiles.length, tokensEst };
}

export function inspectSymbols(analysis, targetArg) {
  const relPath = cleanRelativePath(targetArg);
  const info = analysis.codeFiles.get(relPath);
  if (!info) throw new Error(`No encontré el archivo de código: ${relPath}`);
  return {
    relPath, lines: info.lines, symbols: info.symbols, routes: info.routeDetails,
    callers: analysis.reverseDeps.get(relPath) ?? []
  };
}

export function exportSurgicalSlice(analysis, targetArg, selector, { contextLines = 5 } = {}) {
  const { rootDir, files } = analysis.scan;
  const relPath = cleanRelativePath(targetArg);
  const info = analysis.codeFiles.get(relPath);
  const file = files.find((item) => item.relPath === relPath);
  if (!file?.isPackable || isSecretEnvPath(relPath)) throw new Error(`No encontré el archivo: ${relPath}`);
  const context = Math.max(0, Math.floor(contextLines));
  let startLine = 1;
  let endLine = file.lines;
  let label = String(selector);
  const rangeMatch = label.match(/^(\d+)-(\d+)$/);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    if (start < 1 || end < start || end > file.lines) throw new Error(`Rango no válido para ${relPath}: ${label}`);
    startLine = Math.max(1, start - context);
    endLine = Math.min(file.lines, end + context);
  } else if (info) {
    const symbol = info.symbols.find((item) => item.name === label) ??
      info.symbols.find((item) => item.name.toLowerCase().includes(label.toLowerCase()));
    if (!symbol) {
      const available = info.symbols.map((item) => `${item.name} (L${item.startLine}-L${item.endLine})`).join(", ");
      throw new Error(`No encontré el símbolo "${label}" en ${relPath}. Disponibles: ${available || "ninguno"}`);
    }
    label = `${symbol.kind} ${symbol.name} (L${symbol.startLine}-L${symbol.endLine})`;
    startLine = Math.max(1, symbol.startLine - context);
    endLine = Math.min(file.lines, symbol.endLine + context);
  } else throw new Error(`No hay símbolos analizados para ${relPath}; indica un rango de líneas.`);

  const formatted = formatWithLineNumbers(file.content, startLine, endLine);
  const callers = analysis.reverseDeps.get(relPath) ?? [];
  const markdown = [
    `# Cirugía de Código: \`${relPath}\` → ${label}`, "",
    `- **Ventana extraída:** L${formatted.from}-L${formatted.to} de ${file.lines} líneas (±${context} contexto)`,
    `- **Imports internos:** ${info?.imports.map((item) => `\`${item.to}\``).join(", ") || "Ninguno"}`,
    `- **Callers:** ${callers.map((item) => `\`${item.from}:${item.line}\``).join(", ") || "Ninguno"}`,
    "", `\`\`\`${getFenceLang(relPath)}`, formatted.text, "```"
  ].join("\n");
  const slug = `${path.basename(relPath)}_${String(selector)}`.replace(/[^a-zA-Z0-9]+/g, "_");
  const outPath = path.join(rootDir, "map", `CIRUGIA_${slug}.md`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${markdown}\n`, "utf8");
  return { outPath, label, from: formatted.from, to: formatted.to, tokensEst: estimateTokens(markdown) };
}

function assertInsideRoot(rootDir, relPath) {
  const absolute = path.resolve(rootDir, relPath);
  const relative = path.relative(path.resolve(rootDir), absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`No se permite modificar una ruta fuera del proyecto: ${relPath}`);
  }
  if (isSecretEnvPath(relPath)) throw new Error(`No se permite modificar archivos .env reales: ${relPath}`);
  return absolute;
}

function findUnique(text, needle, label, changeNumber, relPath) {
  if (!needle) throw new Error(`Cambio #${changeNumber} (${relPath}): ${label} no puede estar vacío.`);
  const first = text.indexOf(needle);
  if (first === -1) throw new Error(`Cambio #${changeNumber} (${relPath}): no se encontró ${label} exacto.`);
  if (text.indexOf(needle, first + 1) !== -1) {
    throw new Error(`Cambio #${changeNumber} (${relPath}): ${label} aparece más de una vez; hazlo más específico.`);
  }
  return first;
}

export function applySurgicalPatch(rootDir, patchFileArg, { dryRun = false } = {}) {
  const patchPath = path.isAbsolute(patchFileArg) ? patchFileArg : path.join(rootDir, patchFileArg);
  if (!fs.existsSync(patchPath)) throw new Error(`No existe el archivo de parche: ${patchFileArg}`);
  const spec = JSON.parse(fs.readFileSync(patchPath, "utf8"));
  const changes = Array.isArray(spec.changes) ? spec.changes : [spec];
  if (!changes.length || changes.some((change) => !change || typeof change !== "object")) {
    throw new Error(`El parche debe contener cambios válidos.`);
  }

  const pendingWrites = new Map();
  const originalContents = new Map();
  const report = [];
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];
    if (typeof change.file !== "string" || !change.file) throw new Error(`Cambio #${index + 1}: falta la propiedad "file".`);
    const relPath = cleanRelativePath(change.file);
    const absolute = assertInsideRoot(rootDir, relPath);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      throw new Error(`Cambio #${index + 1}: el archivo no existe: ${relPath}`);
    }
    const current = pendingWrites.get(absolute) ?? fs.readFileSync(absolute, "utf8");
    if (!originalContents.has(absolute)) originalContents.set(absolute, current);
    let updated;
    if (typeof change.find === "string" && typeof change.replace === "string") {
      const indexOfMatch = findUnique(current, change.find, 'bloque "find"', index + 1, relPath);
      updated = current.slice(0, indexOfMatch) + change.replace + current.slice(indexOfMatch + change.find.length);
      report.push({
        file: relPath, action: "replace",
        deltaLines: change.replace.split(/\r?\n/).length - change.find.split(/\r?\n/).length
      });
    } else if (["insert_after", "insert_before"].includes(change.mode) &&
        typeof change.anchor === "string" && typeof change.content === "string") {
      const anchorIndex = findUnique(current, change.anchor, '"anchor"', index + 1, relPath);
      const insertAt = change.mode === "insert_after" ? anchorIndex + change.anchor.length : anchorIndex;
      updated = current.slice(0, insertAt) + change.content + current.slice(insertAt);
      report.push({ file: relPath, action: change.mode, deltaLines: change.content.split(/\r?\n/).length - 1 });
    } else {
      throw new Error(`Cambio #${index + 1} (${relPath}): usa { file, find, replace } o { file, mode, anchor, content }.`);
    }
    pendingWrites.set(absolute, updated);
  }

  if (!dryRun) {
    const staged = [];
    const committed = [];
    try {
      for (const [absolute, content] of pendingWrites) {
        const temporary = `${absolute}.escarabajo-${randomUUID()}.tmp`;
        fs.writeFileSync(temporary, content, { encoding: "utf8", flag: "wx" });
        staged.push({ absolute, temporary });
      }
      for (const item of staged) {
        fs.renameSync(item.temporary, item.absolute);
        committed.push(item.absolute);
      }
    } catch (error) {
      for (const item of staged) {
        if (fs.existsSync(item.temporary)) fs.rmSync(item.temporary, { force: true });
      }
      const rollbackErrors = [];
      for (const absolute of committed.reverse()) {
        try {
          const temporary = `${absolute}.escarabajo-${randomUUID()}.tmp`;
          fs.writeFileSync(temporary, originalContents.get(absolute), { encoding: "utf8", flag: "wx" });
          fs.renameSync(temporary, absolute);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length) {
        throw new AggregateError([error, ...rollbackErrors], "El parche falló y no se pudieron revertir todos los archivos.");
      }
      throw error;
    }
  }
  return {
    description: spec.description || path.basename(patchPath),
    dryRun, filesTouched: pendingWrites.size, report
  };
}
