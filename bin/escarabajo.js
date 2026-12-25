#!/usr/bin/env node
// === BLOQUE 1: Dependencias y ajustes del CLI ===
// Conecta los módulos de análisis y prepara el menú de comandos v3.
import path from "node:path";
import { Command } from "commander";
import pc from "picocolors";
import { scanProject } from "../src/scanner.js";
import { analyzeProject } from "../src/analyzer.js";
import { exportMapBundle, exportImpactReport, formatAudit, formatDoctor } from "../src/exporter.js";
import { explainFile } from "../src/mentor.js";
import { runInteractive } from "../src/interactive.js";
import { startWatcher } from "../src/watcher.js";
import { analyzeSecurity, formatSecurity } from "../src/security.js";
import { analyzeCleanliness, formatCleaning } from "../src/cleaner.js";
import {
  exportPack,
  exportBriefing,
  exportDiff,
  inspectSymbols,
  exportSurgicalSlice,
  applySurgicalPatch
} from "../src/packer.js";

const program = new Command();

// Configuración compartida de nombre, descripción y versión.
program
  .name("escarabajo")
  .description("Escarabajo v3.1 — análisis de arquitectura, seguridad, deuda técnica y contexto para IA")
  .version("3.1.0");

// === BLOQUE 2: Mapa y preparación de contexto ===
// Cada comando construye el análisis una sola vez y delega la escritura al módulo responsable.
program
  .command("mapa")
  .description("Genera map/ con PNG, visor.html, ARQUITECTURA.md y CONTRATOS.md (cruce FE↔BE y .env)")
  .option("--no-img", "Genera solo .mmd, visor.html y Markdown sin llamar a Kroki")
  .action(async (opts) => {
    const scan = scanProject(process.cwd());
    const analysis = analyzeProject(scan);
    console.log(pc.cyan(`🪲 Escaneando ${scan.projectName} (${analysis.codeFiles.size} código, ${analysis.tables.length} tablas SQL)...`));

    const { mapDir, results } = await exportMapBundle(analysis, { renderImages: opts.img });
    for (const r of results) {
      if (r.res.png) console.log(pc.green(`  ✓ map/${r.label}.png`));
      else if (opts.img) console.log(pc.yellow(`  ! map/${r.label}.mmd (sin PNG: ${r.res.error})`));
    }
    const orphans = analysis.apiCrossMap.orphanFrontend.length;
    const missingEnv = analysis.envAudit.missingInExample.length;
    console.log(pc.green(`\n✓ Listo en ${mapDir}`));
    if (orphans) console.log(pc.yellow(`  ! ${orphans} llamada(s) frontend sin ruta backend detectada (revisa map/CONTRATOS.md)`));
    if (missingEnv) console.log(pc.yellow(`  ! ${missingEnv} variable(s) process.env ausentes en .env.example`));
  });

program
  .command("pack <rutas...>")
  .description("Empaqueta archivos/carpetas (o rangos archivo:10-80) en un solo .md numerado con callers y tipos")
  .option("-o, --out <archivo>", "Ruta de salida", "map/PACK_contexto.md")
  .option("--no-deps", "No adjuntar automáticamente archivos de tipos/contratos importados")
  .option("--max-tokens <n>", "Presupuesto máximo real de tokens", "8000")
  .option("--skeleton", "Empaqueta firmas y contratos sin cuerpos internos")
  .option("--prompt", "Añade instrucciones para devolver solo un parche JSON válido")
  .action((rutas, opts) => {
    const scan = scanProject(process.cwd());
    const analysis = analyzeProject(scan);
    const res = exportPack(analysis, rutas, {
      outFile: opts.out, includeDeps: opts.deps, maxTokens: Number(opts.maxTokens),
      skeleton: Boolean(opts.skeleton), prompt: Boolean(opts.prompt)
    });
    console.log(pc.green(`✓ Pack generado: ${path.relative(process.cwd(), res.outPath)}`));
    console.log(pc.cyan(`  Archivos: ${res.filesCount} (+${res.autoDepsCount} tipos/contratos) | Líneas: ${res.totalLines} | ~${res.tokensEst.toLocaleString("en-US")} tokens`));
    res.skipped.forEach((s) => console.log(pc.yellow(`  ! Omitido: ${s}`)));
  });

