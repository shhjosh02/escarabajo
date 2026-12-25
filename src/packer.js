// === BLOQUE 1: Seguridad, rutas y formato ===
// Empaqueta código y aplica cambios sin permitir que una ruta salga del proyecto.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "@babel/parser";
import { z } from "zod";
import { countTokens, DEFAULT_TOKEN_BUDGET, evaluateBudget } from "./tokens.js";
import { skeletonFile } from "./skeleton.js";

const SECRET_ENV = /^\.env(?:\..+)?$/i;
const SAFE_ENV = new Set([".example", ".sample", ".template"]);
const EXT_LANG = { ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx", ".ts": "ts", ".tsx": "tsx", ".py": "python", ".sql": "sql", ".cs": "csharp", ".java": "java" };
const ReplaceSchema = z.object({ file: z.string().min(1), find: z.string().min(1), replace: z.string() }).strict();
const InsertSchema = z.object({
  file: z.string().min(1), mode: z.enum(["insert_after", "insert_before"]),
  anchor: z.string().min(1), content: z.string()
}).strict();
const ChangeSchema = z.union([ReplaceSchema, InsertSchema]);
const PatchSchema = z.union([
  ChangeSchema,
  z.object({ description: z.string().optional(), changes: z.array(ChangeSchema).min(1) }).strict()
]);

// Convierte ruta relativa o absoluta interna a una ruta relativa segura.
export function cleanRelativePath(input, rootDir = process.cwd()) {
  const raw = String(input).replace(/\\/g, "/");
  if (raw.trim() === "") throw new Error(`Ruta fuera del proyecto o no válida: ${input}`);
  const root = path.resolve(rootDir);
  const absolute = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  if (absolute === root) return "";
  const relative = path.relative(root, absolute);
  if (relative === "") return "";
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Ruta fuera del proyecto o no válida: ${input}`);
  }
  const clean = relative.split(path.sep).join("/");
  const base = path.posix.basename(clean).toLowerCase();
  if (SECRET_ENV.test(base) && !SAFE_ENV.has(base.slice(4))) throw new Error(`No se permite acceder a archivos .env reales: ${clean}`);
  return clean;
}

// Da formato numerado para mantener ubicaciones precisas en los packs.
function numbered(content, from = 1, to = null) {
  const lines = String(content).split(/\r?\n/);
  const end = to ?? lines.length;
  return lines.slice(from - 1, end).map((line, index) => `${String(from + index).padStart(3, "0")} | ${line}`).join("\n");
}

// Evita que el contenido de una ruta secreta llegue al texto o al diff generado.
function isSecret(relPath) {
  const name = path.posix.basename(relPath).toLowerCase();
  return SECRET_ENV.test(name) && !SAFE_ENV.has(name.slice(4));
}

// === BLOQUE 2: Selección y armado de packs ===
// Convierte un argumento archivo:inicio-fin en sus partes y valida sus límites.
function parseTarget(raw, rootDir) {
  const match = String(raw).match(/^(.*):(\d+)-(\d+)$/);
  if (!match) return { relPath: cleanRelativePath(raw, rootDir), start: null, end: null };
  const start = Number(match[2]);
  const end = Number(match[3]);
  if (start < 1 || end < start) throw new Error(`Rango de líneas no válido: ${raw}`);
  return { relPath: cleanRelativePath(match[1], rootDir), start, end };
}

// Encuentra archivos solicitados y descarta cualquier archivo secreto o no textual.
function targetMatches(files, targetPath) {
  const direct = files.find((file) => file.relPath === targetPath);
  return { direct, matches: direct ? [direct] : files.filter((file) =>
    targetPath === "" || file.relPath.startsWith(`${targetPath}/`)
  ) };
}

// Añade un archivo validado al pack o conserva la razón por la que se omite.
function addPackFile(selected, skipped, file, target, direct) {
  if (isSecret(file.relPath) || file.isSecretEnv || !file.isPackable) {
    skipped.push(`${file.relPath} (bloqueado: secreto, binario o no textual)`);
    return;
  }
  if (target.end && target.end > file.lines) throw new Error(`El rango excede ${file.relPath} (${file.lines} líneas).`);
  const key = `${file.relPath}:${direct ? target.start ?? "" : ""}-${direct ? target.end ?? "" : ""}`;
  selected.set(key, { file, start: direct ? target.start : null, end: direct ? target.end : null });
}

// Resuelve cada argumento a archivos y deja constancia de los omitidos.
function selectPackFiles(analysis, targets) {
  const { files, rootDir } = analysis.scan;
  const selected = new Map();
  const skipped = [];
  for (const raw of targets) {
    const target = parseTarget(raw, rootDir);
    const { direct, matches } = targetMatches(files, target.relPath);
    if (!matches.length) skipped.push(`${raw} (no encontrado)`);
    for (const file of matches) addPackFile(selected, skipped, file, target, direct);
  }
  if (!selected.size) throw new Error(`No se pudo empaquetar ningún archivo válido. Revisados: ${targets.join(", ")}`);
  return { entries: [...selected.values()], skipped };
}

// Añade archivos de tipos importados a un salto de distancia si son seguros.
function findAutoDependencies(analysis, entries) {
  const selected = new Set(entries.map(({ file }) => file.relPath));
  const dependencies = new Map();
  for (const { file } of entries) {
    const info = analysis.codeFiles.get(file.relPath);
    for (const imported of info?.imports ?? []) {
      const dep = analysis.scan.files.find((item) => item.relPath === imported.to);
      if (dep?.isPackable && !isSecret(imported.to) &&
          (imported.isTypeOnly || /types?|interfaces?|contracts?|schemas?/i.test(imported.to))) {
        if (!selected.has(dep.relPath)) dependencies.set(dep.relPath, dep);
      }
    }
  }
  return [...dependencies.values()];
}

// Arma una sección individual conservando el nombre de lenguaje de su bloque.
function renderPackEntry(entry, skeleton) {
  const { file, start, end } = entry;
  const content = skeleton && file.isCode ? skeletonFile(file) :
    start ? numbered(file.content, start, end) : numbered(file.content);
  const language = EXT_LANG[file.ext] ?? "text";
  return `### \`${file.relPath}\`\n\n\`\`\`${language}\n${content}\n\`\`\``;
}

// Agrega una cabecera de instrucciones estrictas para generar parches compatibles.
function promptHeader() {
  return "## Instrucción para la IA\nDevuelve únicamente JSON válido para `escarabajo aplicar`, sin Markdown ni explicación. Usa `{ \"description\": \"...\", \"changes\": [{ \"file\": \"ruta\", \"find\": \"texto exacto\", \"replace\": \"texto nuevo\" }] }`. No incluyas archivos `.env` reales.\n\n";
}

// Genera el documento hasta el presupuesto real; omite secciones completas al excederlo.
function buildBudgetedDocument(analysis, sections, skipped, limit, addPrompt, prefix = "", callers = []) {
  const head = addPrompt ? promptHeader() : "";
  const compose = (accepted) => {
    const callerList = callers.length ? `\n## Callers que deben conservarse\n${callers.map((item) => `- ${item}`).join("\n")}\n` : "";
    const skippedList = skipped.length ? `\n## Omitidos\n${skipped.map((item) => `- ${item}`).join("\n")}\n` : "";
    return `${prefix}${head}# Pack de Contexto IA: ${analysis.scan.projectName}\n\n- **Archivos incluidos:** ${accepted.length}\n- **Presupuesto:** ${limit} tokens\n${callerList}${skippedList}\n## Código fuente\n\n${accepted.join("\n\n")}\n`;
  };
  const accepted = [];
  for (const section of sections) {
    if (countTokens(compose([...accepted, section])) <= limit) accepted.push(section);
  }
  const output = compose(accepted);
  const tokens = countTokens(output);
  if (tokens > limit) throw new Error(`La cabecera del pack excede el presupuesto de ${limit} tokens.`);
  return { output, tokens, included: accepted.length };
}

// Busca palabras de la tarea en rutas y contenido de cada módulo.
function rankTaskFiles(analysis, task) {
  const terms = [...new Set(String(task).toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? [])];
  return [...analysis.codeFiles.values()].map((info) => {
    const file = analysis.scan.files.find((item) => item.relPath === info.relPath);
    const text = `${info.relPath} ${file?.content ?? ""}`.toLowerCase();
    return { file, score: terms.reduce((sum, term) => sum + (text.includes(term) ? 1 : 0), 0) };
  }).filter((item) => item.file).sort((a, b) => b.score - a.score);
}

// Genera un briefing con coincidencias y callers completos, más firmas para el resto.
export function exportBriefing(analysis, task, { outFile = "map/BRIEFING.md", maxTokens = DEFAULT_TOKEN_BUDGET } = {}) {
  const limit = Number(maxTokens);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("-m/--max-tokens debe ser un entero mayor que cero.");
  const ranked = rankTaskFiles(analysis, task);
  const relevant = new Set(ranked.filter((item) => item.score > 0).map((item) => item.file.relPath));
  if (!relevant.size && ranked.length) relevant.add(ranked[0].file.relPath);
  const full = new Set(relevant);
  for (const relPath of relevant) {
    for (const caller of analysis.reverseDeps.get(relPath) ?? []) full.add(caller.from);
  }
  const allSections = ranked.map(({ file }) => {
    const entry = { file, start: null, end: null };
    return renderPackEntry(entry, !full.has(file.relPath));
  });
  const prefix = `# Briefing: ${task}\n\nArchivos relacionados completos: ${[...full].join(", ") || "ninguno"}\n\n`;
  const built = buildBudgetedDocument(analysis, allSections, [], limit, false, prefix);
  const output = built.output;
  const outputPath = path.resolve(analysis.scan.rootDir, outFile);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, output, "utf8");
  return { outPath: outputPath, filesCount: built.included, tokensEst: countTokens(output), relevant: [...full] };
}

