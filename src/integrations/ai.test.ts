import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAiService } from "./ai.ts";

describe("Gemini cover + text", () => {
  const base = { OPENAI_API_KEY: undefined, OPENAI_TEXT_MODEL: "x", OPENAI_IMAGE_MODEL: "y", GEMINI_API_KEY: "k", GEMINI_IMAGE_MODEL: "img", GEMINI_TEXT_MODEL: "txt" };

  it("sends the cover to Gemini and returns the image it draws", async () => {
    const calls: Array<{ url: string; key: unknown; body: any }> = [];
    const fetcher = (async (url: string, init: any) => {
      calls.push({ url, key: init.headers["x-goog-api-key"], body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: Buffer.from("PNGDATA").toString("base64"), mimeType: "image/png" } }] } }] }));
    }) as unknown as typeof fetch;
    const ai = createAiService(base as any, fetcher);
    const out = await ai.makeCover3d({ data: Buffer.from("flat"), fileName: "c.jpg", contentType: "image/jpeg" });
    assert.equal(Buffer.from(out).toString(), "PNGDATA");
    assert.match(calls[0]!.url, /models\/img:generateContent$/);
    assert.equal(calls[0]!.key, "k");
    assert.equal(calls[0]!.body.contents[0].parts[1].inlineData.data, Buffer.from("flat").toString("base64"));
  });

  it("falls back to Gemini text when there is no OpenAI key, and errors cleanly when Gemini fails", async () => {
    const ok = (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: " a|||b " }] } }] }))) as unknown as typeof fetch;
    assert.equal(await createAiService(base as any, ok).writeCopy("p"), "a|||b");
    const bad = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    assert.equal(await createAiService(base as any, bad).writeCopy("p"), null);
    await assert.rejects(createAiService(base as any, bad).makeCover3d({ data: new Uint8Array(), fileName: "c", contentType: "image/png" }), /Gemini/);
  });
});
