import { z } from "zod";

const itemTypeSchema = z.enum([
  "report",
  "deck",
  "diagram",
  "tool",
  "code-review",
  "design-system",
  "explainer",
  "data",
  "letter",
  "answer",
  "other",
]);

const collectionQuerySchema = z
  .object({
    q: z.string().optional(),
    category: z.string().optional(),
    type: itemTypeSchema.optional(),
    sort: z.enum(["newest", "oldest", "title", "recently-read"]).optional(),
  })
  .catch({});

export const paletteSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string(),
        slug: z.string(),
        title: z.string(),
        summary: z.string().default(""),
        type: itemTypeSchema.catch("other"),
        category: z.string().default(""),
        publishedAt: z.string().default(""),
      }),
    )
    .catch([]),
  collections: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string().default(""),
        itemCount: z.number().default(0),
        query: collectionQuerySchema,
      }),
    )
    .catch([]),
  patterns: z
    .array(
      z.object({
        id: z.string(),
        slug: z.string(),
        name: z.string(),
        type: z.string().default(""),
        description: z.string().default(""),
      }),
    )
    .catch([]),
});

export type PaletteItem = z.infer<typeof paletteSchema>["items"][number];
export type PaletteCollection = z.infer<typeof paletteSchema>["collections"][number];
export type PalettePattern = z.infer<typeof paletteSchema>["patterns"][number];
export type PaletteResponse = z.infer<typeof paletteSchema>;
