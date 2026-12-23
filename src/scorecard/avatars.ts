/**
 * Resolves OIAIC brand icon and model vendor SVG avatars from `site/public/`
 * as self-contained `data:image/svg+xml;base64,...` URIs for offline HTML/PNG rendering.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SITE_PUBLIC = resolve(import.meta.dir, "..", "..", "site", "public");

const BRAND_LOGOS: [RegExp, string][] = [
  [/claude|anthropic/i, "avatars/claude.svg"],
  [/gemini|gemma|google/i, "avatars/gemini.svg"],
  [/\bgpt|o[134]-|openai|chatgpt/i, "avatars/openai.svg"],
  [/devin|swe-|cognition/i, "avatars/devin.svg"],
  [/deepseek/i, "avatars/deepseek.svg"],
  [/qwen|qwq|tongyi/i, "avatars/qwen.svg"],
  [/kimi|moonshot/i, "avatars/kimi.svg"],
  [/grok|\bxai\b/i, "avatars/grok.svg"],
  [/glm|zhipu|chatglm/i, "avatars/zhipu.svg"],
  [/llama|\bmeta\b/i, "avatars/meta.svg"],
  [/mistral|mixtral|codestral/i, "avatars/mistral.svg"],
];

function svgToDataUri(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  const raw = readFileSync(filePath);
  return `data:image/svg+xml;base64,${raw.toString("base64")}`;
}

export function getBrandFaviconDataUri(): string | undefined {
  return svgToDataUri(join(SITE_PUBLIC, "favicon.svg"));
}

export function resolveModelAvatarDataUri(modelId: string, org?: string): string | undefined {
  for (const field of [modelId, org ?? ""]) {
    if (!field) continue;
    for (const [re, rel] of BRAND_LOGOS) {
      if (re.test(field)) {
        return svgToDataUri(join(SITE_PUBLIC, rel));
      }
    }
  }
  return undefined;
}
