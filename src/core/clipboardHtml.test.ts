import { describe, expect, it } from "vitest";
import { normalizeClipboardHtml } from "./clipboardHtml";

function parse(html: string): HTMLElement {
  return new DOMParser().parseFromString(html, "text/html").body;
}

function normalize(html: string, options?: Parameters<typeof normalizeClipboardHtml>[1]): HTMLElement {
  return parse(normalizeClipboardHtml(html, options));
}

describe("clipboardHtml lazy images", () => {
  it("recovers WeChat data-src from a data:image/svg placeholder", () => {
    const body = normalize(
      '<p><img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" data-src="https://mmbiz.qpic.cn/2.png?wx_fmt=png" alt="示意图" width="640" height="360" style="width: 640px"></p>',
    );
    const img = body.querySelector("img");
    expect(img?.getAttribute("src")).toBe(
      "https://mmbiz.qpic.cn/2.png?wx_fmt=png",
    );
    expect(img?.getAttribute("alt")).toBe("示意图");
    expect(img?.getAttribute("width")).toBe("640");
    expect(img?.getAttribute("height")).toBe("360");
    expect(img?.hasAttribute("data-src")).toBe(false);
    expect(img?.hasAttribute("style")).toBe(false);
    expect(img?.hasAttribute("class")).toBe(false);
  });

  it("prefers data-original over data-actualsrc for Zhihu placeholders", () => {
    const body = normalize(`
      <img src="data:image/svg+xml;utf8,<svg></svg>"
        data-actualsrc="https://pic1.zhimg.com/3.jpg"
        data-original="https://pic1.zhimg.com/3_r.jpg" alt="知乎图">
    `);
    expect(body.querySelector("img")?.getAttribute("src")).toBe(
      "https://pic1.zhimg.com/3_r.jpg",
    );
    expect(body.querySelector("img")?.getAttribute("alt")).toBe("知乎图");
  });

  it("turns protocol-relative lazy URLs into https", () => {
    const body = normalize(
      '<img data-original="//pic2.zhimg.com/4.jpg" alt="protocol relative" width="300">',
    );
    const img = body.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://pic2.zhimg.com/4.jpg");
    expect(img?.getAttribute("width")).toBe("300");
  });

  it("falls back to the first srcset candidate when src is a gif placeholder", () => {
    const body = normalize(
      '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" srcset="https://x.y/5-400.jpg 400w, https://x.y/5-800.jpg 800w" alt="srcset">',
    );
    const img = body.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://x.y/5-400.jpg");
    expect(img?.hasAttribute("srcset")).toBe(false);
  });

  it("keeps ordinary https and real data:image/png images intact", () => {
    const body = normalize(
      '<p><img src="https://example.com/a.png" alt="remote"><img src="data:image/png;base64,AAAA" alt="inline"></p>',
    );
    const imgs = Array.from(body.querySelectorAll("img"));
    expect(imgs).toHaveLength(2);
    expect(imgs[0].getAttribute("src")).toBe("https://example.com/a.png");
    expect(imgs[1].getAttribute("src")).toBe("data:image/png;base64,AAAA");
  });

  it("can disable lazy image recovery", () => {
    const body = normalize(
      '<img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" data-src="https://mmbiz.qpic.cn/2.png">',
      { applyClipboardImages: false },
    );
    expect(body.querySelector("img")?.getAttribute("src")).toContain(
      "data:image/svg+xml",
    );
  });

  it("normalizes odd dimensions from attributes and inline styles", () => {
    const body = normalize(
      '<p><img src="https://example.com/a.png" width="786.5" style="height: 354px"></p>',
    );
    const img = body.querySelector("img");
    expect(img?.getAttribute("width")).toBe("787");
    expect(img?.getAttribute("height")).toBe("354");
  });
});