// === BLOQUE 3: Exportadores públicos de contexto y Git ===
// Empaqueta las rutas elegidas con tokens reales, modo esqueleto y presupuesto opcional.
export function exportPack(analysis, targets, {
  outFile = "map/PACK_contexto.md", includeDeps = true,
  maxTokens = DEFAULT_TOKEN_BUDGET, skeleton = false, prompt = false
} = {}) {
  const limit = Number(maxTokens);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--max-tokens debe ser un entero mayor que cero.");
  const { entries, skipped } = selectPackFiles(analysis, targets);
  const deps = includeDeps ? findAutoDependencies(analysis, entries) : [];
  const all = [...entries, ...deps.map((file) => ({ file, start: null, end: null }))];
  const sections = all.map((entry) => renderPackEntry(entry, skeleton));
  const callers = entries.flatMap(({ file }) => (analysis.reverseDeps.get(file.relPath) ?? [])
    .map((caller) => `\`${file.relPath}\` ← \`${caller.from}:${caller.line}\``));
  const result = buildBudgetedDocument(analysis, sections, skipped, limit, prompt, "", callers);
  const outputPath = path.resolve(analysis.scan.rootDir, outFile);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, result.output, "utf8");
  const budget = evaluateBudget([{ label: "pack", content: result.output }], limit);
  return {
    outPath: outputPath, filesCount: result.included, autoDepsCount: Math.max(0, result.included - entries.length),
    totalLines: all.filter((item) => result.output.includes(`\`${item.file.relPath}\``)).reduce((sum, item) => sum + item.file.lines, 0),
    tokensEst: budget.totalTokens, skipped
  };
}

