import path from "node:path";
import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";

const traverse = traverseModule.default ?? traverseModule;
const RESOLVE_EXTS = [
  "", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  "/index.js", "/index.mjs", "/index.ts", "/index.tsx"
];
const SECRET_REGEX = /\b(sk-[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|ghp_[A-Za-z0-9]{20,})\b/;
const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "head"]);
const CLIENT_OBJECTS = new Set(["axios", "api", "crmApi", "apiClient", "httpClient", "client", "ky", "got"]);
const CLIENT_CALLEES = new Set(["fetch", "api", "crmApi", "apiFetch", "request", "fetchJson"]);
const BUILTIN_ENV_VARS = new Set(["NODE_ENV", "MODE", "DEV", "PROD", "SSR", "BASE_URL", "TZ", "HOME", "PATH", "PWD"]);
const NATIVE_PATH = String.raw`(?:pathname|req\.url|request\.url|url\.pathname)`;

function resolveInternalImport(fromRelPath, specifier, fileSet) {
  if (!specifier?.startsWith(".")) return null;
  const baseDir = path.posix.dirname(fromRelPath);
  const raw = path.posix.normalize(path.posix.join(baseDir, specifier));
  for (const ext of RESOLVE_EXTS) {
    const candidate = raw + ext;
    if (fileSet.has(candidate)) return candidate;
  }
  return `ROTO:${raw}`;
}

function getParamNames(params = []) {
  return params.map((param) => {
    if (param.type === "Identifier") return param.name;
    if (param.type === "AssignmentPattern" && param.left?.name) return `${param.left.name}=?`;
    if (param.type === "ObjectPattern") return "{...}";
    if (param.type === "RestElement" && param.argument?.name) return `...${param.argument.name}`;
    return "arg";
  });
}

function isLikelyFrontendFile(relPath) {
  const p = relPath.toLowerCase();
  return p.startsWith("web/") || p.startsWith("client/") || p.startsWith("frontend/") ||
    p.endsWith(".tsx") || p.endsWith(".jsx");
}

export function normalizeEndpoint(raw) {
  if (raw == null) return "";
  let value = String(raw).trim();
  if (!value) return "";

  if (value.startsWith("/") && value.lastIndexOf("/") > 0) {
    const closingSlash = value.lastIndexOf("/");
    const flags = value.slice(closingSlash + 1);
    if (/^[gimsuy]*$/.test(flags) && (value.slice(1, closingSlash).startsWith("^") || flags)) {
      value = value.slice(1, closingSlash);
    }
  }

  value = value.replace(/^\^/, "").replace(/\$$/, "").replace(/\\\//g, "/");
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value.replace(/\$\{[^}]+\}/g, "dynamic")).pathname;
    } catch {
      value = value.replace(/^https?:\/\/[^/]+/i, "");
    }
  } else {
    const apiIndex = value.indexOf("/api/");
    if (apiIndex > 0 && !value.startsWith("/")) value = value.slice(apiIndex);
    if (value.startsWith("${") || value.startsWith(":param/")) {
      const slash = value.indexOf("/");
      if (slash !== -1) value = value.slice(slash);
    }
  }

  value = value.split(/[?#]/, 1)[0]
    .replace(/\$\{[^}]+\}/g, ":param")
    .replace(/\((?:\?:)?[^)]+\)/g, ":param")
    .replace(/\[[^\]]+\][+*?]?/g, ":param")
    .replace(/\\[dDwWsS][+*?]?|\\?[.*+][+*?]?/g, ":param")
    .replace(/:[A-Za-z0-9_]+/g, ":param")
    .replace(/\/+/g, "/");
  if (value.length > 1) value = value.replace(/\/$/, "");
  return value.startsWith("/") ? value : "";
}

function extractUrlFromNode(node) {
  if (!node) return null;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral") {
    return node.quasis.reduce((out, quasi, index) => {
      const expression = index < node.expressions.length ? ":param" : "";
      return out + (quasi.value.cooked ?? quasi.value.raw ?? "") + expression;
    }, "");
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return `${extractUrlFromNode(node.left) ?? ""}${extractUrlFromNode(node.right) ?? ":param"}`;
  }
  return null;
}