describe("clipboardHtml DeepSeek HTML", () => {
  const deepseekHtml = `
    <meta charset="utf-8">
    <h2><span>思路</span></h2>
    <p class="ds-markdown-paragraph"><span><br class="Apple-interchange-newline">二分查找要求数组</span><strong><span>有序</span></strong><span>。每次取中间元素比较。</span></p>
    <p class="ds-markdown-paragraph"><span></span><br><span>第一行说明</span></p>
    <p class="ds-markdown-paragraph"><span>第一行说明</span></p>
    <p class="ds-markdown-paragraph"><span>第二行</span><br><br><span>第三行</span></p>
    <div class="md-code-block md-code-block-light">
      <div class="md-code-block-banner-wrap">
        <div class="md-code-block-banner"><span class="d813de27">python</span></div>
      </div>
      <pre><span><span class="token keyword">def</span> binary_search(arr, target):</span>
<span>    return -1</span>
<span></span>
<span>print(binary_search([1, 2], 2))</span></pre>
    </div>
    <div class="ds-scroll-area">
      <div class="ds-scroll-area__gutters">
        <div class="ds-scroll-area__horizontal-gutter"></div>
        <div class="ds-scroll-area__vertical-gutter"></div>
      </div>
      <table><thead><tr><th><span>版本</span></th><th><span>复杂度</span></th></tr></thead>
      <tbody><tr><td><span>迭代版</span></td><td><span>O(1)</span></td></tr></tbody></table>
    </div>
    <span class="katex-display ds-markdown-math">
      <span class="katex">
        <span class="katex-mathml">
          <math xmlns="http://www.w3.org/1998/Math/MathML" display="block">
            <semantics>
              <mrow><mi>A</mi><mo>=</mo><mi>P</mi><mo>×</mo><mo>(</mo><mn>1</mn><mo>+</mo><mi>r</mi><msup><mo>)</mo><mi>n</mi></msup></mrow>
            </semantics>
          </math>
        </span>
        <span class="katex-html" aria-hidden="true"><span class="base">A=P×(1+r)n</span></span>
      </span>
    </span>
    <ul><li><p class="ds-markdown-paragraph"><strong><span>优先项</span></strong><span>：说明文字</span></p></li></ul>
    <blockquote><p class="ds-markdown-paragraph"><strong><span>引用标题</span></strong></p></blockquote>
  `;

  it("keeps code blocks, tables, formulas, headings, lists and quotes clean", () => {
    const body = normalize(deepseekHtml);

    // Structure survives without stray UI labels or duplicate KaTeX glyphs.
    expect(body.querySelector("h2")?.textContent).toBe("思路");
    expect(body.querySelector("ul li strong")?.textContent).toBe("优先项");
    expect(body.querySelector("blockquote p strong")?.textContent).toBe(
      "引用标题",
    );

    // Code block: banner text "python" must not leak as a paragraph, and code
    // is normalized into pre > code with the language attached.
    expect(body.querySelectorAll("pre")).toHaveLength(1);
    const code = body.querySelector("pre code");
    expect(code?.getAttribute("class")).toBe("language-python");
    expect(code?.textContent).toBe(
      "def binary_search(arr, target):\n    return -1\n\nprint(binary_search([1, 2], 2))",
    );
    expect(body.textContent).not.toContain("python");

    // Table survives inside the flattened scroll wrapper.
    expect(body.querySelectorAll("table")).toHaveLength(1);
    expect(body.querySelectorAll("th")).toHaveLength(2);
    expect(body.querySelectorAll("td")).toHaveLength(2);
    expect(body.querySelector("table")?.textContent).toContain("迭代版");

    // KaTeX display math becomes a Noteva block-math node, with no glyph copy.
    const math = body.querySelector('div[data-type="block-math"]');
    expect(math?.getAttribute("data-latex")).toBe("A=P\\times (1+r)^n");
    expect(body.textContent).not.toContain("A=P×(1+r)n");
    expect(body.querySelector(".katex, .katex-html")).toBeNull();
  });

  it("removes pseudo blank lines and stray edge breaks without joining real paragraphs", () => {
    const body = normalize(`
      <p class="ds-markdown-paragraph">第一段。</p>
      <p class="ds-markdown-paragraph"><br></p>
      <p class="ds-markdown-paragraph">第二段。</p>
      <p class="ds-markdown-paragraph">开头有换行<br>正文<br><br>接续<br></p>
    `);
    const paragraphs = Array.from(body.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[0].textContent).toBe("第一段。");
    expect(paragraphs[1].textContent).toBe("第二段。");
    // A single hard break is kept; edge breaks and consecutive breaks collapse.
    expect(paragraphs[2].querySelectorAll("br")).toHaveLength(2);
    expect(paragraphs[2].textContent).toBe("开头有换行正文接续");
  });

  it("preserves a meaningful single <br> between lead and body text", () => {
    const body = normalize(
      '<p class="ds-markdown-paragraph"><strong>① 必须走 HTTP</strong><br><span>audioWorklet 需要安全上下文。</span></p>',
    );
    const p = body.querySelector("p");
    expect(p?.querySelectorAll("br")).toHaveLength(1);
    expect(p?.textContent).toContain("① 必须走 HTTP");
    expect(p?.textContent).toContain("audioWorklet 需要安全上下文。");
  });
});

