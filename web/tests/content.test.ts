import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CONTENT_NOT_FOUND_BODY,
  contentSecurityPolicy,
  contentUrl,
  decodeContentPath,
  hashToken,
  injectBase,
  injectTheme,
  parseContentTheme,
  parseRange,
  rewriteRootAbsoluteCss,
  rewriteRootAbsoluteUrls,
  stripScripts,
  uniformNotFound,
  type ContentTheme,
} from "../lib/content";
import { classifyMime, isHtmlContentType } from "../lib/mime";

beforeAll(() => {
  vi.stubEnv("CONTENT_ORIGIN", "https://content.example.test");
  vi.stubEnv("APP_ORIGIN", "https://app.example.test");
});

afterAll(() => {
  vi.unstubAllEnvs();
});

describe("hashToken", () => {
  it("hashes with SHA-256 hex", () => {
    expect(hashToken("token")).toBe(
      "3c469e9d6c5875d37a43f353d4f88e61fcf812c66eee3457465a40b0da4153e0",
    );
    expect(hashToken("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("is stable and distinguishes tokens", () => {
    expect(hashToken("a")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken("a")).toBe(hashToken("a"));
    expect(hashToken("a")).not.toBe(hashToken("b"));
  });
});

describe("classifyMime", () => {
  it("treats HTML, XHTML and SVG as sandboxed documents", () => {
    expect(classifyMime("index.html", null)).toEqual({
      contentType: "text/html; charset=utf-8",
      disposition: "inline",
      document: true,
    });
    expect(classifyMime("index.xhtml", null)).toEqual({
      contentType: "application/xhtml+xml; charset=utf-8",
      disposition: "inline",
      document: true,
    });
    expect(classifyMime("diagram.svg", null)).toEqual({
      contentType: "image/svg+xml; charset=utf-8",
      disposition: "inline",
      document: true,
    });
  });

  it("renders passive media and data inline", () => {
    expect(classifyMime("report.pdf", null)).toEqual({
      contentType: "application/pdf",
      disposition: "inline",
      document: false,
    });
    expect(classifyMime("photo.PNG", null).contentType).toBe("image/png");
    expect(classifyMime("clip.mp4", null).contentType).toBe("video/mp4");
    expect(classifyMime("notes.txt", null)).toEqual({
      contentType: "text/plain; charset=utf-8",
      disposition: "inline",
      document: false,
    });
    expect(classifyMime("data.json", null)).toEqual({
      contentType: "application/json; charset=utf-8",
      disposition: "inline",
      document: false,
    });
  });

  it("turns non-bundle and unknown types into attachments", () => {
    for (const [path, mime] of [
      ["page.xml", "application/xml"],
      ["page.xsl", null],
      ["bundle.wasm", "application/wasm"],
      ["archive.bin", null],
    ] as const) {
      expect(classifyMime(path, mime)).toEqual({
        contentType: "application/octet-stream",
        disposition: "attachment",
        document: false,
      });
    }
  });

  it("serves CSS, JS and fonts inline for bundle assets", () => {
    for (const [path, mime, want] of [
      ["style.css", "text/css", "text/css; charset=utf-8"],
      ["chart.js", "text/javascript", "text/javascript; charset=utf-8"],
      ["module.mjs", "text/javascript", "text/javascript; charset=utf-8"],
      ["font.woff2", "font/woff2", "font/woff2"],
    ] as const) {
      expect(classifyMime(path, mime)).toEqual({
        contentType: want,
        disposition: "inline",
        document: false,
      });
    }
  });

  it("lets the declared MIME win, but not escape the allowlist", () => {
    expect(classifyMime("file.bin", "image/png").contentType).toBe("image/png");
    expect(classifyMime("file.bin", "text/html").document).toBe(true);
    expect(classifyMime("file.bin", "application/xml").disposition).toBe("attachment");
  });

  it("normalizes case and charset for text types", () => {
    expect(classifyMime("page.htm", "TEXT/HTML; charset=ISO-8859-1")).toEqual({
      contentType: "text/html; charset=utf-8",
      disposition: "inline",
      document: true,
    });
    expect(classifyMime("notes.txt", "text/plain; charset=iso-8859-1").contentType).toBe(
      "text/plain; charset=utf-8",
    );
    expect(classifyMime("data.json", "application/json;charset=UTF-8").contentType).toBe(
      "application/json; charset=utf-8",
    );
  });

  it("recognizes the injectable HTML types only", () => {
    expect(isHtmlContentType("text/html; charset=utf-8")).toBe(true);
    expect(isHtmlContentType("application/xhtml+xml; charset=utf-8")).toBe(true);
    expect(isHtmlContentType("image/svg+xml; charset=utf-8")).toBe(false);
    expect(isHtmlContentType("text/plain; charset=utf-8")).toBe(false);
  });
});

describe("decodeContentPath", () => {
  it("accepts exact manifest paths", () => {
    expect(decodeContentPath(["index.html"])).toBe("index.html");
    expect(decodeContentPath(["assets", "fonts", "inter.woff2"])).toBe(
      "assets/fonts/inter.woff2",
    );
    expect(decodeContentPath(["a b.png"])).toBe("a b.png");
    expect(decodeContentPath(["100%.html"])).toBe("100%.html");
    expect(decodeContentPath(["a%20b.png"])).toBe("a b.png");
  });

  it("rejects traversal, absolute paths, NUL, backslash and empty segments", () => {
    for (const segments of [
      [],
      [""],
      ["."],
      [".."],
      ["%2e%2e"],
      ["..%2Fetc"],
      ["a%2Fb"],
      ["/etc/passwd"],
      ["a/b"],
      ["a\\b"],
      ["a\0b"],
      ["a%00b"],
      ["assets", ""],
    ]) {
      expect(decodeContentPath(segments)).toBeNull();
    }
  });
});

describe("parseRange", () => {
  it("parses single byte ranges", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=100-", 1000)).toEqual({ start: 100, end: 999 });
    expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=0-9999", 1000)).toEqual({ start: 0, end: 999 });
    expect(parseRange("bytes=999-2000", 1000)).toEqual({ start: 999, end: 999 });
    expect(parseRange("bytes=-2000", 1000)).toEqual({ start: 0, end: 999 });
    expect(parseRange("bytes=0-0", 1)).toEqual({ start: 0, end: 0 });
    expect(parseRange("Bytes = 0 - 1 ", 10)).toEqual({ start: 0, end: 1 });
  });

  it("reports unsatisfiable ranges", () => {
    for (const [header, size] of [
      ["bytes=1000-", 1000],
      ["bytes=10-", 10],
      ["bytes=5-3", 10],
      ["bytes=-0", 10],
      ["bytes=0-", 0],
      ["bytes=0-0", 0],
      ["bytes=999999999999999999999-", 1000],
    ] as const) {
      expect(parseRange(header, size)).toBe("unsatisfiable");
    }
  });

  it("ignores absent, malformed and multi-range headers", () => {
    expect(parseRange(null, 10)).toBeNull();
    expect(parseRange(undefined, 10)).toBeNull();
    expect(parseRange("", 10)).toBeNull();
    expect(parseRange("items=0-1", 10)).toBeNull();
    expect(parseRange("bytes=", 10)).toBeNull();
    expect(parseRange("bytes=-", 10)).toBeNull();
    expect(parseRange("bytes=abc", 10)).toBeNull();
    expect(parseRange("bytes=0-1,3-4", 10)).toBeNull();
  });
});

describe("injectBase", () => {
  it("inserts the token-scoped base before head content", () => {
    expect(injectBase("<html><head><title>x</title></head><body></body></html>", "tok")).toBe(
      '<html><head><base href="/c/tok/"><title>x</title></head><body></body></html>',
    );
    expect(injectBase("<HTML><HEAD></HEAD></HTML>", "tok")).toBe(
      '<HTML><HEAD><base href="/c/tok/"></HEAD></HTML>',
    );
  });

  it("wins over an agent-supplied base", () => {
    const result = injectBase(
      '<html><head><base href="https://evil.example/"><title>x</title></head></html>',
      "tok",
    );
    expect(result).toBe(
      '<html><head><base href="/c/tok/"><base href="https://evil.example/"><title>x</title></head></html>',
    );
  });

  it("falls back to html, then to the document start", () => {
    expect(injectBase('<html lang="en"><body>x</body></html>', "tok")).toBe(
      '<html lang="en"><base href="/c/tok/"><body>x</body></html>',
    );
    expect(injectBase("<p>x</p>", "tok")).toBe('<base href="/c/tok/"><p>x</p>');
  });

  it("uses a self-closing base for XHTML and escapes the attribute", () => {
    expect(
      injectBase(
        '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head></head></html>',
        "tok",
      ),
    ).toBe(
      '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><base href="/c/tok/"/></head></html>',
    );
    expect(injectBase("<head></head>", 'a"b')).toContain('href="/c/a&quot;b/"');
  });
});

describe("parseContentTheme", () => {
  it("allowlists exactly light, dark and system", () => {
    expect(parseContentTheme("light")).toBe("light");
    expect(parseContentTheme("dark")).toBe("dark");
    expect(parseContentTheme("system")).toBe("system");
  });

  it("rejects everything else", () => {
    for (const value of [null, undefined, "", "Light", "DARK", " dark ", "sepia", "#fff"]) {
      expect(parseContentTheme(value)).toBeNull();
    }
  });
});

describe("injectTheme", () => {
  const markup =
    '<!doctype html><html lang="en"><head><base href="/c/tok/"><title>x</title></head>' +
    "<body><p>body</p></body></html>";

  it("applies the light palette and keeps the injected base", () => {
    const result = injectTheme(markup, "light");
    expect(result).toContain('<html data-briefing-theme="light" lang="en">');
    expect(result).toContain('<style id="briefing-theme">');
    expect(result).toContain('html[data-briefing-theme="light"]');
    expect(result).toContain("color-scheme:light");
    expect(result).toContain("--ivory:#faf9f5");
    expect(result).toContain('<base href="/c/tok/">');
    expect(result).toContain("<title>x</title>");
    expect(result).toContain("<p>body</p>");
    expect(result).not.toContain("<script");
  });

  it("applies the dark palette", () => {
    const result = injectTheme(markup, "dark");
    expect(result).toContain('<html data-briefing-theme="dark" lang="en">');
    expect(result).toContain('html[data-briefing-theme="dark"]{color-scheme:dark');
    expect(result).toContain("--ivory:#1c1b19");
  });

  it("lets system follow prefers-color-scheme with a light default", () => {
    const result = injectTheme(markup, "system");
    expect(result).toContain('<html data-briefing-theme="system" lang="en">');
    expect(result).toContain('html[data-briefing-theme="light"],html[data-briefing-theme="system"]');
    expect(result).toContain("@media (prefers-color-scheme: dark)");
  });

  it("falls back to system for a value outside the allowlist", () => {
    const result = injectTheme("<p>x</p>", "sepia" as unknown as ContentTheme);
    expect(result).toContain('data-briefing-theme="system"');
    expect(result).not.toContain("sepia");
  });

  it("wraps fragments and keeps the style inside the document", () => {
    const fragment = injectTheme("<p>x</p>", "light");
    expect(fragment.startsWith('<html data-briefing-theme="light">')).toBe(true);
    expect(fragment.endsWith("</html>")).toBe(true);
    expect(fragment.indexOf("<style")).toBeLessThan(fragment.indexOf("<p>x</p>"));

    const headless = injectTheme("<html><body>x</body></html>", "dark");
    expect(
      headless.startsWith('<html data-briefing-theme="dark"><body>x<style id="briefing-theme">'),
    ).toBe(true);
    expect(headless.endsWith("</style></body></html>")).toBe(true);
  });

  it("ignores decoy document structure in comments, styles, scripts and textareas", () => {
    const hostile =
      '<!doctype html><!-- <html> --><html lang="en"><head>' +
      '<style>.x::after{content:"</head><html>"}</style>' +
      '<script>const decoy = "</head><html><body>";</script>' +
      "<title>t</title></head><body>" +
      "<textarea><html><head></head><body></body></html></textarea>" +
      "<p>real</p></body></html>";
    const result = injectTheme(hostile, "dark");

    expect(result.match(/<html data-briefing-theme=/gi)).toHaveLength(1);
    expect(result).toContain('<html data-briefing-theme="dark" lang="en">');
    expect(result).toContain("<!-- <html> -->");
    expect(result).toContain('<style>.x::after{content:"</head><html>"}</style>');
    expect(result).toContain('const decoy = "</head><html><body>";');
    expect(result).toContain("<textarea><html><head></head><body></body></html></textarea>");
    expect(result).toContain('<head><style id="briefing-theme">');
    expect(result.match(/id="briefing-theme"/g)).toHaveLength(1);
    expect(result.indexOf('<style id="briefing-theme">')).toBeLessThan(
      result.indexOf('<style>.x::after'),
    );
  });

  it("inserts the style when the real head is missing", () => {
    const result = injectTheme(
      '<html lang="en"><!-- <head></head> --><body><p>x</p></body></html>',
      "light",
    );
    expect(result).toContain('<html data-briefing-theme="light" lang="en">');
    expect(result).toContain("<!-- <head></head> -->");
    const styleAt = result.indexOf('<style id="briefing-theme">');
    expect(styleAt).toBeGreaterThan(result.indexOf("<p>x</p>"));
    expect(styleAt).toBeLessThan(result.indexOf("</body>"));

    const bare = injectTheme('<html lang="en"><p>x</p></html>', "light");
    expect(bare.indexOf('<style id="briefing-theme">')).toBeGreaterThan(
      bare.indexOf('<html data-briefing-theme="light" lang="en">'),
    );
    expect(bare.indexOf('<style id="briefing-theme">')).toBeLessThan(bare.indexOf("<p>x</p>"));
  });

  it("gives system dark native controls a dark color scheme", () => {
    const result = injectTheme(markup, "system");
    expect(result).toContain(
      'html[data-briefing-theme="system"]{color-scheme:dark;--gray-50:#262521',
    );
    expect(result.match(/color-scheme:dark/g)).toHaveLength(3);
  });
});

describe("root-absolute bundle URL rewrites", () => {
  it("scopes URL attributes and srcsets but not external URLs", () => {
    const html =
      '<img src="/a.png" srcset="/a.png 1x, /b.png 2x">' +
      '<a href="//cdn.example/x">external</a><a href="https://example/x">external</a>' +
      '<video poster="/poster.jpg"></video>';
    expect(rewriteRootAbsoluteUrls(html, "tok")).toBe(
      '<img src="/c/tok/a.png" srcset="/c/tok/a.png 1x, /c/tok/b.png 2x">' +
        '<a href="//cdn.example/x">external</a><a href="https://example/x">external</a>' +
        '<video poster="/c/tok/poster.jpg"></video>',
    );
  });

  it("scopes unquoted attributes emitted by interactive content", () => {
    expect(rewriteRootAbsoluteUrls('<img src=/a.png><div style=background:url(/b.png)></div>', "tok")).toBe(
      '<img src=/c/tok/a.png><div style=background:url(/c/tok/b.png)></div>',
    );
  });

  it("scopes entity-quoted styles, leading whitespace and SVG paint URLs", () => {
    expect(
      rewriteRootAbsoluteUrls(
        '<div style="background:url(&quot; /a.png&quot;)"></div>' +
          '<img src=" /b.png">' +
          '<image xlink:href="/c.png"></image>' +
          '<rect fill="url(&quot; /sprites.svg#g&quot;)"></rect>' +
          '<style>@import " /x.css";</style>',
        "tok",
      ),
    ).toBe(
      '<div style="background:url(&quot;/c/tok/a.png&quot;)"></div>' +
        '<img src="/c/tok/b.png">' +
        '<image xlink:href="/c/tok/c.png"></image>' +
        '<rect fill="url(&quot;/c/tok/sprites.svg#g&quot;)"></rect>' +
        '<style>@import "/c/tok/x.css";</style>',
    );
  });

  it("scopes inline and block CSS, including @import", () => {
    const html =
      '<div style="background:url(\'/b.png\')"></div>' +
      '<style>@import "/x.css";body{background:url(/bg.png)}</style>';
    expect(rewriteRootAbsoluteUrls(html, "tok")).toBe(
      '<div style="background:url(&#39;/c/tok/b.png&#39;)"></div>' +
        '<style>@import "/c/tok/x.css";body{background:url(/c/tok/bg.png)}</style>',
    );
  });

  it("rewrites stylesheet bytes with the same scope", () => {
    expect(
      rewriteRootAbsoluteCss('@import url("/a.css");body{background:url(/b.png)}', "tok"),
    ).toBe('@import url("/c/tok/a.css");body{background:url(/c/tok/b.png)}');
  });
});

describe("stripScripts", () => {
  it("removes script blocks, including unclosed ones", () => {
    expect(stripScripts("<p>ok</p><script>alert(1)</script><p>end</p>")).toBe(
      "<p>ok</p><p>end</p>",
    );
    expect(stripScripts('<div><SCRIPT SRC="x.js">ignored</SCRIPT></div>')).toBe("<div></div>");
    expect(stripScripts("<div>x</div><script>alert(1)")).toBe("<div>x</div>");
    expect(stripScripts('<script data-x=">">alert(1)</script><p>ok</p>')).toBe("<p>ok</p>");
  });

  it("removes inline event handlers but keeps ordinary attributes", () => {
    expect(stripScripts('<button onclick="run()" onmouseover=\'x\'>go</button>')).toBe(
      "<button>go</button>",
    );
    expect(stripScripts('<img src="x" onerror=alert(1)>')).toBe('<img src="x">');
    expect(stripScripts('<div data-onclick="run()">x</div>')).toBe(
      '<div data-onclick="run()">x</div>',
    );
    expect(stripScripts("<p>one = 1</p>")).toBe("<p>one = 1</p>");
    expect(stripScripts("<noscript>fallback</noscript>")).toBe("<noscript>fallback</noscript>");
  });
});

describe("stripScripts inline SVG", () => {
  it("keeps the presentation subset and marker references used by corpus charts", () => {
    const clean = stripScripts(
      '<svg viewBox="0 0 860 340" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Flow">' +
        '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">' +
        '<path d="M0,0 L10,5 L0,10 z" fill="#87867F"></path></marker></defs>' +
        '<g font-size="12" fill="#141413"><text x="110" y="40" text-anchor="middle">Start</text></g>' +
        '<g stroke="#87867F" stroke-width="1.5" fill="none">' +
        '<path d="M110 74 L110 150" marker-end="url(#arrow)"></path>' +
        "</g>" +
        '<rect x="10" y="20" width="30" height="40" rx="4" fill="#E3DACC"></rect>' +
        "</svg>",
    );

    expect(clean).toContain('<svg viewbox="0 0 860 340" xmlns="http://www.w3.org/2000/svg"');
    expect(clean).toContain('role="img"');
    expect(clean).toContain('aria-label="Flow"');
    expect(clean).toContain("<defs>");
    expect(clean).toContain('<marker id="arrow"');
    expect(clean).toContain('markerwidth="7"');
    expect(clean).toContain('markerheight="7"');
    expect(clean).toContain('refx="9"');
    expect(clean).toContain('orient="auto-start-reverse"');
    expect(clean).toContain('d="M0,0 L10,5 L0,10 z"');
    expect(clean).toContain('<g font-size="12" fill="#141413">');
    expect(clean).toContain('<text x="110" y="40" text-anchor="middle">Start</text>');
    expect(clean).toContain('marker-end="url(#arrow)"');
    expect(clean).toContain('<rect x="10" y="20" width="30" height="40" rx="4"');
  });

  it("drops script, event handlers, foreignObject and animation elements", () => {
    const clean = stripScripts(
      '<svg viewBox="0 0 20 10" xmlns="http://www.w3.org/2000/svg">' +
        "<script>alert('script')</script>" +
        '<rect x="1" y="2" width="3" height="4" onload="run()"></rect>' +
        '<foreignObject><div id="foreign-content">html</div></foreignObject>' +
        '<animate attributeName="x" from="0" to="10"></animate>' +
        '<set attributeName="fill" to="red"></set>' +
        '<use href="#safe"></use>' +
        "</svg>",
    );

    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toContain("alert(");
    expect(clean).not.toMatch(/onload/i);
    expect(clean).not.toContain("run()");
    expect(clean).not.toMatch(/foreignobject/i);
    expect(clean).not.toContain("foreign-content");
    expect(clean).not.toMatch(/<animate/i);
    expect(clean).not.toMatch(/<set[\s>]/i);
    expect(clean).not.toContain("attributeName");
    expect(clean).toContain('<rect x="1" y="2" width="3" height="4">');
    expect(clean).toContain('<use href="#safe">');
  });

  it("allows only same-document SVG references", () => {
    const clean = stripScripts(
      '<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg">' +
        '<use href="#local"></use>' +
        '<use xlink:href="#local"></use>' +
        '<use href="https://evil.example/sprite.svg#local"></use>' +
        '<use xlink:href="https://evil.example/sprite.svg#local"></use>' +
        '<use href="javascript:alert(1)"></use>' +
        '<linearGradient id="g" href="#other"></linearGradient>' +
        "</svg>",
    );

    expect(clean).toContain('<use href="#local">');
    expect(clean).toContain('<use xlink:href="#local">');
    expect(clean).not.toContain("evil.example");
    expect(clean).not.toContain("javascript:");
    expect(clean).toContain('<linearGradient id="g" href="#other">');
  });

  it("keeps data: images and the static script policy", () => {
    expect(stripScripts('<img src="data:image/png;base64,AAAA" alt="pixel">')).toBe(
      '<img src="data:image/png;base64,AAAA" alt="pixel">',
    );
    expect(contentSecurityPolicy("static")).toContain("script-src 'none'");
    expect(contentSecurityPolicy("static")).not.toContain("allow-scripts");
  });
});

describe("contentSecurityPolicy", () => {
  it("allows scripts only in interactive mode, under a sandbox", () => {
    const csp = contentSecurityPolicy("interactive");
    expect(csp.startsWith("sandbox allow-scripts;")).toBe(true);
    expect(csp).toContain("script-src https://content.example.test 'unsafe-inline'");
    expect(csp).toContain("frame-ancestors https://app.example.test");
    expect(csp).toContain("base-uri https://content.example.test");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).not.toContain("script-src 'none'");
  });

  it("forbids scripts in static mode", () => {
    const csp = contentSecurityPolicy("static");
    expect(csp.startsWith("sandbox;")).toBe(true);
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("frame-ancestors https://app.example.test");
    expect(csp).not.toContain("allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
  });

  it("never widens connection or embedding policy between modes", () => {
    for (const mode of ["static", "interactive"] as const) {
      const csp = contentSecurityPolicy(mode);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("connect-src 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("form-action 'none'");
    }
  });
});

describe("contentUrl", () => {
  it("puts the token in the path and encodes each segment", () => {
    expect(contentUrl("abc_DEF-123", "assets/app.js")).toBe(
      "https://content.example.test/c/abc_DEF-123/assets/app.js",
    );
    expect(contentUrl("tok", "/a b/c.png")).toBe(
      "https://content.example.test/c/tok/a%20b/c.png",
    );
  });
});

describe("uniformNotFound", () => {
  it("is the same 404 body and sets no cookie", async () => {
    const first = uniformNotFound();
    const second = uniformNotFound();
    expect(first.status).toBe(404);
    expect(second.status).toBe(404);
    expect(await first.text()).toBe(CONTENT_NOT_FOUND_BODY);
    expect(await second.text()).toBe(CONTENT_NOT_FOUND_BODY);
    expect(first.headers.get("set-cookie")).toBeNull();
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(first.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("omits the body for HEAD while keeping the headers", async () => {
    const head = uniformNotFound(true);
    expect(head.status).toBe(404);
    expect(await head.text()).toBe("");
    expect(head.headers.get("content-length")).toBe(
      String(new TextEncoder().encode(CONTENT_NOT_FOUND_BODY).byteLength),
    );
  });
});
