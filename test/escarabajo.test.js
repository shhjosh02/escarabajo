// === BLOQUE 1: Preparación de proyectos temporales ===
// Cada prueba crea su propio directorio y lo elimina al terminar.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encode } from "gpt-tokenizer";
import { scanProject } from "../src/scanner.js";
import { analyzeProject } from "../src/analyzer.js";
import { cleanRelativePath, applySurgicalPatch, exportBriefing } from "../src/packer.js";
import { countTokens } from "../src/tokens.js";
import { generateSkeleton } from "../src/skeleton.js";
import { extractPolyglotSignatures } from "../src/polyglot.js";
import { analyzeSecurity } from "../src/security.js";
import { analyzeCleanliness } from "../src/cleaner.js";

// Crea un proyecto vacío con carpeta src para probar comandos en aislamiento.
function makeProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "escarabajo-test-"));
  fs.mkdirSync(path.join(root, "src"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// === BLOQUE 2: Escáner y protección de secretos ===
test("el escáner omite .env real y conserva la plantilla segura", (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, ".env"), "PASSWORD=privado");
  fs.writeFileSync(path.join(root, ".env.example"), "PASSWORD=\n");
  fs.writeFileSync(path.join(root, "src", "main.js"), "export const ok = true;");
  const scan = scanProject(root);
  const secret = scan.files.find((file) => file.relPath === ".env");
  assert.equal(secret.isSecretEnv, true);
  assert.equal(secret.isPackable, false);
  assert.equal(secret.content, "");
  assert.equal(scan.files.some((file) => file.relPath === ".env.example"), true);
});

// Comprueba que el texto se cuenta con el codificador real, no con longitud aproximada.
test("el conteo de tokens usa el codificador instalado", () => {
  const text = "Escarabajo: decisiones, rutas HTTP y código 🪲";
  assert.equal(countTokens(text), encode(text).length);
});