describe("clipboardHtml Notion inline code", () => {
  it("keeps a sentence with inline code in one paragraph", () => {
    const body = normalize(`
      <div dir="auto" class="notion-selectable notion-text-block">
        <div><div><div><div class="x78zum5">
          <div class="content-editable-leaf-rtl" spellcheck="true">코틀린에서 모든 Exception 클래스는 <div class="notion-inline-code-container" style="display: inline;"><span data-token-index="1">Throwable</span></div>을 상속한다.</div>
          <div></div>
        </div></div></div></div>
      </div>
    `);
    const paragraphs = Array.from(body.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].textContent?.replace(/\s+/g, " ").trim()).toBe(
      "코틀린에서 모든 Exception 클래스는 Throwable을 상속한다.",
    );
    expect(paragraphs[0].querySelector("code")?.textContent).toBe("Throwable");
  });

  it("merges only explicit inline-code fragments split across sibling blocks", () => {
    const body = normalize(
      "<p>Use</p><p><code>npm run build</code></p><p>to compile the app.</p>",
    );
    const paragraphs = Array.from(body.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].textContent).toBe(
      "Use npm run build to compile the app.",
    );
    expect(paragraphs[0].querySelector("code")?.textContent).toBe(
      "npm run build",
    );
  });

  it("does not merge ordinary paragraphs", () => {
    const body = normalize(
      "<p>First paragraph.</p><p>Second paragraph.</p><p>Third paragraph.</p>",
    );
    const paragraphs = Array.from(body.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs.map((p) => p.textContent)).toEqual([
      "First paragraph.",
      "Second paragraph.",
      "Third paragraph.",
    ]);
  });

  it("maps Notion headings and list blocks and drops empty text blocks", () => {
    const body = normalize(`
      <div class="notion-selectable notion-header-block"><div><h2 class="content-editable-leaf-rtl">개요</h2></div></div>
      <div class="notion-selectable notion-text-block"><div><div><div class="content-editable-leaf-rtl">\u200b</div></div></div></div>
      <div class="notion-selectable notion-bulleted_list-block"><div><div><div class="content-editable-leaf-rtl">예외처리</div></div></div></div>
      <div class="notion-selectable notion-bulleted_list-block"><div><div><div class="content-editable-leaf-rtl">Type System</div></div></div></div>
      <div class="notion-selectable notion-numbered_list-block"><div><div><div class="content-editable-leaf-rtl"><div class="notion-inline-code-container">var</div> 변수</div></div></div></div>
    `);
    expect(body.querySelector("h2")?.textContent).toBe("개요");
    expect(body.querySelectorAll("ul")).toHaveLength(1);
    expect(body.querySelectorAll("ul li")).toHaveLength(2);
    expect(body.querySelector("ol li code")?.textContent).toBe("var");
    const paragraphs = Array.from(body.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs.every((p) => p.textContent?.trim())).toBe(true);
  });
});

