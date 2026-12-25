// === BLOQUE 1: Reglas SAST y lectura del AST ===
// Revisa JavaScript/TypeScript sin ejecutar archivos y devuelve riesgos accionables.
import path from "node:path";
import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import pc from "picocolors";

const traverse = traverseModule.default ?? traverseModule;
const SEVERITY_ORDER = { CRITICAL: 0, HIGH: 1, MEDIUM: 2 };
const WRITE_METHODS = new Set(["post", "put", "patch", "delete"]);
const PUBLIC_ROUTE_PARTS = new Set(["login", "register", "health", "public"]);
const API_SECRET = /\b(?:sk-[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|ghp_[A-Za-z0-9]{20,})\b/;
const JWT_VALUE = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;

// Devuelve el nombre de una propiedad tanto si usa punto como corchetes.
function propertyName(node) {
  return node?.computed ? node.property?.value : node?.property?.name;
}

// Crea hallazgos con una forma estable para terminal, JSON e integraciones.
function createFinding(severity, rule, file, line, message, fixHint) {
  return { severity, rule, file, line: line ?? 1, message, fixHint };
}

// Revisa si una expresión tiene valores variables en vez de literales fijos.
function hasDynamicValue(node) {
  if (!node) return false;
  if (["StringLiteral", "NumericLiteral", "BooleanLiteral", "NullLiteral"].includes(node.type)) return false;
  if (node.type === "TemplateLiteral") return node.expressions.length > 0;
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return hasDynamicValue(node.left) || hasDynamicValue(node.right);
  }
  return true;
}

// Detecta concatenación dinámica que puede introducir datos dentro de SQL.
function hasSqlConcatenation(node) {
  return node?.type === "BinaryExpression" && node.operator === "+" && hasDynamicValue(node);
}

// Obtiene una propiedad literal de configuración sin evaluar el objeto.
function objectValue(node, name) {
  const property = node?.properties?.find((item) =>
    item.type === "ObjectProperty" && (item.key?.name ?? item.key?.value) === name
  );
  return property?.value;
}

// === BLOQUE 2: Detectores de inyección y datos peligrosos ===
// Informa cuando query o execute reciben interpolación o concatenación dinámica.
function inspectSqlCall(node, file, add) {
  const callee = node.callee;
  const method = callee.type === "MemberExpression" ? propertyName(callee) : "";
  const argument = node.arguments[0];
  const interpolated = argument?.type === "TemplateLiteral" && argument.expressions.length > 0;
  if (!["query", "execute"].includes(method) || (!interpolated && !hasSqlConcatenation(argument))) return;
  add(createFinding(
    "HIGH", "SQL_INJECTION", file.relPath, node.loc?.start.line,
    "La consulta mezcla datos variables dentro del texto SQL.",
    "Usa parámetros del controlador (`$1`, `?`) y pasa los valores en el argumento separado de parámetros."
  ));
}

// Revisa asignaciones y llamadas que pueden insertar HTML sin escapar.
function inspectXssCall(node, file, add) {
  const callee = node.callee;
  if (callee.type !== "MemberExpression" || callee.object?.name !== "document" || propertyName(callee) !== "write") return;
  add(createFinding(
    "HIGH", "UNSAFE_HTML_WRITE", file.relPath, node.loc?.start.line,
    "document.write inserta contenido HTML directamente en el documento.",
    "Construye nodos con textContent y evita escribir HTML que incluya datos externos."
  ));
}

// Detecta eval y Function, además de comandos con argumentos variables.
function inspectCommandCall(node, file, add) {
  const callee = node.callee;
  const direct = callee.type === "Identifier" ? callee.name : "";
  if (direct === "eval" || (node.type === "NewExpression" && direct === "Function")) {
    add(createFinding(
      "CRITICAL", "DYNAMIC_CODE_EXECUTION", file.relPath, node.loc?.start.line,
      `${direct} ejecuta código construido durante la ejecución.`,
      "Elimina la evaluación dinámica y usa una tabla de funciones permitidas o un parser de datos."
    ));
    return;
  }
  if (!["exec", "execSync", "execFileSync"].includes(direct)) return;
  if (!isDynamicCommand(node, direct)) return;
  add(createFinding(
    "HIGH", "DYNAMIC_COMMAND_EXECUTION", file.relPath, node.loc?.start.line,
    `${direct} recibe un comando construido con datos variables.`,
    "Usa spawn/execFile con ejecutable y argumentos separados; valida cada argumento con una lista permitida."
  ));
}

