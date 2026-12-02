/**
 * Synthetic demo content for local and public demos.
 *
 * Every organization, person, repository, metric, incident and quotation below
 * is fictional. Nothing in this file is customer material, private data or
 * copied proprietary copy. The content shapes are inspired by the public,
 * Apache-2.0 licensed `html-effectiveness` examples, but the wording and
 * figures are original.
 *
 * Semantic items are bare `<article>` documents that satisfy the content
 * contract; the inline legacy item is a complete, read-only HTML page with no
 * scripts, forms or external references. The remaining items are loaded from
 * the tracked `demo-pages/html-effectiveness` corpus (31 adapted pages, each
 * with its own attribution and license files).
 */
import type { BlockKind, ContentKind, ContentType } from "../lib/content-contract";
import { DEMO_CORPUS } from "./demo-corpus";

export type DemoBlock = {
  id: string;
  kind: BlockKind;
};

export type DemoFile = {
  path: string;
  body: string;
  contentType: string;
};

export type DemoItem = {
  slug: string;
  title: string;
  summary: string;
  type: ContentType;
  category: string;
  tags: string[];
  contentKind: ContentKind;
  interactive: boolean;
  entryPath: string;
  mime: string;
  blocks: DemoBlock[];
  files: DemoFile[];
  provenance?: Record<string, unknown>;
};

/** A demo collection with its stable slug and ordered member slugs. */
export type DemoCollection = {
  slug: string;
  name: string;
  description: string;
  query: Record<string, unknown>;
  members: readonly string[];
  visibility?: "private" | "members";
};

export const DEMO_COLLECTION = {
  name: "Demo library",
  description:
    "Synthetic examples that ship with Briefing Portal. No customer or private material.",
  query: {},
} as const;

/**
 * The HTML-effectiveness corpus as its own collection. `members` is in source
 * order (numbered examples first, then `unknowns/`), matching the tracked
 * browsing indexes. The seeder pins those slugs in that order.
 */
export const DEMO_HTML_EFFECTIVENESS_COLLECTION = {
  slug: "html-effectiveness",
  name: "HTML effectiveness",
  description:
    "Thirty-one self-contained HTML examples adapted from the public Apache-2.0 html-effectiveness corpus.",
  query: { category: "HTML effectiveness", sort: "title" },
  members: DEMO_CORPUS.map((item) => item.slug),
} as const;

const HTML_MIME = "text/html; charset=utf-8";

const reportHtml = `<article data-schema="1" data-briefing-type="report">
  <h1>Reliability review: checkout latency, Q3</h1>
  <p>A fictional review for Juniper Reach's Stockroom service. All figures and names are invented.</p>
  <section data-block-id="summary" data-block-kind="summary">
    <h2>Summary</h2>
    <p>Checkout p95 latency rose from 310 ms to 540 ms over the quarter. The regression tracks a
      larger cart payload and a synchronous inventory reservation that now waits on a shared
      connection pool. No customer data was exposed; the impact was slower confirmations and a
      higher abandoned-cart rate.</p>
    <ul>
      <li>18% of sampled checkouts exceeded the 800 ms alert threshold during the final week.</li>
      <li>The inventory pool ran at 92% utilisation at peak, up from 61%.</li>
      <li>Rolling back the reservation change recovered p95 to 360 ms in the canary cohort.</li>
    </ul>
  </section>
  <section data-block-id="body" data-block-kind="body">
    <h2>What changed</h2>
    <p>Three deploys landed in the same window: a cart schema expansion, a new reservation call,
      and a connection-pool default. Each change was small in isolation. Together they moved the
      reservation from an asynchronous worker into the request path while the pool stayed sized for
      the older, lighter workload.</p>
  </section>
  <section data-block-id="findings" data-block-kind="findings">
    <h2>Findings</h2>
    <ol>
      <li>The reservation call holds a pool connection while it waits on a remote lock.</li>
      <li>The cart payload grew by 1.4 kB at p75 after the schema expansion.</li>
      <li>Alerting measured p95 across all routes, which hid the checkout-specific regression.</li>
      <li>The canary cohort was too small to exercise the peak-hour contention pattern.</li>
    </ol>
  </section>
  <section data-block-id="metrics" data-block-kind="metrics">
    <h2>Metrics</h2>
    <table>
      <thead>
        <tr><th>Signal</th><th>Before</th><th>After</th><th>Target</th></tr>
      </thead>
      <tbody>
        <tr><td>Checkout p95</td><td>310 ms</td><td>540 ms</td><td>400 ms</td></tr>
        <tr><td>Pool utilisation</td><td>61%</td><td>92%</td><td>75%</td></tr>
        <tr><td>Abandoned carts</td><td>3.1%</td><td>4.8%</td><td>3.5%</td></tr>
        <tr><td>Error rate</td><td>0.21%</td><td>0.24%</td><td>0.30%</td></tr>
      </tbody>
    </table>
  </section>
  <section data-block-id="recommendation" data-block-kind="recommendation">
    <h2>Recommendation</h2>
    <p>Move the reservation back behind the queue, size the checkout pool from observed
      concurrency, and add a route-level p95 alert. Keep the cart schema expansion; it was not the
      primary cause.</p>
  </section>
  <section data-block-id="next-actions" data-block-kind="next-actions">
    <h2>Next actions</h2>
    <ul>
      <li>Restore the asynchronous reservation path and add a timeout budget.</li>
      <li>Add a checkout-scoped latency dashboard and alert.</li>
      <li>Run a two-hour peak replay against the proposed pool size before rollout.</li>
    </ul>
  </section>
</article>`;