describe("clipboardHtml Kimi split tables", () => {
  const kimiSplitTables = `
    <div class="table markdown-table">
      <div class="table-header">
        <table class="header-table has-col-widths">
          <colgroup><col><col><col></colgroup>
          <thead><tr><th align="left">平台 </th><th align="left">用途 </th><th align="left">适用场景 <div class="table-buttons"><div role="button" class="table-download-button"><svg><path></path></svg></div></div></th></tr></thead>
        </table>
      </div>
      <div class="table-container">
        <table class="body-table has-col-widths">
          <colgroup><col><col><col></colgroup>
          <tbody>
            <tr><td>DeepSeek</td><td>对话</td><td>通用问答</td></tr>
            <tr><td>Kimi</td><td>长文</td><td>资料整理</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  `;

  it("merges a header-only table with the following body table", () => {
    const body = normalize(kimiSplitTables);
    expect(body.querySelectorAll("table")).toHaveLength(1);
    expect(body.querySelectorAll("thead tr")).toHaveLength(1);
    expect(body.querySelectorAll("thead th")).toHaveLength(3);
    expect(body.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(body.querySelectorAll("tbody td")).toHaveLength(6);
    expect(body.querySelector("thead th")?.textContent?.trim()).toBe("平台");
    expect(body.querySelector("thead th:last-child")?.textContent?.trim()).toBe(
      "适用场景",
    );
    expect(body.querySelector("thead th")?.getAttribute("data-align")).toBe(
      "left",
    );
    expect(body.textContent).not.toContain("下载");
  });

  it("does not merge tables with different column counts", () => {
    const body = normalize(`
      <table><thead><tr><th>A</th><th>B</th></tr></thead></table>
      <table><tbody><tr><td>1</td><td>2</td><td>3</td></tr></tbody></table>
    `);
    expect(body.querySelectorAll("table")).toHaveLength(2);
  });

  it("does not merge tables with text between them", () => {
    const body = normalize(`
      <table><thead><tr><th>A</th><th>B</th></tr></thead></table>
      <p>说明文字</p>
      <table><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
    `);
    expect(body.querySelectorAll("table")).toHaveLength(2);
    expect(body.textContent).toContain("说明文字");
  });

  it("does not merge when the first table has more than one row or the second has a header", () => {
    const multiRow = normalize(`
      <table><thead><tr><th>A</th><th>B</th></tr><tr><th>a</th><th>b</th></tr></thead></table>
      <table><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
    `);
    expect(multiRow.querySelectorAll("table")).toHaveLength(2);

    const secondHeader = normalize(`
      <table><thead><tr><th>A</th><th>B</th></tr></thead></table>
      <table><thead><tr><th>1</th><th>2</th></tr></thead><tbody><tr><td>3</td><td>4</td></tr></tbody></table>
    `);
    expect(secondHeader.querySelectorAll("table")).toHaveLength(2);
  });

  it("can disable split-table merging", () => {
    const body = normalize(kimiSplitTables, { mergeSplitTables: false });
    expect(body.querySelectorAll("table")).toHaveLength(2);
  });
});

describe("clipboardHtml Feishu tables", () => {
  it("keeps tables with rich cells, images, lists and marks", () => {
    const body = normalize(`
      <div data-page-id="doc">
        <h2 class="heading-2 ace-line">手冲咖啡入门</h2>
        <div class="ace-line"><br></div>
        <div class="ace-line">正文<strong>加粗</strong>与<code>代码</code>。</div>
        <div class="ace-line"><br></div>
        <div>
          <table class="ace-table">
            <colgroup><col width="200"><col width="200"></colgroup>
            <tbody>
              <tr>
                <td colspan="1" rowspan="1"><div class="ace-line">烘焙度</div></td>
                <td colspan="1" rowspan="1"><div class="ace-line">推荐</div></td>
              </tr>
              <tr>
                <td><strong>浅烘</strong></td>
                <td>
                  <img src="https://example.com/coffee.png" alt="咖啡" width="120">
                  <ul><li><div>92℃</div></li></ul>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="ace-line"><br></div>
        <blockquote data-type="quote_container"><div class="ace-line">参数只是起点。</div></blockquote>
      </div>
    `);
    const tables = Array.from(body.querySelectorAll("table"));
    expect(tables).toHaveLength(1);
    expect(tables[0].querySelectorAll("tr")).toHaveLength(2);
    expect(tables[0].querySelectorAll("td")).toHaveLength(4);
    expect(tables[0].querySelector("strong")?.textContent).toBe("浅烘");
    expect(tables[0].querySelector("img")?.getAttribute("src")).toBe(
      "https://example.com/coffee.png",
    );
    expect(tables[0].querySelector("ul li")?.textContent).toBe("92℃");
    expect(body.querySelector("h2")?.textContent).toBe("手冲咖啡入门");
    expect(body.querySelector("blockquote p")?.textContent).toBe(
      "参数只是起点。",
    );
    expect(body.querySelector("td p")?.textContent).toBe("烘焙度");
    expect(body.querySelector("ul li p")?.textContent).toBe("92℃");
    expect(
      Array.from(body.querySelectorAll("p")).every((p) => p.textContent?.trim()),
    ).toBe(true);
  });
});

describe("clipboardHtml wrapped line divs", () => {
  it("merges consecutive single-line divs into one logical paragraph", () => {
    const body = normalize(
      "<div>This paragraph was wrapped by the</div><div>terminal at a fixed width.</div>",
    );
    const paragraphs = Array.from(body.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].textContent).toBe(
      "This paragraph was wrapped by the terminal at a fixed width.",
    );
  });

  it("joins CJK wrapped lines without inserting spaces", () => {
    const body = normalize("<div>第一行被终端折行</div><div>第二行接着写。</div>");
    const paragraphs = Array.from(body.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].textContent).toBe("第一行被终端折行第二行接着写。");
  });

  it("does not merge divs that end with sentence punctuation", () => {
    const body = normalize("<div>第一段。</div><div>第二段。</div>");
    const paragraphs = Array.from(body.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs.map((p) => p.textContent)).toEqual(["第一段。", "第二段。"]);
  });

  it("treats an empty div with <br> as a paragraph separator", () => {
    const body = normalize(
      "<div>第一段没有句号</div><div><br></div><div>第二段</div>",
    );
    const paragraphs = Array.from(body.querySelectorAll("p"));
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs.map((p) => p.textContent)).toEqual([
      "第一段没有句号",
      "第二段",
    ]);
  });

  it("keeps ordinary <p> paragraph breaks intact", () => {
    const body = normalize(
      "<p>Paragraph without punctuation</p><p>Another paragraph</p>",
    );
    expect(body.querySelectorAll("p")).toHaveLength(2);
  });
});

