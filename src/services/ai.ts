import OpenAI, { toFile } from "openai";
import type { Config } from "../config.ts";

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
  config: Pick<Config, "OPENAI_API_KEY" | "OPENAI_TEXT_MODEL" | "OPENAI_IMAGE_MODEL">,
): AiService {
  const client = config.OPENAI_API_KEY ? new OpenAI({ apiKey: config.OPENAI_API_KEY }) : undefined;

  return {
    async writeCopy(prompt) {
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
      if (!client) throw new Error("OPENAI_API_KEY is not set");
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
