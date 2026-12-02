import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { askLibrary } from "@/lib/ask";
import { getSessionUser } from "@/lib/session";
import { firstParam, type SearchParams } from "@/components/params";
import styles from "@/components/collections/collections.module.css";

export const metadata: Metadata = { title: "Ask" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<SearchParams> };

export default async function AskPage({ searchParams }: Props) {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const query = firstParam((await searchParams).q)?.trim() ?? "";
  const result = query.length >= 2 ? await askLibrary(user.id, query) : null;

  return (
    <div className="page">
      <header className="page-head">
        <h1 className="page-title">Ask</h1>
        <p className="lede">
          Ask finds the closest readable passages and answers only from those sources. It does not
          invent text; every claim below is cited.
        </p>
      </header>

      <form action="/ask" method="get" className={styles.askForm} role="search">
        <label className="label" htmlFor="ask-query">
          Question
        </label>
        <input
          className="input"
          id="ask-query"
          name="q"
          defaultValue={query}
          minLength={2}
          maxLength={200}
          autoFocus
          required
        />
        <div className={styles.askActions}>
          <button className="btn btn--primary" type="submit">
            Ask the library
          </button>
        </div>
      </form>

      {query.length > 0 && query.length < 2 ? (
        <p className="notice">Use at least two characters.</p>
      ) : null}

      {result ? (
        <>
          <section className={styles.askAnswer} aria-labelledby="ask-answer-title">
            <h2 id="ask-answer-title" className="section-title">
              Extractive answer
            </h2>
            {result.answer ? (
              <p className={styles.askAnswerBody}>
                {result.answer} <sup>[1]</sup>
              </p>
            ) : (
              <p className="muted">No readable source matched this question.</p>
            )}
          </section>

          <section aria-labelledby="ask-sources-title">
            <h2 id="ask-sources-title" className="section-title">
              Sources
            </h2>
            <ol className={styles.askCitationList}>
              {result.citations.map((citation) => (
                <li key={citation.slug} className={styles.askCitation}>
                  <p className={styles.askCitationHead}>
                    <span className={styles.askCitationIndex}>[{citation.index}]</span>{" "}
                    <Link href={citation.href}>{citation.title}</Link>
                  </p>
                  {citation.plainText ? (
                    <p className={styles.askCitationText}>{citation.plainText}</p>
                  ) : null}
                </li>
              ))}
            </ol>
          </section>
        </>
      ) : null}
    </div>
  );
}
