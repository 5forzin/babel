import type { CatalogModel } from "@babel-harness/contracts";

export type ModelFamily = "anthropic" | "openai" | "xai" | "moonshot" | "ollama" | "custom";

export interface FamilyDef {
  id: ModelFamily;
  shortLabel: string;
  sectionLabel: string;
}

export const MODEL_FAMILIES: FamilyDef[] = [
  { id: "anthropic", shortLabel: "Claude", sectionLabel: "Anthropic" },
  { id: "openai", shortLabel: "OpenAI", sectionLabel: "OpenAI" },
  { id: "xai", shortLabel: "Grok", sectionLabel: "xAI" },
  { id: "moonshot", shortLabel: "Kimi", sectionLabel: "Moonshot" },
  { id: "ollama", shortLabel: "Local", sectionLabel: "Ollama Local" },
  { id: "custom", shortLabel: "Gateway", sectionLabel: "OpenRouter & Custom" }
];

export function inferModelFamily(model: CatalogModel): ModelFamily {
  const hay = `${model.providerKind} ${model.id} ${model.label}`.toLowerCase();
  if (hay.includes("claude") || hay.includes("anthropic")) return "anthropic";
  if (hay.includes("openai") || hay.includes("gpt") || hay.includes("codex") || /\bo3\b|\bo4\b/.test(hay)) return "openai";
  if (hay.includes("grok") || hay.includes("xai")) return "xai";
  if (hay.includes("kimi") || hay.includes("moonshot")) return "moonshot";
  if (model.providerKind === "ollama") return "ollama";
  return "custom";
}

export function familyShortLabel(f: ModelFamily): string {
  return MODEL_FAMILIES.find((d) => d.id === f)?.shortLabel ?? "Models";
}

export function familySectionLabel(f: ModelFamily): string {
  return MODEL_FAMILIES.find((d) => d.id === f)?.sectionLabel ?? "Models";
}

const PINNED_KEY = "babel.pinnedModels";

export function loadPinnedModelIds(): string[] {
  try {
    const raw = localStorage.getItem(PINNED_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

export function savePinnedModelIds(ids: string[]): void {
  try {
    localStorage.setItem(PINNED_KEY, JSON.stringify(ids));
  } catch {
    /* ignore */
  }
}
