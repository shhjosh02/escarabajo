// ============================================================================
// src/tokens.js — Balanza de tokens reales y control de presupuesto para IA
// ============================================================================

// === BLOQUE 1: Importaciones y valores por defecto ===
// "encode" convierte texto en la lista real de tokens BPE que procesan los LLMs.
import { encode } from "gpt-tokenizer";

export const DEFAULT_TOKEN_BUDGET = 8000;

// === BLOQUE 2: Conteo exacto con plan B (fallback) seguro ===
// Recibe cualquier texto y devuelve cuántos tokens consume realmente.
export function countTokens(text) {
  const safeText = String(text ?? "");
  if (!safeText) return 0;
  return encode(safeText).length;
}

// === BLOQUE 3: Evaluador de presupuesto por archivo ===
// Recibe una lista [{ label, content }] y un tope (maxTokens).
// Devuelve total, porcentaje usado, si se excedió y el desglose ordenado de mayor a menor.
export function evaluateBudget(items, maxTokens = DEFAULT_TOKEN_BUDGET) {
  const limit = Number(maxTokens) > 0 ? Number(maxTokens) : DEFAULT_TOKEN_BUDGET;

  const breakdown = items
    .map((item) => {
      const tokens = countTokens(item.content);
      return {
        label: item.label,
        tokens,
        percentOfBudget: Math.round((tokens / limit) * 1000) / 10
      };
    })
    .sort((a, b) => b.tokens - a.tokens);

  const totalTokens = breakdown.reduce((sum, item) => sum + item.tokens, 0);
  const percentUsed = Math.round((totalTokens / limit) * 1000) / 10;

  return {
    totalTokens,
    maxTokens: limit,
    exceeded: totalTokens > limit,
    remaining: limit - totalTokens,
    percentUsed,
    breakdown
  };
}
