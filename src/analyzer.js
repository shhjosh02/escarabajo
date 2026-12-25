// === BLOQUE 1: Herramientas de lectura estática (sin ejecutar el proyecto) ===
// Este módulo lee JavaScript/TypeScript como árbol y conecta sus referencias.
import path from "node:path";
import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import { extractPolyglotFallback } from "./polyglot.js";
import { applyLineSuppressions } from "./suppressions.js";

const traverse = traverseModule.default ?? traverseModule;
const RESOLVE_EXTS = [
  "", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  "/index.js", "/index.mjs", "/index.ts", "/index.tsx"
];
const SECRET_REGEX = /\b(sk-[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|ghp_[A-Za-z0-9]{20,})\b/;
const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "head"]);
const ENV_BUILTINS = new Set(["NODE_ENV", "MODE", "DEV", "PROD", "SSR", "BASE_URL", "TZ", "HOME", "PATH", "PWD"]);
const ENV_EXAMPLE = /^\.env\.(?:example|sample|template)$/i;
const TEST_HOOKS = new Set(["describe", "it", "test", "beforeEach", "afterEach"]);

// Resuelve imports relativos e informa claramente los que no existen.
function resolveInternalImport(from, specifier, fileSet) {
  if (!specifier?.startsWith(".")) return null;
  const raw = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  for (const extension of RESOLVE_EXTS) if (fileSet.has(raw + extension)) return raw + extension;
  return `ROTO:${raw}`;
}

// Crea el registro común que usan la auditoría, el mentor y los diagramas.
function createFileInfo(file) {
  return {
    relPath: file.relPath, dir: file.dir, lines: file.lines, imports: [], externalDeps: [],
    exports: [], functions: [], symbols: [], routes: [], routeDetails: [], clientCalls: [],
    envVars: [], effects: [], hasTypes: false, role: "", fileRole: file.role ?? "production"
  };
}

// Convierte expresiones de URL habituales a texto y marca los valores dinámicos.
function readUrl(node) {
  if (node?.type === "StringLiteral") return node.value;
  if (node?.type === "TemplateLiteral") return node.quasis.map((part, index) =>
    `${part.value.cooked ?? part.value.raw}${index < node.expressions.length ? ":param" : ""}`
  ).join("");
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    return `${readUrl(node.left) ?? ""}${readUrl(node.right) ?? ":param"}`;
  }
  return null;
}

// Agrega una ruta detectada sin duplicar la misma ubicación.
function addRoute(info, method, rawPath, line, dynamic = false) {
  if (!rawPath?.startsWith("/")) return;
  const route = { method, rawPath, normalizedPath: rawPath.replace(/:[\w]+/g, ":param"), line, dynamic };
  if (info.routeDetails.some((item) => item.line === line && item.method === method)) return;
  info.routeDetails.push(route);
  info.routes.push(`${method} ${route.normalizedPath}`);
}

// Agrega una referencia a variable de entorno al archivo y al índice global.
function addEnv(info, usage, file, name, line) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(String(name ?? ""))) return;
  if (info.envVars.some((item) => item.name === name && item.line === line)) return;
  info.envVars.push({ name, line });
  info.effects.push("variables-env");
  if (!usage.has(name)) usage.set(name, []);
  usage.get(name).push({ file: file.relPath, line });
}

// === BLOQUE 2: Medición de complejidad por función ===
// Cuenta decisiones de flujo y evita mezclar las funciones internas con la externa.
function measureFunction(functionPath) {
  let complexity = 1;
  const metrics = {
    ifs: 0, switches: 0, loops: 0, loopDepth: 0, maxLoopDepth: 0,
    catches: 0, hooks: 0, stateHooks: 0, effectHooks: 0, jsx: 0
  };
  const loopVisitor = {
    enter() { complexity += 1; enterLoop(metrics); },
    exit() { exitLoop(metrics); }
  };
  functionPath.traverse({
    Function(inner) { inner.skip(); },
    IfStatement() { complexity += 1; metrics.ifs += 1; },
    SwitchCase(branch) { if (branch.node.test) { complexity += 1; metrics.switches += 1; } },
    ForStatement: loopVisitor,
    ForInStatement: loopVisitor,
    ForOfStatement: loopVisitor,
    WhileStatement: loopVisitor,
    DoWhileStatement: loopVisitor,
    CatchClause() { complexity += 1; metrics.catches += 1; },
    CallExpression(pathNode) {
      const callee = pathNode.node.callee;
      if (callee.type !== "Identifier") return;
      if (/^use(?:State|Effect|Reducer|Memo|Callback|Context|Ref)$/.test(callee.name)) metrics.hooks += 1;
      if (callee.name === "useState") metrics.stateHooks += 1;
      if (callee.name === "useEffect") metrics.effectHooks += 1;
    },
    JSXElement() { metrics.jsx += 1; },
    JSXFragment() { metrics.jsx += 1; },
    LogicalExpression(branch) {
      if (branch.node.operator === "&&" || branch.node.operator === "||") complexity += 1;
    },
    ConditionalExpression() { complexity += 1; }
  });
  return { complexity, metrics };
}

