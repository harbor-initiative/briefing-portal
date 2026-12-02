import { describe, expect, it } from "vitest";
import {
  BLOCK_POLICIES,
  CONTENT_TYPES,
  contentKind,
  extractBlocks,
  extractOutline,
  validateSemanticDocument,
  type BlockKind,
  type ContentType,
} from "../lib/content-contract";

type TestBlock = { id: string; kind: BlockKind };

const digest = (character: string): string => character.repeat(64);
const titleFor = (type: ContentType): string => `${type} document`;

const requiredBlocks = (type: ContentType): TestBlock[] =>
  BLOCK_POLICIES[type].required.map((kind) => ({ id: kind, kind }));

function manifestFor(
  type: ContentType,
  blocks: TestBlock[] = requiredBlocks(type),
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    title: titleFor(type),
    summary: `A semantic ${type} used by the contract tests.`,
    type,
    category: "test",
    tags: ["contract", type],
    theme: "ink",
    interactive: false,
    entryPath: "document.html",
    files: [
      {
        path: "document.html",
        sha256: digest("a"),
        bytes: 1200,
        mime: "text/html; charset=utf-8",
        role: "document",
      },
      {
        path: "artifact.css",
        sha256: digest("b"),
        bytes: 200,
        mime: "text/css; charset=utf-8",
        role: "stylesheet",
      },
    ],
    blocks,
    outline: blocks.map((block) => ({
      id: block.id,
      level: 2,
      text: block.id,
    })),
    capabilities: {
      scripts: false,
      forms: false,
      externalNavigation: false,
      network: false,
      annotations: true,
    },
    license: "CC-BY-4.0",
    ...overrides,
  };
}

function section(block: TestBlock, extra = ""): string {
  return `<section data-block-id="${block.id}" data-block-kind="${block.kind}"><h2>${block.id}</h2><p>${block.id} body.</p>${extra}</section>`;
}

function htmlFor(
  type: ContentType,
  blocks: TestBlock[] = requiredBlocks(type),
  extra = "",
): string {
  return (
    `<article data-schema="1" data-briefing-type="${type}">` +
    `<h1>${titleFor(type)}</h1>` +
    blocks.map((block) => section(block)).join("") +
    extra +
    "</article>"
  );
}

const codes = (errors: { code: string }[]): string[] => errors.map((error) => error.code);

