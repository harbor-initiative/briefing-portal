# Design

Briefing Portal is a reading and retrieval product before it is an agent product.
The design makes finished work easy to find, easy to read on a phone, and easy
to inspect when an agent changed something. It is mobile-first, ships light and
dark as equal themes, and treats branding as a set of values rather than a
different product.

This document describes the interface that ships in the repository. It is not a
specification for a future redesign.

## Principles

1. **Content before chrome.** The first viewport belongs to the index or the
   document, not to navigation or a promotional card.
2. **One primary action per screen.** Library: open or filter. Today: continue.
   Workbench: review or compose. Reader: keep reading.
3. **Thumb-first.** Primary controls sit within reach on a phone. Rare and
   destructive actions live in menus and sheets, not in the top bar.
4. **No dead ends.** Empty states name the next action: clear filters, search,
   browse the library, or send a request.
5. **Metadata is the interface.** Date, type, category, status, tags, and read
   state are separate semantic spans. They are not a decorative metadata
   sentence.
6. **Fast feels designed.** Skeletons mirror the content they replace. Theme and
   reader size changes apply immediately. Navigation that can be a client
   transition is one.
7. **Light and dark are peers.** Both are authored from the same tokens.
   Dark is not an inversion filter.
8. **White-label changes values, not structure.** The information architecture
   and component inventory are core. A brand supplies identity and a material.

## Information architecture

The information architecture is library-first: the index is the home, every
other surface either leads back to an item or helps direct the next one. There
are four primary destinations:

| Destination | Route | Job |
|---|---|---|
| **Library** | `/` | Browse, filter, search, and open an item |
| **Today** | `/today` | Resume reading and revisit recent work |
| **Workbench** | `/workbench` | Review agent changes and compose requests when the instance policy allows |
| **You** | `/you` | Identity, appearance, motion, reading preferences, collections, keys |

Two owner-only destinations live outside the member navigation:

- **Admin** (`/admin`) configures identity, access, appearance, the import gate,
  home values, and the pattern registry.
- **Operations** (`/operations`) holds agent keys, the approval matrix, gate
  state, Git projection, health, and audit.

Collections are a supporting surface, not a fifth tab. Their shortcuts appear in
the desktop rail; `/collections` lists every readable collection. Search is a
command palette opened from the top bar or with `/`, plus the deep-linkable
`/search` route. Ask is a cited, extractive retrieval surface at `/ask`, reached
from the palette. The reader at `/b/<slug>` is an immersive full-screen surface,
not a page inside the app chrome.

Workbench visibility is an instance policy with three states: owner only,
members can send requests, and members can use the full Workbench. When the
policy excludes a member, the Workbench link is absent from navigation and the
route states that the surface is unavailable.

## Library

The Library is the home. It is a dense retrieval ledger, not a dashboard.

- The header gives the title, the total item count, the List/Grid switch, and a
  sort menu. Sorts are latest activity, oldest activity, date added, title, and
  recently read; the member's default comes from You. Latest activity orders on
  the stored `items.activity_at` key. Date added orders on first entry time and
  uses the source write time to separate the rows of one ingester batch.
- Filters are a disclosure panel with category counts, type counts, an active
  filter count, removable chips, and read counts for reading, unread, and
  finished items. There is no second search box competing with the command
  palette.
- The list view is a table with Name, a time column, and a row-actions column.
  The time column reads **Activity** and shows the active sort's stamp, or
  **Added** under the date-added sort. Both cells keep the full instant in
  `<time dateTime>` and in the tooltip. The Name cell carries the title,
  summary, type, category, draft state, content kind, and up to three tags.
  Metadata is rendered as separate spans. When an item has a recorded source
  date that differs from its activity stamp by more than a day, the row adds a
  secondary **Originally <date>** line; the grid/shelf row carries the same
  line. It is a second line, not a second sort key: the time column and every
  sort keep their existing meaning.
- Grid view is a typographic shelf. The same filters and sort survive the
  switch; it is a presentation change, not another product.
- Pagination uses an opaque cursor carried in the URL and a **Load more** link.
  An expired cursor has its own state and returns to the first page.
- Empty states distinguish an empty library, no matches for the current
  filters, and an expired page link. Each offers a concrete next step.
- Loading uses a title bar and row skeleton rather than a spinner. A database
  failure is reported in place with a retry instruction.

## Today

Today is reading momentum, not a second library and not an agent inbox.

- **Continue reading** is ordered by last read and shows title, summary,
  percentage, last-read date, and an accessible progress bar.
