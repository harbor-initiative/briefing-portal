# Attribution

The HTML pages in this directory are adapted from the public `html-effectiveness`
examples:

- Repository: `ThariqS/html-effectiveness`
- Commit: `1787245d94aa680edf18b52027e3f859032776ba`
- License: Apache-2.0
- Copyright 2026 Anthropic PBC

The corpus contains **31 example pages** plus two browsing indexes (33 tracked
HTML files total):

- the 20 numbered example pages at the corpus root;
- the 11 example pages under `unknowns/`;
- `index.html` and `unknowns/index.html`, copied for attribution and source
  browsing but not seeded as standalone items.

Original filenames and directory layout are preserved, including each
document's SPDX and copyright notice on line 1.

## Local adaptations

- Rendered copy and CSS use the Harbor brand (`Harbor`, `harbor/briefing-portal`,
  `https://brief.harborgovcon.com`) instead of the original Acme placeholder,
  and rendered references to Claude read "Briefing Portal".
- The shared accent is teal (`--clay: #0B6B5D`), with literal accent uses
  retinted to match.
- Light surface literals in CSS and SVG presentation attributes now reference
  `var(--white)` or `var(--paper)` so the theme bridge can restyle them.
- Outbound anchors and remote assets were removed; every page is self-contained
  and makes no network requests. Only SVG `xmlns` namespace strings and one
  displayed example URL remain as plain text.

Scripts, forms, controls, inline SVG and interactive behavior are preserved.
Pages with scripts are seeded as interactive examples; the six script-free
pages are seeded as legacy examples. The two index pages exist for attribution
and local browsing and are not seeded as standalone items.

At seed time each example page is served as the bundle-relative entry
`index.html`; apart from the adaptations listed above, document content and
embedded behavior are unchanged.

See `LICENSE` in this directory for the full Apache-2.0 text.
