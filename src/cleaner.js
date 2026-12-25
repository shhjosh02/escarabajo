// === BLOQUE 1: Reporte seguro de deuda técnica ===
// Analiza imports, exports y funciones; nunca modifica ni elimina archivos.
import path from "node:path";
import { createHash } from "node:crypto";
import { parse } from "@babel/parser";
import generateModule from "@babel/generator";
import traverseModule from "@babel/traverse";
import pc from "picocolors";
import { getFunctionName } from "./analyzer.js";

const generate = generateModule.default ?? generateModule;
const traverse = traverseModule.default ?? traverseModule;
const ENTRY_FILE = /^(?:index|main|app)\.[^.]+$/i;

// Excluye puntos de entrada y carpetas que por diseño no se limpian automáticamente.
function isExcluded(relPath) {
  const parts = relPath.split("/");
  return parts.includes("bin") || parts.includes("test") ||
    (parts[0] === "src" && ENTRY_FILE.test(path.posix.basename(relPath)));
}

// Informa módulos de src que no tienen ningún importador dentro del proyecto.
function findOrphanFiles(analysis) {
  const findings = [];
  for (const [relPath] of analysis.codeFiles) {
    if (!relPath.startsWith("src/") || isExcluded(relPath)) continue;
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
    for (const name of new Set(info.exports.map(exportKey))) {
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

// Propone una división concreta usando el rango exacto y el tipo de riesgo.
function functionFixHint(fn) {
  if (fn.length > 60) {
    return `Extrae validaciones de entrada de L${fn.line}-L${Math.min(fn.endLine, fn.line + 8)}, mueve el procesamiento principal a un helper y separa el armado de la salida; deja esta función como coordinadora menor de 60 líneas.`;
  }
  return `Extrae las ramas de decisión de L${fn.line}-L${fn.endLine} a helpers con nombres por responsabilidad y aplana condiciones anidadas con retornos tempranos; deja cada helper por debajo de complejidad 13.`;
}

// Detecta funciones que superan el límite de tamaño o complejidad elegido.
function findLargeFunctions(analysis) {
  const findings = [];
  for (const [relPath, info] of analysis.codeFiles) {
    for (const fn of info.functions) {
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
    item.isCode && item.relPath.startsWith("src/") && !isExcluded(item.relPath)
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
  const findings = [
    ...findOrphanFiles(analysis),
    ...findUnusedExports(analysis),
    ...findLargeFunctions(analysis),
    ...findDuplicateBodies(analysis)
  ].sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
  return {
    findings,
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
  if (!report.findings.length) return pc.green("Reporte limpio: no se detectó deuda limpiable. No se borró ningún archivo.");
  return [
    pc.bold(`Deuda técnica detectada (${report.summary.total}):`),
    ...report.findings.map((item) =>
      `${pc.yellow(item.rule)} ${pc.cyan(`${item.file}:${item.line}`)} — ${item.message}\n  Sugerencia: ${item.fixHint}`
    ),
    "Modo seguro: este comando solo informa; no elimina ni modifica código."
  ].join("\n");
}
