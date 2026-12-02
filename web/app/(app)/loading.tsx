export default function AppLoading() {
  return (
    <div className="page" aria-busy="true">
      <p className="sr-only" role="status">
        Loading
      </p>
      <div className="skeleton skeleton--title" />
      <div className="skeleton skeleton--search" />
      <div className="skeleton skeleton--row" />
      <div className="skeleton skeleton--row" />
      <div className="skeleton skeleton--row" />
    </div>
  );
}