describe("clipboardHtml math variants", () => {
  it("converts KaTeX with an annotation into inline math", () => {
    const body = normalize(`
      <p>质能 <span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>E</mi></mrow><annotation encoding="application/x-tex">E = mc^2</annotation></semantics></math></span><span class="katex-html" aria-hidden="true"><span>E=mc2</span></span></span> 完成</p>
    `);
    const p = body.querySelector("p");
    const math = p?.querySelector('span[data-type="inline-math"]');
    expect(math?.getAttribute("data-latex")).toBe("E = mc^2");
    expect(p?.textContent).not.toContain("E=mc2");
  });

  it("converts Gemini data-math inline and block nodes", () => {
    const body = normalize(`
      <p>值 <span class="math-inline" data-math="W_{\\text{dose}}"><span class="katex">W</span></span> 与公式</p>
      <div class="math-block" data-math="EY = \\frac{W}{D}"><span class="katex">EY=W/D</span></div>
    `);
    expect(
      body.querySelector('span[data-type="inline-math"]')?.getAttribute("data-latex"),
    ).toBe("W_{\\text{dose}}");
    expect(
      body.querySelector('div[data-type="block-math"]')?.getAttribute("data-latex"),
    ).toBe("EY = \\frac{W}{D}");
    expect(body.textContent).not.toContain("EY=W/D");
  });

  it("converts MathJax 2 scripts and preserves Noteva math nodes", () => {
    const body = normalize(`
      <p>inline <script type="math/tex">a^2 + b^2</script></p>
      <script type="math/tex; mode=display">\\sum_{i=1}^n i</script>
      <p><span data-type="inline-math" data-latex="x^2"></span></p>
    `);
    const inline = Array.from(body.querySelectorAll('span[data-type="inline-math"]'));
    expect(inline.map((el) => el.getAttribute("data-latex"))).toEqual([
      "a^2 + b^2",
      "x^2",
    ]);
    expect(
      body.querySelector('div[data-type="block-math"]')?.getAttribute("data-latex"),
    ).toBe("\\sum_{i=1}^n i");
    expect(body.querySelector("script")).toBeNull();
  });

  it("converts fractions, roots, limits and accents through MathML", () => {
    const body = normalize(`
      <div class="katex-display"><span class="katex"><span class="katex-mathml">
        <math display="block"><semantics><mrow>
          <mfrac><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mn>2</mn></mfrac>
          <mo>+</mo><msqrt><mi>x</mi></msqrt>
          <mo>+</mo><munder><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow></munder>
          <mo>+</mo><mover><mi>v</mi><mo>→</mo></mover>
        </mrow></semantics></math>
      </span></span></div>
    `);
    const latex = body
      .querySelector('div[data-type="block-math"]')
      ?.getAttribute("data-latex");
    expect(latex).toContain("\\frac{a+b}{2}");
    expect(latex).toContain("\\sqrt{x}");
    expect(latex).toContain("\\sum_{i=1}");
    expect(latex).toContain("\\vec{v}");
  });
});

