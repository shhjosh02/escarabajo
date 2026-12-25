// === BLOQUE 1: Menú guiado ===
// Presenta acciones conocidas y llama al mismo CLI que usaría el usuario.
import { intro, outro, select, isCancel } from "@clack/prompts";
import { spawn } from "node:child_process";

const choices = [
  { value: "explicar", label: "Explorar y explicar archivo" },
  { value: "doctor", label: "Ver salud Doctor" },
  { value: "seguridad", label: "Revisar seguridad SAST" },
  { value: "limpiar", label: "Revisar deuda técnica segura" },
  { value: "pack", label: "Empaquetar para IA" },
  { value: "mapa", label: "Generar mapa visual" },
  { value: "vigia", label: "Modo Centinela" }
];

// Ejecuta el proceso elegido heredando entrada y salida para mantener la experiencia CLI.
function runCommand(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [process.argv[1], ...args], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`El comando terminó con código ${code}`)));
  });
}

// Pide la acción y, cuando corresponde, la ruta o la tarea que el usuario quiere explorar.
export async function runInteractive() {
  intro("Escarabajo v3.1 — ¿Qué quieres hacer?");
  const action = await select({ message: "Elige una acción", options: choices });
  if (isCancel(action)) return outro("Sesión cancelada.");
  const args = [action];
  if (action === "explicar") {
    const { text } = await import("@clack/prompts");
    const file = await text({ message: "Ruta del archivo que quieres explorar" });
    if (isCancel(file)) return outro("Sesión cancelada.");
    args.push(String(file));
  }
  if (action === "pack") args.push(".");
  try {
    await runCommand(args);
    outro("Listo.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    outro(`No se pudo completar esa acción. ${message}`);
  }
}
