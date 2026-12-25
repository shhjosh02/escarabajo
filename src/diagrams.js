// === BLOQUE 1: Limpieza de etiquetas y nodos ===
// Convierte nombres de archivo a identificadores válidos para Mermaid.
function safeId(str) {
  return `n_${String(str).replace(/[^a-zA-Z0-9_]/g, "_")}`;
}

// Limpia texto de usuario para que no rompa etiquetas Mermaid.
function cleanText(str) {
  return String(str ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9 _.,-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Produce nombres seguros para columnas y entidades SQL.
function cleanIdentifier(str) {
  const identifier = cleanText(str).replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[a-zA-Z_]/.test(identifier) ? identifier : `_${identifier || "item"}`;
}

// Agrupa archivos por carpeta y permite omitir scripts auxiliares.
function groupByDirectory(codeFiles, skipScripts = false) {
  const byDir = new Map();
  for (const info of codeFiles.values()) {
    if (skipScripts && info.relPath.startsWith("scripts/")) continue;
    if (!byDir.has(info.dir)) byDir.set(info.dir, []);
    byDir.get(info.dir).push(info);
  }
  return byDir;
}

// Crea una etiqueta de nodo con el nombre, rol y exports más visibles.
function flowNode(info) {
  const functions = (info.exports.length ? info.exports : info.functions.map((fn) => fn.name))
    .slice(0, 3).map((name) => cleanText(name.split("(")[0])).join(", ");
  const label = [cleanText(info.relPath.split("/").pop()), cleanText(info.role), functions ? `fn: ${functions}` : ""]
    .filter(Boolean).join("<br/>");
  return `    ${safeId(info.relPath)}["${label}"]`;
}

// Agrega flechas para imports internos del proyecto.
function appendFlowEdges(lines, analysis) {
  for (const info of analysis.codeFiles.values()) {
    if (info.relPath.startsWith("scripts/")) continue;
    for (const imp of info.imports) {
      if (analysis.codeFiles.has(imp.to) && !imp.to.startsWith("scripts/")) {
        lines.push(`  ${safeId(info.relPath)} --> ${safeId(imp.to)}`);
      }
    }
  }

}

// Convierte el grafo de imports en un diagrama Mermaid de izquierda a derecha.
export function buildFlowDiagram(analysis) {
  const lines = ["flowchart LR"];
  for (const [dir, files] of groupByDirectory(analysis.codeFiles, true)) {
    lines.push(`  subgraph ${safeId(`dir_${dir}`)} ["${cleanText(dir)}"]`);
    lines.push(...files.map(flowNode), "  end");
  }
  appendFlowEdges(lines, analysis);
  return lines.join("\n");
}

// === BLOQUE 2: Diagramas de arquitectura ===
// Resume carpetas, endpoints y exports como un mapa mental Mermaid.
export function buildMindmapDiagram(analysis) {
  const lines = ["mindmap", `  root((${cleanText(analysis.scan.projectName)}))`];
  const byDir = new Map();

  for (const info of analysis.codeFiles.values()) {
    if (!byDir.has(info.dir)) byDir.set(info.dir, []);
    byDir.get(info.dir).push(info);
  }

  for (const [dir, list] of byDir) {
    lines.push(`    ${cleanText(dir)}`);
    for (const f of list) {
      const fileName = cleanText(f.relPath.split("/").pop());
      lines.push(`      ${fileName}`);
      const items = [
        ...f.routes.slice(0, 3).map((r) => `RUTA ${cleanText(r)}`),
        ...f.exports.slice(0, 4).map((e) => cleanText(e.split("(")[0]))
      ];
      for (const item of items) {
        if (item) lines.push(`        ${item}`);
      }
    }
  }

  if (analysis.tables.length) {
    lines.push("    Base de Datos SQL");
    for (const t of analysis.tables) {
      lines.push(`      ${cleanText(t.name)}`);
    }
  }

  return lines.join("\n");
}

// Dibuja tablas, columnas y relaciones encontradas en archivos SQL.
export function buildErDiagram(analysis) {
  if (!analysis.tables.length) return null;
  const lines = ["erDiagram"];
  const tableNames = new Set(analysis.tables.map((table) => cleanIdentifier(table.name)));

  for (const table of analysis.tables) {
    lines.push(`  ${cleanIdentifier(table.name)} {`);
    for (const col of table.columns.slice(0, 14)) {
      const keyTag = col.isPk ? " PK" : col.isFk ? " FK" : "";
      lines.push(`    ${cleanIdentifier(col.type)} ${cleanIdentifier(col.name)}${keyTag}`);
    }
    lines.push("  }");
  }

  for (const table of analysis.tables) {
    for (const rel of table.relations) {
      const target = cleanIdentifier(rel.to);
      if (tableNames.has(target)) {
        lines.push(`  ${target} ||--o{ ${cleanIdentifier(rel.from)} : "${cleanText(rel.column)}"`);
      }
    }
  }

  return lines.join("\n");
}

// Devuelve el nodo de módulo con funciones y rutas resumidas.
function moduleNode(info) {
  const functions = info.functions.slice(0, 6).map((fn) => cleanText(fn.name)).join("<br/>");
  const routes = info.routes.slice(0, 4).map(cleanText).join("<br/>");
  const labels = [`${cleanText(info.relPath.split("/").pop())} (${info.lines}L)`,
    routes ? `Rutas: ${routes}` : "", functions ? `Funciones: ${functions}` : ""].filter(Boolean);
  return `    ${safeId(info.relPath)}["${labels.join("<br/>")}"]`;
}

// Agrega una dependencia externa al módulo evitando dibujarla dos veces.
function addExternalEdge(lines, known, local, from, to, kind) {
  if (local.has(to)) {
    lines.push(`  ${safeId(from)} ${kind} ${safeId(to)}`);
    return;
  }
  if (!known.has(to)) {
    known.add(to);
    lines.push(`  ${safeId(to)}(["${kind === "-->" ? "Dep" : "Caller"}: ${cleanText(to)}"])`);
  }
  lines.push(kind === "-->" ? `  ${safeId(from)} --> ${safeId(to)}` : `  ${safeId(to)} -.-> ${safeId(from)}`);
}

// Une imports salientes y callers entrantes del grupo con sus módulos vecinos.
function appendModuleEdges(lines, files, analysis, local) {
  const known = new Set();
  for (const info of files) {
    for (const item of info.imports) {
      if (analysis.codeFiles.has(item.to)) addExternalEdge(lines, known, local, info.relPath, item.to, "-->");
    }
    for (const caller of analysis.reverseDeps.get(info.relPath) ?? []) {
      if (!local.has(caller.from)) addExternalEdge(lines, known, local, info.relPath, caller.from, "-.->");
    }
  }
}

// Dibuja un subgrafo Mermaid independiente para una carpeta.
function createModuleDiagram(dir, files, analysis) {
  const slug = dir.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "") || "raiz";
  const lines = ["flowchart TD", `  subgraph modulo ["Módulo: ${cleanText(dir)}"]`];
  lines.push(...files.map(moduleNode), "  end");
  appendModuleEdges(lines, files, analysis, new Set(files.map((file) => file.relPath)));
  return { dir, slug, code: lines.join("\n") };
}

// Crea diagramas modulares a partir de las carpetas del proyecto.
export function buildModuleDiagrams(analysis) {
  return [...groupByDirectory(analysis.codeFiles).entries()]
    .map(([dir, files]) => createModuleDiagram(dir, files, analysis));
}

// === BLOQUE 3: Render y visor HTML interactivo ===
// Envía Mermaid a Kroki y devuelve los bytes de imagen o informa el fallo.
export async function renderDiagramImage(mermaidCode, format = "png") {
  const response = await fetch(`https://kroki.io/mermaid/${format}`, {
    method: "POST",
    headers: { "Content-Type": "text/plain; charset=utf-8" },
    signal: AbortSignal.timeout(15_000),
    body: mermaidCode
  });
  if (!response.ok) {
    throw new Error(`Kroki devolvió ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

// Prepara datos seguros para insertar en el script del visor.
function viewerData(value) {
  return JSON.stringify(value).replace(/<\/script>/gi, "<\\/script>");
}

// Muestra el detalle del archivo seleccionado usando texto, no HTML del proyecto.
function viewerScript(diagrams, files) {
  return `<script type="module">
    import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
    mermaid.initialize({ startOnLoad: false, theme: "dark" });
    const diagrams = ${viewerData(diagrams)};
    const files = ${viewerData(files.map((file) => ({ ...file, nodeId: safeId(file.relPath) })))};
    const nav = document.getElementById("nav");
    const canvas = document.getElementById("canvas");
    const details = document.getElementById("details");
    let scale = 1;
    function showFile(file) {
      details.textContent = \`\${file.relPath}\\nRol: \${file.role}\\nSalud: \${file.health}\\nComplejidad máxima: \${Math.max(0, ...file.functions.map((fn) => fn.complexity))}\\nCallers: \${file.callers.map((caller) => caller.from).join(", ") || "ninguno"}\`;
    }
    async function showDiagram(item, button) {
      document.querySelectorAll("#nav button").forEach((entry) => entry.classList.remove("active"));
      button.classList.add("active");
      try {
        const result = await mermaid.render("graph_" + Date.now(), item.code);
        const parsed = new DOMParser().parseFromString(result.svg, "image/svg+xml");
        canvas.replaceChildren(parsed.documentElement);
        canvas.querySelectorAll("g.node").forEach((node) => {
          const file = files.find((entry) => node.id.includes(entry.nodeId));
          if (file) { node.style.cursor = "pointer"; node.onclick = () => showFile(file); }
        });
      } catch (error) {
        canvas.replaceChildren(Object.assign(document.createElement("pre"), { textContent: error.message + "\\n\\n" + item.code }));
      }
    }
    diagrams.forEach((item, index) => {
      const button = document.createElement("button");
      button.textContent = item.title;
      button.onclick = () => showDiagram(item, button);
      nav.appendChild(button);
      if (index === 0) showDiagram(item, button);
    });
    document.getElementById("zoomIn").onclick = () => { scale += 0.2; canvas.style.transform = \`scale(\${scale})\`; };
    document.getElementById("zoomOut").onclick = () => { scale = Math.max(0.4, scale - 0.2); canvas.style.transform = \`scale(\${scale})\`; };
    document.getElementById("reset").onclick = () => { scale = 1; canvas.style.transform = "scale(1)"; };
  </script>`;
}

// Devuelve el HTML completo con navegación, grafo y panel de salud del archivo.
export function buildHtmlViewer(projectName, diagrams, metadata, files = []) {
  const script = viewerScript(diagrams, files);
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">
    <meta name="generated-at" content="${metadata.generatedAt}">
    <title>Escarabajo Map — ${cleanText(projectName)}</title>${script}
    <style>
      body{margin:0;font-family:system-ui;background:#0f172a;color:#e2e8f0;display:flex;height:100vh}
      aside{width:290px;background:#1e293b;padding:16px;overflow:auto}
      main{flex:1;display:flex;flex-direction:column;overflow:hidden}
      #nav button{display:block;width:100%;text-align:left;padding:9px;margin:4px 0;background:transparent;color:#cbd5e1;border:0;cursor:pointer}
      #nav button.active,#nav button:hover{background:#f97316;color:#0f172a}
      header{padding:12px;background:#1e293b;display:flex;justify-content:space-between}
      #stage{flex:1;overflow:auto;padding:24px}#canvas{transform-origin:top left}
      #details{white-space:pre-wrap;font-size:12px;color:#cbd5e1}
    </style></head><body><aside><h2>Escarabajo Map</h2><div id="nav"></div>
      <h3>Detalle del archivo</h3><pre id="details">Haz clic en un nodo del grafo.</pre></aside>
    <main><header><strong>${cleanText(projectName)}</strong><div>
      <button id="zoomOut">-</button><button id="reset">100%</button><button id="zoomIn">+</button>
      </div></header><div id="stage"><div id="canvas"></div></div></main></body></html>`;
}