// === BLOQUE 1: Salidas de mapas ===
// Genera diagramas, documentación y visor a partir de un análisis ya calculado.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import pc from "picocolors";
import {
  buildFlowDiagram, buildMindmapDiagram, buildErDiagram, buildModuleDiagrams,
  renderDiagramImage, buildHtmlViewer
} from "./diagrams.js";

// Obtiene el identificador de Git; un proyecto sin repositorio es un caso normal.
function readCommit(rootDir) {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch (error) {
    if (error.code !== "ENOENT" && error.status !== 128) throw error;
    return "";
  }
}

// Guarda el diagrama Mermaid y, si se pidió, intenta generar una imagen PNG.
async function saveVisual(base, code, renderImages) {
  fs.writeFileSync(`${base}.mmd`, `${code}\n`, "utf8");
  if (!renderImages) return { png: false };
  try {
    fs.writeFileSync(`${base}.png`, await renderDiagramImage(code, "png"));
    return { png: true };
  } catch (error) {
    return { png: false, error: error.message };
  }
}

// Prepara los diagramas visuales y las rutas donde se guardan.
function createDiagramTasks(analysis, mapDir, modDir) {
  const flow = buildFlowDiagram(analysis);
  const mindmap = buildMindmapDiagram(analysis);
  const er = buildErDiagram(analysis);
  const modules = buildModuleDiagrams(analysis);
  const tasks = [
    { label: "01_flujo_general", base: path.join(mapDir, "01_flujo_general"), code: flow },
    { label: "02_mapa_mental", base: path.join(mapDir, "02_mapa_mental"), code: mindmap },
    ...(er ? [{ label: "03_base_datos", base: path.join(mapDir, "03_base_datos"), code: er }] : []),
    ...modules.map((item) => ({ label: `modulos/${item.slug}`, base: path.join(modDir, item.slug), code: item.code }))
  ];
  const diagrams = [
    { title: "01. Flujo General", code: flow },
    { title: "02. Mapa Mental", code: mindmap },
    ...(er ? [{ title: "03. Base de Datos (ER)", code: er }] : []),
    ...modules.map((item) => ({ title: `Módulo: ${item.dir}`, code: item.code }))
  ];
  return { tasks, diagrams, flow, er };
}

// Construye el documento de arquitectura con inventario y diagrama general.
function architectureDocument(analysis, flow, commit, generatedAt) {
  const { projectName, stack, treeText } = analysis.scan;
  const table = [...analysis.codeFiles.values()].map((info) =>
    `| \`${info.relPath}\` | ${info.role} | ${info.lines} | ${info.exports.slice(0, 4).join(", ") || "—"} |`
  ).join("\n");
  return [
    `# Arquitectura: ${projectName}`, "", `Generado: ${generatedAt}`,
    `Commit: ${commit || "No disponible"}`, `Dependencias: ${stack.dependencies.join(", ") || "ninguna"}`,
    "", "## Árbol de archivos", "```text", treeText, "```", "",
    "## Módulos", "| Archivo | Rol | Líneas | Exports |", "| --- | --- | ---: | --- |",
    table, "", "## Flujo", "```mermaid", flow, "```"
  ].join("\n");
}

// Resume llamadas de frontend enlazadas, huérfanas y rutas backend sin caller.
function crossMapLines(analysis) {
  const map = analysis.apiCrossMap;
  const lines = ["## Cruce Frontend y backend"];
  for (const item of map.matched) {
    lines.push(`- ${item.methodMismatch ? "Método distinto" : "OK"}: \`${item.call.method} ${item.call.normalizedPath}\` → \`${item.route.method} ${item.route.normalizedPath}\``);
  }
  for (const item of map.orphanFrontend) lines.push(`- Sin backend: \`${item.method} ${item.normalizedPath}\` (${item.file}:${item.line})`);
  for (const item of map.unusedBackend) lines.push(`- Ruta sin llamada frontend detectada: \`${item.method} ${item.normalizedPath}\` (${item.file}:${item.line})`);
  if (!map.matched.length && !map.orphanFrontend.length && !map.unusedBackend.length) lines.push("- Sin rutas HTTP detectadas");
  return lines;
}

// Construye la documentación contractual de rutas, entorno y tablas SQL.
function contractDocument(analysis, commit, generatedAt) {
  const routes = [...analysis.codeFiles.values()].flatMap((info) =>
    info.routeDetails.map((route) => `- \`${route.method} ${route.normalizedPath}\` — \`${info.relPath}:${route.line}\``)
  );
  const env = analysis.envAudit.used.map((item) => `- \`${item.name}\``);
  const tables = analysis.tables.map((table) =>
    `### ${table.name}\n${table.columns.map((col) => `- ${col.name}: ${col.type}`).join("\n")}`
  );
  return [
    `# Contratos: ${analysis.scan.projectName}`, "", `Generado: ${generatedAt}`,
    `Commit: ${commit || "No disponible"}`, "", "## Rutas HTTP", ...(routes.length ? routes : ["- Ninguna detectada"]),
    "", ...crossMapLines(analysis),
    "", "## Variables de entorno", ...(env.length ? env : ["- Ninguna detectada"]),
    "", "## Tablas SQL", ...(tables.length ? tables : ["- Ninguna detectada"]),
    "", "## Alertas", ...(analysis.issues.length ? analysis.issues.map((item) => `- ${item.file}:${item.line}: ${item.msg}`) : ["- Sin alertas"])
  ].join("\n");
}