- **Recently read** shows recent items with a link to the recently-read index.
- **Highlights and notes** shows annotations involving the member, with author,
  private/shared state, the item title, and a link to the block or document.
- **Pinned collections** and **Collections** show saved queries and pinned
  reading with owner/sharer state and counts.
- The page has an explicit Refresh control and refreshes on focus or visibility
  return, debounced so a tab switch does not cause a request loop. There is no
  fake live indicator.
- A new account sees one empty state that explains how reading progress,
  collections, and highlights appear.

## Search and Ask

The command palette opens from the top bar, from `/` when focus is not in a
field, or with Control+K / Command+K. It searches after two characters with a
short debounce and groups results as Items, Collections, Patterns, and Actions.
Recent queries are stored locally, capped at eight. Arrow keys move, Enter
opens, Escape closes, and every result exposes a visible focus state. A query
shorter than two characters shows recents and actions rather than a spinner.

`/search` is a real route with the query, category, and type in the URL. It keeps
back/forward and deep links working, shows item results with highlighted
snippets, and supports saved views: a named query that can be revisited or
shared with active members. Saved views never expose items the viewer cannot
already read.

Ask is separate from search. It returns the closest readable passages and an
extractive answer with numbered citations, or states that no readable source
matched. The portal runs no model on this path.

## Reader

The reader is a full-screen surface with its own compact host bar. The app rail
and bottom navigation are not shown.

### Content kinds

| Kind | Rendering | Reading state |
|---|---|---|
| **Semantic document** | Validated HTML host-rendered in the app; authored CSS and inline styles are dropped | Fine-grained percentage, scroll position, block annotations |
| **Markdown** | Rendered and sanitized by the host; Original/Reader toggle available | Fine-grained progress where the document supports it |
| **Legacy HTML** | Sandboxed iframe from the content origin, read-only | Coarse opened/read state; no block annotations |
| **PDF** | Host PDF viewer with page notes | Position and reading state |
| **Interactive artifact** | Sandboxed iframe with an explicit interactive label | None; no percentage or block annotations |

The host bar carries back, title, date/category/kind, the Original/Reader switch
where it applies, document outline for semantic documents, full screen, notes
and highlights, and an overflow menu. On phones the switch, full-screen control,
and metadata move into that menu so the title keeps usable width. A two-pixel
progress line appears for semantic documents.

### Reading behavior

- Semantic documents save progress and scroll position while reading and expose
  stable block anchors. Block links such as `/b/<slug>#<block>` land on the
  block rather than replaying an old pixel offset.
- Original view keeps the document's block composition. Reader view applies the
  host's reading treatment to the same blocks. The choice is remembered per
  member and can be changed from the bar or from the appearance sheet.
- The appearance sheet controls light, dark, or system theme; reader text size
  from 75% to 250%; block anchors; and the opening view. Theme and size changes
  apply immediately, and the preference is saved for the next visit.
- Details lists source, kind, content kind, contract version, MIME type, agent,
  status, changed date, changeset, tags, reading progress, and **Originally**
  when the recorded source date differs from the activity date by more than a
  day. A failed Git projection is stated in place; the item remains readable.
- In semantic documents, notes and highlights are anchored to blocks; PDF page
  notes are anchored to their page. Annotations are private by default and can
  be shared with active members. Orphaned annotations from an earlier changeset
  remain visible and are labelled rather than silently discarded.
- Owners get a Share sheet with one, seven, fourteen, or ninety-day expiry, a
  single-use option, a link shown once, a copy action, and a QR code. Existing
  share links list status, expiry, access count, and last access, and can be
  revoked.
- Owners get a History sheet of changesets with readable diffs and rollback.
  Raw JSON is not the primary representation.
- Owners see a **Use the original file date** control in the reader's Manage
  section, with the source write time shown beside it. Turning it on records the
  source date; the item starts at that date unless it has had activity since
  creation. Turning it off clears the recorded date and leaves the activity date
  unchanged. An item without a source file time shows the control disabled with
  the reason.
- A missing or unauthorised item returns the same not-found state. Unsupported
  formats offer a download instead of an empty frame.

## Workbench

The Workbench is where a person reviews what an agent did and asks for the next
piece of work. It never runs a model.

- **Inbox** is a queue plus a detail pane. Rows cover approvals, agent events,
  draft changesets, failed projections, and member requests, ordered by time and
  carrying an explicit status.
