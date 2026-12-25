// ============================================================================
// src/scanner.js — Escáner de archivos con soporte real de .gitignore
// ============================================================================

import fs from "node:fs";
import path from "node:path";
import ignore from "ignore";

// === BLOQUE 1: Reglas base y clasificación de extensiones ===
// Carpetas pesadas o privadas que SIEMPRE se omiten, exista o no .gitignore.
const IGNORED_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".venv", "venv",
  "map", "coverage", ".cache", "sessions", ".wwebjs_auth", "__pycache__"
]);

// Archivos generados automáticamente que solo meten ruido al análisis.
const IGNORED_FILES = new Set([
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", ".DS_Store"
]);

const CODE_EXTS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx"]);
const STYLE_EXTS = new Set([".css", ".scss", ".sass", ".less"]);
const CONFIG_EXTS = new Set([".json", ".yml", ".yaml", ".toml", ".example", ".sample", ".template"]);
const TEXT_EXTS = new Set([
  ...CODE_EXTS,
  ...STYLE_EXTS,
  ...CONFIG_EXTS,
  ".sql", ".md", ".py", ".java", ".cs", ".html", ".htm", ".sh", ".dockerfile"
]);
const CONFIG_FILES = [
  "vite.config.", "playwright.config.", "prisma.config.", "eslint.config.",
  "tailwind.config.", "postcss.config.", "next.config."
];

const MAX_FILE_BYTES = 512_000;

// === BLOQUE 2: Carga real de .gitignore y filtros de seguridad ===
function shouldIgnoreDir(name) {
  return IGNORED_DIRS.has(name) || name.startsWith("auth_info");
}

function isEnvExampleFile(name) {
  return /^\.env\.(example|sample|template)$/i.test(name);
}

// Detecta archivos .env reales (con contraseñas o API keys) para nunca exponerlos.
function isSecretEnvFile(name) {
  const lower = name.toLowerCase();
  return lower === ".env" || (lower.startsWith(".env.") && !isEnvExampleFile(lower));
}

// Lee el archivo .gitignore de la raíz del proyecto si existe.
function loadGitignore(rootDir) {
  const ig = ignore();
  const gitignorePath = path.join(rootDir, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    return { ig, loaded: false };
  }

  try {
    const raw = fs.readFileSync(gitignorePath, "utf8");
    ig.add(raw);
    return { ig, loaded: true };
  } catch (error) {
    throw new Error(`No se pudo leer ${gitignorePath}: ${error.message}`, { cause: error });
  }
}

// Carga patrones opcionales para exclusiones locales del análisis SAST.
function loadEscarabajoIgnore(rootDir) {
  const ig = ignore();
  const ignorePath = path.join(rootDir, ".escarabajoignore");
  if (!fs.existsSync(ignorePath)) return { ig, loaded: false };
  try {
    ig.add(fs.readFileSync(ignorePath, "utf8"));
    return { ig, loaded: true };
  } catch (error) {
    throw new Error(`No se pudo leer ${ignorePath}: ${error.message}`, { cause: error });
  }
}

// === BLOQUE 3: Recorrido recursivo de carpetas (walk) ===
// Comprueba los filtros de una carpeta y actualiza el contador de omisiones.
function skipDirectory(entry, relPath, gitignore, projectIgnore, stats) {
  const skip = shouldIgnoreDir(entry.name) || gitignore.ignores(`${relPath}/`) ||
    projectIgnore.ignores(`${relPath}/`);
  if (skip) stats.ignoredCount += 1;
  return skip;
}

// Comprueba filtros de archivo, conservando .env como registro sin leer su contenido.
function skipFile(entry, relPath, gitignore, projectIgnore, stats) {
  const secretEnv = isSecretEnvFile(entry.name);
  const envExample = isEnvExampleFile(entry.name);
  const ignored = gitignore.ignores(relPath) || projectIgnore.ignores(relPath);
  const skip = IGNORED_FILES.has(entry.name) || (!secretEnv && !envExample && ignored);
  if (skip) stats.ignoredCount += 1;
  return skip;
}

// Separa tests y configuración de código de producción por ruta y nombre.
function classifyFileRole(relPath) {
  const base = path.posix.basename(relPath);
  const parts = relPath.toLowerCase().split("/");
  if (parts.some((part) => ["tests", "__tests__", "fixtures"].includes(part)) ||
      /\.(?:test|spec)\.[^.]+$/i.test(base)) return "test";
  if (CONFIG_FILES.some((prefix) => base.startsWith(prefix))) return "config";
  return "production";
}