describe("validateSemanticDocument", () => {
  it("accepts a complete report package and extracts blocks and outline", () => {
    const blocks: TestBlock[] = [
      { id: "summary", kind: "summary" },
      { id: "body", kind: "body" },
    ];
    const result = validateSemanticDocument({
      manifest: manifestFor("report", blocks),
      html: htmlFor("report", blocks),
      css: ".report h2 { color: #123; }",
    });

    expect(result).toEqual({ ok: true, errors: [] });
    expect(extractBlocks(htmlFor("report", blocks))).toEqual([
      { id: "summary", heading: "summary" },
      { id: "body", heading: "body" },
    ]);
    expect(extractOutline(htmlFor("report", blocks))).toEqual([
      { id: null, level: 1, text: "report document" },
      { id: "summary", level: 2, text: "summary" },
      { id: "body", level: 2, text: "body" },
    ]);
  });

  it("rejects a missing and a duplicate block id with distinct codes", () => {
    const blocks: TestBlock[] = [
      { id: "summary", kind: "summary" },
      { id: "body", kind: "body" },
    ];
    const missing = validateSemanticDocument({
      manifest: manifestFor("report", blocks),
      html: htmlFor("report", blocks).replace('data-block-id="body" ', ""),
    });
    expect(codes(missing.errors)).toEqual(
      expect.arrayContaining(["block_id_missing", "block_missing"]),
    );

    const duplicate = validateSemanticDocument({
      manifest: manifestFor("report", blocks),
      html: htmlFor("report", blocks).replace('data-block-id="body"', 'data-block-id="summary"'),
    });
    expect(codes(duplicate.errors)).toContain("block_id_duplicate");
  });

  it("rejects a missing, duplicated or wrapped article root", () => {
    const blocks: TestBlock[] = requiredBlocks("report");
    const html = htmlFor("report", blocks);

    expect(
      codes(
        validateSemanticDocument({
          manifest: manifestFor("report", blocks),
          html: html.replace(/^<article[^>]*>|<\/article>$/g, ""),
        }).errors,
      ),
    ).toContain("html_root_missing");

    expect(
      codes(
        validateSemanticDocument({
          manifest: manifestFor("report", blocks),
          html: `${html}${html}`,
        }).errors,
      ),
    ).toContain("html_root_multiple");

    const wrapped = validateSemanticDocument({
      manifest: manifestFor("report", blocks),
      html: `<div>${html}</div>`,
    });
    expect(codes(wrapped.errors)).toEqual(
      expect.arrayContaining(["html_root_not_root", "html_root_extra"]),
    );
  });

  it("derives block kinds from the document when the manifest omits blocks", () => {
    const blocks: TestBlock[] = requiredBlocks("report");
    const manifest = manifestFor("report", blocks);
    delete manifest.blocks;

    expect(
      validateSemanticDocument({ manifest, html: htmlFor("report", blocks) }),
    ).toEqual({ ok: true, errors: [] });

    const withoutKinds = htmlFor("report", blocks)
      .replace('data-block-id="summary"', 'data-block-id="first"')
      .replace(/ data-block-kind="[^"]*"/g, "");
    expect(
      codes(validateSemanticDocument({ manifest, html: withoutKinds }).errors),
    ).toContain("block_kind_missing");
  });

  it("rejects a manifest type that does not match the article root", () => {
    const blocks: TestBlock[] = [{ id: "summary", kind: "summary" }];
    const result = validateSemanticDocument({
      manifest: manifestFor("deck", blocks),
      html: htmlFor("deck", blocks).replace('data-briefing-type="deck"', 'data-briefing-type="report"'),
    });

    expect(codes(result.errors)).toEqual(
      expect.arrayContaining(["html_type_mismatch", "block_required_missing"]),
    );
    expect(codes(result.errors)).toContain("block_required_missing");
  });

  it("rejects scripts, forms and event-handler attributes", () => {
    const blocks: TestBlock[] = requiredBlocks("report");
    const result = validateSemanticDocument({
      manifest: manifestFor("report", blocks),
      html: htmlFor("report", blocks, '<script>alert(1)</script><form><input name="x"></form>')
        .replace("<p>summary body.</p>", '<p onclick="steal()">summary body.</p>'),
    });

    expect(codes(result.errors)).toEqual(
      expect.arrayContaining(["script_forbidden", "form_forbidden", "event_handler_forbidden"]),
    );
  });

  it("rejects external assets, external navigation and undeclared assets", () => {
    const blocks: TestBlock[] = requiredBlocks("report");
    const result = validateSemanticDocument({
      manifest: manifestFor("report", blocks),
      html: htmlFor("report", blocks, [
        '<img src="https://evil.test/tracker.png" alt="">',
        '<a href="javascript:alert(1)">open</a>',
        '<img src="assets/missing.png" alt="">',
      ].join("")),
    });

    expect(codes(result.errors)).toEqual(
      expect.arrayContaining(["asset_url_unsafe", "external_navigation", "asset_not_declared"]),
    );
  });

  it("rejects a title that does not match the h1", () => {
    const blocks: TestBlock[] = requiredBlocks("report");
    const result = validateSemanticDocument({
      manifest: manifestFor("report", blocks),
      html: htmlFor("report", blocks).replace("<h1>report document</h1>", "<h1>A different title</h1>"),
    });

    expect(codes(result.errors)).toEqual(["title_mismatch"]);
    expect(result.errors[0].path).toBe("html.h1");
    expect(result.errors[0].suggestion.length).toBeGreaterThan(0);
  });

  it("validates the optional scoped stylesheet", () => {
    const blocks: TestBlock[] = requiredBlocks("report");
    const manifest = manifestFor("report", blocks);
    const html = htmlFor("report", blocks);

    expect(
      codes(validateSemanticDocument({ manifest, html, css: "body { color: red }" }).errors),
    ).toContain("css_global_selector");
    expect(
      codes(validateSemanticDocument({ manifest, html, css: '@import "remote.css";' }).errors),
    ).toContain("css_import_forbidden");
    expect(
      codes(
        validateSemanticDocument({
          manifest,
          html,
          css: ".report { background: url(https://evil.test/x.png) }",
        }).errors,
      ),
    ).toContain("css_url_unsafe");
    expect(
      validateSemanticDocument({
        manifest,
        html,
        css: "@media (min-width: 30em) { .report h2 { color: red } }",
      }).ok,
    ).toBe(true);
  });

  it("rejects unknown themes, schema versions and executable capabilities", () => {
    const blocks: TestBlock[] = requiredBlocks("report");
    const html = htmlFor("report", blocks);

    expect(
      codes(
        validateSemanticDocument({
          manifest: manifestFor("report", blocks, { theme: "neon" }),
          html,
        }).errors,
      ),
    ).toContain("theme_unknown");

    expect(
      codes(
        validateSemanticDocument({
          manifest: manifestFor("report", blocks, { schemaVersion: 2 }),
          html,
        }).errors,
      ),
    ).toContain("schema_version_unsupported");

    expect(
      codes(
        validateSemanticDocument({
          manifest: manifestFor("report", blocks, {
            capabilities: {
              scripts: true,
              forms: false,
              externalNavigation: false,
              network: false,
              annotations: true,
            },
          }),
          html,
        }).errors,
      ),
    ).toContain("capability_invalid");
  });

  it("rejects an entry file that is not declared and blocks outside the type policy", () => {
    const blocks: TestBlock[] = [
      { id: "summary", kind: "summary" },
      { id: "body", kind: "body" },
      { id: "slide", kind: "slide" },
    ];
    const manifest = manifestFor("report", blocks);
    manifest.files = [
      {
        path: "other.html",
        sha256: digest("c"),
        bytes: 10,
        mime: "text/html; charset=utf-8",
      },
    ];

    const result = validateSemanticDocument({ manifest, html: htmlFor("report", blocks) });
    expect(codes(result.errors)).toEqual(
      expect.arrayContaining(["entry_path_missing", "block_kind_not_allowed"]),
    );
  });
});

