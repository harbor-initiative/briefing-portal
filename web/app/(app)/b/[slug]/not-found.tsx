import Link from "next/link";

export default function ReaderNotFound() {
  return (
    <div className="page">
      <h1 className="page-title">This briefing is not available</h1>
      <p className="lede">
        It may be a draft you cannot read, archived, or no longer in the catalogue. The library only
        lists items your account can open.
      </p>
      <p>
        <Link className="btn btn--primary" href="/">
          Back to the library
        </Link>
      </p>
    </div>
  );
}
