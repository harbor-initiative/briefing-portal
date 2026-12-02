import Link from "next/link";

const TYPES = [
  { value: "", label: "All types" },
  { value: "report", label: "Report" },
  { value: "deck", label: "Deck" },
  { value: "diagram", label: "Diagram" },
  { value: "tool", label: "Tool" },
  { value: "code-review", label: "Code review" },
  { value: "design-system", label: "Design system" },
  { value: "explainer", label: "Explainer" },
  { value: "data", label: "Data" },
  { value: "letter", label: "Letter" },
  { value: "other", label: "Other" },
];

export function FilterSheet({
  action,
  q,
  category,
  type,
  categories,
}: {
  action: string;
  q: string;
  category: string;
  type: string;
  categories: string[];
}) {
  return (
    <details className="filter-sheet">
      <summary className="btn btn--ghost filter-sheet__toggle">Filters</summary>
      <form className="filter-sheet__panel" action={action} method="get">
        {q ? <input type="hidden" name="q" value={q} /> : null}
        <div className="field">
          <label className="label" htmlFor="filter-category">
            Category
          </label>
          <select className="input" id="filter-category" name="category" defaultValue={category}>
            <option value="">All categories</option>
            {categories.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="label" htmlFor="filter-type">
            Type
          </label>
          <select className="input" id="filter-type" name="type" defaultValue={type}>
            {TYPES.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="filter-sheet__actions">
          <button className="btn btn--primary" type="submit">
            Apply filters
          </button>
          <Link className="btn btn--ghost" href={action}>
            Clear
          </Link>
        </div>
      </form>
    </details>
  );
}
