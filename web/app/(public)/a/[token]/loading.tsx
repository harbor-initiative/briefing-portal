export default function ShareLoading() {
  return (
    <main className="share-page">
      <div className="share-shell" aria-busy="true">
        <p className="sr-only" role="status">
          Loading shared briefing
        </p>
        <div className="skeleton skeleton--title" />
        <div className="skeleton skeleton--row" />
      </div>
    </main>
  );
}
