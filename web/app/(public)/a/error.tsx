"use client";

export default function ShareError({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="share-page">
      <div className="share-shell">
        <h1>This shared briefing could not load</h1>
        <p className="lede">
          The database or content store may be unavailable. Nothing was changed.
        </p>
        <button className="btn btn--primary" type="button" onClick={reset}>
          Try again
        </button>
      </div>
    </main>
  );
}