describe("clipboardHtml code preservation and security", () => {
  it("leaves code contents verbatim and never parses math inside code", () => {
    const body = normalize(`
      <pre><code class="language-js">const html = "&lt;b&gt;x&lt;/b&gt;"; // $x^2$ &lt;script&gt;</code></pre>
      <p><code>$E = mc^2$ &lt;span class="katex"&gt;</code></p>
    `);
    const codeBlock = body.querySelector("pre code");
    expect(codeBlock?.getAttribute("class")).toBe("language-javascript");
    expect(codeBlock?.textContent).toBe(
      'const html = "<b>x</b>"; // $x^2$ <script>',
    );
    expect(body.querySelector('span[data-type="inline-math"]')).toBeNull();
    expect(body.querySelector("p code")?.textContent).toBe(
      '$E = mc^2$ <span class="katex">',
    );
  });

  it("normalizes nested <pre> wrappers and div-based code lines", () => {
    const body = normalize(`
      <pre class="outer"><div class="wrapper"><pre><div class="code-scroll"><pre><code class="language-python"><div>def f(x):\n    return x * 2\n\nprint(f(2))</div></code></pre></div></pre></div></pre>
    `);
    expect(body.querySelectorAll("pre")).toHaveLength(1);
    const code = body.querySelector("pre code");
    expect(code?.getAttribute("class")).toBe("language-python");
    expect(code?.textContent).toBe("def f(x):\n    return x * 2\n\nprint(f(2))");
  });

  it("strips scripts, event handlers and unsafe URLs", () => {
    const body = normalize(`
      <p onclick="window.x=1">安全文字</p>
      <script>window.x=2</script>
      <style>body{display:none}</style>
      <iframe src="https://evil.example"></iframe>
      <svg onload="window.x=3"><circle></circle></svg>
      <img src="https://example.com/a.png" onerror="window.x=4" alt="pic">
      <img src="javascript:alert(1)" alt="bad">
      <a href="javascript:alert(1)">坏链接</a>
      <a href="https://example.com" target="_blank">好链接</a>
      <a href="data:text/html,<script>alert(1)</script>">数据链接</a>
    `);
    expect(body.textContent).not.toContain("window.x");
    expect(body.textContent).not.toContain("alert(1)");
    expect(body.querySelector("script, style, iframe, svg, [onclick], [onerror]")).toBeNull();
    expect(body.querySelector("img")?.getAttribute("src")).toBe(
      "https://example.com/a.png",
    );
    expect(body.querySelectorAll("img")).toHaveLength(1);
    const links = Array.from(body.querySelectorAll("a"));
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe("https://example.com");
    expect(body.textContent).toContain("坏链接");
    expect(body.textContent).toContain("数据链接");
  });

  it("removes hidden elements and code banner UI noise", () => {
    const body = normalize(`
      <p>正文</p>
      <div style="display: none">隐藏广告</div>
      <span hidden>隐藏内容</span>
      <div class="formatted-code-block-internal-container">
        <div class="animated-opacity">
          <div class="code-block-decoration header-formatted"><span>Python</span><div class="buttons"><button>复制</button></div></div>
          <pre><code class="language-python">print("hi")</code></pre>
        </div>
      </div>
    `);
    expect(body.textContent).not.toContain("隐藏广告");
    expect(body.textContent).not.toContain("隐藏内容");
    expect(body.textContent).not.toContain("复制");
    expect(body.querySelector("pre code")?.getAttribute("class")).toBe(
      "language-python",
    );
    expect(body.querySelector("pre code")?.textContent).toBe('print("hi")');
    expect(body.querySelectorAll("p")).toHaveLength(1);
  });

  it("returns an empty string for blank or non-content HTML", () => {
    expect(normalizeClipboardHtml("")).toBe("");
    expect(normalizeClipboardHtml("   ")).toBe("");
    expect(normalizeClipboardHtml("<script>alert(1)</script>")).toBe("");
  });
});
