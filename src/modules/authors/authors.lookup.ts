import type { AppContext } from "../../context.ts";
import type { Author } from "../../db/schema.ts";
import { getAuthor } from "./authors.repository.ts";
import { AppError } from "../../shared/errors.ts";

export async function authorOf(app: AppContext, email: string): Promise<Author> {
  const author = await getAuthor(app.db, email);
  if (!author) throw new AppError(404, "No author profile for this login.");
  return author;
}

export function siteOf(author: Author): string {
  if (!author.locationId) throw new AppError(409, "Your website is still being built.");
  return author.locationId;
}
