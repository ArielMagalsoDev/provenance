import OpenAI from "openai";
import { opsUsage } from "./agentops";
export const OPENAI_MODEL = process.env.OPENAI_TEXT_MODEL || "gpt-4.1-mini";
let client: OpenAI | null = null;
type TextRequest = { model: string; max_tokens: number; temperature?: number; system: string; messages: { role: "user"; content: string }[] };
function getClient(): OpenAI { if (!client) { const apiKey = process.env.OPENAI_API_KEY; if (!apiKey) throw new Error("Missing OPENAI_API_KEY"); client = new OpenAI({ apiKey }); } return client; }
export async function createTextMessage(args: TextRequest) { const response = await getClient().chat.completions.create({ model: args.model, max_tokens: args.max_tokens, temperature: args.temperature, messages: [{ role: "system", content: args.system }, ...args.messages] }); opsUsage(args.model, { input: response.usage?.prompt_tokens, cached: response.usage?.prompt_tokens_details?.cached_tokens, output: response.usage?.completion_tokens }); return { content: [{ type: "text" as const, text: response.choices[0]?.message.content ?? "" }], usage: { output_tokens: response.usage?.completion_tokens ?? 0 } }; }
/** Strips ```json ... ``` or ``` ... ``` code fences a model sometimes wraps JSON in. */
export function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return fenced ? fenced[1].trim() : trimmed;
}
