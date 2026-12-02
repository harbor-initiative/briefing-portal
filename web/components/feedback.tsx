import Link from "next/link";

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children: React.ReactNode;
  action?: { href: string; label: string };
}) {
  return (
    <section className="empty" aria-labelledby="empty-title">
      <h2 id="empty-title" className="empty__title">
        {title}
      </h2>
      <div className="empty__body">{children}</div>
      {action ? (
        <Link href={action.href} className="btn btn--primary">
          {action.label}
        </Link>
      ) : null}
    </section>
  );
}

export function DbUnavailable() {
  return (
    <main className="standalone-error">
      <h1>Can’t reach the library database</h1>
      <p>
        Nothing is being served while the database is unavailable. Check the database connection and
        reload this page.
      </p>
      <Link className="btn btn--primary" href="/">
        Try again
      </Link>
    </main>
  );
}

export function InlineError({ children }: { children: React.ReactNode }) {
  return (
    <p className="inline-error" role="alert">
      {children}
    </p>
  );
}