// Revisa por separado el ejecutable y el arreglo de argumentos de execFileSync.
function isDynamicCommand(node, direct) {
  if (direct !== "execFileSync") return hasDynamicValue(node.arguments[0]);
  if (isFixedExecFile(node)) return false;
  const options = node.arguments[1];
  const dynamicArguments = options && options.type !== "ObjectExpression" &&
    (options.type !== "ArrayExpression" || !options.elements.every(isStringLiteral));
  return hasDynamicValue(node.arguments[0]) || Boolean(dynamicArguments);
}

// Identifica argumentos de texto constantes que no cambian al ejecutar el programa.
function isStringLiteral(node) {
  return node?.type === "StringLiteral";
}

// Acepta como seguro execFileSync solo si el ejecutable y sus argumentos son literales.
function isFixedExecFile(node) {
  const [command, args] = node.arguments;
  return command?.type === "StringLiteral" && args?.type === "ArrayExpression" &&
    args.elements.every(isStringLiteral);
}

// Revisa que el objeto abierto corresponda a la configuración del middleware CORS.
function isCorsConfiguration(pathNode) {
  const parent = pathNode.parentPath;
  const callee = parent?.node?.callee;
  if (parent?.isCallExpression()) {
    return callee?.name === "cors" || propertyName(callee) === "cors";
  }
  const id = parent?.isVariableDeclarator() ? parent.node.id?.name : "";
  return /cors/i.test(id ?? "");
}

// Detecta el origen comodín combinado con credenciales en la misma configuración.
function inspectCors(pathNode, file, add) {
  const node = pathNode.node;
  const origin = objectValue(node, "origin");
  const credentials = objectValue(node, "credentials");
  if (!isCorsConfiguration(pathNode) || origin?.value !== "*" || credentials?.value !== true) return;
  add(createFinding(
    "HIGH", "CORS_WILDCARD_CREDENTIALS", file.relPath, node.loc?.start.line,
    "CORS permite cualquier origen y también credenciales.",
    "Indica una lista explícita de dominios confiables y conserva credentials solo para esos orígenes."
  ));
}

// Reconoce secretos conocidos, JWT y literales ligados a nombres sensibles.
function inspectSecret(node, file, add) {
  inspectSecretValue(node.id?.name ?? "", node.init, file, add);
}

// Comprueba credenciales en variables y propiedades de objetos.
function inspectSecretProperty(pathNode, file, add) {
  const property = pathNode.node;
  const name = property.key?.name ?? property.key?.value ?? "";
  inspectSecretValue(name, property.value, file, add);
}

// Emite un hallazgo si el literal parece una credencial real y no un ejemplo.
function inspectSecretValue(name, value, file, add) {
  if (value?.type !== "StringLiteral") return;
  const text = value.value;
  const sensitiveName = /(?:secret|token|password|api[_-]?key|jwt)/i.test(name);
  const looksLikeSecret = API_SECRET.test(text) || JWT_VALUE.test(text);
  const placeholder = /^(?:test|example|placeholder|change-me|your[-_])/i.test(text);
  if ((!looksLikeSecret && !(sensitiveName && text.length >= 10)) || placeholder) return;
  add(createFinding(
    "CRITICAL", "HARDCODED_SECRET", file.relPath, value.loc?.start.line,
    "Parece haber una credencial o un token escrito directamente en el código.",
    "Mueve el valor a un gestor de secretos o variable de entorno y rota la credencial expuesta."
  ));
}

// === BLOQUE 3: Configuración de cookies y rutas ===
// Advierte si una cookie de sesión no exige las dos protecciones del navegador.
function inspectCookie(node, file, add) {
  const callee = node.callee;
  if (callee.type !== "MemberExpression" || propertyName(callee) !== "cookie" ||
      !/^(?:res|response)$/.test(callee.object?.name ?? "")) return;
  const name = node.arguments[0]?.value;
  if (typeof name === "string" && !/(?:session|auth|token)/i.test(name)) return;
  const options = node.arguments[2];
  const httpOnly = objectValue(options, "httpOnly")?.value === true;
  const secure = objectValue(options, "secure")?.value === true;
  if (httpOnly && secure) return;
  const missing = [!httpOnly && "httpOnly", !secure && "secure"].filter(Boolean);
  add(createFinding(
    "MEDIUM", "INSECURE_SESSION_COOKIE", file.relPath, node.loc?.start.line,
    `La cookie puede carecer de: ${missing.join(" y ")}.`,
    "Configura { httpOnly: true, secure: true } y usa sameSite según el flujo de autenticación."
  ));
}

