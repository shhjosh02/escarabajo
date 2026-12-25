// === BLOQUE 1: Lectura del código sin ejecutarlo ===
// Analiza JavaScript y TypeScript como árbol (AST) y genera una vista estructural.
import { parse } from "@babel/parser";
import generateModule from "@babel/generator";

const generate = generateModule.default ?? generateModule;

// === BLOQUE 2: Selección y vaciado de cuerpos ===
// Conserva declaraciones útiles y guarda las líneas que contienen rutas HTTP.
function isUsefulTopLevel(node, routeLines) {
  if (/^(Import|Export|Function|Class|TSInterface|TSTypeAlias|TSDeclare)/.test(node.type)) return true;
  return node.loc && routeLines.has(node.loc.start.line);
}

// Cambia solo los cuerpos ejecutables; mantiene las firmas para entender el contrato.
function blankBody(body) {
  if (!body || body.type !== "BlockStatement") return;
  body.body = [];
  body.innerComments = [{ type: "CommentBlock", value: " ... " }];
}

// Reconoce funciones y métodos que tienen un cuerpo ejecutable.
function isFunctionBody(node) {
  return new Set([
    "FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression",
    "ObjectMethod", "ClassMethod", "ClassPrivateMethod", "TSDeclareMethod"
  ]).has(node.type);
}

// Recorre nodos Babel sin ejecutar el código del proyecto.
function visitAst(node, visitor) {
  if (!node || typeof node !== "object") return;
  visitor(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((child) => visitAst(child, visitor));
    else if (value && typeof value === "object") visitAst(value, visitor);
  }
}

// Reemplaza los cuerpos de funciones y métodos, incluidos los que viven en clases.
function simplifyNode(node) {
  if (!node || typeof node !== "object") return;
  if (isFunctionBody(node)) blankBody(node.body);
  if (["ClassProperty", "ClassPrivateProperty"].includes(node.type) &&
      node.value?.type === "ArrowFunctionExpression") blankBody(node.value.body);
  visitChildren(node);
}

// Aplica el simplificador a los hijos para mantener acotada la función principal.
function visitChildren(node) {
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(simplifyNode);
    else if (value && typeof value === "object") simplifyNode(value);
  }
}

// Marca las líneas que contienen rutas HTTP para conservar sus declaraciones externas.
function collectRouteLines(ast) {
  const lines = new Set();
  visitAst(ast, (node) => {
    const method = node.callee?.property?.name ?? node.callee?.property?.value ?? "";
    if (node.type === "CallExpression" && node.loc && /^(get|post|put|patch|delete|options|head|route)$/.test(method)) {
      lines.add(node.loc.start.line);
    }
  });
  return lines;
}

// === BLOQUE 3: Generación del esqueleto público ===
// Recibe una ruta y su contenido opcional; devuelve código legible con implementación vacía.
export function generateSkeleton(source, filename = "archivo.js") {
  const ast = parse(String(source), {
    sourceType: "unambiguous",
    plugins: ["typescript", "jsx", "decorators-legacy", "classProperties"]
  });
  const routeLines = collectRouteLines(ast);
  ast.program.body = ast.program.body.filter((node) => isUsefulTopLevel(node, routeLines));
  ast.program.body.forEach(simplifyNode);
  return generate(ast, { comments: true, compact: false, retainLines: false }, String(source)).code;
}

// Adapta la función generadora a archivos escaneados.
export function skeletonFile(file) {
  return generateSkeleton(file.content, file.relPath);
}