const codeReviewHtml = `<article data-schema="1" data-briefing-type="code-review">
  <h1>Code review: retry budget for the ingest queue</h1>
  <p>A fictional review of a synthetic change in the Juniper Reach data platform.</p>
  <section data-block-id="summary" data-block-kind="summary">
    <h2>Summary</h2>
    <p>The change replaces a fixed five-attempt retry loop with a two-second budget and jittered
      backoff. The direction is sound: it caps tail latency and gives the queue a predictable
      ceiling. Two details need work before merge.</p>
  </section>
  <section data-block-id="findings" data-block-kind="findings">
    <h2>Findings</h2>
    <ol>
      <li>The budget is measured from the first attempt, so a single slow call can consume the
        entire window and suppress a useful retry.</li>
      <li>Jitter is applied to the delay but not to the budget, which synchronises recoveries after
        a shared dependency blips.</li>
      <li>The test suite covers exhaustion but not the clock boundary at exactly two seconds.</li>
    </ol>
  </section>
  <pre data-block-id="diff" data-block-kind="diff"><code>--- a/queue/retry.ts
+++ b/queue/retry.ts
@@
-const MAX_ATTEMPTS = 5;
+const MAX_ATTEMPTS = 3;
+const RETRY_BUDGET_MS = 2_000;
@@
-async function run(task) {
-  for (let attempt = 0; attempt &lt; MAX_ATTEMPTS; attempt += 1) {
-    try { return await task(); } catch (error) { await sleep(250 * attempt); }
+async function run(task) {
+  const started = Date.now();
+  for (let attempt = 0; attempt &lt; MAX_ATTEMPTS; attempt += 1) {
+    try { return await task(); } catch (error) {
+      const remaining = RETRY_BUDGET_MS - (Date.now() - started);
+      if (remaining &lt;= 0) throw error;
+      await sleep(Math.min(remaining, 250 * attempt + randomJitter()));
+    }
   }
 }</code></pre>
  <section data-block-id="verdict" data-block-kind="verdict">
    <h2>Verdict</h2>
    <p>Request changes. The budget should start per attempt, or the first attempt should be
      excluded, and jitter should cover the remaining budget as well as the delay.</p>
  </section>
  <section data-block-id="checklist" data-block-kind="checklist">
    <h2>Checklist</h2>
    <ul>
      <li>Add a test for a first attempt that consumes most of the budget.</li>
      <li>Assert that retries stop exactly when the budget is exhausted.</li>
      <li>Document the maximum observed queue latency in the change description.</li>
    </ul>
  </section>
</article>`;