// Ejecuta Git sin convertir errores legítimos en un éxito aparente.
function runGit(rootDir, args) {
  const result = spawnSync("git", args, {
    cwd: rootDir, encoding: "utf8", maxBuffer: 10 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"]
  });
  if (result.error) throw new Error(`No se pudo ejecutar Git: ${result.error.message}`, { cause: result.error });
  if (result.status === 128) return "";
  if (result.status !== 0) throw new Error(`Git terminó con código ${result.status}.`);
  return result.stdout.trim();
}

// Elimina del diff cualquier bloque cuyo archivo sea un .env real.
function redactSecretDiff(diff) {
  const chunks = [];
  for (const line of String(diff).split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) chunks.push([]);
    if (!chunks.length) chunks.push([]);
    chunks[chunks.length - 1].push(line);
  }
  return chunks.filter((lines) => {
    const header = lines.find((line) => line.startsWith("diff --git "));
    if (!header) return true;
    const match = header.match(/^diff --git (?:"a\/([^"]+)"|a\/(.+?)) (?:"b\/([^"]+)"|b\/(.+))$/);
    const filename = match?.[1] ?? match?.[2] ?? "";
    return !isSecret(filename);
  }).map((lines) => lines.join("\n")).join("\n");
}

// Añade quién importa los archivos tocados al informe de diff.
function changedCallerLines(analysis, changed) {
  return changed.flatMap((relPath) => (analysis.reverseDeps.get(relPath) ?? [])
    .map((caller) => `- \`${relPath}\` ← \`${caller.from}:${caller.line}\``));
}

