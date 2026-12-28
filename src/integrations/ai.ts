import OpenAI, { toFile } from "openai";
import type { Config } from "../config.ts";

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

export interface CoverImage {
  data: Uint8Array;
  fileName: string;
  contentType: string;
}

export interface AiService {
  /** Website copy as seven "|||"-separated parts, or null when AI is unavailable. */
  writeCopy(prompt: string): Promise<string | null>;
  /** Turns a flat cover into a 3D book mockup (PNG bytes). Throws when AI is unavailable. */
  makeCover3d(image: CoverImage): Promise<Uint8Array>;
}

export const COVER_3D_PROMPT =
  "Turn this flat 2D book cover image into a photorealistic 3D product mockup: a closed hardcover book standing upright at a slight three-quarter angle, with realistic page edges, subtle drop shadow, and soft studio lighting, isolated on a plain white background. Keep the cover artwork, title text, and author name exactly as shown in the source image — do not alter, regenerate, or re-letter any text. Do not add any new text, logos, or objects.";

export function createAiService(
  config: Pick<Config, "OPENAI_API_KEY" | "OPENAI_TEXT_MODEL" | "OPENAI_IMAGE_MODEL"> &
    Partial<Pick<Config, "GEMINI_API_KEY" | "GEMINI_IMAGE_MODEL" | "GEMINI_TEXT_MODEL">>,
  fetcher: typeof fetch = fetch,
): AiService {
  const client = config.OPENAI_API_KEY ? new OpenAI({ apiKey: config.OPENAI_API_KEY }) : undefined;
  const gemini = config.GEMINI_API_KEY;

  type Part = { text?: string; inlineData?: { data: string; mimeType: string } };
  const geminiCall = async (model: string, parts: Part[], timeoutMs: number): Promise<Part[]> => {
    const response = await fetcher(`${GEMINI_BASE}/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": gemini as string },
      body: JSON.stringify({ contents: [{ parts }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`Gemini ${model} failed with ${response.status}`);
    const data = (await response.json()) as { candidates?: Array<{ content?: { parts?: Part[] } }> };
    return data.candidates?.[0]?.content?.parts ?? [];
  };

  return {
    async writeCopy(prompt) {
      if (!client && gemini) {
        try {
          const parts = await geminiCall(config.GEMINI_TEXT_MODEL ?? "gemini-3.5-flash-lite", [{ text: prompt }], 60_000);
          const text = parts.map((part) => part.text ?? "").join("").trim();
          return text === "" ? null : text;
        } catch {
          return null;
        }
      }
      if (!client) return null;
      try {
        const response = await client.responses.create({ model: config.OPENAI_TEXT_MODEL, input: prompt });
        const text = response.output_text.trim();
        return text === "" ? null : text;
      } catch {
        return null;
      }
    },

    async makeCover3d(image) {
      if (gemini) {
        const parts = await geminiCall(
          config.GEMINI_IMAGE_MODEL ?? "gemini-3.1-flash-image",
          [{ text: COVER_3D_PROMPT }, { inlineData: { data: Buffer.from(image.data).toString("base64"), mimeType: image.contentType } }],
          120_000,
        );
        const base64 = parts.find((part) => part.inlineData?.data)?.inlineData?.data;
        if (!base64) throw new Error("Gemini returned no image");
        return Buffer.from(base64, "base64");
      }
      if (!client) throw new Error("No AI key is set (GEMINI_API_KEY or OPENAI_API_KEY)");
      const file = await toFile(image.data, image.fileName, { type: image.contentType });
      const result = await client.images.edit({
        model: config.OPENAI_IMAGE_MODEL,
        image: file,
        prompt: COVER_3D_PROMPT,
        size: "1024x1536",
        n: 1,
        background: "opaque",
      });
      const base64 = result.data?.[0]?.b64_json;
      if (!base64) throw new Error("OpenAI returned no image");
      return Buffer.from(base64, "base64");
    },
  };
}
