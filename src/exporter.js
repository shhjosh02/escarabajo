import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import pc from "picocolors";
import {
  buildFlowDiagram,
  buildMindmapDiagram,
  buildErDiagram,
  buildModuleDiagrams,
  renderDiagramImage,
  buildHtmlViewer
} from "./diagrams.js";

async function saveVisual(fileBase, code, renderImages) {
  fs.writeFileSync(`${fileBase}.mmd`, code + "\n", "utf8");
  if (!renderImages) return { png: false };
  try {
    const png = await renderDiagramImage(code, "png");
    fs.writeFileSync(`${fileBase}.png`, png);
    return { png: true };
  } catch (err) {
    return { png: false, error: err.message };
  }
}

export async function exportMapBundle(analysis, { renderImages = true } = {}) {
  const { rootDir, projectName, stack, treeText } = analysis.scan;
  const mapDir = path.join(rootDir, "map");
  const modDir = path.join(mapDir, "modulos");
  const generatedAt = new Date().toISOString();
  let commitHash = "";
  try {
    commitHash = execSync("git rev-parse --short=12 HEAD", {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    // El proyecto puede no tener repositorio o commits todavía.
  }
  const metadata = { generatedAt, commitHash };

  fs.rmSync(modDir, { recursive: true, force: true });
  fs.mkdirSync(modDir, { recursive: true });

  const flowCode = buildFlowDiagram(analysis);
  const mindmapCode = buildMindmapDiagram(analysis);
  const erCode = buildErDiagram(analysis);
  const moduleDiagrams = buildModuleDiagrams(analysis);

  const viewerItems = [
    { title: "01. Flujo General", code: flowCode },
    { title: "02. Mapa Mental", code: mindmapCode }
  ];
  if (erCode) viewerItems.push({ title: "03. Base de Datos (ER)", code: erCode });
  for (const mod of moduleDiagrams) {
    viewerItems.push({ title: `Módulo: ${mod.dir}`, code: mod.code });
  }

  const tasks = [
    { label: "01_flujo_general", base: path.join(mapDir, "01_flujo_general"), code: flowCode },
    { label: "02_mapa_mental", base: path.join(mapDir, "02_mapa_mental"), code: mindmapCode },
    ...(erCode ? [{ label: "03_base_datos", base: path.join(mapDir, "03_base_datos"), code: erCode }] : []),
    ...moduleDiagrams.map((m) => ({ label: `modulos/${m.slug}`, base: path.join(modDir, m.slug), code: m.code }))
  ];

  const results = await Promise.all(
    tasks.map(async (t) => ({ ...t, res: await saveVisual(t.base, t.code, renderImages) }))
  );

  fs.writeFileSync(path.join(mapDir, "visor.html"), buildHtmlViewer(projectName, viewerItems, metadata), "utf8");

  const fileTable = [...analysis.codeFiles.values()]
    .map((f) => `| \`${f.relPath}\` | ${f.role} | ${f.lines} | ${f.exports.slice(0, 4).join(", ") || "—"} |`)
    .join("\n");

  const arquitecturaMd = [
    `# Arquitectura del Proyecto: ${projectName}`,
    "",
    `**Generado:** ${generatedAt}`,
    `**Commit:** ${commitHash || "No disponible"}`,
    "",
    `**Dependencias clave:** ${stack.dependencies.join(", ") || "Ninguna detectada"}`,
    "",
    "## Árbol completo de archivos",
    "```text",
    treeText,
    "```",
    "",
    "## Inventario de módulos",
    "| Archivo | Rol | Líneas | Exports principales |",
    "| :--- | :--- | ---: | :--- |",
    fileTable,
    "",
    "## Diagrama de flujo general",
    "```mermaid",
    flowCode,
    "```",
    ...(erCode ? ["", "## Diagrama Base de Datos", "```mermaid", erCode, "```"] : [])
  ].join("\n");

  fs.writeFileSync(path.join(mapDir, "ARQUITECTURA.md"), arquitecturaMd + "\n", "utf8");

  // CONTRATOS.md enriquecido: Backend + Cruce Frontend<->Backend + Env + SQL
  const routesList = [...analysis.codeFiles.values()]
    .filter((f) => f.routeDetails.length)
    .map((f) =>
      `### \`${f.relPath}\`\n` +
      f.routeDetails
        .map((r) => `- \`${r.method} ${r.normalizedPath}\` (L${r.line}${r.dynamic ? `, regex: \`${r.rawPath}\`` : ""})`)
        .join("\n")
    )
    .join("\n\n");

  const { matched, orphanFrontend, unusedBackend } = analysis.apiCrossMap;
  const crossLines = [];
  if (matched.length || orphanFrontend.length) {
    crossLines.push("| Estado | Llamada Frontend | Ruta Backend |", "| :--- | :--- | :--- |");
    for (const m of matched) {
      const tag = m.methodMismatch ? "🟡 Método distinto" : "🟢 OK";
      crossLines.push(
        `| ${tag} | \`${m.call.method} ${m.call.normalizedPath}\` (\`${m.call.file}:${m.call.line}\`) | \`${m.route.method} ${m.route.normalizedPath}\` (\`${m.route.file}:${m.route.line}\`) |`
      );
    }
    for (const o of orphanFrontend) {
      crossLines.push(
        `| 🔴 Sin backend | \`${o.method} ${o.normalizedPath}\` (\`${o.file}:${o.line}\`) | _No detectada_ |`
      );
    }
  } else {
    crossLines.push("_No se detectaron llamadas HTTP desde frontend._");
  }

  if (unusedBackend.length) {
    crossLines.push(
      "",
      "**Rutas backend sin llamada detectada desde frontend** _(pueden ser webhooks, healthchecks o bots)_:",
      ...unusedBackend.map((r) => `- 🟡 \`${r.method} ${r.normalizedPath}\` (\`${r.file}:${r.line}\`)`)
    );
  }

  const { envAudit } = analysis;
  const envLines = [];
  if (envAudit.used.length) {
    envLines.push(`**Archivos plantilla detectados:** ${envAudit.exampleFiles.join(", ") || "Ninguno (`.env.example` no encontrado)"}`, "");
    if (envAudit.missingInExample.length) {
      envLines.push(
        "**🔴 Faltan en `.env.example`:**",
        ...envAudit.missingInExample.map((v) => {
          const ref = envAudit.used.find((u) => u.name === v)?.refs[0];
          return `- \`${v}\` (usada en \`${ref?.file}:${ref?.line}\`)`;
        }),
        ""
      );
    }
    envLines.push(
      "**Variables usadas en el código:**",
      ...envAudit.used.map((u) => `- \`${u.name}\` (${u.refs.length} ref: \`${u.refs[0].file}:${u.refs[0].line}\`)`)
    );
  } else {
    envLines.push("_No se detectaron referencias a `process.env` o `import.meta.env`._");
  }

  const sqlList = analysis.tables
    .map((t) => `### Tabla \`${t.name}\` (${t.file})\n` +
      t.columns.map((c) => `- \`${c.name}\` (${c.type}${c.isPk ? ", PK" : ""}${c.isFk ? ", FK" : ""})`).join("\n"))
    .join("\n\n");

  const contratosMd = [
    `# Contratos Técnicos: ${projectName}`,
    "",
    `**Generado:** ${generatedAt}`,
    `**Commit:** ${commitHash || "No disponible"}`,
    "",
    "## Endpoints / Rutas HTTP (Backend)",
    routesList || "_No se detectaron rutas HTTP explícitas._",
    "",
    "## Cruce Frontend ↔ Backend",
    ...crossLines,
    "",
    "## Auditoría de Variables de Entorno",
    ...envLines,
    "",
    "## Tablas SQL",
    sqlList || "_No se encontraron archivos `.sql`._"
  ].join("\n");

  fs.writeFileSync(path.join(mapDir, "CONTRATOS.md"), contratosMd + "\n", "utf8");

  return { mapDir, results };
}

