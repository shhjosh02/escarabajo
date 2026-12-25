// === BLOQUE 1: Reporte seguro de deuda técnica ===
// Analiza imports, exports y funciones; nunca modifica ni elimina archivos.
import path from "node:path";
import { createHash } from "node:crypto";
import { parse } from "@babel/parser";
import generateModule from "@babel/generator";
import traverseModule from "@babel/traverse";
import pc from "picocolors";
import { getFunctionName } from "./analyzer.js";
import { applyLineSuppressions } from "./suppressions.js";

const generate = generateModule.default ?? generateModule;
const traverse = traverseModule.default ?? traverseModule;
const ENTRY_FILE = /^(?:index|main|app)\.[^.]+$/i;

// Excluye puntos de entrada y carpetas que por diseño no se limpian automáticamente.
function isExcluded(relPath) {
  const parts = relPath.split("/");
  return parts.includes("bin") || parts.includes("test") ||
    (parts[0] === "src" && ENTRY_FILE.test(path.posix.basename(relPath)));
}

// Identifica módulos que cargan default por router o convención del framework.
function isRoutedDefaultExport(relPath, exportName) {
  if (exportName !== "default" || !/\.[jt]sx?$/i.test(relPath)) return false;
  return /^(?:src\/pages|pages|app|src\/app)\//.test(relPath);
}

// Informa módulos de src que no tienen ningún importador dentro del proyecto.
function findOrphanFiles(analysis) {
  const findings = [];
  for (const [relPath, info] of analysis.codeFiles) {
    if (!relPath.startsWith("src/") || isExcluded(relPath) || info.fileRole !== "production") continue;
    if (analysis.reverseDeps.get(relPath)?.length) continue;
    findings.push({
      rule: "ORPHAN_SOURCE_FILE", file: relPath, line: 1,
      message: "Este archivo de código no tiene imports internos detectados.",
      fixHint: "Confirma si es un punto de entrada o una integración externa; si tiene uso, agrega una referencia explícita. No lo borres sin verificarlo."
    });
  }
  return findings;
}

// Normaliza exports default para compararlos con imports del proyecto.
function exportKey(name) {
  return name.startsWith("default:") ? "default" : name;
}

// Revisa si otro archivo importa un export concreto o importa el módulo completo.
function hasInternalUsage(codeFiles, sourcePath, exportName) {
  for (const [importer, info] of codeFiles) {
    if (importer === sourcePath) continue;
    for (const item of info.imports) {
      if (item.to === sourcePath && (item.names.includes("*") || item.names.includes(exportName))) return true;
    }
  }
  return false;
}

// Detecta nombres exportados que ningún módulo local solicita.
function findUnusedExports(analysis) {
  const findings = [];
  for (const [relPath, info] of analysis.codeFiles) {
    if (info.fileRole === "config") continue;
    for (const name of new Set(info.exports.map(exportKey))) {
      if (isRoutedDefaultExport(relPath, name)) continue;
      if (hasInternalUsage(analysis.codeFiles, relPath, name)) continue;
      const symbol = info.symbols.find((item) => item.name === name);
      findings.push({
        rule: "UNUSED_INTERNAL_EXPORT", file: relPath, line: symbol?.startLine ?? 1,
        exportName: name,
        message: `El export "${name}" no aparece importado por otro archivo del proyecto.`,
        fixHint: "Comprueba si es parte de la API pública; si solo es interno, considera quitar el export tras revisar consumidores externos."
      });
    }
  }
  return findings;
}

// Prioriza la extracción usando métricas recogidas del AST de esta función.
function functionFixHint(fn) {
  const metrics = fn.metrics ?? {};
  if (metrics.jsx || metrics.hooks) {
    return `Componente React con ${metrics.stateHooks ?? 0} useState, ${metrics.effectHooks ?? 0} useEffect y ${metrics.jsx ?? 0} nodos JSX; extrae primero ${metrics.effectHooks ? "los efectos" : "el bloque de renderizado más repetido"} a un hook o componente auxiliar.`;
  }
  return `Lógica con ${metrics.ifs ?? 0} if, ${metrics.switches ?? 0} casos switch, ${metrics.loops ?? 0} bucles (anidamiento máximo ${metrics.maxLoopDepth ?? 0}) y ${metrics.catches ?? 0} catch; extrae primero el bloque de control con más decisiones de L${fn.line}-L${fn.endLine}.`;
}