// Incluye archivos nuevos seguros con un límite para evitar paquetes enormes.
function untrackedLines(rootDir, stagedOnly) {
  if (stagedOnly) return [];
  const paths = runGit(rootDir, ["ls-files", "--others", "--exclude-standard"])
    .split(/\r?\n/).filter((item) => item && !item.startsWith("map/") && !isSecret(item));
  return paths.flatMap((relPath) => {
    const absolute = path.resolve(rootDir, relPath);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return [];
    const size = fs.statSync(absolute).size;
    if (size > 200_000) return [`### \`${relPath}\` (omitido: ${size} bytes)`];
    const language = EXT_LANG[path.extname(relPath).toLowerCase()] ?? "text";
    return [`### \`${relPath}\`\n\n\`\`\`${language}\n${numbered(fs.readFileSync(absolute, "utf8"))}\n\`\`\``];
  });
}

// Escribe el resumen de cambios de Git sin incluir archivos de entorno privados.
export function exportDiff(analysis, { outFile = "map/DIFF_ia.md", stagedOnly = false } = {}) {
  const { rootDir, projectName } = analysis.scan;
  const status = runGit(rootDir, ["status", "-s"]);
  const staged = redactSecretDiff(runGit(rootDir, ["diff", "--cached"]));
  const unstaged = stagedOnly ? "" : redactSecretDiff(runGit(rootDir, ["diff"]));
  const changed = status.split(/\r?\n/).map((line) => line.slice(3).trim()).filter((item) => item && !isSecret(item));
  const callers = changedCallerLines(analysis, changed);
  const untracked = untrackedLines(rootDir, stagedOnly);
  const body = [`## Estado Git\n\`\`\`text\n${status || "(árbol limpio)"}\n\`\`\``,
    staged && `## Cambios preparados\n\`\`\`diff\n${staged}\n\`\`\``,
    unstaged && `## Cambios locales\n\`\`\`diff\n${unstaged}\n\`\`\``,
    callers.length && `## Callers afectados\n${callers.join("\n")}`,
    untracked.length && `## Archivos nuevos\n\n${untracked.join("\n\n")}`].filter(Boolean).join("\n\n");
  const outputPath = path.resolve(rootDir, outFile);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `# Diff IA: ${projectName}\n\n- Archivos tocados: ${changed.length}\n- Tokens: ${countTokens(body)}\n\n${body}\n`, "utf8");
  return { outPath: outputPath, changedCount: changed.length, untrackedCount: untracked.length, tokensEst: countTokens(body) };
}

// === BLOQUE 4: Cirugía de código ===
// Devuelve símbolos, rutas y callers para listar el contenido quirúrgico de un archivo.
export function inspectSymbols(analysis, target) {
  const relPath = cleanRelativePath(target, analysis.scan.rootDir);
  const info = analysis.codeFiles.get(relPath);
  if (!info) throw new Error(`No encontré el archivo de código: ${relPath}`);
  return { relPath, lines: info.lines, symbols: info.symbols, routes: info.routeDetails, callers: analysis.reverseDeps.get(relPath) ?? [] };
}

// Extrae un símbolo o rango, añadiendo contexto y guardando un informe Markdown.
export function exportSurgicalSlice(analysis, target, selector, { contextLines = 5 } = {}) {
  const relPath = cleanRelativePath(target, analysis.scan.rootDir);
  const file = analysis.scan.files.find((item) => item.relPath === relPath);
  if (!file?.isPackable || isSecret(relPath)) throw new Error(`No encontré el archivo: ${relPath}`);
  const info = analysis.codeFiles.get(relPath);
  const { start, end } = resolveSurgicalRange(info, file, selector, contextLines, relPath);
  const outputPath = path.join(analysis.scan.rootDir, "map", `CIRUGIA_${path.basename(relPath)}.md`);
  const text = `# Cirugía de código: \`${relPath}\`\n\nCallers: ${(analysis.reverseDeps.get(relPath) ?? []).map((item) => item.from).join(", ") || "ninguno"}\n\n\`\`\`${EXT_LANG[file.ext] ?? "text"}\n${numbered(file.content, start, end)}\n\`\`\`\n`;
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, text, "utf8");
  return { outPath: outputPath, label: String(selector), from: start, to: end, tokensEst: countTokens(text) };
}