function getPropertyName(node) {
  return node?.computed ? node.property?.value : node?.property?.name;
}

function extractMethodFromOptions(node) {
  if (node?.type !== "ObjectExpression") return null;
  const prop = node.properties.find((item) =>
    item.type === "ObjectProperty" && (item.key?.name || item.key?.value) === "method"
  );
  return prop?.value?.type === "StringLiteral" ? prop.value.value.toUpperCase() : null;
}

function inferMethodNearLine(lines, lineIndex) {
  const snippet = lines.slice(Math.max(0, lineIndex - 3), Math.min(lines.length, lineIndex + 4)).join("\n");
  const method = snippet.match(/(?:method|req\.method|request\.method)\s*={2,3}\s*['"`](GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)['"`]/i);
  return method?.[1].toUpperCase() ?? "HTTP";
}

function parseEnvExample(files) {
  const declared = new Set();
  const exampleFiles = [];
  for (const file of files) {
    if (!file.isEnvExample || !file.content) continue;
    exampleFiles.push(file.relPath);
    for (const rawLine of file.content.split(/\r?\n/)) {
      const match = rawLine.trim().match(/^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/);
      if (match) declared.add(match[1]);
    }
  }
  return { declared, exampleFiles };
}

function parseSqlSchema(file) {
  const tables = [];
  const tableRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_."]+)\s*\(([\s\S]*?)\)\s*;/gi;
  for (const match of file.content.matchAll(tableRegex)) {
    const name = match[1].replace(/["`]/g, "").split(".").pop();
    const columns = [];
    const relations = [];
    for (const rawLine of match[2].split(/\r?\n/)) {
      const line = rawLine.trim().replace(/,$/, "");
      if (!line || line.startsWith("--") || /^(PRIMARY|UNIQUE|CHECK|CONSTRAINT|FOREIGN)/i.test(line)) continue;
      const parts = line.split(/\s+/);
      const columnName = parts[0]?.replace(/["`]/g, "");
      if (!columnName) continue;
      const type = (parts[1] || "TEXT").replace(/\(.*\)/, "").toUpperCase();
      const reference = line.match(/REFERENCES\s+([a-zA-Z0-9_."]+)/i);
      columns.push({ name: columnName, type, isPk: /PRIMARY\s+KEY/i.test(line), isFk: Boolean(reference) });
      if (reference) {
        relations.push({
          from: name,
          to: reference[1].replace(/["`]/g, "").split(".").pop(),
          column: columnName
        });
      }
    }
    tables.push({ name, file: file.relPath, columns, relations });
  }
  return tables;
}

function inferRole(relPath, info) {
  const p = relPath.toLowerCase();
  if (info.routes.length) return `Servidor/Rutas (${info.routes.length} endpoints)`;
  if (p.includes("index.")) return "Punto de entrada";
  if (p.includes("schema.sql")) return "Esquema de base de datos";
  if (p.includes("seed")) return "Carga inicial de datos (Seed)";
  if (p.includes("pool") || p.includes("db/")) return "Acceso a datos / SQL";
  if (p.includes("types") || p.endsWith(".d.ts")) return "Tipos / Contratos TS";
  if (p.endsWith(".tsx") || p.endsWith(".jsx")) return "Interfaz Frontend (React)";
  return info.exports.length ? `Módulo (${info.exports.length} exports)` : "Archivo auxiliar";
}

function endpointMatches(routePath, callPath) {
  const routeParts = routePath.split("/");
  const callParts = callPath.split("/");
  return routeParts.length === callParts.length &&
    routeParts.every((part, index) => part === ":param" ? Boolean(callParts[index]) : part === callParts[index]);
}

function buildApiCrossMap(codeFiles) {
  const backendRoutes = [];
  const frontendCalls = [];
  for (const info of codeFiles.values()) {
    backendRoutes.push(...info.routeDetails.map((route) => ({ ...route, file: info.relPath })));
    frontendCalls.push(...info.clientCalls.map((call) => ({ ...call, file: info.relPath })));
  }

  const matched = [];
  const orphanFrontend = [];
  const matchedKeys = new Set();
  for (const call of frontendCalls) {
    const candidates = backendRoutes.filter((route) =>
      endpointMatches(route.normalizedPath, call.normalizedPath) ||
      (route.prefix && call.normalizedPath.startsWith(route.normalizedPath))
    );
    if (!candidates.length) {
      orphanFrontend.push(call);
      continue;
    }
    const exactMethod = candidates.find((route) =>
      route.method === call.method || route.method === "HTTP" || call.method === "HTTP"
    );
    const route = exactMethod ?? candidates[0];
    matchedKeys.add(`${route.file}:${route.line}:${route.normalizedPath}`);
    matched.push({ call, route, methodMismatch: !exactMethod });
  }
  const unusedBackend = backendRoutes.filter((route) =>
    !matchedKeys.has(`${route.file}:${route.line}:${route.normalizedPath}`)
  );
  return { backendRoutes, frontendCalls, matched, orphanFrontend, unusedBackend };
}

export function analyzeProject(scan) {
  const fileSet = new Set(scan.files.map((file) => file.relPath));
  const codeFiles = new Map();
  const reverseDeps = new Map();
  const envUsageMap = new Map();
  const tables = [];
  const issues = [];

  for (const file of scan.files) {
    if (file.isSql) {
      tables.push(...parseSqlSchema(file));
      continue;
    }
    if (!file.isCode) continue;
    if (SECRET_REGEX.test(file.content) && !file.relPath.endsWith(".example")) {
      issues.push({ severity: "error", file: file.relPath, line: 1, msg: "Posible API Key o token secreto hardcodeado" });
    }

    const frontendFile = isLikelyFrontendFile(file.relPath);
    const info = {
      relPath: file.relPath, dir: file.dir, lines: file.lines, imports: [], externalDeps: [],
      exports: [], functions: [], symbols: [], routes: [], routeDetails: [], clientCalls: [],
      envVars: [], hasTypes: false, role: ""
    };
    const addRoute = (method, rawPath, line, { dynamic = false, prefix = false } = {}) => {
      const normalizedPath = normalizeEndpoint(rawPath);
      if (!normalizedPath) return;
      if (!info.routeDetails.some((route) =>
        route.method === method && route.normalizedPath === normalizedPath && route.line === line
      )) {
        info.routeDetails.push({ method, rawPath, normalizedPath, line, dynamic, prefix });
      }
      const label = `${method} ${dynamic ? normalizedPath : rawPath}${dynamic ? " (regex)" : prefix ? "*" : ""}`;
      if (!info.routes.includes(label)) info.routes.push(label);
    };
    const addClientCall = (method, rawPath, line) => {
      const normalizedPath = normalizeEndpoint(rawPath);
      if (!normalizedPath || (!normalizedPath.startsWith("/api") && !rawPath.startsWith("/"))) return;
      if (!info.clientCalls.some((call) =>
        call.method === method && call.normalizedPath === normalizedPath && call.line === line
      )) info.clientCalls.push({ method, rawPath, normalizedPath, line });
    };
    const addEnvVar = (name, line) => {
      if (typeof name !== "string" || !/^[A-Z0-9_]+$/.test(name)) return;
      if (!info.envVars.some((entry) => entry.name === name && entry.line === line)) {
        info.envVars.push({ name, line });
        if (!envUsageMap.has(name)) envUsageMap.set(name, []);
        envUsageMap.get(name).push({ file: file.relPath, line });
      }
    };
    const addSymbol = (symbol) => {
      if (symbol.name && symbol.startLine && !info.symbols.some((item) =>
        item.name === symbol.name && item.startLine === symbol.startLine
      )) info.symbols.push(symbol);
    };

    try {
      const ast = parse(file.content, {
        sourceType: "unambiguous",
        errorRecovery: true,
        plugins: ["typescript", "jsx", "decorators-legacy", "classProperties", "topLevelAwait"]
      });
      traverse(ast, {
        ImportDeclaration(p) {
          const specifier = p.node.source.value;
          const resolved = resolveInternalImport(file.relPath, specifier, fileSet);
          if (resolved?.startsWith("ROTO:")) {
            issues.push({ severity: "error", file: file.relPath, line: p.node.loc?.start.line ?? 1, msg: `Import interno roto: ${specifier}` });
          } else if (resolved) {
            info.imports.push({
              to: resolved,
              line: p.node.loc?.start.line ?? 1,
              isTypeOnly: p.node.importKind === "type" ||
                (p.node.specifiers.length > 0 && p.node.specifiers.every((item) => item.importKind === "type"))
            });
          } else info.externalDeps.push(specifier);
        },
        ExportNamedDeclaration(p) {
          const declaration = p.node.declaration;
          if (declaration?.id?.name) {
            const kind = declaration.type === "FunctionDeclaration" ? "function " :
              declaration.type === "ClassDeclaration" ? "class " :
                declaration.type === "TSInterfaceDeclaration" ? "interface " :
                  declaration.type === "TSTypeAliasDeclaration" ? "type " : "";
            info.exports.push(`${kind}${declaration.id.name}`);
            if (kind === "interface " || kind === "type ") info.hasTypes = true;
          }
          if (declaration?.type === "VariableDeclaration") {
            for (const item of declaration.declarations) {
              if (item.id.type === "Identifier") info.exports.push(item.id.name);
            }
          }
          for (const specifier of p.node.specifiers) {
            const name = specifier.exported?.name ?? specifier.exported?.value;
            if (name) info.exports.push(name);
          }
        },
        ExportDefaultDeclaration(p) {
          info.exports.push(`default:${p.node.declaration?.id?.name ?? "default"}`);
        },
        FunctionDeclaration(p) {
          if (!p.parentPath.isProgram() && !p.parentPath.isExportNamedDeclaration() &&
              !p.parentPath.isExportDefaultDeclaration()) return;
          if (!p.node.id?.name) return;
          const startLine = p.node.loc?.start.line ?? 1;
          const endLine = p.node.loc?.end.line ?? startLine;
          const params = getParamNames(p.node.params);
          const exported = p.parentPath.isExportNamedDeclaration() || p.parentPath.isExportDefaultDeclaration();
          const length = endLine - startLine + 1;
          info.functions.push({ name: p.node.id.name, params, line: startLine, endLine, length });
          addSymbol({ name: p.node.id.name, kind: "function", startLine, endLine, exported, params });
          if (length > 90) issues.push({
            severity: "warn", file: file.relPath, line: startLine,
            msg: `Función muy larga (${length} líneas): ${p.node.id.name}()`
          });
        },
        ClassDeclaration(p) {
          if (!p.parentPath.isProgram() && !p.parentPath.isExportNamedDeclaration() &&
              !p.parentPath.isExportDefaultDeclaration()) return;
          if (!p.node.id?.name) return;
          addSymbol({
            name: p.node.id.name, kind: "class", startLine: p.node.loc?.start.line ?? 1,
            endLine: p.node.loc?.end.line ?? 1,
            exported: p.parentPath.isExportNamedDeclaration() || p.parentPath.isExportDefaultDeclaration(),
            params: []
          });
        },
        TSInterfaceDeclaration(p) {
          if (!p.parentPath.isProgram() && !p.parentPath.isExportNamedDeclaration()) return;
          info.hasTypes = true;
          addSymbol({
            name: p.node.id.name, kind: "interface", startLine: p.node.loc?.start.line ?? 1,
            endLine: p.node.loc?.end.line ?? 1, exported: p.parentPath.isExportNamedDeclaration(), params: []
          });
        },
        TSTypeAliasDeclaration(p) {
          if (!p.parentPath.isProgram() && !p.parentPath.isExportNamedDeclaration()) return;
          info.hasTypes = true;
          addSymbol({
            name: p.node.id.name, kind: "type", startLine: p.node.loc?.start.line ?? 1,
            endLine: p.node.loc?.end.line ?? 1, exported: p.parentPath.isExportNamedDeclaration(), params: []
          });
        },
        VariableDeclarator(p) {
          const init = p.node.init;
          const id = p.node.id;
          const parentDeclaration = p.parentPath.parentPath;
          const isTopLevel = parentDeclaration?.isProgram() || parentDeclaration?.isExportNamedDeclaration();
          if (id.type === "ObjectPattern" && init?.type === "MemberExpression" &&
              init.object?.name === "process" && getPropertyName(init) === "env") {
            for (const property of id.properties) {
              const name = property.key?.name ?? property.key?.value;
              addEnvVar(name, property.loc?.start.line ?? p.node.loc?.start.line ?? 1);
            }
          }
          if (isTopLevel && id.type === "Identifier" &&
              (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression")) {
            const startLine = p.node.loc?.start.line ?? 1;
            const endLine = p.node.loc?.end.line ?? startLine;
            const params = getParamNames(init.params);
            const exported = parentDeclaration.isExportNamedDeclaration();
            const kind = init.type === "ArrowFunctionExpression" ? "arrow function" : "function";
            addSymbol({ name: id.name, kind, startLine, endLine, exported, params });
            info.functions.push({ name: id.name, params, line: startLine, endLine, length: endLine - startLine + 1 });
          }
        },
        MemberExpression(p) {
          const node = p.node;
          const propName = getPropertyName(node);
          const object = node.object;
          if (object?.type === "MemberExpression" &&
              object.object?.name === "process" && getPropertyName(object) === "env") {
            addEnvVar(propName, node.loc?.start.line ?? 1);
          } else if (object?.type === "MemberExpression" &&
              object.object?.type === "MetaProperty" && getPropertyName(object) === "env") {
            addEnvVar(propName, node.loc?.start.line ?? 1);
          }
        },
        CatchClause(p) {
          if (p.node.body.body.length === 0) {
            issues.push({ severity: "warn", file: file.relPath, line: p.node.loc?.start.line ?? 1, msg: "Bloque catch vacío (oculta errores)" });
          }
        },
        CallExpression(p) {
          const callee = p.node.callee;
          const line = p.node.loc?.start.line ?? 1;
          if (callee.type === "Identifier" && CLIENT_CALLEES.has(callee.name)) {
            const rawUrl = extractUrlFromNode(p.node.arguments[0]);
            if (rawUrl) addClientCall(
              extractMethodFromOptions(p.node.arguments[1]) ?? (p.node.arguments[1] ? "HTTP" : "GET"),
              rawUrl,
              line
            );
            return;
          }
          if (callee.type !== "MemberExpression") return;
          const methodName = String(getPropertyName(callee) ?? "").toLowerCase();
          const objectName = callee.object?.name ?? getPropertyName(callee.object) ?? "";
          if (methodName === "route" && p.node.arguments[0]?.type === "ObjectExpression") {
            const config = p.node.arguments[0];
            const getValue = (names) => config.properties.find((item) =>
              item.type === "ObjectProperty" && names.includes(item.key?.name ?? item.key?.value)
            )?.value;
            const url = extractUrlFromNode(getValue(["url", "path"]));
            const methodValue = getValue(["method", "methods"]);
            const methods = methodValue?.type === "StringLiteral" ? [methodValue.value.toUpperCase()] :
              methodValue?.type === "ArrayExpression" ? methodValue.elements.map((item) => item?.value?.toUpperCase()).filter(Boolean) :
                ["HTTP"];
            if (url) for (const method of methods) addRoute(method, url, line, { dynamic: url.includes(":") || url.includes("${") });
            return;
          }
          if (!HTTP_METHODS.has(methodName)) return;
          const rawUrl = extractUrlFromNode(p.node.arguments[0]);
          if (!rawUrl) return;
          const isClient = frontendFile || CLIENT_OBJECTS.has(objectName);
          if (isClient) addClientCall(methodName.toUpperCase(), rawUrl, line);
          else if (rawUrl.startsWith("/")) addRoute(methodName.toUpperCase(), rawUrl, line, { dynamic: /[:*{]/.test(rawUrl) });
        }
      });

      const contentLines = file.content.split(/\r?\n/);
      contentLines.forEach((text, index) => {
        const line = index + 1;
        const method = inferMethodNearLine(contentLines, index);
        for (const match of text.matchAll(new RegExp(`${NATIVE_PATH}\\s*===?\\s*['"\x60](\\/[^'"\x60\\s]+)['"\x60]`, "g"))) {
          addRoute(method, match[1], line);
        }
        for (const match of text.matchAll(new RegExp(`${NATIVE_PATH}\\.startsWith\\(\\s*['"\x60](\\/[^'"\x60\\s]+)['"\x60]\\s*\\)`, "g"))) {
          addRoute(method, match[1], line, { prefix: true });
        }
        const regexLiteral = String.raw`\/(?:\\.|[^\/\n])*\/[gimsuy]*`;
        for (const match of text.matchAll(new RegExp(`${NATIVE_PATH}\\.match\\(\\s*(${regexLiteral})\\s*\\)`, "g"))) {
          addRoute(method, match[1], line, { dynamic: true });
        }
        for (const match of text.matchAll(new RegExp(`(${regexLiteral})\\.test\\(\\s*${NATIVE_PATH}\\s*\\)`, "g"))) {
          addRoute(method, match[1], line, { dynamic: true });
        }
      });
    } catch (error) {
      issues.push({
        severity: "warn", file: file.relPath, line: 1,
        msg: `No se pudo parsear AST: ${error.message.split("\n")[0]}`
      });
    }

    info.exports = [...new Set(info.exports)];
    info.imports = [...new Map(info.imports.map((item) => [item.to, item])).values()];
    info.symbols.sort((a, b) => a.startLine - b.startLine);
    info.role = inferRole(file.relPath, info);
    codeFiles.set(file.relPath, info);
  }

  for (const [fromPath, info] of codeFiles) {
    for (const imported of info.imports) {
      if (!reverseDeps.has(imported.to)) reverseDeps.set(imported.to, []);
      reverseDeps.get(imported.to).push({ from: fromPath, line: imported.line });
    }
  }

  const { declared, exampleFiles } = parseEnvExample(scan.files);
  const usedEnvNames = [...envUsageMap.keys()].sort();
  const missingInExample = usedEnvNames.filter((name) =>
    !BUILTIN_ENV_VARS.has(name) && !declared.has(name)
  );
  const unusedInExample = [...declared].filter((name) => !envUsageMap.has(name)).sort();
  if (exampleFiles.length) {
    for (const name of missingInExample) {
      const reference = envUsageMap.get(name)?.[0];
      issues.push({
        severity: "warn", file: reference?.file ?? exampleFiles[0], line: reference?.line ?? 1,
        msg: `Variable de entorno ${name} usada en código pero ausente en ${exampleFiles[0]}`
      });
    }
  }

  const apiCrossMap = buildApiCrossMap(codeFiles);
  for (const orphan of apiCrossMap.orphanFrontend) {
    issues.push({
      severity: "warn", file: orphan.file, line: orphan.line,
      msg: `Endpoint llamado desde frontend sin ruta backend detectada: ${orphan.method} ${orphan.normalizedPath}`
    });
  }
  const envAudit = {
    exampleFiles,
    used: usedEnvNames.map((name) => ({ name, refs: envUsageMap.get(name) ?? [] })),
    declared: [...declared].sort(),
    missingInExample,
    unusedInExample
  };
  return { scan, codeFiles, reverseDeps, tables, issues, envAudit, apiCrossMap };
}