// Actualiza profundidad de bucles para distinguir anidamiento de cantidad.
function enterLoop(metrics) {
  metrics.loops += 1;
  metrics.loopDepth += 1;
  metrics.maxLoopDepth = Math.max(metrics.maxLoopDepth, metrics.loopDepth);
}

function exitLoop(metrics) {
  metrics.loopDepth -= 1;
}

// Identifica funciones dentro del callback de un hook de pruebas.
function isTestCallback(functionPath) {
  let current = functionPath;
  while (current.parentPath) {
    const parent = current.parentPath;
    if (parent.isCallExpression() &&
        TEST_HOOKS.has(parent.node.callee?.name) &&
        parent.node.arguments.includes(current.node)) return true;
    current = parent;
  }
  return false;
}

// Describe una función: nombre, rango, tamaño y decisiones de control.
function registerFunction(functionPath, file, info, issues) {
  const node = functionPath.node;
  const name = node.id?.name ?? functionPath.parentPath.node.id?.name ??
    node.key?.name ?? `anónima L${node.loc?.start.line ?? 1}`;
  const line = node.loc?.start.line ?? 1;
  const endLine = node.loc?.end.line ?? line;
  const length = endLine - line + 1;
  const { complexity, metrics } = measureFunction(functionPath);
  const testCallback = isTestCallback(functionPath);
  const details = { name, params: [], line, endLine, length, complexity, metrics, testCallback };
  info.functions.push(details);
  if (testCallback) return;
  if (length > 60) issues.push({ severity: "warn", file: file.relPath, line, msg: `Función muy larga (${length} líneas): ${name}()` });
  if (complexity > 10) issues.push({ severity: "warn", file: file.relPath, line, msg: `Complejidad alta (${complexity}): ${name}()` });
}

// === BLOQUE 3: Recopilación de imports, declaraciones y efectos ===
// Registra imports internos/externos; los imports rotos quedan como error de auditoría.
function importVisitor(file, fileSet, info, issues) {
  return (p) => {
    const specifier = p.node.source.value;
    const resolved = resolveInternalImport(file.relPath, specifier, fileSet);
    if (resolved?.startsWith("ROTO:")) {
      issues.push({ severity: "error", file: file.relPath, line: p.node.loc?.start.line ?? 1, msg: `Import interno roto: ${specifier}` });
    } else if (resolved) {
      info.imports.push({
        to: resolved, line: p.node.loc?.start.line ?? 1,
        isTypeOnly: p.node.importKind === "type",
        names: p.node.specifiers.map(importedName)
      });
    } else {
      info.externalDeps.push(specifier);
      if (/^(?:node:)?(?:fs|fs\/promises)$/.test(specifier)) info.effects.push("disco/fs");
      if (/^(?:pg|mysql2?|sqlite3|mongoose|prisma)$/.test(specifier)) info.effects.push("base-de-datos");
      if (/^(?:http|https|node:http|node:https|axios|got|undici|node-fetch)$/.test(specifier)) info.effects.push("red/HTTP");
    }
  };
}

// Devuelve el nombre público solicitado por cada tipo de import.
function importedName(specifier) {
  if (specifier.type === "ImportDefaultSpecifier") return "default";
  if (specifier.type === "ImportNamespaceSpecifier") return "*";
  return specifier.imported?.name ?? specifier.imported?.value;
}