const dataBriefHtml = `<article data-schema="1" data-briefing-type="data">
  <h1>Support volume brief: Q3 ticket mix</h1>
  <p>A fictional data brief for Juniper Reach's support operation. The dataset is synthetic.</p>
  <section data-block-id="summary" data-block-kind="summary">
    <h2>Summary</h2>
    <p>Ticket volume grew 14% quarter over quarter while first-response time improved by nine
      minutes. Billing questions and import failures account for most of the increase. The
      synthetic sample contains 4,820 conversations across three channels.</p>
  </section>
  <section data-block-id="dataset" data-block-kind="dataset">
    <h2>Dataset</h2>
    <p>The sample was generated for this demo. It has one row per conversation with channel,
      category, first-response minutes and resolution state. No real messages, addresses or
      account identifiers are present.</p>
    <ul>
      <li>Rows: 4,820</li>
      <li>Window: 13 weeks</li>
      <li>Channels: email, chat, in-app</li>
      <li>Categories: billing, imports, access, other</li>
    </ul>
  </section>
  <section data-block-id="methodology" data-block-kind="methodology">
    <h2>Methodology</h2>
    <p>Categories were assigned from fixed synthetic labels, not from message text. Medians use
      completed conversations only. Week 13 is partial and excluded from trend comparisons.</p>
  </section>
  <section data-block-id="analysis" data-block-kind="analysis">
    <h2>Analysis</h2>
    <p>Import failures rose sharply after the synthetic CSV size limit changed in week 7. Billing
      questions followed the usual seasonal pattern and did not explain the jump. Chat remained
      the fastest channel for first response but resolved fewer conversations on the first reply.</p>
  </section>
  <section data-block-id="table" data-block-kind="table">
    <h2>Ticket mix</h2>
    <table>
      <thead>
        <tr><th>Category</th><th>Share</th><th>Change</th></tr>
      </thead>
      <tbody>
        <tr><td>Imports</td><td>34%</td><td>+7 points</td></tr>
        <tr><td>Billing</td><td>27%</td><td>+1 point</td></tr>
        <tr><td>Access</td><td>22%</td><td>-2 points</td></tr>
        <tr><td>Other</td><td>17%</td><td>-6 points</td></tr>
      </tbody>
    </table>
  </section>
  <section data-block-id="totals" data-block-kind="totals">
    <h2>Totals</h2>
    <table>
      <thead>
        <tr><th>Metric</th><th>Q2</th><th>Q3</th></tr>
      </thead>
      <tbody>
        <tr><td>Conversations</td><td>4,230</td><td>4,820</td></tr>
        <tr><td>Median first response</td><td>41 min</td><td>32 min</td></tr>
        <tr><td>One-reply resolution</td><td>58%</td><td>61%</td></tr>
      </tbody>
    </table>
  </section>
  <section data-block-id="conclusion" data-block-kind="conclusion">
    <h2>Conclusion</h2>
    <p>Treat the import category as the primary operational signal for Q4. Keep billing in the
      normal seasonal forecast and review chat resolution separately from response time.</p>
  </section>
</article>`;

const explainerHtml = `<article data-schema="1" data-briefing-type="explainer">
  <h1>How the token bucket limiter works</h1>
  <p>A fictional explainer for the Juniper Reach edge service.</p>
  <section data-block-id="introduction" data-block-kind="introduction">
    <h2>Introduction</h2>
    <p>A token bucket lets a caller burst up to a limit and then settle into a steady rate. It is
      small enough to explain with one counter and two timestamps, which is why the edge service
      uses it instead of a sliding-window log.</p>
  </section>
  <section data-block-id="concept" data-block-kind="concept">
    <h2>The concept</h2>
    <p>Imagine a bucket that holds at most <code>burst</code> tokens. Tokens refill at
      <code>rate</code> per second. A request takes one token. If the bucket is empty, the request
      waits or is rejected. The bucket never remembers individual requests, only how many tokens
      are available.</p>
  </section>
  <section data-block-id="explanation" data-block-kind="explanation">
    <h2>Step by step</h2>
    <ol>
      <li>Read the stored token count and the last refill time.</li>
      <li>Add elapsed seconds multiplied by the refill rate, capped at the burst size.</li>
      <li>If at least one token is available, subtract one and allow the request.</li>
      <li>Otherwise return a retry delay based on the time until the next token.</li>
      <li>Write the new count and time back atomically, or let a short script do all of it.</li>
    </ol>
    <p>The atomic step matters. Two workers that read the same count and both subtract one would
      otherwise spend the same token twice.</p>
  </section>
  <section data-block-id="examples" data-block-kind="examples">
    <h2>A tiny implementation</h2>
    <p>This sketch keeps the bucket in memory. The production service stores it in a shared cache
      and runs the read-modify-write as one script.</p>
    <pre><code>function take(bucket, now) {
  const elapsed = (now - bucket.updated) / 1000;
  bucket.tokens = Math.min(bucket.burst, bucket.tokens + elapsed * bucket.rate);
  bucket.updated = now;
  if (bucket.tokens &gt;= 1) {
    bucket.tokens -= 1;
    return true;
  }
  return false;
}</code></pre>
  </section>
  <section data-block-id="caveats" data-block-kind="caveats">
    <h2>Caveats</h2>
    <ul>
      <li>Clock skew between workers changes the refill estimate; use one clock source.</li>
      <li>A burst that is much larger than the steady rate can still overwhelm a downstream pool.</li>
      <li>Per-key buckets multiply storage cost; cap the number of retained keys.</li>
    </ul>
  </section>
  <section data-block-id="conclusion" data-block-kind="conclusion">
    <h2>Conclusion</h2>
    <p>Use a token bucket when bursts are legitimate and the steady rate is the real constraint.
      Use a sliding window when exact per-interval counts matter more than cheap storage.</p>
  </section>
</article>`;