// Detecta funciones que superan el límite de tamaño o complejidad elegido.
function findLargeFunctions(analysis) {
  const findings = [];
  for (const [relPath, info] of analysis.codeFiles) {
    for (const fn of info.functions) {
      if (fn.testCallback) continue;
      if (fn.length <= 60 && fn.complexity <= 12) continue;
      findings.push({
        rule: "OVERSIZED_FUNCTION", file: relPath, line: fn.line,
        startLine: fn.line, endLine: fn.endLine, length: fn.length, complexity: fn.complexity,
        message: `${fn.name} ocupa L${fn.line}-L${fn.endLine}: ${fn.length} líneas, complejidad ${fn.complexity}.`,
        fixHint: functionFixHint(fn)
      });
    }
  }
  return findings;
}

// Convierte el cuerpo Babel a una huella estable que ignora espacios y comentarios.
function bodyFingerprint(body) {
  const normalized = generate(body, { compact: true, comments: false }).code;
  if (normalized.length < 20) return "";
  return createHash("sha256").update(normalized).digest("hex");
}

// Reúne funciones de un archivo con su huella y ubicación para comparar cuerpos.
function functionBodies(file) {
  const ast = parse(file.content, {
    sourceType: "unambiguous",
    plugins: ["typescript", "jsx", "decorators-legacy", "classProperties", "topLevelAwait"]
  });
  const found = [];
  traverse(ast, {
    Function(pathNode) {
      const fingerprint = bodyFingerprint(pathNode.node.body);
      if (!fingerprint) return;
      found.push({
        fingerprint, file: file.relPath, name: getFunctionName(pathNode),
        line: pathNode.node.loc?.start.line ?? 1
      });
    }
  });
  return found;
}

// Agrupa cuerpos repetidos y reporta cada aparición posterior a la primera.
function findDuplicateBodies(analysis) {
  const groups = new Map();
  const sourceFiles = analysis.scan.files.filter((item) =>
    item.isCode && item.role === "production" &&
    item.relPath.startsWith("src/") && !isExcluded(item.relPath)
  );
  for (const file of sourceFiles) {
    for (const body of functionBodies(file)) {
      if (!groups.has(body.fingerprint)) groups.set(body.fingerprint, []);
      groups.get(body.fingerprint).push(body);
    }
  }
  const findings = [];
  for (const copies of groups.values()) {
    for (const duplicate of copies.slice(1)) {
      const first = copies[0];
      findings.push({
        rule: "DUPLICATE_FUNCTION_BODY", file: duplicate.file, line: duplicate.line,
        duplicateOf: `${first.file}:${first.line}`,
        message: `${duplicate.name} repite el cuerpo de ${first.name} en ${first.file}:${first.line}.`,
        fixHint: "Compara contratos y efectos secundarios; si hacen lo mismo, extrae una función compartida y conserva ambos nombres públicos."
      });
    }
  }
  return findings;
}

// Ejecuta todos los detectores y devuelve un reporte de solo lectura.
export function analyzeCleanliness(analysis) {
  const detected = [
    ...findOrphanFiles(analysis),
    ...findUnusedExports(analysis),
    ...findLargeFunctions(analysis),
    ...findDuplicateBodies(analysis)
  ];
  const suppressed = applyLineSuppressions(detected, analysis.scan.files);
  const findings = suppressed.findings.sort((left, right) =>
    left.file.localeCompare(right.file) || left.line - right.line
  );
  return {
    findings,
    ignoredCount: suppressed.ignoredCount,
    summary: {
      total: findings.length,
      orphanFiles: findings.filter((item) => item.rule === "ORPHAN_SOURCE_FILE").length,
      unusedExports: findings.filter((item) => item.rule === "UNUSED_INTERNAL_EXPORT").length,
      oversizedFunctions: findings.filter((item) => item.rule === "OVERSIZED_FUNCTION").length,
      duplicateBodies: findings.filter((item) => item.rule === "DUPLICATE_FUNCTION_BODY").length
    }
  };
}

// Imprime un JSON integrable o un resumen claro sin borrar código.
export function formatCleaning(report, json = false) {
  if (json) return JSON.stringify(report, null, 2);
  if (!report.findings.length) {
    const clean = pc.green("Reporte limpio: no se detectó deuda limpiable. No se borró ningún archivo.");
    return report.ignoredCount ? `${clean}\nSupresiones explícitas: ${report.ignoredCount}` : clean;
  }
  return [
    pc.bold(`Deuda técnica detectada (${report.summary.total}):`),
    ...report.findings.map((item) =>
      `${pc.yellow(item.rule)} ${pc.cyan(`${item.file}:${item.line}`)} — ${item.message}\n  Sugerencia: ${item.fixHint}`
    ),
    ...(report.ignoredCount ? [`Supresiones explícitas: ${report.ignoredCount}`] : []),
    "Modo seguro: este comando solo informa; no elimina ni modifica código."
  ].join("\n");
}