// Recoge exports visibles sin alterar el nombre ni el contrato público.
function exportVisitors(info) {
  return {
    ExportNamedDeclaration(p) {
      const declaration = p.node.declaration;
      collectDeclarationExports(declaration, info);
      for (const item of p.node.specifiers) info.exports.push(item.exported?.name ?? item.exported?.value);
      if (/TSInterface|TSTypeAlias/.test(declaration?.type ?? "")) info.hasTypes = true;
    },
    ExportDefaultDeclaration(p) {
      info.exports.push(`default:${p.node.declaration?.id?.name ?? "default"}`);
    }
  };
}

// Incluye exports de funciones, clases, tipos y constantes.
function collectDeclarationExports(declaration, info) {
  if (declaration?.id?.name) info.exports.push(declaration.id.name);
  if (declaration?.type !== "VariableDeclaration") return;
  for (const item of declaration.declarations) {
    if (item.id.type === "Identifier") info.exports.push(item.id.name);
  }
}

// Encuentra referencias a process.env e import.meta.env.
function environmentVisitors(file, info, usage) {
  return {
    VariableDeclarator(p) {
      const init = p.node.init;
      if (p.node.id.type !== "ObjectPattern" || init?.type !== "MemberExpression" ||
          init.object?.name !== "process" || (init.property?.name ?? init.property?.value) !== "env") return;
      for (const property of p.node.id.properties) {
        addEnv(info, usage, file, property.key?.name ?? property.key?.value, property.loc?.start.line ?? 1);
      }
    },
    MemberExpression(p) {
      const node = p.node;
      if (node.object?.type === "MemberExpression" && node.object.object?.name === "process" &&
          (node.object.property?.name ?? node.object.property?.value) === "env") {
        addEnv(info, usage, file, node.property?.name ?? node.property?.value, node.loc?.start.line ?? 1);
      }
      if (node.object?.type === "MemberExpression" && node.object.object?.type === "MetaProperty" &&
          (node.object.property?.name ?? node.object.property?.value) === "env") {
        addEnv(info, usage, file, node.property?.name ?? node.property?.value, node.loc?.start.line ?? 1);
      }
    }
  };
}

// Detecta red, disco y base de datos por el uso directo de sus interfaces conocidas.
function effectVisitors(info) {
  return {
    CallExpression(p) {
      const callee = p.node.callee;
      const object = callee.object?.name ?? "";
      const method = callee.property?.name ?? "";
      if (callee.type === "Identifier" && /^(fetch|fetchJson)$/.test(callee.name)) info.effects.push("red/HTTP");
      if (["fs", "readFile", "writeFile", "open", "unlink", "mkdir"].includes(object) ||
          (object === "promises" && ["readFile", "writeFile"].includes(method))) info.effects.push("disco/fs");
      if (["query", "execute", "connect", "transaction"].includes(method) &&
          /^(?:db|pool|prisma|client|connection)$/.test(object)) info.effects.push("base-de-datos");
    }
  };
}

// Detecta endpoints sencillos y llamadas HTTP con rutas conocidas.
function recordFetchCall(node, line, info) {
  const raw = readUrl(node.arguments[0]);
  if (!raw) return;
  info.effects.push("red/HTTP");
  if (raw.startsWith("/") || raw.includes("/api/")) {
    info.clientCalls.push({ method: "GET", rawPath: raw, normalizedPath: raw.replace(/:[\w]+/g, ":param"), line });
  }
}

// Clasifica una llamada sobre un objeto como request de cliente o ruta de servidor.
function recordMemberCall(node, line, info, frontend) {
  const method = String(node.callee.property?.name ?? "").toLowerCase();
  const url = readUrl(node.arguments[0]);
  if (HTTP_METHODS.has(method) && url) {
    const client = frontend || ["axios", "api", "client", "httpClient", "ky"].includes(node.callee.object?.name);
    if (client) info.effects.push("red/HTTP");
    if (client && (url.startsWith("/") || url.includes("/api/"))) {
      info.clientCalls.push({ method: method.toUpperCase(), rawPath: url, normalizedPath: url.replace(/:[\w]+/g, ":param"), line });
    } else if (!client) addRoute(info, method.toUpperCase(), url, line, url.includes(":"));
  }
  if (/^(query|execute)$/.test(method)) info.effects.push("base-de-datos");
}

