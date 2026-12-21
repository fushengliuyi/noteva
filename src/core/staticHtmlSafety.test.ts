import { describe, expect, it } from "vitest";
import {
  canPreviewHtml,
  HTML_PREVIEW_CSP,
  HTML_PREVIEW_MAX_BYTES,
  sanitizeCss,
  sanitizeStaticHtmlDocument,
} from "./staticHtmlSafety";

function clean(source: string): string {
  const doc = sanitizeStaticHtmlDocument(source);
  expect(doc).not.toBeNull();
  return doc ?? "";
}

describe("sanitizeStaticHtmlDocument", () => {
  it("removes scripts, event handlers and active documents", () => {
    const html = clean(`
      <script>alert(1)</script>
      <iframe src="https://example.com"></iframe>
      <object data="x"></object>
      <meta http-equiv="refresh" content="0;url=https://example.com">
      <base href="https://example.com/">
      <link rel="stylesheet" href="https://example.com/a.css">
      <form action="https://example.com"><input type="file"></form>
      <div onclick="alert(1)" onmouseover="alert(2)">ok</div>
      <svg onload="alert(1)"><script>alert(2)</script><circle cx="5" cy="5" r="4"></circle></svg>
    `);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("<object");
    expect(html).not.toContain("http-equiv=\"refresh\"");
    expect(html).not.toContain("<base");
    expect(html).not.toContain("stylesheet");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("onmouseover");
    expect(html).not.toContain("onload");
    expect(html).toContain(">ok</div>");
    expect(html).toContain("<circle");
  });

  it("removes external and local file URLs, including obfuscated schemes", () => {
    const html = clean(`
      <img src="file:///C:/secret.png">
      <img src="https://example.com/a.png">
      <img src="//example.com/a.png">
      <img src="\\nas\share\a.png">
      <a href="java&#9;script:alert(1)">bad</a>
      <a href="vbscript:msgbox(1)">bad2</a>
      <a href="#safe-anchor">good</a>
    `);
    expect(html).not.toContain("file:///");
    expect(html).not.toContain("https://example.com/a.png");
    expect(html).not.toContain("//example.com");
    expect(html).not.toContain("\\\\nas");
    expect(html).not.toContain("javascript");
    expect(html).not.toContain("vbscript");
    expect(html).toContain('href="#safe-anchor"');
  });

  it("drops extra URL-bearing attributes and only keeps data media", () => {
    const html = clean(`
      <img src="data:image/png;base64,AAAA" srcset="https://example.com/x 1x" alt="x">
      <img src="data:image/svg+xml;base64,AAAA">
      <video poster="https://example.com/p.jpg" src="data:video/mp4;base64,AAAA"></video>
      <audio src="data:audio/mpeg;base64,AAAA" controls></audio>
      <a href="https://example.com" ping="https://example.com">x</a>
      <button formaction="https://example.com">x</button>
    `);
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).not.toContain("srcset");
    expect(html).not.toContain("data:image/svg+xml");
    expect(html).toContain('src="data:video/mp4;base64,AAAA"');
    expect(html).not.toContain("poster");
    expect(html).toContain('src="data:audio/mpeg;base64,AAAA"');
    expect(html).toContain("controls");
    expect(html).not.toContain("ping=");
    expect(html).not.toContain("formaction");
    expect(html).not.toContain("<button");
  });

  it("keeps controlled CSS but rejects fetch/expression rules", () => {
    expect(sanitizeCss(".a{color:red}")).toBe(".a{color:red}");
    expect(sanitizeCss("@import url(https://example.com/a.css);")).toBe("");
    expect(sanitizeCss("div{background:url(https://example.com/a.png)}")).toBe(
      "",
    );
    expect(sanitizeCss("div{width:expression(alert(1))}")).toBe("");
    // Escaped `url(` must still be caught.
    expect(sanitizeCss("div{background:\\75 rl(https://x)}")).toBe("");

    const html = clean(`
      <style>.ok{color:red}</style>
      <style>@import url(https://example.com/x.css);</style>
      <div style="color:red">inline</div>
      <div style="background:url(https://example.com/x.png)">bad</div>
    `);
    expect(html).toContain(".ok{color:red}");
    expect(html).not.toContain("@import");
    expect(html).toContain('style="color:red"');
    expect(html).not.toContain("background:url");
  });

  it("keeps safe layout, SVG and data resources", () => {
    const html = clean(`
      <article class="card"><h1 id="t">标题</h1><p>正文 <strong>粗体</strong></p></article>
      <svg viewBox="0 0 10 10"><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"></stop></linearGradient></defs><path d="M0 0L10 10" fill="url(#g)"></path><path d="M1 1L2 2" fill="url(https://example.com/x)"></path></svg>
      <img src="data:image/png;base64,AAAA">
      <audio src="data:audio/mpeg;base64,AAAA"></audio>
    `);
    expect(html).toContain('<article class="card">');
    expect(html).toContain('<h1 id="t">标题</h1>');
    expect(html).toContain("<strong>粗体</strong>");
    expect(html).toContain("<linearGradient");
    expect(html).toContain('d="M0 0L10 10" fill="url(#g)"');
    expect(html).not.toContain("https://example.com/x");
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('src="data:audio/mpeg;base64,AAAA"');
  });

  it("injects the strict CSP as the first head child and keeps URL text", () => {
    const html = clean("<p>文档里写着 https://example.com 但不是链接</p>");
    expect(html).toContain("https://example.com");
    expect(HTML_PREVIEW_CSP).toContain("script-src 'none'");
    expect(HTML_PREVIEW_CSP).toContain("connect-src 'none'");
    const headStart = html.indexOf("<head>");
    const csp = html.indexOf('<meta http-equiv="Content-Security-Policy"');
    const charset = html.indexOf('charset="utf-8"');
    expect(headStart).toBeGreaterThanOrEqual(0);
    expect(csp).toBe(headStart + "<head>".length);
    expect(charset).toBeGreaterThan(csp);
  });
});

describe("canPreviewHtml", () => {
  it("allows only small html/htm files", () => {
    expect(canPreviewHtml("html", 1024)).toBe(true);
    expect(canPreviewHtml("HTM", 1024)).toBe(true);
    expect(canPreviewHtml("md", 1024)).toBe(false);
    expect(canPreviewHtml("html", 0)).toBe(false);
    expect(canPreviewHtml("html", HTML_PREVIEW_MAX_BYTES + 1)).toBe(false);
    expect(
      sanitizeStaticHtmlDocument(
        `<p>${"a".repeat(HTML_PREVIEW_MAX_BYTES)}</p>`,
      ),
    ).toBeNull();
  });
});