describe("full content atlas", () => {
  it("accepts every type with its required blocks", () => {
    for (const type of CONTENT_TYPES) {
      const blocks = requiredBlocks(type);
      const result = validateSemanticDocument({
        manifest: manifestFor(type, blocks),
        html: htmlFor(type, blocks),
      });
      expect(result, type).toEqual({ ok: true, errors: [] });
    }
  });

  it("rejects every type when a required block is missing", () => {
    for (const type of CONTENT_TYPES) {
      const blocks = requiredBlocks(type);
      const missing = blocks.slice(0, -1);

      const result = validateSemanticDocument({
        manifest: manifestFor(type, missing),
        html: htmlFor(type, missing),
      });
      expect(codes(result.errors), type).toContain("block_required_missing");
    }
  });
});

describe("contentKind", () => {
  it("classifies interactive, semantic and legacy content without upgrading legacy HTML", () => {
    expect(contentKind({ manifest: { interactive: true } })).toBe("interactive");
    expect(contentKind({ manifest: { schemaVersion: 1, type: "report" } })).toBe("semantic");
    expect(
      contentKind({
        html: '<article data-schema="1" data-briefing-type="report"><h1>x</h1></article>',
      }),
    ).toBe("semantic");
    expect(contentKind({ html: "<article><h1>Legacy</h1></article>" })).toBe("legacy");
  });
});
