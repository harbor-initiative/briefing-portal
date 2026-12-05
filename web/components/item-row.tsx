import Link from "next/link";
import { formatText, formatTimeAgo } from "@/components/format";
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
  const date = formatTimeAgo(item.activityAt);
  return (
    <article className={`item item--${variant}`}>
      <Link href={`/b/${item.slug}`} className="item__link">
        <h3 className="item__title">{formatText(item.title)}</h3>
        {item.summary ? <p className="item__summary">{item.summary}</p> : null}
        <p className="item__meta">
          {date ? (
            <time dateTime={item.activityAt} title={item.activityAt}>
              {date}
            </time>
          ) : null}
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