// Lee un archivo textual y construye sus indicadores para los demás módulos.
function isPackableFile(entry, ext, envExample, secretEnv) {
  return !secretEnv && (TEXT_EXTS.has(ext) || envExample || entry.name === "Dockerfile");
}

// Lee contenido solo cuando el tipo de archivo es seguro para empaquetar.
function readContent(absPath, isPackable) {
  if (!isPackable) return "";
  try {
    return fs.readFileSync(absPath, "utf8");
  } catch (error) {
    throw new Error(`No se pudo leer ${absPath}: ${error.message}`, { cause: error });
  }
}

// Clasifica los datos del registro y evita leer cualquier archivo .env real.
function createFileRecord(absPath, relPath, entry) {
  const stat = fs.statSync(absPath);
  if (stat.size > MAX_FILE_BYTES) return null;
  const ext = path.extname(entry.name).toLowerCase();
  const secretEnv = isSecretEnvFile(entry.name);
  const envExample = isEnvExampleFile(entry.name);
  const isPackable = isPackableFile(entry, ext, envExample, secretEnv);
  const content = readContent(absPath, isPackable);
  const dirName = path.dirname(relPath);
  return {
    name: entry.name, relPath, absPath, dir: dirName === "." ? "raiz" : dirName,
    ext, lines: content ? content.split(/\r?\n/).length : 0, size: stat.size,
    isCode: CODE_EXTS.has(ext), isSql: ext === ".sql", isStyle: STYLE_EXTS.has(ext),
    isHtml: ext === ".html" || ext === ".htm",
    isConfig: CONFIG_EXTS.has(ext) || envExample || entry.name === "Dockerfile",
    isSecretEnv: secretEnv, isEnvExample: envExample, isPackable,
    role: classifyFileRole(relPath), content
  };
}

// Recorre el árbol y deriva cada decisión de filtrado a una función acotada.
function walk(rootDir, currentDir, gitignore, projectIgnore, files, stats) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name);
    const relPath = path.relative(rootDir, absPath).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (!skipDirectory(entry, relPath, gitignore, projectIgnore, stats)) {
        walk(rootDir, absPath, gitignore, projectIgnore, files, stats);
      }
      continue;
    }
    if (skipFile(entry, relPath, gitignore, projectIgnore, stats)) continue;
    const record = createFileRecord(absPath, relPath, entry);
    if (record) files.push(record);
    else stats.ignoredCount += 1;
  }
}

// === BLOQUE 4: Árbol visual y función principal scanProject ===
function buildTreeText(files) {
  const root = {};
  for (const file of files) {
    const parts = file.relPath.split("/");
    let node = root;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!node[part]) node[part] = i === parts.length - 1 ? { __lines: file.lines } : {};
      node = node[part];
    }
  }

  const lines = [];
  function render(node, prefix = "") {
    const keys = Object.keys(node).filter((key) => key !== "__lines").sort();
    keys.forEach((key, idx) => {
      const isLast = idx === keys.length - 1;
      const connector = isLast ? "└── " : "├── ";
      const child = node[key];
      const isFile = "__lines" in child && Object.keys(child).length === 1;
      lines.push(`${prefix}${connector}${key}${isFile ? ` (${child.__lines}L)` : "/"}`);
      if (!isFile) render(child, prefix + (isLast ? "    " : "│   "));
    });
  }

  render(root);
  return lines.join("\n");
}

// Punto de entrada público: escanea la carpeta raíz y devuelve el inventario completo.
export function scanProject(rootDir) {
  const { ig: gitignore, loaded: gitignoreLoaded } = loadGitignore(rootDir);
  const { ig: projectIgnore, loaded: escarabajoignoreLoaded } = loadEscarabajoIgnore(rootDir);
  const files = [];
  const stats = { ignoredCount: 0 };
  const scanWarnings = [];

  walk(rootDir, rootDir, gitignore, projectIgnore, files, stats);

  const pkgFile = files.find((file) => file.relPath === "package.json");
  let stack = { name: path.basename(rootDir), dependencies: [] };
  if (pkgFile?.content) {
    try {
      const pkg = JSON.parse(pkgFile.content);
      stack = {
        name: pkg.name || path.basename(rootDir),
        dependencies: Object.keys({
          ...(pkg.dependencies || {}),
          ...(pkg.devDependencies || {})
        })
      };
    } catch (error) {
      scanWarnings.push(`No se pudo interpretar package.json: ${error.message}`);
    }
  }

  return {
    rootDir,
    projectName: stack.name,
    stack,
    files,
    treeText: buildTreeText(files),
    gitignoreLoaded,
    escarabajoignoreLoaded,
    ignoredCount: stats.ignoredCount,
    scanWarnings
  };
}
