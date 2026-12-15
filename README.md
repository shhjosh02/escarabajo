# Escarabajo v2.5

CLI de análisis estático y flujo de trabajo asistido por IA para proyectos JavaScript/TypeScript. Mapea arquitectura, cruza contratos Frontend ↔ Backend, empaqueta contexto numerado en un solo archivo y aplica parches quirúrgicos sin dañar el resto del repositorio.

## Requisitos e instalación

- Node.js 18+ y npm.
- Git (opcional, usado para commit hash y `escarabajo diff`).
- Conexión a Internet solo si deseas renderizar PNG vía Kroki (`--no-img` funciona 100% offline).

```bash
npm install
npm link
escarabajo --help
```

## Comandos

| Comando | Qué hace |
| --- | --- |
| `escarabajo mapa [--no-img]` | Genera `map/` con diagramas, visor HTML, arquitectura y contratos. |
| `escarabajo pack <rutas...> [-o archivo] [--no-deps]` | Empaqueta archivos, carpetas o rangos en Markdown numerado, con callers, tipos importados y conteo de tokens. |
| `escarabajo diff [-o archivo] [--staged]` | Genera `map/DIFF_ia.md` con estado Git, diff, archivos nuevos y callers afectados. |
| `escarabajo cirugia <archivo> [simbolo\|inicio-fin]` | Lista símbolos y líneas, o extrae un símbolo/rango con contexto a `map/CIRUGIA_*.md`. |
| `escarabajo aplicar <parche.json> [--dry-run]` | Aplica cambios JSON solo cuando cada bloque o ancla coincide exactamente una vez. |
| `escarabajo impacto <archivo>` | Genera un informe de imports, callers y código completo. |
| `escarabajo audit` | Detecta imports rotos, secretos, rutas huérfanas, variables de entorno faltantes, `catch` vacíos y funciones largas. |
| `escarabajo arbol` | Imprime el árbol de archivos del proyecto. |

### Ejemplos

```bash
escarabajo pack bin/escarabajo.js src/scanner.js:1-60
escarabajo diff
escarabajo cirugia src/analyzer.js
escarabajo cirugia src/analyzer.js analyzeProject
escarabajo aplicar parches/ajuste.json --dry-run
escarabajo aplicar parches/ajuste.json
```

Los parches contienen un objeto `{ "file", "find", "replace" }` o una lista `changes` con objetos `{ "file", "mode": "insert_after"|"insert_before", "anchor", "content" }`.
