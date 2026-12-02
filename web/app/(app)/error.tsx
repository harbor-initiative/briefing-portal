"use client";

export default function AppError({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="page">
      <h1>Something went wrong</h1>
      <p>
        The library could not load this page. The database or storage may be unavailable. Nothing was
        changed.
      </p>
      <button className="btn btn--primary" type="button" onClick={reset}>
        Try again
      </button>
    </div>
  );
}