// Separa la lectura de nodos AST de la lógica de clasificación de endpoints.
function routeVisitors(file, info) {
  const frontend = /^(web|client|frontend)\//.test(file.relPath) || /\.(?:jsx|tsx)$/.test(file.relPath);
  return { CallExpression(p) {
    const callee = p.node.callee;
    const line = p.node.loc?.start.line ?? 1;
    if (callee.type === "Identifier" && /^(fetch|fetchJson)$/.test(callee.name)) return recordFetchCall(p.node, line, info);
    if (callee.type === "MemberExpression") recordMemberCall(p.node, line, info, frontend);
  } };
}

// Agrega firmas de tipos y símbolos principales que usa cirugia.
function declarationVisitors(info) {
  return {
    TSInterfaceDeclaration(p) {
      info.hasTypes = true;
      info.symbols.push({ name: p.node.id.name, kind: "interface", startLine: p.node.loc.start.line, endLine: p.node.loc.end.line, exported: false });
    },
    TSTypeAliasDeclaration(p) {
      info.hasTypes = true;
      info.symbols.push({ name: p.node.id.name, kind: "type", startLine: p.node.loc.start.line, endLine: p.node.loc.end.line, exported: false });
    },
    ClassDeclaration(p) {
      if (p.node.id) info.symbols.push({ name: p.node.id.name, kind: "class", startLine: p.node.loc.start.line, endLine: p.node.loc.end.line, exported: false });
    },
    CatchClause(p) {
      if (!p.node.body.body.length) info._emptyCatchLines.push(p.node.loc?.start.line ?? 1);
    },
    Function(p) {
      registerFunction(p, info._file, info, info._issues);
      if (isTopLevelFunction(p)) {
        const node = p.node;
        info.symbols.push({
          name: getFunctionName(p), kind: "function", startLine: node.loc?.start.line ?? 1,
          endLine: node.loc?.end.line ?? 1,
          exported: p.parentPath.isExportNamedDeclaration() || p.parentPath.isExportDefaultDeclaration()
        });
      }
    }
  };
}

// Devuelve el nombre más útil disponible para declaración, variable o método.
export function getFunctionName(functionPath) {
  const node = functionPath.node;
  return node.id?.name ?? functionPath.parentPath.node.id?.name ??
    node.key?.name ?? `anónima L${node.loc?.start.line ?? 1}`;
}

// Limita los símbolos de cirugia a declaraciones visibles desde el módulo.
function isTopLevelFunction(functionPath) {
  const parent = functionPath.parentPath;
  if (parent.isProgram() || parent.isExportNamedDeclaration() || parent.isExportDefaultDeclaration()) return true;
  return parent.isVariableDeclarator() &&
    (parent.parentPath.parentPath.isProgram() || parent.parentPath.parentPath.isExportNamedDeclaration());
}

// === BLOQUE 4: Análisis por archivo y relaciones del proyecto ===
// Ejecuta los lectores sobre un archivo y convierte errores de sintaxis en alertas visibles.
function analyzeCodeFile(file, fileSet, usage, issues) {
  const info = createFileInfo(file);
  info._file = file;
  info._issues = issues;
  info._emptyCatchLines = [];
  if (file.role !== "test" && SECRET_REGEX.test(file.content) &&
      !ENV_EXAMPLE.test(path.posix.basename(file.relPath))) {
    issues.push({ severity: "error", file: file.relPath, line: 1, msg: "Posible API Key o token secreto hardcodeado" });
  }
  try {
    const ast = parse(file.content, { sourceType: "unambiguous", errorRecovery: true, plugins: ["typescript", "jsx", "decorators-legacy", "classProperties", "topLevelAwait"] });
    traverse(ast, {
      ImportDeclaration: importVisitor(file, fileSet, info, issues),
      ...exportVisitors(info),
      ...environmentVisitors(file, info, usage),
      ...effectVisitors(info),
      ...routeVisitors(file, info),
      ...declarationVisitors(info)
    });
    addNativeRoutes(file, info);
  } catch (error) {
    issues.push({ severity: "warn", file: file.relPath, line: 1, msg: `No se pudo parsear AST: ${error.message.split("\n")[0]}` });
  }
  info.functions.sort((a, b) => a.line - b.line);
  info.exports = [...new Set(info.exports.filter(Boolean))];
  info.effects = [...new Set(info.effects)];
  info.role = inferFileRole(info);
  for (const line of info._emptyCatchLines) issues.push({ severity: "warn", file: file.relPath, line, msg: "Bloque catch vacío (oculta errores)" });
  delete info._file;
  delete info._issues;
  delete info._emptyCatchLines;
  return info;
}