// Limita esta regla a rutas mutables de servidor con una ruta pública reconocible.
function isBackendFile(relPath) {
  if (/^(?:web|client|frontend|test|bin)\//i.test(relPath)) return false;
  return /(?:^|\/)(?:backend|server|api|routes?)(?:\/|\.|$)/i.test(relPath);
}

// Excluye endpoints públicos habituales para no marcar rutas de acceso básicas.
function isPublicRoute(route) {
  return String(route).split("/").some((part) => PUBLIC_ROUTE_PARTS.has(part.toLowerCase()));
}

// Detecta rutas POST/PUT/PATCH/DELETE con una sola función y sin middleware aparente.
function inspectSensitiveRoute(node, file, add) {
  const callee = node.callee;
  const objectName = callee.object?.name ?? "";
  const method = propertyName(callee);
  const route = node.arguments[0]?.value;
  if (!isBackendFile(file.relPath) || !["app", "router"].includes(objectName) ||
      !WRITE_METHODS.has(method) || typeof route !== "string" ||
      node.arguments.length !== 2 || isPublicRoute(route)) return;
  add(createFinding(
    "HIGH", "UNPROTECTED_MUTATION_ROUTE", file.relPath, node.loc?.start.line,
    `La ruta ${method.toUpperCase()} ${route} tiene un solo handler y no muestra middleware de autorización.`,
    "Agrega un middleware de autenticación/autorización antes del handler y verifica el permiso requerido."
  ));
}

// === BLOQUE 4: Ensamblaje del escaneo y salida del comando ===
// Reúne detectores de llamadas en un único recorrido AST.
function callVisitors(file, add) {
  return {
    CallExpression(pathNode) {
      const node = pathNode.node;
      inspectSqlCall(node, file, add);
      inspectXssCall(node, file, add);
      inspectCommandCall(node, file, add);
      inspectCookie(node, file, add);
      inspectSensitiveRoute(node, file, add);
    },
    NewExpression(pathNode) { inspectCommandCall(pathNode.node, file, add); }
  };
}

// Inspecciona un archivo, conserva ubicación exacta y reporta errores de parseo.
function scanSecurityFile(file) {
  const findings = [];
  const add = (finding) => findings.push(finding);
  try {
    const ast = parse(file.content, {
      sourceType: "unambiguous",
      plugins: ["typescript", "jsx", "decorators-legacy", "classProperties", "topLevelAwait"]
    });
    traverse(ast, {
      ...callVisitors(file, add),
      AssignmentExpression(pathNode) {
        const left = pathNode.node.left;
        if (left.type !== "MemberExpression" || !["innerHTML", "outerHTML"].includes(propertyName(left))) return;
        add(createFinding(
          "HIGH", "UNSAFE_HTML_ASSIGNMENT", file.relPath, pathNode.node.loc?.start.line,
          `La asignación a ${propertyName(left)} puede insertar HTML no confiable.`,
          "Usa textContent para texto o sanitiza el HTML con una política permitida antes de insertarlo."
        ));
      },
      JSXAttribute(pathNode) {
        if (pathNode.node.name?.name !== "dangerouslySetInnerHTML") return;
        add(createFinding(
          "HIGH", "UNSAFE_JSX_HTML", file.relPath, pathNode.node.loc?.start.line,
          "dangerouslySetInnerHTML inserta HTML sin escapar.",
          "Prefiere renderizar texto normal; si necesitas HTML, sanitízalo con una lista permitida."
        ));
      },
      ObjectExpression(pathNode) { inspectCors(pathNode, file, add); },
      VariableDeclarator(pathNode) { inspectSecret(pathNode.node, file, add); },
      ObjectProperty(pathNode) { inspectSecretProperty(pathNode, file, add); }
    });
  } catch (error) {
    add(createFinding(
      "MEDIUM", "SAST_PARSE_ERROR", file.relPath, 1,
      `No se pudo inspeccionar el AST: ${error.message.split("\n")[0]}.`,
      "Corrige primero la sintaxis para que el análisis de seguridad pueda revisar el archivo."
    ));
  }
  return findings;
}

// Analiza archivos JS/TS y ordena hallazgos por gravedad y ubicación.
export function analyzeSecurity(analysis) {
  const findings = analysis.scan.files.filter((file) => file.isCode)
    .flatMap(scanSecurityFile);
  return findings.sort((left, right) =>
    SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity] ||
    left.file.localeCompare(right.file) || left.line - right.line
  );
}

// Imprime JSON limpio o un resumen legible con recomendaciones.
export function formatSecurity(findings, json = false) {
  if (json) return JSON.stringify(findings, null, 2);
  if (!findings.length) return pc.green("Seguridad limpia: 0 hallazgos críticos, altos o medios.");
  return [
    pc.bold(`Hallazgos SAST (${findings.length}):`),
    ...findings.map((item) =>
      `${pc.red(`[${item.severity}]`)} ${pc.cyan(`${item.file}:${item.line}`)} ${item.rule} — ${item.message}\n  Corrección: ${item.fixHint}`
    )
  ].join("\n");
}