// === BLOQUE 3: Esqueletos y seguridad de rutas ===
test("el esqueleto conserva contratos y elimina implementación interna", () => {
  const source = "import x from 'x';\nexport function run(a) { return a + 1; }\napp.get('/salud', (req) => { return 'ok'; });";
  const result = generateSkeleton(source, "src/a.js");
  assert.match(result, /import x from ['"]x['"]/);
  assert.match(result, /export function run\(a\)/);
  assert.match(result, /\/salud/);
  assert.match(result, /\/\* \.\.\. \*\//);
  assert.doesNotMatch(result, /return a \+ 1/);
});

test("Tree-sitter cae al extractor estructural offline para Python, SQL, C# y Java", async (t) => {
  const root = makeProject(t);
  const python = await extractPolyglotSignatures("def ping():\n    pass", "ping.py", root);
  const sql = await extractPolyglotSignatures("CREATE TABLE users (id INT);", "schema.sql", root);
  const csharp = await extractPolyglotSignatures("public class User {}", "User.cs", root);
  const java = await extractPolyglotSignatures("public class User {}", "User.java", root);
  assert.equal(python[0].parser, "regex");
  assert.equal(sql[0].kind, "objeto SQL");
  assert.equal(csharp[0].kind, "tipo");
  assert.equal(java[0].kind, "tipo");
});

test("cirugía acepta rutas internas absolutas y relativas y bloquea las externas", (t) => {
  const root = makeProject(t);
  assert.equal(cleanRelativePath("src/main.js", root), "src/main.js");
  assert.equal(cleanRelativePath(path.join(root, "src", "main.js"), root), "src/main.js");
  assert.throws(() => cleanRelativePath(path.join(root, "..", "fuera.js"), root), /fuera del proyecto/);
});

test("aplicar bloquea enlaces simbólicos que salen del proyecto", (t) => {
  const root = makeProject(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "escarabajo-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "secret.js"), "export const secret = 1;");
  fs.symlinkSync(path.join(outside, "secret.js"), path.join(root, "src", "link.js"));
  const patchFile = path.join(root, "patch.json");
  fs.writeFileSync(patchFile, JSON.stringify({ file: "src/link.js", find: "1", replace: "2" }));
  assert.throws(() => applySurgicalPatch(root, patchFile), /enlace simbólico/);
});

// === BLOQUE 4: Análisis de ciclos, complejidad y reversión ===
test("el análisis detecta ciclos y mide decisiones por función", (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, "src", "a.js"), "import './b.js';\nexport function run(a) {\n if (a && a.ok) return true;\n else if (a) return false;\n return null;\n}\n");
  fs.writeFileSync(path.join(root, "src", "b.js"), "import './a.js';\nexport const value = 1;\n");
  const analysis = analyzeProject(scanProject(root));
  assert.ok(analysis.issues.some((issue) => /circular/i.test(issue.msg)));
  assert.ok(analysis.codeFiles.get("src/a.js").functions[0].complexity >= 4);
});

test("briefing incluye coincidencias y callers completos, y esqueleto del resto", (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, "src", "feature.js"), "export function feature() { return 'FULL_FEATURE'; }\n");
  fs.writeFileSync(path.join(root, "src", "caller.js"), "import { feature } from './feature.js';\nexport const useFeature = () => feature();\n");
  fs.writeFileSync(path.join(root, "src", "other.js"), "export function other() { return 'OTHER_BODY'; }\n");
  const analysis = analyzeProject(scanProject(root));
  const result = exportBriefing(analysis, "feature", { maxTokens: 3000, outFile: "brief.md" });
  const output = fs.readFileSync(result.outPath, "utf8");
  assert.match(output, /FULL_FEATURE/);
  assert.match(output, /caller\.js/);
  assert.match(output, /\/\* \.\.\. \*\//);
  assert.ok(countTokens(output) <= 3000);
});

test("aplicar restaura el original cuando falla --verify", (t) => {
  const root = makeProject(t);
  const target = path.join(root, "src", "main.js");
  const secondTarget = path.join(root, "src", "second.js");
  const patchFile = path.join(root, "patch.json");
  const original = "export const value = 1;\n";
  fs.writeFileSync(target, original);
  fs.writeFileSync(secondTarget, "export const second = 3;\n");
  fs.writeFileSync(patchFile, JSON.stringify({ changes: [
    { file: "src/main.js", find: "1", replace: "2" },
    { file: "src/second.js", find: "3", replace: "4" }
  ] }));
  assert.throws(() => applySurgicalPatch(root, patchFile, {
    verify: "node -e \"process.exit(1)\""
  }), /originales fueron restaurados/);
  assert.equal(fs.readFileSync(target, "utf8"), original);
  assert.equal(fs.readFileSync(secondTarget, "utf8"), "export const second = 3;\n");
});

test("aplicar muestra errores claros para parches JSON inválidos", (t) => {
  const root = makeProject(t);
  const patchFile = path.join(root, "patch.json");
  fs.writeFileSync(patchFile, JSON.stringify({ file: "src/missing.js", find: "", replace: "x", ignored: true }));
  assert.throws(() => applySurgicalPatch(root, patchFile), /Parche inválido/);
});

// === BLOQUE 5: Seguridad estática y deuda técnica ===
test("SAST detecta interpolación SQL, asignación XSS y eval", (t) => {
  const root = makeProject(t);
  const source = [
    "function attack(db, value, element) {",
    "  db.query(`SELECT * FROM users WHERE id = ${value}`);",
    "  element.innerHTML = value;",
    "  eval(value);",
    '  execFileSync("git", args);',
    "}"
  ].join("\n");
  fs.writeFileSync(path.join(root, "src", "attack.js"), source);
  const findings = analyzeSecurity(analyzeProject(scanProject(root)));
  assert.ok(findings.some((item) => item.rule === "SQL_INJECTION"));
  assert.ok(findings.some((item) => item.rule === "UNSAFE_HTML_ASSIGNMENT"));
  assert.ok(findings.some((item) => item.rule === "DYNAMIC_CODE_EXECUTION"));
  assert.ok(findings.some((item) => item.rule === "DYNAMIC_COMMAND_EXECUTION"));
});

test("SAST no marca consultas parametrizadas ni execFileSync con array fijo", (t) => {
  const root = makeProject(t);
  const source = [
    'db.query("SELECT * FROM users WHERE id = $1", [id]);',
    'execFileSync("git", ["status", "--short"]);'
  ].join("\n");
  fs.writeFileSync(path.join(root, "src", "safe.js"), source);
  const findings = analyzeSecurity(analyzeProject(scanProject(root)));
  assert.deepEqual(findings, []);
});

test("cleaner detecta exports internos sin uso", (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, "src", "feature.js"), "export function unusedFeature() { return 'feature'; }\n");
  fs.writeFileSync(path.join(root, "src", "main.js"), "export const main = true;\n");
  const report = analyzeCleanliness(analyzeProject(scanProject(root)));
  assert.ok(report.findings.some((item) =>
    item.rule === "UNUSED_INTERNAL_EXPORT" && item.exportName === "unusedFeature"
  ));
});

test("cleaner detecta archivos de código huérfanos sin borrar nada", (t) => {
  const root = makeProject(t);
  const orphan = path.join(root, "src", "orphan.js");
  fs.writeFileSync(orphan, "export function orphanOnly() { return 'orphan'; }\n");
  fs.writeFileSync(path.join(root, "src", "main.js"), "export const main = true;\n");
  const report = analyzeCleanliness(analyzeProject(scanProject(root)));
  assert.ok(report.findings.some((item) =>
    item.rule === "ORPHAN_SOURCE_FILE" && item.file === "src/orphan.js"
  ));
  assert.equal(fs.existsSync(orphan), true);
});
