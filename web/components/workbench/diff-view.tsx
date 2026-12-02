import { formatBytes } from "@/components/format";
import type { ChangesetDiffView } from "./data";
import styles from "./workbench.module.css";

const ROWS = [
  { key: "added", label: "Added", mark: "+" },
  { key: "removed", label: "Removed", mark: "−" },
  { key: "modified", label: "Modified", mark: "~" },
] as const;

/**
 * Manifest-level diff. The UI names what changed and the size movement; it
 * never claims a line diff that the changeset does not store.
 */
export function DiffView({
  diff,
  empty = "This changeset has no file changes against its parent.",
}: {
  diff: ChangesetDiffView;
  empty?: string;
}) {
  const total =
    diff.diff.added.length + diff.diff.removed.length + diff.diff.modified.length;

  return (
    <section className={styles.diff} aria-label="Changeset diff">
      <div className={styles.diffHead}>
        <h3 className={styles.subhead}>Diff</h3>
        <p className={styles.metaLine}>
          <span>{total} changed</span>
          <span>{diff.diff.unchanged.length} unchanged</span>
          {diff.message ? <span>{diff.message}</span> : null}
        </p>
      </div>

      {total === 0 ? (
        <p className={styles.muted}>{empty}</p>
      ) : (
        <ul className={styles.diffList}>
          {ROWS.flatMap((row) =>
            diff.diff[row.key].map((path) => {
              const size = diff.sizes[path] ?? { before: 0, after: 0 };
              const movement =
                row.key === "added"
                  ? formatBytes(size.after)
                  : row.key === "removed"
                    ? formatBytes(size.before)
                    : `${formatBytes(size.before)} → ${formatBytes(size.after)}`;
              return (
                <li key={`${row.key}:${path}`} className={styles[`diff_${row.key}`]}>
                  <span className={styles.diffMark} aria-hidden="true">
                    {row.mark}
                  </span>
                  <span className={styles.diffPath}>{path}</span>
                  <span className={styles.diffMeta}>
                    {row.label}
                    {movement ? ` · ${movement}` : ""}
                  </span>
                </li>
              );
            }),
          )}
        </ul>
      )}

      {diff.diff.unchanged.length > 0 ? (
        <details className={styles.unchanged}>
          <summary>Unchanged files ({diff.diff.unchanged.length})</summary>
          <ul className={styles.diffList}>
            {diff.diff.unchanged.map((path) => (
              <li key={`unchanged:${path}`} className={styles.diffUnchanged}>
                <span className={styles.diffMark} aria-hidden="true">
                  ·
                </span>
                <span className={styles.diffPath}>{path}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