// Elige los límites para símbolo o rango y valida que queden dentro del archivo.
function resolveSurgicalRange(info, file, selector, contextLines, relPath) {
  const match = String(selector).match(/^(\d+)-(\d+)$/);
  const symbol = info?.symbols.find((item) => item.name === selector);
  if (!match && !symbol) throw new Error(`No encontré el símbolo o rango "${selector}" en ${relPath}.`);
  const first = match ? Number(match[1]) : symbol.startLine;
  const last = match ? Number(match[2]) : symbol.endLine;
  if (first < 1 || last < first || last > file.lines) throw new Error(`Rango no válido para ${relPath}: ${selector}`);
  const context = Math.max(0, Number(contextLines) || 0);
  return { start: Math.max(1, first - context), end: Math.min(file.lines, last + context) };
}

// === BLOQUE 5: Validación, escritura y reversión de parches ===
// Comprueba que una ancla aparezca exactamente una vez antes de modificarla.
function uniqueMatch(text, needle, changeNumber, label) {
  const first = text.indexOf(needle);
  if (first < 0) throw new Error(`Cambio #${changeNumber}: no se encontró ${label} exacto.`);
  if (text.indexOf(needle, first + 1) >= 0) throw new Error(`Cambio #${changeNumber}: ${label} aparece varias veces.`);
  return first;
}

// Valida el formato del parche y convierte errores de Zod en mensajes en español.
function parsePatch(source) {
  let raw;
  try { raw = JSON.parse(source); } catch (error) { throw new Error(`El parche no es JSON válido: ${error.message}`); }
  const result = PatchSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues.map((item) => `${item.path.join(".") || "parche"}: ${item.message}`).join("; ");
    throw new Error(`Parche inválido: ${details}`);
  }
  return result.data;
}

// Prepara resultados en memoria y confirma que cada archivo modificado siga siendo válido.
function prepareChanges(rootDir, patch, changes) {
  const pending = new Map();
  const originals = new Map();
  const report = [];
  changes.forEach((change, index) => processChange(rootDir, change, index, pending, originals, report));
  for (const [absolute, content] of pending) validateSyntax(absolute, content);
  return { pending, originals, report };
}

// Prepara un cambio de reemplazo o inserción después de validar su archivo y ancla.
function readChangeTarget(rootDir, change, number, pending, originals) {
  const rel = cleanRelativePath(change.file, rootDir);
  const absolute = path.resolve(rootDir, rel);
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) throw new Error(`Cambio #${number}: no existe el archivo ${rel}.`);
  assertRealPathInside(rootDir, absolute, number);
  const current = pending.get(absolute) ?? fs.readFileSync(absolute, "utf8");
  if (!originals.has(absolute)) originals.set(absolute, current);
  return { rel, absolute, current };
}

// Verifica también los enlaces simbólicos para impedir escribir fuera de la raíz real.
function assertRealPathInside(rootDir, absolute, number) {
  const rootReal = fs.realpathSync(rootDir);
  const fileReal = fs.realpathSync(absolute);
  const relative = path.relative(rootReal, fileReal);
  if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Cambio #${number}: la ruta apunta fuera del proyecto mediante un enlace simbólico.`);
  }
}

// Calcula la posición donde se reemplaza o inserta el texto validado.
function changeContent(change, current, number) {
  const replacement = "find" in change;
  const needle = replacement ? change.find : change.anchor;
  const start = uniqueMatch(current, needle, number, replacement ? "find" : "anchor");
  const insertAt = replacement || change.mode === "insert_before" ? start : start + needle.length;
  const end = replacement ? start + needle.length : insertAt;
  const content = replacement ? change.replace : change.content;
  return { replacement, content, result: current.slice(0, insertAt) + content + current.slice(end), needle };
}