// Exporta el mapa completo y el visor HTML interactivo.
export async function exportMapBundle(analysis, { renderImages = true } = {}) {
  const { rootDir, projectName } = analysis.scan;
  const mapDir = path.join(rootDir, "map");
  const modDir = path.join(mapDir, "modulos");
  const generatedAt = new Date().toISOString();
  const commitHash = readCommit(rootDir);
  fs.mkdirSync(modDir, { recursive: true });
  const { tasks, diagrams, flow, er } = createDiagramTasks(analysis, mapDir, modDir);
  const results = await Promise.all(tasks.map(async (task) => ({
    ...task, res: await saveVisual(task.base, task.code, renderImages)
  })));
  const details = [...analysis.codeFiles.values()].map((info) => ({
    ...info, callers: analysis.reverseDeps.get(info.relPath) ?? [],
    health: analysis.issues.filter((item) => item.file === info.relPath).length ? "Con alertas" : "Saludable"
  }));
  fs.writeFileSync(path.join(mapDir, "visor.html"), buildHtmlViewer(projectName, diagrams, { generatedAt, commitHash }, details));
  fs.writeFileSync(path.join(mapDir, "ARQUITECTURA.md"), `${architectureDocument(analysis, flow, commitHash, generatedAt)}\n`);
  fs.writeFileSync(path.join(mapDir, "CONTRATOS.md"), `${contractDocument(analysis, commitHash, generatedAt)}\n`);
  return { mapDir, results, hasEr: Boolean(er) };
}

// === BLOQUE 2: Impacto y salud ===
// Escribe imports, callers, efectos y contenido del archivo solicitado.
export function exportImpactReport(analysis, target) {
  const rel = target.replace(/\\/g, "/").replace(/^\.\//, "");
  const info = analysis.codeFiles.get(rel);
  const file = analysis.scan.files.find((item) => item.relPath === rel && item.isPackable && !item.isSecretEnv);
  if (!info || !file) throw new Error(`No encontré el archivo de código seguro: ${rel}`);
  const callers = analysis.reverseDeps.get(rel) ?? [];
  const body = [
    `# Impacto: \`${rel}\``, "", `- Rol: ${info.role}`, `- Imports: ${info.imports.map((item) => item.to).join(", ") || "ninguno"}`,
    `- Efectos: ${info.effects.join(", ") || "ninguno detectado"}`,
    `- Callers: ${callers.map((item) => item.from).join(", ") || "ninguno"}`,
    "", "## Código", "```", file.content, "```"
  ].join("\n");
  const outPath = path.join(analysis.scan.rootDir, "map", `IMPACTO_${path.basename(rel)}.md`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${body}\n`);
  return { outPath, info, callers };
}

// Calcula una nota de salud reproducible y lista las razones que la reducen.
function buildDoctorReport(analysis, securityFindings, cleanerReport) {
  let score = 100;
  const findings = analysis.issues.map((item) => ({ ...item }));
  for (const issue of findings) {
    if (/secreto/i.test(issue.msg)) score -= 25;
    else if (/circular|ciclo/i.test(issue.msg)) score -= 20;
    else if (issue.severity === "error") score -= 15;
    else if (/función muy larga/i.test(issue.msg)) score -= 3;
    else if (/complejidad alta/i.test(issue.msg)) score -= 4;
    else score -= 2;
  }
  const security = {
    total: securityFindings.length,
    critical: securityFindings.filter((item) => item.severity === "CRITICAL").length,
    high: securityFindings.filter((item) => item.severity === "HIGH").length,
    medium: securityFindings.filter((item) => item.severity === "MEDIUM").length
  };
  score -= security.critical * 20 + security.high * 10 + security.medium * 3;
  return {
    score: Math.max(0, score),
    status: score >= 85 ? "saludable" : score >= 60 ? "atención" : "riesgo",
    findings, security, cleaner: cleanerReport?.summary ?? { total: 0 }
  };
}

// Produce el resumen humano o JSON sin decorar para integraciones.
export function formatDoctor(analysis, json = false, securityFindings = [], cleanerReport = null) {
  const report = buildDoctorReport(analysis, securityFindings, cleanerReport);
  if (json) return JSON.stringify(report, null, 2);
  const color = report.score >= 85 ? pc.green : report.score >= 60 ? pc.yellow : pc.red;
  return `${color(`Salud Escarabajo: ${report.score}/100 (${report.status})`)}\n` +
    `Hallazgos de análisis: ${report.findings.length}\n` +
    `Seguridad: ${report.security.total} (${report.security.critical} críticos, ${report.security.high} altos)\n` +
    `Deuda técnica: ${report.cleaner.total}`;
}

// Presenta hallazgos de auditoría con ubicación y nivel en la terminal.
export function formatAudit(analysis) {
  if (!analysis.issues.length) return pc.green("✓ Auditoría limpia: sin imports rotos, secretos, ciclos, ni alertas de calidad.");
  return [
    pc.bold(`Hallazgos de auditoría (${analysis.issues.length}):`),
    ...analysis.issues.map((issue) => `${issue.severity === "error" ? pc.red("[ERROR]") : pc.yellow("[WARN] ")} ${pc.cyan(`${issue.file}:${issue.line}`)} — ${issue.msg}`)
  ].join("\n");
}
