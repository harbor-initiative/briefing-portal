import Link from "next/link";
import { formatDate, formatText } from "@/components/format";
import type { Item } from "@/lib/types";

export function ItemRow({
  item,
  variant = "index",
  progress,
}: {
  item: Item;
  variant?: "shelf" | "index";
  progress?: number;
}) {
  const date = formatDate(item.publishedAt ?? item.createdAt);
  return (
    <article className={`item item--${variant}`}>
      <Link href={`/b/${item.slug}`} className="item__link">
        <h3 className="item__title">{formatText(item.title)}</h3>
        {item.summary ? <p className="item__summary">{item.summary}</p> : null}
        <p className="item__meta">
          {date ? <span>{date}</span> : null}
          {item.category ? <span>{item.category}</span> : null}
          <span>{item.type.replace("-", " ")}</span>
          {progress !== undefined ? <span>{Math.round(progress * 100)}% read</span> : null}
          {item.status !== "published" ? <span className="badge">{item.status}</span> : null}
          {item.interactive ? <span className="badge">Interactive</span> : null}
        </p>
      </Link>
    </article>
  );
}
