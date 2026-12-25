# Escarabajo 3.2

CLI de análisis estático para entender arquitectura, revisar riesgos y preparar contexto de código para asistentes de IA. No ejecuta el código analizado y bloquea archivos `.env` reales.

## Requisitos

- Node.js 22.18 o superior.
- npm.
- Internet solo para generar PNG con Kroki; `mapa --no-img` funciona sin esa conexión.

```bash
npm install
npm link
escarabajo --help
```

Sin argumentos se abre un menú guiado.

## Comandos

| Comando | Resultado |
| --- | --- |
| `escarabajo mapa [--no-img]` | Diagramas Mermaid, `map/visor.html`, arquitectura y contratos. |
| `escarabajo pack <rutas...>` | Paquete numerado con callers y contratos importados. |
| `escarabajo briefing "<tarea>" [-m tokens]` | Archivos relacionados y callers en código completo; resto del proyecto en esqueleto. |
| `escarabajo diff [--staged]` | Resumen de cambios Git. |
| `escarabajo cirugia <archivo> [símbolo\|inicio-fin]` | Lista símbolos o extrae un fragmento con contexto. |
| `escarabajo aplicar <parche.json>` | Valida y aplica un parche JSON; admite `--dry-run` y `--verify "<cmd>"`. |
| `escarabajo impacto <archivo>` | Informe de imports, callers, efectos y código fuente. |
| `escarabajo explicar <archivo>` | Radiografía del archivo en español, incluyendo complejidad y riesgos. |
| `escarabajo audit` | Imports rotos, secretos, ciclos y alertas de calidad. |
| `escarabajo doctor [--json]` | Puntaje de salud de 0 a 100. |
| `escarabajo seguridad [--json]` | Auditoría SAST de SQL, XSS, ejecución dinámica, CORS, secretos, cookies y rutas. |
| `escarabajo limpiar [--json]` | Reporte de módulos huérfanos, exports sin uso, funciones grandes y cuerpos duplicados; nunca borra archivos. |
| `escarabajo arbol` | Árbol de archivos del proyecto. |
| `escarabajo vigia` | Centinela de cambios con revisión agrupada a 400 ms. |

### Empaquetar contexto

```bash
escarabajo pack src/analyzer.js src/packer.js:1-80 --max-tokens 8000
escarabajo pack src --skeleton --prompt
escarabajo briefing "agregar autenticación al endpoint de usuarios" -m 6000
```

`--max-tokens` usa el tokenizador instalado. `--skeleton` conserva imports, contratos y firmas, y `--prompt` agrega instrucciones para obtener solo un parche JSON compatible con `aplicar`.

### Aplicar parches con validación

Un parche puede reemplazar un bloque exacto:

```json
{
  "description": "Ajustar el texto",
  "file": "src/mensaje.js",
  "find": "const mensaje = 'Hola';",
  "replace": "const mensaje = 'Buen día';"
}
```

O insertar contenido alrededor de un ancla:

```json
{
  "changes": [
    {
      "file": "src/mensaje.js",
      "mode": "insert_after",
      "anchor": "const mensaje = 'Hola';",
      "content": "\nconsole.log(mensaje);"
    }
  ]
}
```

Antes de escribir, Escarabajo valida el esquema JSON, comprueba que cada ancla sea única y verifica la sintaxis JavaScript/TypeScript. `--verify "npm test"` revierte todos los archivos modificados si el comando falla.

```bash
escarabajo aplicar cambio.json --dry-run
escarabajo aplicar cambio.json --verify "npm test"
```

### Salud y vigilancia

```bash
escarabajo doctor
escarabajo doctor --json
escarabajo seguridad
escarabajo seguridad --json
escarabajo limpiar
escarabajo limpiar --json
escarabajo vigia
```

El Doctor resume salud, hallazgos SAST y deuda técnica. El informe JSON está pensado para integraciones automatizadas. `limpiar` es de solo lectura: presenta rangos exactos y sugerencias, pero nunca elimina código. El Centinela informa imports rotos, ciclos, secretos, funciones largas y complejidad alta al detectar cambios.

Doctor distribuye la nota entre seguridad (50 puntos), complejidad y arquitectura (30) e higiene y deuda técnica (20). La complejidad y la higiene se ponderan por densidad por cada mil líneas de producción, con un mínimo de 500 líneas.

### Roles, exclusiones y supresiones SAST

El escáner clasifica archivos como producción, tests o configuración. Los tests se reconocen por `tests/`, `__tests__/`, `fixtures/`, `*.test.*` y `*.spec.*`; los archivos habituales de configuración Vite, Playwright, Prisma, ESLint, Tailwind, PostCSS y Next también se separan para evitar alertas de exports internos.

Un `.escarabajoignore` opcional en la raíz acepta patrones con sintaxis de `.gitignore` para excluir archivos o carpetas del análisis. Para silenciar un hallazgo verificado en una línea concreta, coloca justo antes:

```js
// escarabajo-ignore-next-line: motivo de la excepción
eval(codigoRevisado);
```

Las supresiones explícitas se cuentan en los reportes de Doctor, seguridad y limpieza. Las rutas públicas reconocidas para las mutaciones son `/login`, `/register`, `/signup`, `/forgot-password`, `/reset-password`, `/verify-code`, `/health`, `/webhook`, `/webhooks/*`, `/dni-lookup` y `/activate`.

## Desarrollo

```bash
npm test
node bin/escarabajo.js audit
```