const designSystemHtml = `<article data-schema="1" data-briefing-type="design-system">
  <h1>Design system: components and request flow</h1>
  <p>A fictional design-system reference for Juniper Reach's Stockroom interface.</p>
  <section data-block-id="overview" data-block-kind="overview">
    <h2>Overview</h2>
    <p>The system uses one neutral surface, one accent, two text sizes and a four-step spacing
      scale. Components are intentionally plain: the page, not the component, carries the
      hierarchy.</p>
  </section>
  <section data-block-id="tokens" data-block-kind="tokens">
    <h2>Tokens</h2>
    <table>
      <thead>
        <tr><th>Token</th><th>Value</th><th>Use</th></tr>
      </thead>
      <tbody>
        <tr><td><code>--surface</code></td><td>#fbfaf7</td><td>Page background</td></tr>
        <tr><td><code>--ink</code></td><td>#1c1b19</td><td>Primary text</td></tr>
        <tr><td><code>--accent</code></td><td>#3f6f5f</td><td>Links and focus</td></tr>
        <tr><td><code>--space-2</code></td><td>8 px</td><td>Inline gaps</td></tr>
        <tr><td><code>--space-4</code></td><td>24 px</td><td>Section rhythm</td></tr>
        <tr><td><code>--radius</code></td><td>10 px</td><td>Panels and inputs</td></tr>
      </tbody>
    </table>
  </section>
  <section data-block-id="components" data-block-kind="components">
    <h2>Components</h2>
    <dl>
      <dt>Panel</dt>
      <dd>A bordered surface for one decision or one table. Avoid nesting panels.</dd>
      <dt>Callout</dt>
      <dd>A short note with a left rule. Use for caveats, never for primary content.</dd>
      <dt>Key-value row</dt>
      <dd>A label and value on one line. Wrap rather than truncate at narrow widths.</dd>
      <dt>Step list</dt>
      <dd>An ordered list with a short verb first. One action per step.</dd>
    </dl>
  </section>
  <section data-block-id="patterns" data-block-kind="patterns">
    <h2>Request flow</h2>
    <p>The primary checkout path is linear. Each branch returns to the same confirmation surface.</p>
    <ol>
      <li>Cart opens and validates line items.</li>
      <li>Inventory reservation is requested.</li>
      <li>If reservation fails, show the unavailable-items panel and stop.</li>
      <li>Payment intent is created.</li>
      <li>If payment fails, release the reservation and return to review.</li>
      <li>Order is written and the confirmation surface renders.</li>
    </ol>
    <p>Flow branches are explicit states, not modal detours. Every terminal state offers one next
      action and keeps the cart summary visible.</p>
  </section>
</article>`;

const legacyHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Three ways to debounce a filter input</title>
  <style>
    :root {
      --surface: #fbfaf7;
      --ink: #1c1b19;
      --muted: #66635d;
      --line: #d9d5cc;
      --accent: #3f6f5f;
      --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 56px 24px 96px;
      background: var(--surface);
      color: var(--ink);
      font: 15px/1.6 system-ui, -apple-system, Segoe UI, sans-serif;
    }
    main { max-width: 860px; margin: 0 auto; }
    header { border-bottom: 1px solid var(--line); padding-bottom: 24px; margin-bottom: 32px; }
    h1 { font-family: Georgia, serif; font-weight: 500; font-size: 38px; margin: 0 0 8px; }
    h2 { font-family: Georgia, serif; font-weight: 500; font-size: 24px; margin: 0 0 8px; }
    p { margin: 0 0 12px; color: var(--muted); }
    .eyebrow { font-family: var(--mono); font-size: 12px; letter-spacing: .08em; text-transform: uppercase; color: var(--accent); margin-bottom: 12px; }
    .note { border-left: 3px solid var(--accent); padding: 12px 16px; background: #f3f0e9; color: var(--ink); margin: 24px 0; }
    article { border: 1px solid var(--line); border-radius: 12px; padding: 24px; margin: 0 0 20px; background: #fff; }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
    .chip { font-family: var(--mono); font-size: 12px; border: 1px solid var(--line); border-radius: 999px; padding: 4px 10px; color: var(--muted); }
    pre { overflow-x: auto; padding: 16px; border-radius: 8px; background: #f3f0e9; font-family: var(--mono); font-size: 13px; line-height: 1.5; }
    code { font-family: var(--mono); }
  </style>
</head>
<body>
  <main>
    <header>
      <div class="eyebrow">Exploration &middot; fictional example</div>
      <h1>Three ways to debounce a filter input</h1>
      <p>This is a synthetic legacy HTML example for Briefing Portal. It shows a read-only page
        that keeps its own layout and has no scripts, forms or external references.</p>
    </header>

    <div class="note">
      The comparison below is invented. It is not a recommendation for a real codebase and does
      not describe any customer system.
    </div>

    <article>
      <h2>01 &middot; Local timer in the component</h2>
      <p>Keep the draft value and the committed value in the same component.</p>
      <pre><code>const [draft, setDraft] = useState("");
const [query, setQuery] = useState("");

useEffect(() =&gt; {
  const id = setTimeout(() =&gt; setQuery(draft), 300);
  return () =&gt; clearTimeout(id);
}, [draft]);</code></pre>
      <div class="chips">
        <span class="chip">Bundle: +0 kB</span>
        <span class="chip">Reuse: low</span>
        <span class="chip">Testability: medium</span>
      </div>
    </article>

    <article>
      <h2>02 &middot; Shared hook</h2>
      <p>Move the timer into a small hook and reuse it across every filter surface.</p>
      <pre><code>export function useDebounced(value, ms = 300) {
  const [settled, setSettled] = useState(value);
  useEffect(() =&gt; {
    const id = setTimeout(() =&gt; setSettled(value), ms);
    return () =&gt; clearTimeout(id);
  }, [value, ms]);
  return settled;
}</code></pre>
      <div class="chips">
        <span class="chip">Bundle: +0.2 kB</span>
        <span class="chip">Reuse: high</span>
        <span class="chip">Testability: high</span>
      </div>
    </article>

    <article>
      <h2>03 &middot; Small dependency</h2>
      <p>Adopt a maintained helper when multiple input types need the same behavior.</p>
      <pre><code>const onSearch = useDebouncedCallback((next) =&gt; {
  setQuery(next);
}, 300, { leading: false, maxWait: 1000 });</code></pre>
      <div class="chips">
        <span class="chip">Bundle: +1.1 kB</span>
        <span class="chip">Reuse: high</span>
        <span class="chip">Testability: high</span>
      </div>
    </article>
  </main>
</body>
</html>`;

const semanticItems: DemoItem[] = [
  {
    slug: "demo-reliability-review",
    title: "Reliability review: checkout latency, Q3",
    summary:
      "Synthetic reliability review of a checkout latency regression, its findings and next actions.",
    type: "report",
    category: "Demo",
    tags: ["demo", "report", "reliability"],
    contentKind: "semantic",
    interactive: false,
    entryPath: "index.html",
    mime: HTML_MIME,
    blocks: [
      { id: "summary", kind: "summary" },
      { id: "body", kind: "body" },
      { id: "findings", kind: "findings" },
      { id: "metrics", kind: "metrics" },
      { id: "recommendation", kind: "recommendation" },
      { id: "next-actions", kind: "next-actions" },
    ],
    files: [{ path: "index.html", body: reportHtml, contentType: HTML_MIME }],
  },
  {
    slug: "demo-code-review-retry-budget",
    title: "Code review: retry budget for the ingest queue",
    summary:
      "Synthetic review of a retry-budget change, including a diff, findings and a merge checklist.",
    type: "code-review",
    category: "Demo",
    tags: ["demo", "code-review", "reliability"],
    contentKind: "semantic",
    interactive: false,
    entryPath: "index.html",
    mime: HTML_MIME,
    blocks: [
      { id: "summary", kind: "summary" },
      { id: "findings", kind: "findings" },
      { id: "diff", kind: "diff" },
      { id: "verdict", kind: "verdict" },
      { id: "checklist", kind: "checklist" },
    ],
    files: [{ path: "index.html", body: codeReviewHtml, contentType: HTML_MIME }],
  },
  {
    slug: "demo-support-volume-brief",
    title: "Support volume brief: Q3 ticket mix",
    summary:
      "Synthetic support data brief with a small dataset, methodology, tables and a conclusion.",
    type: "data",
    category: "Demo",
    tags: ["demo", "data", "support"],
    contentKind: "semantic",
    interactive: false,
    entryPath: "index.html",
    mime: HTML_MIME,
    blocks: [
      { id: "summary", kind: "summary" },
      { id: "dataset", kind: "dataset" },
      { id: "methodology", kind: "methodology" },
      { id: "analysis", kind: "analysis" },
      { id: "table", kind: "table" },
      { id: "totals", kind: "totals" },
      { id: "conclusion", kind: "conclusion" },
    ],
    files: [{ path: "index.html", body: dataBriefHtml, contentType: HTML_MIME }],
  },
  {
    slug: "demo-token-bucket-explainer",
    title: "How the token bucket limiter works",
    summary:
      "Synthetic explainer of a token bucket limiter, with a small implementation and caveats.",
    type: "explainer",
    category: "Demo",
    tags: ["demo", "explainer", "architecture"],
    contentKind: "semantic",
    interactive: false,
    entryPath: "index.html",
    mime: HTML_MIME,
    blocks: [
      { id: "introduction", kind: "introduction" },
      { id: "concept", kind: "concept" },
      { id: "explanation", kind: "explanation" },
      { id: "examples", kind: "examples" },
      { id: "caveats", kind: "caveats" },
      { id: "conclusion", kind: "conclusion" },
    ],
    files: [{ path: "index.html", body: explainerHtml, contentType: HTML_MIME }],
  },
  {
    slug: "demo-design-system-flow",
    title: "Design system: components and request flow",
    summary:
      "Synthetic design-system reference with tokens, components and a linear request flow.",
    type: "design-system",
    category: "Demo",
    tags: ["demo", "design-system", "flowchart"],
    contentKind: "semantic",
    interactive: false,
    entryPath: "index.html",
    mime: HTML_MIME,
    blocks: [
      { id: "overview", kind: "overview" },
      { id: "tokens", kind: "tokens" },
      { id: "components", kind: "components" },
      { id: "patterns", kind: "patterns" },
    ],
    files: [{ path: "index.html", body: designSystemHtml, contentType: HTML_MIME }],
  },
];

const legacyItem: DemoItem = {
  slug: "demo-legacy-debounce-exploration",
  title: "Three ways to debounce a filter input",
  summary:
    "Synthetic legacy HTML page comparing three debounce approaches. Read-only and self-contained.",
  type: "other",
  category: "Demo",
  tags: ["demo", "legacy", "html"],
  contentKind: "legacy",
  interactive: false,
  entryPath: "index.html",
  mime: HTML_MIME,
  blocks: [],
  files: [{ path: "index.html", body: legacyHtml, contentType: HTML_MIME }],
};

export const DEMO_ITEMS: readonly DemoItem[] = [...semanticItems, legacyItem, ...DEMO_CORPUS];

/**
 * Collections seeded by the public demo, in display order. The demo library
 * keeps the existing deterministic id for `demo-library`; the HTML
 * effectiveness collection pins the corpus in source order.
 */
export const DEMO_COLLECTIONS: readonly DemoCollection[] = [
  {
    slug: "demo-library",
    name: DEMO_COLLECTION.name,
    description: DEMO_COLLECTION.description,
    query: DEMO_COLLECTION.query,
    members: DEMO_ITEMS.map((item) => item.slug),
  },
  DEMO_HTML_EFFECTIVENESS_COLLECTION,
];