export function exportImpactReport(analysis, targetArg) {
  const { rootDir, files } = analysis.scan;
  const rel = targetArg.replace(/\\/g, "/").replace(/^\.\//, "");
  const info = analysis.codeFiles.get(rel);
  const rawFile = files.find((f) => f.relPath === rel);

  if (!info || !rawFile) {
    throw new Error(`No encontré el archivo de código: ${rel}`);
  }

  const callers = analysis.reverseDeps.get(rel) || [];
  let gitDiff = "";
  try {
    gitDiff = execSync(`git diff -- "${rel}"`, { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    gitDiff = "";
  }

  const mapDir = path.join(rootDir, "map");
  fs.mkdirSync(mapDir, { recursive: true });
  const outName = `IMPACTO_${path.basename(rel).replace(/[^a-zA-Z0-9]/g, "_")}.md`;
  const outPath = path.join(mapDir, outName);

  const md = [
    `# Reporte de Impacto para Copilot/IA: \`${rel}\``,
    "",
    `- **Rol:** ${info.role}`,
    `- **Líneas:** ${info.lines}`,
    `- **Exports:** ${info.exports.join(", ") || "Ninguno"}`,
    `- **Rutas HTTP:** ${info.routes.join(", ") || "Ninguna"}`,
    "",
    "## Quién depende de este archivo (NO romper estos callers)",
    callers.length ? callers.map((c) => `- \`${c.from}\` (línea ${c.line})`).join("\n") : "- Ningún archivo interno lo importa directamente.",
    "",
    "## Qué importa este archivo",
    info.imports.length ? info.imports.map((i) => `- \`${i.to}\` (línea ${i.line})`).join("\n") : "- Sin imports internos.",
    "",
    ...(gitDiff ? ["## Git diff actual", "```diff", gitDiff, "```", ""] : []),
    "## Código fuente completo",
    "```js",
    rawFile.content,
    "```"
  ].join("\n");

  fs.writeFileSync(outPath, md + "\n", "utf8");
  return { outPath, info, callers };
}

export function formatAudit(analysis) {
  if (!analysis.issues.length) {
    return pc.green("✓ Auditoría limpia: sin imports rotos, secretos, rutas huérfanas, env faltantes ni catch vacíos.");
  }
  const lines = [pc.bold(`Hallazgos de auditoría (${analysis.issues.length}):`)];
  for (const iss of analysis.issues) {
    const tag = iss.severity === "error" ? pc.red("[ERROR]") : pc.yellow("[WARN] ");
    lines.push(`${tag} ${pc.cyan(`${iss.file}:${iss.line}`)} — ${iss.msg}`);
  }
  return lines.join("\n");
}