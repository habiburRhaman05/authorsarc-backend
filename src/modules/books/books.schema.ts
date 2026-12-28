import { z } from "zod";
import { optionalText } from "../../shared/http/validation.ts";

export const bookSchema = z.object({
  title: z.string().trim().min(1).max(160),
  subtitle: optionalText(200),
  isbn: optionalText(20),
  amazonUrl: optionalText(500).refine((v) => v === null || /^https:\/\//.test(v), "must be an https link"),
  coverUrl: optionalText(1000).refine((v) => v === null || /^https:\/\//.test(v), "must be an https link"),
  backCoverUrl: optionalText(1000).refine((v) => v === null || /^https:\/\//.test(v), "must be an https link"),
  description: optionalText(2500),
  shortDescription: optionalText(400),
  genre: optionalText(80),
  status: z.enum(["published", "preorder", "draft"]).default("published"),
  releaseDate: optionalText(20),
  sortOrder: z.number().int().min(0).max(1000).optional(),
});
