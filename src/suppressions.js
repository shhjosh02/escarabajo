// === BLOQUE 1: Supresión puntual por línea ===
// Reconoce el comentario de una línea anterior y filtra hallazgos por archivo.
const DIRECTIVE = /^\s*\/\/\s*escarabajo-ignore-next-line(?:\s*:\s*.*)?\s*$/;

// Comprueba si la línea inmediatamente anterior autoriza omitir el hallazgo.
function hasDirective(content, line) {
  if (line < 2) return false;
  return DIRECTIVE.test(content.split(/\r?\n/)[line - 2] ?? "");
}

// Separa hallazgos visibles de los silenciados y cuenta las supresiones explícitas.
export function applyLineSuppressions(findings, files) {
  const contents = new Map(files.map((file) => [file.relPath, file.content]));
  const visible = [];
  let ignoredCount = 0;
  for (const finding of findings) {
    const content = contents.get(finding.file) ?? "";
    if (hasDirective(content, finding.line ?? 1)) ignoredCount += 1;
    else visible.push(finding);
  }
  return { findings: visible, ignoredCount };
}
