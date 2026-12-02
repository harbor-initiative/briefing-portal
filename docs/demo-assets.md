# Demo assets and the html-effectiveness corpus

The demo seed includes a file-backed corpus of standalone HTML pages adapted
from a public example gallery. This page records where that content comes from,
what was changed, and how it is served. The corpus directory carries its own
`LICENSE` and `ATTRIBUTION.md`; this document does not replace either file.

## Source

| Field | Value |
|---|---|
| Repository | [`ThariqS/html-effectiveness`](https://github.com/ThariqS/html-effectiveness) |
| Commit | `1787245d94aa680edf18b52027e3f859032776ba` |
| License | [Apache License 2.0](https://github.com/ThariqS/html-effectiveness/blob/1787245d94aa680edf18b52027e3f859032776ba/LICENSE) |
| Copyright | Copyright 2026 Anthropic PBC |

The source is a gallery of standalone `.html` examples that accompany a blog
post on using HTML as an output format. Each example is a self-contained page
with no build step and no package dependencies.

## Corpus location

The imported pages live in `web/demo-pages/html-effectiveness/`, alongside:

- `LICENSE` — the full Apache-2.0 text;
- `ATTRIBUTION.md` — the scoped provenance statement for the directory.

The loader is `web/scripts/demo-corpus.ts`. It reads only this tracked
directory, anchored to the module, so seeding never depends on an untracked
`reference/` checkout or on network access. The seed records each item's
provenance (`repository`, `commit`, `license`, `copyright`, `originalPath`,
and `adapted`) with the item.

The corpus contains **31 examples**:

- the 20 numbered examples at the repository root
  (`01-exploration-code-approaches.html` through
  `20-editor-prompt-tuner.html`);
- the 11 examples under `unknowns/` (`01-blindspot-pass.html` through
  `11-change-quiz.html`).

## Index handling

The upstream repository ships two navigation pages: `index.html` and
`unknowns/index.html`. They are indexes for browsing the source gallery, not
examples. Both files are copied into the corpus directory for attribution and
source fidelity, but neither is seeded as a standalone item: their relative
links only resolve inside the full source directory. The portal collection page
is the demo landing.

Each imported example becomes its own demo item. At seed time the page is
stored as the bundle-relative entry `index.html`, so the reader's original view
resolves the document without a source-repository path. The upstream file name
is retained in the item's provenance as `originalPath`. One page per item also
keeps each bundle entry unambiguous; the upstream examples are self-contained.

## Adaptation scope

The pages are redistributed as demo corpus content. The changes are limited to
presentation and packaging:

- each page keeps its line-1 SPDX and copyright notice verbatim;
- the page is stored as the bundle entry `index.html` at seed time;
- rendered Acme/Claude demo branding is replaced with Harbor/Briefing Portal,
  and the shared accent is Harbor teal;
- safe light surface literals are replaced with the bridge's `--white` or
  `--paper` variables so dark mode can reach them;
- the reader may inject a presentation-only theme stylesheet and a
  `data-briefing-theme` attribute so the page follows the reader's light, dark,
  or system appearance;
- the demo item carries Harbor Initiative demo branding, titles, summaries, and
  categories in the portal's library.

The document structure, text, and embedded behavior are otherwise unchanged.
Some examples include in-page scripts; those pages are seeded as interactive
items and are sandboxed on the isolated content origin like any other original
document.

No per-page footer or in-document attribution banner is added. Attribution
lives in this document, in the repository `NOTICE`, and in the corpus
directory's `ATTRIBUTION.md` and `LICENSE`. Do not duplicate it inside the
individual pages: that would modify the upstream document and break the
"otherwise unmodified" scope above.

## Licensing requirements

Apache-2.0 permits redistribution and modification provided the license and
attribution notices are preserved and modified files carry a statement of
change. This document and `ATTRIBUTION.md` supply that statement. Keep the
upstream SPDX line on line 1 of every imported page, and keep `LICENSE` and
`ATTRIBUTION.md` in the corpus directory when adding, refreshing, or removing
examples.

The upstream `README.md`, `CODE_OF_CONDUCT.md`, and `SECURITY.md` are not part
of the corpus and are not copied into this repository.