// Aplica un cambio a la versión en memoria y agrega su resumen al reporte.
function processChange(rootDir, change, index, pending, originals, report) {
  const number = index + 1;
  const { rel, absolute, current } = readChangeTarget(rootDir, change, number, pending, originals);
  const updated = changeContent(change, current, number);
  pending.set(absolute, updated.result);
  report.push({ file: rel, action: updated.replacement ? "replace" : change.mode, deltaLines: updated.content.split(/\r?\n/).length - (updated.replacement ? updated.needle.split(/\r?\n/).length : 1) });
}

// Comprueba sintaxis con Babel para JavaScript y TypeScript antes de escribir.
function validateSyntax(filename, source) {
  if (!/\.[cm]?[jt]sx?$/i.test(filename)) return;
  parse(source, { sourceType: "unambiguous", plugins: ["typescript", "jsx", "decorators-legacy", "classProperties"] });
}

// Cierra una palabra del comando cuando aparece un espacio sin comillas.
function flushCommandWord(state, args) {
  if (!state.started) return;
  args.push(state.word);
  state.word = "";
  state.started = false;
}

// Añade un carácter dentro de una palabra entre comillas.
function readQuotedCharacter(state, char) {
  if (char === state.quote) state.quote = "";
  else if (char === "\\" && state.quote !== "'") state.escaped = true;
  else state.word += char;
}

// Lee caracteres sin comillas y detecta espacios, escapes y límites de palabra.
function readCommandCharacter(state, char, args) {
  if (char === "\\" ) state.escaped = true;
  else if (char === "'" || char === "\"") {
    state.quote = char;
    state.started = true;
  } else if (/\s/.test(char)) flushCommandWord(state, args);
  else {
    state.word += char;
    state.started = true;
  }
}

// Separa un comando escrito por el usuario sin invocar un intérprete de shell.
function tokenizeCommand(command) {
  const args = [];
  const state = { word: "", quote: "", escaped: false, started: false };
  for (const char of String(command)) {
    if (state.escaped) {
      state.word += char;
      state.escaped = false;
      state.started = true;
    } else if (state.quote) readQuotedCharacter(state, char);
    else readCommandCharacter(state, char, args);
  }
  if (state.quote) throw new Error("El comando --verify tiene comillas sin cerrar.");
  if (state.escaped) state.word += "\\";
  flushCommandWord(state, args);
  if (!args.length) throw new Error("El comando --verify no puede estar vacío.");
  return args;
}

// Ejecuta el verificador con argumentos separados y detecta cualquier fallo.
function runVerify(rootDir, command) {
  if (!command) return;
  const [executable, ...args] = tokenizeCommand(command);
  const result = spawnSync(executable, args, { cwd: rootDir, stdio: "inherit" });
  if (result.error) throw new Error(`No se pudo ejecutar la verificación: ${result.error.message}`, { cause: result.error });
  if (result.status !== 0) throw new Error(`La verificación falló con código ${result.status}.`);
}

// Escribe todos los cambios o vuelve a guardar los originales si algo falla.
function writeWithRollback(rootDir, pending, originals, verify) {
  const written = [];
  try {
    for (const [filename, content] of pending) {
      written.push(filename);
      fs.writeFileSync(filename, content, "utf8");
    }
    runVerify(rootDir, verify);
  } catch (error) {
    const failures = [];
    for (const filename of written.reverse()) {
      try { fs.writeFileSync(filename, originals.get(filename), "utf8"); }
      catch (rollbackError) { failures.push(rollbackError); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], "Falló la verificación y la reversión quedó incompleta.");
    throw new Error(`Falló el parche o su verificación; los archivos originales fueron restaurados: ${error.message}`, { cause: error });
  }
}

// Lee, valida y aplica el parche; un comando de verificación fallido provoca rollback.
export function applySurgicalPatch(rootDir, patchFile, { dryRun = false, verify = "" } = {}) {
  const inputPath = path.isAbsolute(patchFile) ? patchFile : path.resolve(rootDir, patchFile);
  if (!fs.existsSync(inputPath)) throw new Error(`No existe el archivo de parche: ${patchFile}`);
  const patch = parsePatch(fs.readFileSync(inputPath, "utf8"));
  const changes = Array.isArray(patch.changes) ? patch.changes : [patch];
  const prepared = prepareChanges(rootDir, patch, changes);
  if (!dryRun) writeWithRollback(rootDir, prepared.pending, prepared.originals, verify);
  return { description: patch.description ?? path.basename(inputPath), dryRun, filesTouched: prepared.pending.size, report: prepared.report };
}
