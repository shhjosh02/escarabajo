import fs from "node:fs";
import path from "node:path";

const IGNORED_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".venv", "venv",
  "map", "coverage", ".cache", "sessions", ".wwebjs_auth", "__pycache__"
]);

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
  ".sql", ".md", ".py", ".java", ".html", ".htm", ".sh", ".dockerfile"
]);

function shouldIgnoreDir(name) {
  return IGNORED_DIRS.has(name) || name.startsWith("auth_info");
}

function isSecretEnvFile(name) {
  const lower = name.toLowerCase();
  return lower === ".env" || (lower.startsWith(".env.") && !isEnvExampleFile(lower));
}

function isEnvExampleFile(name) {
  return /^\.env\.(example|sample|template)$/i.test(name);
}

function walk(rootDir, currentDir, files) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name);
    const relPath = path.relative(rootDir, absPath).replace(/\\/g, "/");

    if (entry.isDirectory()) {
      if (!shouldIgnoreDir(entry.name)) walk(rootDir, absPath, files);
      continue;
    }

    if (IGNORED_FILES.has(entry.name)) continue;
    const ext = path.extname(entry.name).toLowerCase();
    const stat = fs.statSync(absPath);
    if (stat.size > 512_000) continue;

    const secretEnv = isSecretEnvFile(entry.name);
    const envExample = isEnvExampleFile(entry.name);
    const isCode = CODE_EXTS.has(ext);
    const isSql = ext === ".sql";
    const isStyle = STYLE_EXTS.has(ext);
    const isHtml = ext === ".html" || ext === ".htm";
    const isConfig = CONFIG_EXTS.has(ext) || envExample || entry.name === "Dockerfile";
    const isPackable = !secretEnv && (TEXT_EXTS.has(ext) || envExample || entry.name === "Dockerfile");

    let content = "";
    let lines = 0;
    if (isPackable) {
      try {
        content = fs.readFileSync(absPath, "utf8");
        lines = content ? content.split(/\r?\n/).length : 0;
      } catch {
        content = "";
      }
    }

    const dir = path.dirname(relPath) === "." ? "raiz" : path.dirname(relPath);
    files.push({
      name: entry.name,
      relPath,
      absPath,
      dir,
      ext,
      lines,
      size: stat.size,
      isCode,
      isSql,
      isStyle,
      isHtml,
      isConfig,
      isSecretEnv: secretEnv,
      isEnvExample: envExample,
      isPackable,
      content
    });
  }
}

function buildTreeText(files) {
  const root = {};
  for (const file of files) {
    const parts = file.relPath.split("/");
    let node = root;
    for (let i = 0; i < parts.length; i++) {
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

export function scanProject(rootDir) {
  const files = [];
  walk(rootDir, rootDir, files);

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
    } catch {
      // Ignora package.json inválido.
    }
  }

  return {
    rootDir,
    projectName: stack.name,
    stack,
    files,
    treeText: buildTreeText(files)
  };
}