// Lee rutas HTTP nativas que comparan directamente req.url con una ruta.
function addNativeRoutes(file, info) {
  file.content.split(/\r?\n/).forEach((text, index) => {
    const match = text.match(/(?:pathname|req\.url|request\.url)\s*===?\s*['"`](\/[^'"`\s]+)['"`]/);
    if (match) addRoute(info, "HTTP", match[1], index + 1);
  });
}

// Asigna un rol sencillo usando señales del nombre, tipos, imports y endpoints.
function inferFileRole(info) {
  if (info.routes.length) return `Servidor/Rutas (${info.routes.length} endpoints)`;
  if (/index\./i.test(info.relPath)) return "Punto de entrada";
  if (info.relPath.includes("types") || info.hasTypes) return "Tipos / Contratos";
  if (/\.(?:tsx|jsx)$/.test(info.relPath)) return "Interfaz Frontend";
  return info.exports.length ? `Módulo (${info.exports.length} exports)` : "Archivo auxiliar";
}

// Lee declaraciones CREATE TABLE y sus columnas principales.
function parseSqlFile(file) {
  const tables = [];
  for (const match of file.content.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."`]+)\s*\(([\s\S]*?)\)\s*;/gi)) {
    const name = match[1].replace(/["`]/g, "").split(".").pop();
    const columns = match[2].split(/\r?\n/).flatMap((line) => {
      const clean = line.trim().replace(/,$/, "");
      if (!clean || /^(?:PRIMARY|UNIQUE|CHECK|CONSTRAINT|FOREIGN)/i.test(clean)) return [];
      const [column, type = "TEXT"] = clean.split(/\s+/);
      return column ? [{ name: column.replace(/["`]/g, ""), type: type.toUpperCase(), isPk: /PRIMARY\s+KEY/i.test(clean), isFk: /REFERENCES/i.test(clean) }] : [];
    });
    tables.push({ name, file: file.relPath, columns, relations: [] });
  }
  return tables;
}

// Crea el índice inverso: cada módulo sabe qué archivos lo importan.
function buildReverseDeps(codeFiles) {
  const reverse = new Map();
  for (const [from, info] of codeFiles) {
    for (const imported of info.imports) {
      if (!reverse.has(imported.to)) reverse.set(imported.to, []);
      reverse.get(imported.to).push({ from, line: imported.line });
    }
  }
  return reverse;
}

// Compara llamadas del frontend con rutas del backend y marca las llamadas sin pareja.
function buildApiCrossMap(codeFiles) {
  const backendRoutes = [...codeFiles.values()].flatMap((info) =>
    info.routeDetails.map((route) => ({ ...route, file: info.relPath }))
  );
  const frontendCalls = [...codeFiles.values()].flatMap((info) =>
    info.clientCalls.map((call) => ({ ...call, file: info.relPath }))
  );
  const matched = [];
  const orphanFrontend = [];
  const usedRoutes = new Set();
  for (const call of frontendCalls) {
    const candidates = backendRoutes.filter((route) => endpointsMatch(route.normalizedPath, call.normalizedPath));
    const exact = candidates.find((route) => route.method === call.method || route.method === "HTTP");
    if (!candidates.length) {
      orphanFrontend.push(call);
      continue;
    }
    const route = exact ?? candidates[0];
    usedRoutes.add(`${route.file}:${route.line}`);
    matched.push({ call, route, methodMismatch: !exact });
  }
  const unusedBackend = backendRoutes.filter((route) => !usedRoutes.has(`${route.file}:${route.line}`));
  return { backendRoutes, frontendCalls, matched, orphanFrontend, unusedBackend };
}

// Compara segmentos de ruta permitiendo parámetros como :id.
function endpointsMatch(routePath, callPath) {
  const route = routePath.split("/");
  const call = callPath.split("/");
  return route.length === call.length && route.every((part, index) =>
    part === ":param" || part === call[index]
  );
}

// Devuelve un ciclo una sola vez usando el camino activo de la búsqueda en profundidad.
function findCycles(codeFiles) {
  const completed = new Set();
  const active = [];
  const cycles = new Set();
  function visit(file) {
    const at = active.indexOf(file);
    if (at >= 0) {
      const cycle = [...active.slice(at), file];
      const core = cycle.slice(0, -1);
      const canonical = [...core].sort().join("|");
      cycles.add(`${canonical}: ${cycle.join(" -> ")}`);
      return;
    }
    if (completed.has(file)) return;
    active.push(file);
    for (const item of codeFiles.get(file)?.imports ?? []) if (codeFiles.has(item.to)) visit(item.to);
    active.pop();
    completed.add(file);
  }
  for (const file of codeFiles.keys()) visit(file);
  return [...cycles];
}

// Compara variables usadas con las declaradas en archivos .env.example seguros.
function buildEnvAudit(scan, usage, issues) {
  const declared = new Set();
  const exampleFiles = [];
  for (const file of scan.files) {
    if (!ENV_EXAMPLE.test(path.posix.basename(file.relPath))) continue;
    exampleFiles.push(file.relPath);
    for (const line of file.content.split(/\r?\n/)) {
      const name = line.trim().match(/^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/)?.[1];
      if (name) declared.add(name);
    }
  }
  const names = [...usage.keys()].sort();
  const missingInExample = names.filter((name) => !ENV_BUILTINS.has(name) && !declared.has(name));
  if (exampleFiles.length) for (const name of missingInExample) {
    const ref = usage.get(name)?.[0];
    issues.push({ severity: "warn", file: ref?.file ?? exampleFiles[0], line: ref?.line ?? 1, msg: `Variable de entorno ${name} usada en código pero ausente en ${exampleFiles[0]}` });
  }
  return {
    exampleFiles, used: names.map((name) => ({ name, refs: usage.get(name) ?? [] })),
    declared: [...declared].sort(), missingInExample,
    unusedInExample: [...declared].filter((name) => !usage.has(name)).sort()
  };
}

// === BLOQUE 5: API pública del analizador ===
// Recibe el inventario del escáner y devuelve imports, riesgos y métricas reutilizables.
export function analyzeProject(scan) {
  const fileSet = new Set(scan.files.map((file) => file.relPath));
  const codeFiles = new Map();
  const usage = new Map();
  const issues = [...(scan.scanWarnings ?? []).map((msg) => ({ severity: "warn", file: "package.json", line: 1, msg }))];
  const tables = [];
  for (const file of scan.files) {
    if (file.isSql) tables.push(...parseSqlFile(file));
    if (file.isCode) codeFiles.set(file.relPath, analyzeCodeFile(file, fileSet, usage, issues));
    else if (/\.(?:py|cs|java)$/i.test(file.relPath)) {
      const signatures = extractPolyglotFallback(file.content, file.relPath);
      if (signatures.length) {
        const info = createFileInfo(file);
        info.symbols = signatures.map((item) => ({
          name: item.name, kind: item.kind, startLine: item.line, endLine: item.line, exported: false
        }));
        info.functions = signatures.filter((item) => item.kind === "función").map((item) => ({
          name: item.name, params: [], line: item.line, endLine: item.line, length: 1, complexity: 1
        }));
        info.role = "Módulo de " + path.extname(file.relPath).slice(1);
        codeFiles.set(file.relPath, info);
      }
    }
  }
  const reverseDeps = buildReverseDeps(codeFiles);
  for (const cycle of findCycles(codeFiles)) {
    issues.push({ severity: "error", file: cycle.split(": ")[1]?.split(" -> ")[0] ?? "proyecto", line: 1, msg: `Dependencia circular detectada: ${cycle}` });
  }
  const envAudit = buildEnvAudit(scan, usage, issues);
  const apiCrossMap = buildApiCrossMap(codeFiles);
  for (const call of apiCrossMap.orphanFrontend) {
    issues.push({ severity: "warn", file: call.file, line: call.line, msg: `Endpoint frontend sin ruta backend: ${call.method} ${call.normalizedPath}` });
  }
  const suppressed = applyLineSuppressions(issues, scan.files);
  return {
    scan, codeFiles, reverseDeps, tables, issues: suppressed.findings, envAudit,
    apiCrossMap, ignoredCount: suppressed.ignoredCount
  };
}