- The queue is a catch-up snapshot with **Last synced** and **Refresh**. A live
  event stream signals that server rows changed and refreshes the authoritative
  page; it does not maintain client-side feed state or an unread counter. If the
  stream is unavailable, the page says so and the refresh control remains.
- Selecting a draft shows a readable diff and explicit actions: publish, request
  changes, archive, or open the reader. Selecting an approval shows the key,
  resource, payload hash, requested and expiry times, and approve/deny controls.
  Approval performs no side effect: the agent retries the exact method, path,
  and body with a single-use approval header.
- Agent runs list the run ID, key, event count, last event, and linked item.
  Pending clarification forms are rendered as native forms whose answers are
  saved and returned to the agent.
- **Studio** shows the installed patterns with real previews, type, version,
  slot count, and license. The composer selects an agent key, pattern, material,
  and prompt, then writes a request to the agent queue. It reports that the
  request was queued, not that the work is finished.
- Import-gate state is summarized for owners with a link to Admin.
- When the instance allows member requests only, the member sees their own
  requests and a request form; owner controls are absent and server-enforced.

## Collections

A collection is a saved query plus manually pinned items and order. It is not a
second query language.

- Create a collection from `/collections`, with an optional saved query. It has
  a name, optional description, query filters, and an ordered set of pins.
- Collections are private by default. A collection made visible to members is
  readable to active members and editable only by its owner; the owner and last
  update are shown.
- Cards show name, description, filter summary in words, pinned count, owner
  state, and last update. Deleting a collection never deletes its items.
- An empty collection explains whether to add pins or adjust its query.

## Design system

### Token layers

The app consumes two token layers:

- **Portable tokens** in `web/packages/ui/src/tokens.css`, prefixed `--bp-`.
  They define type roles and sizes, weights and tracking, a 4 px spacing scale,
  radii, control and tap sizes, focus geometry, motion durations and easing,
  depth, z-index, and neutral fallbacks.
- **Material tokens** in `web/app/globals.css`, applied through
  `html[data-material]` and `html[data-theme]`. A material supplies surface,
  text, border, accent, status, and shadow values. Shared tokens supply
  geometry, type roles, and motion.

Components read token names, not palette literals. Missing materials still
render with the neutral fallback. The active material and theme are set on the
root element, so the app, reader sheets, and public share pages share one
palette.

### Type

| Role | Face | Use |
|---|---|---|
| Display | Space Grotesk Variable | Page titles, card titles, brand rail |
| Body | Inter Variable | Interface, labels, rows |
| Reading | Newsreader Variable, with Source Serif 4 as fallback | Host-rendered long-form reading |
| Mono | IBM Plex Mono | Metadata, counts, identifiers |

The type scale runs from 0.75 rem metadata to 2.25 rem display, with a 1.7 line
height for reading and a 68ch measure. Host-rendered reading text sits around
1.06–1.125 rem before the member's scale preference is applied. Fonts are
self-hosted through Fontsource; the app makes no runtime hosted-font request.

### Spacing, shape, and depth

The system uses a 4 px grid with 8, 12, 16, 24, 32, 48, and 64 px steps. Cards
use a 14 px radius, inputs 8 px, and small elements 6 px. Pills use a full
radius. Light surfaces lean on rules and low shadows; dark surfaces use stronger
shadow separation. Focus is a 2 px accent ring with a 2 px offset, never
removed.

### Components

The shared UI package exports:

- Actions and input: `Button`, `IconButton`, `Field`, `Select`
- Status and structure: `Badge`, `Tabs`, `SegmentedControl`, `Progress`,
  `Avatar`, `Breadcrumb`, `EmptyState`, `Skeleton`, `InlineError`,
  `StatusMessage`
- Overlays and behavior: `Dialog`, `Sheet`, `Menu`, `Popover`, `Toast`,
  `CommandMenu`, `FeedScroller`, `Questionnaire`, plus focus trap, scroll lock,
  and pending-state utilities

The application adds product components: the app shell and navigation, library
rows and filter summary, the reader workspace and semantic document body,
annotation panels, the share form and share list, Workbench queue, diff view,
pattern preview, approval and clarification forms, and the handoff composer.
Every interactive component has focus, hover, active, disabled, loading, empty,
and error states where those states can occur.

### Materials

Eight material presets ship with the app:

