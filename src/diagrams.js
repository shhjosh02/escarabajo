// === BLOQUE 1: Limpieza de etiquetas y nodos ===
const FLOW_LAYERS = [
  { id: "entrada", title: "ENTRADA · Triggers / CLI / Rutas", role: "Entrada" },
  { id: "proceso", title: "PROCESO · Lógica y Servicios", role: "Lógica" },
  { id: "salida", title: "SALIDA · Datos y Externos", role: "Datos/API" }
];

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

// Busca el contenido ya leído por el escáner sin volver a tocar el disco.
export function getScannedContent(analysis, relPath) {
  for (const file of analysis.scan.files) {
    if (file.relPath === relPath) return file.content;
  }
  return "";
}

// Decide si el archivo inicia el flujo por CLI, rutas o comandos de bot.
function isEntryFile(info, analysis) {
  const base = info.relPath.split("/").pop().replace(/\.[^.]+$/, "").toLowerCase();
  const source = getScannedContent(analysis, info.relPath);
  const importsInternal = info.imports.some((item) => analysis.codeFiles.has(item.to));
  const hasImporters = (analysis.reverseDeps.get(info.relPath) ?? []).length > 0;
  return info.relPath.startsWith("bin/") || /^(index|main|app|vigia)$/.test(base) ||
    info.routes.length > 0 || /\bbot\s*\.\s*command\s*\(/.test(source) ||
    /\b(?:createServer|listen)\s*\(/.test(source) || (!hasImporters && importsInternal);
}

// Identifica módulos que escriben archivos, consultan datos o llaman servicios externos.
function isOutputFile(info) {
  const outputName = /(?:^|[/_.-])(?:db|database|pg|postgres|prisma|sql|export|storage|repository|repositories|adapter|integration|client)(?:$|[/_.-])/i;
  return outputName.test(info.relPath) || info.effects.some((effect) =>
    ["base-de-datos", "disco/fs", "red/HTTP"].includes(effect)
  );
}

// Ordena cada archivo en una de las tres columnas del flujo principal.
function classifyFlowFiles(analysis) {
  const groups = new Map(FLOW_LAYERS.map((layer) => [layer.id, []]));
  const layerByFile = new Map();
  for (const info of analysis.codeFiles.values()) {
    const layer = isEntryFile(info, analysis) ? "entrada" :
      isOutputFile(info) ? "salida" : "proceso";
    groups.get(layer).push(info);
    layerByFile.set(info.relPath, layer);
  }
  for (const files of groups.values()) files.sort((left, right) => left.relPath.localeCompare(right.relPath));
  return { groups, layerByFile };
}

// Crea tarjetas cortas con archivo, cantidad de líneas y una etiqueta de rol.
function flowNode(info, role) {
  const name = cleanText(info.relPath.split("/").pop());
  const label = `${name} · ${info.lines} líneas · ${role}`;
  return `    ${safeId(info.relPath)}["${label}"]`;
}

// Conecta columnas distintas con flechas siempre orientadas de izquierda a derecha.
function appendFlowEdges(lines, analysis, layerByFile) {
  const edges = new Set();
  const order = new Map(FLOW_LAYERS.map((layer, index) => [layer.id, index]));
  for (const info of analysis.codeFiles.values()) {
    for (const imp of info.imports) {
      const fromLayer = layerByFile.get(info.relPath);
      const toLayer = layerByFile.get(imp.to);
      if (!toLayer || fromLayer === toLayer) continue;
      const [from, to] = order.get(fromLayer) < order.get(toLayer)
        ? [info.relPath, imp.to] : [imp.to, info.relPath];
      edges.add(`  ${safeId(from)} --> ${safeId(to)}`);
    }
  }
  lines.push(...edges);
}

// Construye el flujo Entrada → Proceso → Salida con columnas y tarjetas ordenadas.
export function buildFlowDiagram(analysis) {
  const { groups, layerByFile } = classifyFlowFiles(analysis);
  const lines = ["flowchart LR", "  %% Capas ordenadas de izquierda a derecha"];
  for (const layer of FLOW_LAYERS) {
    lines.push(`  subgraph ${layer.id}["${layer.title}"]`, "    direction TB");
    lines.push(...groups.get(layer.id).map((info) => flowNode(info, layer.role)), "  end");
  }
  appendFlowEdges(lines, analysis, layerByFile);
  lines.push(
    "  classDef entrada fill:#14532d,stroke:#4ade80,color:#f8fafc,stroke-width:2px",
    "  classDef proceso fill:#4c1d95,stroke:#c4b5fd,color:#f8fafc,stroke-width:2px",
    "  classDef salida fill:#0c4a6e,stroke:#38bdf8,color:#f8fafc,stroke-width:2px",
    "  linkStyle default stroke:#94a3b8,stroke-width:1.5px"
  );
  for (const [relPath, layer] of layerByFile) lines.push(`  class ${safeId(relPath)} ${layer}`);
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
  const functions = info.functions.slice(0, 6).map((fn) => cleanText(fn.name)).join(" · ");
  const routes = info.routes.slice(0, 4).map(cleanText).join(" · ");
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

// Prepara Mermaid, el grafo y los elementos del visor en el navegador.
function viewerScriptStart(diagrams, files) {
  return `<script type="module">
    import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
    mermaid.initialize({
      startOnLoad: false,
      theme: "dark",
      securityLevel: "strict",
      flowchart: { htmlLabels: false, nodeSpacing: 60, rankSpacing: 110, curve: "linear" }
    });
    const diagrams = ${viewerData(diagrams)};
    const files = ${viewerData(files.map((file) => ({ ...file, nodeId: safeId(file.relPath) })))};
    const nav = document.getElementById("nav");
    const canvas = document.getElementById("canvas");
    const details = document.getElementById("details");
    let scale = 1;
  `;
}

// Muestra detalles seguros y valida el SVG como XML antes de insertarlo.
function viewerDetailsScript() {
  return `
    function addDetailBlock(title, value) {
      const section = document.createElement("section");
      section.className = "detail-block";
      const heading = document.createElement("h4");
      heading.textContent = title;
      const text = document.createElement("p");
      text.textContent = value;
      section.append(heading, text);
      details.append(section);
    }
    function showFile(file) {
      details.replaceChildren();
      const incoming = [...file.callers.map((caller) => caller.from), ...file.triggers];
      const functions = file.functions.slice(0, 5).map((fn) => \`\${fn.name} (L\${fn.line})\`);
      const outputs = [...file.internalImports, ...file.externalDeps];
      addDetailBlock("Qué entra", incoming.join("\\n") || "Sin callers o triggers detectados.");
      addDetailBlock("Qué hace", \`\${file.role} · \${file.health}\\nFunciones: \${functions.join(", ") || "sin funciones detectadas"}\`);
      addDetailBlock("Qué sale", outputs.join("\\n") || "Sin módulos o librerías llamadas.");
    }
    function parseSvg(svg) {
      const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
      if (parsed.querySelector("parsererror") || parsed.documentElement.localName !== "svg") {
        throw new Error("Mermaid produjo un SVG/XML mal formado; no se mostrará.");
      }
      return document.importNode(parsed.documentElement, true);
    }
  `;
}

// Dibuja diagramas, conecta los nodos con el panel y controla el zoom.
function viewerRenderScript() {
  return `
    async function showDiagram(item, button) {
      document.querySelectorAll("#nav button").forEach((entry) => entry.classList.remove("active"));
      button.classList.add("active");
      try {
        const result = await mermaid.render("graph_" + Date.now(), item.code);
        canvas.replaceChildren(parseSvg(result.svg));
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
  `;
}

// Une las piezas del script para mantener corto el armado del visor.
function viewerScript(diagrams, files) {
  return `${viewerScriptStart(diagrams, files)}${viewerDetailsScript()}${viewerRenderScript()}</script>`;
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
      #details{font-size:12px;color:#cbd5e1}.detail-block{border-top:1px solid #475569;padding:4px 0}
      .detail-block h4{color:#f8fafc;margin:8px 0 4px}.detail-block p{white-space:pre-wrap;margin:0;line-height:1.5}
    </style></head><body><aside><h2>Escarabajo Map</h2><div id="nav"></div>
      <h3>Detalle del archivo</h3><div id="details"><p>Haz clic en un nodo del grafo.</p></div></aside>
    <main><header><strong>${cleanText(projectName)}</strong><div>
      <button id="zoomOut">-</button><button id="reset">100%</button><button id="zoomIn">+</button>
      </div></header><div id="stage"><div id="canvas"></div></div></main></body></html>`;
}