// === BLOQUE 1: Radiografía comprensible ===
// Resume un archivo con datos del análisis y una pregunta breve para comprobar comprensión.
import pc from "picocolors";
import path from "node:path";
import { cleanRelativePath } from "./packer.js";

// Convierte etiquetas internas de efectos en palabras cotidianas.
function describeEffects(effects) {
  return effects.length ? effects.join(", ") : "No se detectan efectos externos directos.";
}

// Explica el propósito probable a partir del rol reconocido por el analizador.
function explainRole(role) {
  return role === "Archivo auxiliar"
    ? "Apoya otras partes del proyecto; su responsabilidad concreta depende de lo que exporta."
    : `Su papel probable es: ${role}.`;
}

// Muestra imports, callers, efectos, complejidad y alertas de un archivo.
export function explainFile(analysis, target) {
  const relPath = cleanRelativePath(target, analysis.scan.rootDir);
  const info = analysis.codeFiles.get(relPath);
  if (!info) throw new Error(`No encontré un archivo JavaScript/TypeScript analizado: ${relPath}`);
  const callers = analysis.reverseDeps.get(relPath) ?? [];
  const alerts = analysis.issues.filter((issue) => issue.file === relPath);
  const functions = [...info.functions].sort((a, b) => b.complexity - a.complexity);
  const lines = [
    pc.bold(`Radiografía: ${relPath}`),
    `Rol: ${explainRole(info.role)}`,
    `Importa: ${info.imports.map((item) => item.to).join(", ") || "nada interno"}`,
    `Lo usan: ${callers.map((item) => `${item.from}:${item.line}`).join(", ") || "ningún caller interno detectado"}`,
    `Efectos secundarios: ${describeEffects(info.effects)}`
  ];
  lines.push("\nFunciones (mayor complejidad primero):");
  if (!functions.length) lines.push("  No se detectaron funciones.");
  for (const fn of functions) lines.push(`  - ${fn.name}: complejidad ${fn.complexity}, ${fn.length} líneas (L${fn.line})`);
  lines.push("\nAlertas:");
  lines.push(...(alerts.length ? alerts.map((item) => `  - ${item.msg}`) : ["  Sin alertas detectadas."]));
  lines.push(`\nPregunta: ¿Qué responsabilidad concreta tiene ${path.basename(relPath)} dentro del flujo que lo llama?`);
  return lines.join("\n");
}
