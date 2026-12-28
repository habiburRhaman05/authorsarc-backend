import { z } from "zod";
import { optionalText } from "../../shared/http/validation.ts";

export const reviewSchema = z.object({
  quote: z.string().trim().min(1).max(1200),
  name: z.string().trim().min(1).max(120),
  source: optionalText(160),
  rating: z.number().int().min(1).max(5).nullish().transform((v) => v ?? null),
  sortOrder: z.number().int().min(0).max(1000).optional(),
});