program
  .command("briefing <tarea>")
  .description("Prepara contexto relevante completo y el esqueleto del resto del proyecto")
  .option("-m, --max-tokens <n>", "Presupuesto máximo real de tokens", "8000")
  .option("-o, --out <archivo>", "Ruta de salida", "map/BRIEFING.md")
  .action((tarea, opts) => {
    const analysis = analyzeProject(scanProject(process.cwd()));
    const result = exportBriefing(analysis, tarea, { maxTokens: Number(opts.maxTokens), outFile: opts.out });
    console.log(pc.green(`✓ Briefing generado: ${path.relative(process.cwd(), result.outPath)}`));
    console.log(pc.cyan(`  Archivos: ${result.filesCount} | Relevantes y callers: ${result.relevant.length} | ${result.tokensEst} tokens`));
  });

// === BLOQUE 3: Inspección y cambios seguros ===
// Los informes conservan comandos previos; aplicar valida y revierte si falla la verificación.
program
  .command("explicar <archivo>")
  .description("Muestra la radiografía del archivo, sus callers, efectos y complejidad")
  .action((archivo) => {
    const analysis = analyzeProject(scanProject(process.cwd()));
    console.log(explainFile(analysis, archivo));
  });

program
  .command("diff")
  .description("Genera map/DIFF_ia.md con git status, git diff, archivos nuevos y callers impactados")
  .option("-o, --out <archivo>", "Ruta de salida", "map/DIFF_ia.md")
  .option("--staged", "Incluir únicamente cambios en staging (git diff --cached)")
  .action((opts) => {
    const scan = scanProject(process.cwd());
    const analysis = analyzeProject(scan);
    const res = exportDiff(analysis, { outFile: opts.out, stagedOnly: Boolean(opts.staged) });
    console.log(pc.green(`✓ Diff listo: ${path.relative(process.cwd(), res.outPath)}`));
    console.log(pc.cyan(`  Tocados: ${res.changedCount} | Nuevos: ${res.untrackedCount} | ~${res.tokensEst.toLocaleString("en-US")} tokens`));
  });

program
  .command("cirugia <archivo> [objetivo]")
  .description("Lista símbolos con líneas exactas o extrae solo una función/rango (ej. 120-180) a map/CIRUGIA_*.md")
  .option("-c, --contexto <lineas>", "Líneas extra antes y después del bloque", "5")
  .action((archivo, objetivo, opts) => {
    const scan = scanProject(process.cwd());
    const analysis = analyzeProject(scan);

    if (!objetivo) {
      const info = inspectSymbols(analysis, archivo);
      console.log(pc.bold(`${info.relPath} (${info.lines}L)`));
      if (!info.symbols.length) {
        console.log(pc.dim("  Sin símbolos top-level detectados."));
      } else {
        for (const s of info.symbols) {
          const exp = s.exported ? pc.green("export ") : "";
          console.log(`  ${pc.cyan(`L${String(s.startLine).padStart(3, "0")}-L${String(s.endLine).padStart(3, "0")}`)}  ${exp}${pc.yellow(s.kind)} ${s.name}`);
        }
      }
      if (info.routes.length) {
        console.log(pc.bold("\n  Rutas detectadas:"));
        info.routes.forEach((r) => console.log(`  ${pc.cyan(`L${String(r.line).padStart(3, "0")}`)}  ${r.method} ${r.normalizedPath}`));
      }
      return;
    }

    const res = exportSurgicalSlice(analysis, archivo, objetivo, { contextLines: Number(opts.contexto) || 5 });
    console.log(pc.green(`✓ Corte quirúrgico listo: ${path.relative(process.cwd(), res.outPath)}`));
    console.log(pc.cyan(`  ${res.label} → ventana L${res.from}-L${res.to} (~${res.tokensEst} tokens)`));
  });

