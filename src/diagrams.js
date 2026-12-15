function safeId(str) {
  return `n_${String(str).replace(/[^a-zA-Z0-9_]/g, "_")}`;
}

function cleanText(str) {
  return String(str ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9 _.,-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanIdentifier(str) {
  const identifier = cleanText(str).replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[a-zA-Z_]/.test(identifier) ? identifier : `_${identifier || "item"}`;
}

export function buildFlowDiagram(analysis) {
  const lines = ["flowchart LR"];
  const byDir = new Map();

  for (const info of analysis.codeFiles.values()) {
    if (info.relPath.startsWith("scripts/")) continue; // mantiene limpio el flujo principal
    if (!byDir.has(info.dir)) byDir.set(info.dir, []);
    byDir.get(info.dir).push(info);
  }

  for (const [dir, list] of byDir) {
    lines.push(`  subgraph ${safeId("dir_" + dir)} ["${cleanText(dir)}"]`);
    for (const f of list) {
      const topFns = (f.exports.length ? f.exports : f.functions.map((fn) => fn.name))
        .slice(0, 3)
        .map((x) => cleanText(x.split("(")[0]))
        .join(", ");
      const label = [
        cleanText(f.relPath.split("/").pop()),
        cleanText(f.role),
        topFns ? `fn: ${topFns}` : ""
      ].filter(Boolean).join("<br/>");
      lines.push(`    ${safeId(f.relPath)}["${label}"]`);
    }
    lines.push("  end");
  }

  for (const info of analysis.codeFiles.values()) {
    if (info.relPath.startsWith("scripts/")) continue;
    for (const imp of info.imports) {
      if (analysis.codeFiles.has(imp.to) && !imp.to.startsWith("scripts/")) {
        lines.push(`  ${safeId(info.relPath)} --> ${safeId(imp.to)}`);
      }
    }
  }

  return lines.join("\n");
}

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

export function buildModuleDiagrams(analysis) {
  const byDir = new Map();
  for (const info of analysis.codeFiles.values()) {
    if (!byDir.has(info.dir)) byDir.set(info.dir, []);
    byDir.get(info.dir).push(info);
  }

  const modules = [];
  for (const [dir, files] of byDir) {
    const slug = dir.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "") || "raiz";
    const lines = ["flowchart TD"];
    const localSet = new Set(files.map((f) => f.relPath));

    lines.push(`  subgraph modulo ["Módulo: ${cleanText(dir)}"]`);
    for (const f of files) {
      const fns = f.functions.slice(0, 6).map((fn) => cleanText(fn.name)).join("<br/>");
      const routes = f.routes.slice(0, 4).map((r) => cleanText(r)).join("<br/>");
      const parts = [
        `${cleanText(f.relPath.split("/").pop())} (${f.lines}L)`,
        routes ? `Rutas: ${routes}` : "",
        fns ? `Funciones: ${fns}` : ""
      ].filter(Boolean);
      lines.push(`    ${safeId(f.relPath)}["${parts.join("<br/>")}"]`);
    }
    lines.push("  end");

    const externalNodes = new Set();
    for (const f of files) {
      // Salientes
      for (const imp of f.imports) {
        if (!analysis.codeFiles.has(imp.to)) continue;
        if (!localSet.has(imp.to) && !externalNodes.has(imp.to)) {
          externalNodes.add(imp.to);
          lines.push(`  ${safeId(imp.to)}(["Dep: ${cleanText(imp.to)}"])`);
        }
        lines.push(`  ${safeId(f.relPath)} --> ${safeId(imp.to)}`);
      }
      // Entrantes (quién llama a este módulo)
      const callers = analysis.reverseDeps.get(f.relPath) || [];
      for (const c of callers) {
        if (!localSet.has(c.from) && !externalNodes.has(c.from)) {
          externalNodes.add(c.from);
          lines.push(`  ${safeId(c.from)}(["Caller: ${cleanText(c.from)}"])`);
        }
        if (!localSet.has(c.from)) {
          lines.push(`  ${safeId(c.from)} -.-> ${safeId(f.relPath)}`);
        }
      }
    }

    modules.push({ dir, slug, code: lines.join("\n") });
  }
  return modules;
}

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

export function buildHtmlViewer(projectName, diagrams, metadata) {
  const safeJson = JSON.stringify(diagrams).replace(/<\/script>/gi, "<\\/script>");
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="generated-at" content="${metadata.generatedAt}" />
  <meta name="git-commit" content="${metadata.commitHash || "No disponible"}" />
  <title>Escarabajo Map — ${cleanText(projectName)}</title>
  <script type="module">
    import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
    mermaid.initialize({ startOnLoad: false, theme: "dark", securityLevel: "loose" });

    const diagrams = ${safeJson};
    const nav = document.getElementById("nav");
    const canvas = document.getElementById("canvas");
    const titleEl = document.getElementById("title");
    let scale = 1;

    async function show(item, btn) {
      document.querySelectorAll("#nav button").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      titleEl.textContent = item.title;
      scale = 1;
      canvas.style.transform = "scale(1)";
      try {
        const { svg } = await mermaid.render("g_" + Date.now(), item.code);
        canvas.innerHTML = svg;
      } catch (e) {
        canvas.innerHTML = "<pre style='color:#f87171'>" + e.message + "\\n\\n" + item.code + "</pre>";
      }
    }

    diagrams.forEach((item, i) => {
      const btn = document.createElement("button");
      btn.textContent = item.title;
      btn.onclick = () => show(item, btn);
      nav.appendChild(btn);
      if (i === 0) show(item, btn);
    });

    document.getElementById("zoomIn").onclick = () => { scale += 0.2; canvas.style.transform = \`scale(\${scale})\`; };
    document.getElementById("zoomOut").onclick = () => { scale = Math.max(0.4, scale - 0.2); canvas.style.transform = \`scale(\${scale})\`; };
    document.getElementById("reset").onclick = () => { scale = 1; canvas.style.transform = "scale(1)"; };
  </script>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; height: 100vh; }
    aside { width: 270px; background: #1e293b; padding: 16px; overflow-y: auto; border-right: 1px solid #334155; }
    aside h2 { margin: 0 0 12px; font-size: 16px; color: #f97316; }
    #nav button { display: block; width: 100%; text-align: left; padding: 9px 12px; margin-bottom: 6px; border: 0; border-radius: 8px; background: transparent; color: #cbd5e1; cursor: pointer; }
    #nav button:hover, #nav button.active { background: #f97316; color: #0f172a; font-weight: 600; }
    main { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
    header { display: flex; justify-content: space-between; align-items: center; padding: 12px 20px; background: #1e293b; border-bottom: 1px solid #334155; }
    .controls button { background: #334155; color: #fff; border: 0; padding: 6px 12px; border-radius: 6px; margin-left: 6px; cursor: pointer; }
    #stage { flex: 1; overflow: auto; padding: 24px; }
    #canvas { transform-origin: top left; transition: transform 0.15s ease; }
  </style>
</head>
<body>
  <aside>
    <h2>🪲 Escarabajo Map</h2>
    <div id="nav"></div>
  </aside>
  <main>
    <header>
      <div>
        <strong id="title">Cargando...</strong>
        <small>Generado: ${metadata.generatedAt} | Commit: ${metadata.commitHash || "No disponible"}</small>
      </div>
      <div class="controls">
        <button id="zoomOut">- Zoom</button>
        <button id="reset">100%</button>
        <button id="zoomIn">+ Zoom</button>
      </div>
    </header>
    <div id="stage"><div id="canvas"></div></div>
  </main>
</body>
</html>`;
}