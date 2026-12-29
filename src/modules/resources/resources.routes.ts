import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";

/** Kept outside every public folder; only the address below hands it out. Same depth from src/ and dist/. */
const TEMPLATE_FILE = new URL("../../../assets/6x9-book-template.docx", import.meta.url);
const TEMPLATE_NAME = "AuthorsARC-6x9-Book-Template.docx";

/** /api/resources: free downloads on the AuthorsARC website. */
export async function resourcesRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  // Free for everyone, no sign-up. The log line is how downloads are counted; it holds nothing about the visitor.
  server.get("/6x9-template", async (_request, reply) => {
    const file = await readFile(TEMPLATE_FILE);
    app.log.info({ route: "resources", resource: "6x9-template" }, "template downloaded");
    return reply.headers({
      "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "content-disposition": `attachment; filename="${TEMPLATE_NAME}"`,
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      "x-content-type-options": "nosniff",
    }).send(file);
  });
}