program
  .command("aplicar <parche>")
  .description("Aplica un parche JSON quirúrgico con validación estricta de anclas (atómico: todo o nada)")
  .option("--dry-run", "Valida y simula el parche sin escribir en disco")
  .option("--verify <cmd>", "Comando de verificación; si falla, revierte el parche")
  .action((parche, opts) => {
    const res = applySurgicalPatch(process.cwd(), parche, { dryRun: Boolean(opts.dryRun), verify: opts.verify });
    const modeTag = res.dryRun ? pc.yellow("[DRY-RUN]") : pc.green("[APLICADO]");
    console.log(`${modeTag} ${res.description} (${res.filesTouched} archivo(s))`);
    for (const item of res.report) {
      const delta = item.deltaLines >= 0 ? `+${item.deltaLines}` : `${item.deltaLines}`;
      console.log(`  ✓ ${item.file} (${item.action}, ${delta} líneas)`);
    }
  });

program
  .command("impacto <archivo>")
  .description("Genera map/IMPACTO_<archivo>.md con callers, imports y código completo")
  .action((archivo) => {
    const scan = scanProject(process.cwd());
    const analysis = analyzeProject(scan);
    const { outPath, info, callers } = exportImpactReport(analysis, archivo);
    console.log(pc.green(`✓ Reporte generado: ${path.relative(process.cwd(), outPath)}`));
    console.log(pc.cyan(`  Imports internos: ${info.imports.length} | Callers que dependen de él: ${callers.length}`));
    callers.forEach((c) => console.log(`   ↳ ${c.from}:${c.line}`));
  });

program
  .command("audit")
  .description("Audita imports rotos, posibles secretos, rutas huérfanas, env faltantes, catch vacíos y funciones largas")
  .action(() => {
    const scan = scanProject(process.cwd());
    const analysis = analyzeProject(scan);
    console.log(formatAudit(analysis));
  });

program
  .command("doctor")
  .description("Calcula el puntaje de salud del proyecto")
  .option("--json", "Imprime únicamente el informe JSON")
  .action((opts) => {
    const analysis = analyzeProject(scanProject(process.cwd()));
    const security = analyzeSecurity(analysis);
    const cleanliness = analyzeCleanliness(analysis);
    console.log(formatDoctor(analysis, Boolean(opts.json), security, cleanliness));
  });

program
  .command("seguridad")
  .description("Busca riesgos SAST en JavaScript y TypeScript")
  .option("--json", "Imprime únicamente el arreglo JSON de hallazgos")
  .action((opts) => {
    const analysis = analyzeProject(scanProject(process.cwd()));
    console.log(formatSecurity(analyzeSecurity(analysis), Boolean(opts.json)));
  });

program
  .command("limpiar")
  .description("Reporta deuda técnica sin borrar ni modificar archivos")
  .option("--json", "Imprime el reporte JSON")
  .action((opts) => {
    const analysis = analyzeProject(scanProject(process.cwd()));
    console.log(formatCleaning(analyzeCleanliness(analysis), Boolean(opts.json)));
  });

program
  .command("vigia")
  .description("Activa el Modo Centinela para vigilar cambios en código")
  .action(() => startWatcher(process.cwd()));

program
  .command("arbol")
  .description("Imprime el árbol limpio de rutas y estadísticas rápidas")
  .action(() => {
    const scan = scanProject(process.cwd());
    console.log(pc.bold(`${scan.projectName} (${scan.files.length} archivos)`));
    console.log(scan.treeText);
  });

// Si no hay argumentos, ofrece las mismas acciones en un menú guiado.
if (process.argv.length === 2) await runInteractive();
else program.parse();