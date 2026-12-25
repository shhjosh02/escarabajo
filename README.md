# Escarabajo CLI v3.2.0

Herramienta CLI en Node.js desarrollada en **JC Labs (Estudio Independiente de Software)** para auditar calidad de código, seguridad estática (SAST), deuda técnica y arquitectura antes de subir cambios a producción.

## Qué resuelve

- **Auditoría de seguridad (SAST):** detecta secretos expuestos, rutas sin protección de autenticación y riesgos comunes mediante análisis AST real.
- **Puntaje Doctor (0–100):** evalúa proyectos por bloques ponderados (Seguridad 50 pts, Complejidad y Arquitectura 30 pts, Higiene y Deuda Técnica 20 pts) ajustados por densidad de líneas de código (LOC).
- **Clasificación por rol:** distingue código de producción, pruebas y configuración para evitar falsos positivos.
- **Mapa de arquitectura:** genera diagramas de flujo en 3 capas (Entrada -> Proceso -> Salida) con validación estricta.
- **Control fino:** soporta `.escarabajoignore` y supresiones puntuales con `// escarabajo-ignore-next-line`.

## Instalación rápida

    git clone https://github.com/shhjosh02/escarabajo.git
    cd escarabajo
    npm install
    npm link

## Uso básico

    escarabajo doctor .
    escarabajo audit .
    escarabajo seguridad .
    escarabajo limpiar .
    escarabajo map .

## Pruebas

    node --test

Verificado con 21/21 pruebas automatizadas y puntaje 100/100 en auto-auditoría.
