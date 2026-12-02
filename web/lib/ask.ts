import { searchItems, type SearchHit } from "@/lib/queries";

/**
 * Ask is deliberately retrieval-first. The portal runs no model; the answer is
 * an extractive passage from the highest-ranked readable source, with explicit
 * citations. A future external agent can replace the synthesis step without
 * changing the citation contract or the permission boundary.
 */
export type AskCitation = {
  index: number;
  title: string;
  slug: string;
  href: string;
  snippet: string;
  plainText: string;
};

export type AskResult = {
  question: string;
  answer: string | null;
  citations: AskCitation[];
};

function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function firstSentences(value: string, count: number): string {
  const sentences = value.split(/(?<=[.!?])\s+/).filter(Boolean);
  return sentences.slice(0, count).join(" ");
}

/** Query the same search path as /search; no generated text without a source. */
export async function askLibrary(
  userId: string,
  question: string,
  limit = 5,
): Promise<AskResult> {
  const clean = question.trim();
  if (clean.length < 2) return { question: clean, answer: null, citations: [] };

  const result = await searchItems(userId, {
    q: clean,
    limit: Math.max(1, Math.min(limit, 8)),
  });
  const citations: AskCitation[] = result.hits.map((hit: SearchHit, index) => {
    const plain = plainText(hit.snippet || hit.item.summary || "");
    return {
      index: index + 1,
      title: hit.item.title,
      slug: hit.item.slug,
      href: `/b/${hit.item.slug}`,
      snippet: hit.snippet,
      plainText: plain,
    };
  });

  const answer =
    citations.length > 0
      ? firstSentences(citations[0]!.plainText, 3)
      : null;
  return { question: clean, answer, citations };
}
