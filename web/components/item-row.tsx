import Link from "next/link";
import {
  formatDate,
  formatText,
  formatTimeAgo,
  shouldShowOriginally,
} from "@/components/format";
import type { IndexSort } from "@/lib/preferences-shared";
import type { Item } from "@/lib/types";

export function ItemRow({
  item,
  variant = "index",
  sort = "newest",
  progress,
}: {
  item: Item;
  variant?: "shelf" | "index";
  /**
   * The sort the surrounding list is ordered on. `added` lists by first entry
   * time, so the row stamps `createdAt`; every other sort stamps the activity
   * key. The default keeps the callers that do not order on a sort.
   */
  sort?: IndexSort;
  progress?: number;
}) {
  const stamp = sort === "added" ? item.createdAt : item.activityAt;
  const date = formatTimeAgo(stamp);
  return (
    <article className={`item item--${variant}`}>
      <Link href={`/b/${item.slug}`} className="item__link">
        <h3 className="item__title">{formatText(item.title)}</h3>
        {item.summary ? <p className="item__summary">{item.summary}</p> : null}
        <p className="item__meta">
          {date ? (
            <time dateTime={stamp} title={stamp}>
              {date}
            </time>
          ) : null}
          {item.sourceDate && shouldShowOriginally(item.sourceDate, item.activityAt) ? (
            <span>Originally {formatDate(item.sourceDate)}</span>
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