| Material | Character |
|---|---|
| **Ink** | Warm paper, near-black ink, one teal signal |
| **Ink / Midnight** | Ink in daylight, Midnight after dark |
| **Atelier** | Limewash paper, umber ink, deep blue |
| **Almanac** | Cool slate, printed sheet, magenta figures |
| **Cobalt** | Cool near-white, blue-grey, grotesk |
| **Garden** | Warm oat, deep green, quiet serif |
| **Console** | Graphite, amber, hairlines |
| **Midnight** | Midnight blue, pale ink, sky |

All eight share the same type roles and geometry. They differ in colour and, at
most, in the emphasis those colours create. The setup flow chooses the instance
default; each member can choose a material and light/dark in You. The reader's
appearance sheet changes the same member theme the rest of the app uses, so a
light-to-dark switch in the reader is not a separate, disposable setting.
Components do not hardcode a palette; the neutral fallback keeps an unthemed
host readable, and setup always selects a material for a real instance.

### Motion

Motion is a preference, not a decoration budget.

- The member chooses Follow system, Reduced, or Full. Follow system is the
  default.
- The operating system's reduced-motion preference always wins, including over
  an explicit Full choice.
- Overlay entrances use opacity and a short transform. Fast state changes run
  at 120 ms, standard changes at 180 ms, and dialog, sheet, and command
  entrances at 280 ms.
- Hover and focus cues are static styles, not transitions that wait for motion.
- Theme changes use a short root cross-fade (160 ms) when motion is allowed;
  reduced motion makes the swap instant. There is no parallax, scroll-jacking,
  looping decoration, or cursor effect.
- Skeleton pulses stop under reduced motion, and the bar progress transition is
  removed.

## Accessibility

The interface targets WCAG 2.2 AA in both themes. Contrast is checked whenever
a material or palette value changes; the token model exists so a brand cannot
introduce an unreviewed one-off colour.

Shipped accessibility behavior includes:

- A skip link to the main landmark; one page-level `h1`; semantic landmarks for
  navigation, main content, and complementary regions.
- A visible 2 px focus ring on every interactive element, with a 2 px offset.
  Focus is not suppressed for pointer users who need it.
- Primary controls and navigation rows use a 44 px minimum. Compact icon
  controls use the 36 px control height from the shared token set.
- Dialog and sheet focus traps with focus restoration to the trigger, body
  scroll lock while open, and Escape to close.
- Status and async results announced with polite live regions, including
  loading, copy, share, and save outcomes.
- No colour-only state. Badges carry text, diffs label additions and removals,
  and progress has an accessible value and label.
- A high-contrast preference increases the focus width and border width and
  strengthens muted text and borders.
- Iframe content is not presented as part of the app's accessible content. The
  host provides the document title and a download path outside the frame.
- The library table has a caption and column headers. Sort, filter, and
  pagination controls expose their current state.
- Reduced motion removes non-essential animation without removing static state
  cues.

## Mobile and desktop

The app is built for a phone first, then expands.

- Below 900 px the rail becomes a fixed bottom navigation with safe-area inset.
  The top bar keeps the brand, search, and account control; the three-way theme
  switch returns at tablet width.
- At 900 px and above the shell uses a 252 px rail with the brand, primary
  destinations, collection shortcuts, and owner links. The rail is sticky.
- Library filters are a disclosure popover on wide screens and a full-width
  panel on phones. The index table collapses to a readable stacked row without
  dropping metadata.
- The reader is edge-to-edge on phones, with safe-area padding and a 56 px host
  bar. Long titles truncate in lists but never in the reader.
- Reader sheets are side sheets on wide screens and full-width sheets on
  phones. Share links include a QR code for handoff to another device.
- Workbench uses a queue/detail split when width allows and a single selected
  pane on phones. Studio stacks the gallery and composer.

## Content types

The reader and pattern set cover report, deck, diagram, tool, code review,
design system, explainer, data, letter, answer, and other. A type declares its
required and optional blocks inside a pattern; the host owns the shell, reading
measure, and typography. A type that needs its own scripts is an interactive
artifact, not a semantic document. Legacy HTML remains readable but is
original-only and read-only.

## Guardrails

The following are product rules, not aesthetic preferences:

- No decorative eyebrow above every heading. A label must carry information.
- No tracked uppercase micro-labels as wallpaper. Mono metadata is used when the
  material and the information justify it.
- No invented counts, testimonials, logos, or activity. Empty and loading states
  state what is happening.
- No card inside a card purely for depth. No colour-only status.
- No motion that exists only to demonstrate motion.
- No pattern preview that is a colour swatch when a real preview is available.
- No action presented as complete before the server confirms it.

The practical test: remove the styling and the page should still say what it is,
what can be done, and what happened last.
