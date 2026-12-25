// === BLOQUE 1: Firmas para lenguajes fuera de JavaScript ===
// Extrae declaraciones sin ejecutar el contenido ni depender de descargas.
import fs from "node:fs";
import path from "node:path";

const GRAMMAR_NAMES = {
  ".py": "python", ".sql": "sql", ".cs": "c_sharp", ".java": "java"
};

// Busca una gramática ya instalada; no intenta obtener archivos de Internet.
function findGrammar(extension, rootDir) {
  const name = GRAMMAR_NAMES[extension];
  if (!name) return null;
  const candidates = [
    path.join(rootDir, "node_modules", `tree-sitter-${name}`, "tree-sitter.wasm"),
    path.join(rootDir, "node_modules", `tree-sitter-${name}`, `${name}.wasm`)
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

// === BLOQUE 2: Plan B estructural sin gramáticas externas ===
// Reconoce encabezados comunes y devuelve nombre, categoría y línea.
function extractWithPatterns(source, extension) {
  const patterns = {
    ".py": /^\s*(?:async\s+)?(?:def|class)\s+[\w.]+[^\n]*:?/,
    ".sql": /^\s*(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE|VIEW|TABLE)|ALTER\s+TABLE)\b[^\n]*/i,
    ".cs": /^\s*(?:(?:public|private|protected|internal|static|async|abstract|virtual|override|sealed|partial)\s+)*(?:class|interface|struct|enum|record)\s+\w+[^\n]*|^\s*(?:(?:public|private|protected|internal|static|async|virtual|override|sealed)\s+)+[\w<>,?\[\].]+\s+\w+\s*\([^;]*\)/,
    ".java": /^\s*(?:(?:public|private|protected|static|abstract|final|synchronized)\s+)*(?:class|interface|enum|record)\s+\w+[^\n]*|^\s*(?:(?:public|private|protected|static|final|synchronized|abstract)\s+)+[\w<>,?\[\].]+\s+\w+\s*\([^;]*\)/
  };
  const pattern = patterns[extension];
  if (!pattern) return [];
  return String(source).split(/\r?\n/).flatMap((line, index) => {
    const match = line.match(pattern);
    if (!match) return [];
    const text = match[0].trim();
    const kind = extension === ".sql" ? "objeto SQL" :
      /\bclass\b|\binterface\b|\bstruct\b|\benum\b|\brecord\b/i.test(text) ? "tipo" : "función";
    return [{ name: text.replace(/[{:;]+$/, ""), kind, line: index + 1, parser: "regex" }];
  });
}

// Expone el plan B síncrono para informes que no pueden esperar un parser externo.
export function extractPolyglotFallback(source, filename) {
  return extractWithPatterns(source, path.extname(filename).toLowerCase());
}

// === BLOQUE 3: Adaptador seguro Tree-sitter ===
// Devuelve firmas con Tree-sitter si ya hay gramática; de lo contrario usa el plan B.
export async function extractPolyglotSignatures(source, filename, rootDir = process.cwd()) {
  const extension = path.extname(filename).toLowerCase();
  const grammarPath = findGrammar(extension, rootDir);
  if (grammarPath) {
    try {
      const { Parser, Language } = await import("web-tree-sitter");
      await Parser.init();
      const parser = new Parser();
      parser.setLanguage(await Language.load(grammarPath));
      const tree = parser.parse(String(source));
      const signatures = [];
      const visit = (node) => {
        if (/function|method|class|interface|struct|enum|procedure|create_table/i.test(node.type)) {
          signatures.push({
            name: node.text.split(/\r?\n/, 1)[0].trim(),
            kind: node.type,
            line: node.startPosition.row + 1,
            parser: "tree-sitter"
          });
        }
        for (let index = 0; index < node.childCount; index += 1) visit(node.child(index));
      };
      visit(tree.rootNode);
      parser.delete();
      return signatures;
    } catch (error) {
      console.warn(`Tree-sitter no pudo leer ${filename}; se usará el extractor estructural: ${error.message}`);
      return extractWithPatterns(source, extension);
    }
  }
  return extractWithPatterns(source, extension);
}
