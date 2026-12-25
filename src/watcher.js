// === BLOQUE 1: Vigilancia de cambios ===
// Observa archivos de código y espera 400 ms antes de revisar cambios agrupados.
import chokidar from "chokidar";
import path from "node:path";
import { scanProject } from "./scanner.js";
import { analyzeProject } from "./analyzer.js";

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|sql|cs|java)$/i;

// Resume hallazgos de riesgo en un semáforo sencillo para la terminal.
function showSignal(analysis) {
  const critical = analysis.issues.some((issue) =>
    issue.severity === "error" || /ciclo|secreto/i.test(issue.msg)
  );
  const warning = analysis.issues.length > 0;
  const color = critical ? "\u001b[31m" : warning ? "\u001b[33m" : "\u001b[32m";
  const label = critical ? "Rojo" : warning ? "Amarillo" : "Verde";
  console.log(`${color}● ${label}\u001b[0m — ${analysis.issues.length} alerta(s)`);
  for (const issue of analysis.issues.slice(0, 8)) {
    console.log(`  ${issue.file}:${issue.line} — ${issue.msg}`);
  }
}

// Abre la vigilancia y analiza de nuevo tras cada grupo de cambios.
export function startWatcher(rootDir = process.cwd()) {
  let timer;
  const watcher = chokidar.watch(rootDir, {
    ignored: [/(^|[/\\])\./, /node_modules/, /(^|[/\\])map([/\\]|$)/],
    ignoreInitial: true
  });
  const refresh = (changedPath) => {
    if (!CODE_FILE.test(changedPath)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        const analysis = analyzeProject(scanProject(rootDir));
        console.log(`\nCambio: ${path.relative(rootDir, changedPath)}`);
        showSignal(analysis);
      } catch (error) {
        console.error(`No se pudo revisar el cambio: ${error.message}`);
      }
    }, 400);
  };
  watcher.on("all", (event, changedPath) => refresh(changedPath));
  watcher.on("error", (error) => console.error(`Vigía no pudo observar archivos: ${error.message}`));
  console.log("Modo Centinela activo. Presiona Ctrl+C para salir.");
  return watcher;
}
