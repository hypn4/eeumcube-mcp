import { describe, expect, test } from "bun:test";
import {
  type AuroraEnvelope,
  createAuroraReducer,
  extractSources,
  renderAuroraDocument,
} from "../../src/protocol/aurora.ts";

describe("Aurora document reducer", () => {
  test("applies checkpoint then upsert_component, append_text, upsert_source, and remove_component patches", () => {
    const reducer = createAuroraReducer();

    const checkpoint: AuroraEnvelope = {
      kind: "checkpoint",
      protocol: "aimode.aurora-stream.v1",
      cursor: 1,
      document: {
        root: "root",
        components: [
          { id: "root", component: "Column", children: ["p1", "temp"] },
          { id: "p1", component: "Text", text: "1+1은 " },
          { id: "temp", component: "Text", text: "임시", pending: true },
        ],
        sources: {},
      },
    };
    const doc1 = reducer.apply(checkpoint);
    expect(doc1?.components).toHaveLength(3);

    const p2 = reducer.apply({
      kind: "patches",
      base_cursor: 1,
      cursor: 2,
      patches: [
        { op: "append_text", id: "p1", text: "**2**입니다.[^1]" },
        { op: "remove_component", id: "temp" },
        {
          op: "upsert_source",
          id: "1",
          source: {
            title: "수학 백과",
            url: "https://example.org/math",
            publisher: "MathOrg",
            summary: "기본 덧셈 설명",
            documentIdentity: { gsid: "gsid-math-1", originalId: "orig-1" },
          },
        },
      ],
    });

    expect(p2?.components.find((c) => c.id === "p1")?.text).toBe("1+1은 **2**입니다.[^1]");
    expect(p2?.components.find((c) => c.id === "temp")).toBeUndefined();
    expect(p2?.sources?.["1"]?.url).toBe("https://example.org/math");

    // Empty patches advance cursor without returning new doc
    const p3 = reducer.apply({ kind: "patches", base_cursor: 2, cursor: 3, patches: [] });
    expect(p3).toBeNull();

    // Base cursor mismatch returns null and preserves previous state
    const bad = reducer.apply({
      kind: "patches",
      base_cursor: 99,
      cursor: 100,
      patches: [{ op: "append_text", id: "p1", text: "BAD" }],
    });
    expect(bad).toBeNull();
    expect(reducer.current()?.components.find((c) => c.id === "p1")?.text).toBe(
      "1+1은 **2**입니다.[^1]",
    );
  });
});

describe("Aurora Markdown renderer and extractors", () => {
  test("renders rich Aurora components (Text, TextList, Table, Code, Math, Card, Image, FileCard) and extracts followups & sorted sources", () => {
    const rendered = renderAuroraDocument({
      root: "root",
      components: [
        {
          id: "root",
          component: "Column",
          children: ["t1", "list1", "tbl1", "code1", "math1", "card1", "img1", "file1", "btn1"],
        },
        { id: "t1", component: "Text", title: "요약", text: "핵심 결과입니다.[^1][^2]" },
        {
          id: "list1",
          component: "TextList",
          ordered: true,
          items: ["첫째 항목", { text: "둘째 항목" }],
        },
        {
          id: "tbl1",
          component: "Table",
          title: "비교표",
          columns: [
            { key: "name", label: "항목" },
            { key: "val", label: "값" },
          ],
          rows: [
            { name: "A", val: 10 },
            { name: "B", val: "20" },
          ],
        },
        { id: "code1", component: "Code", language: "ts", code: "const x = 1;" },
        { id: "math1", component: "Math", latex: "E = mc^2" },
        {
          id: "card1",
          component: "Card",
          title: "행정안전부",
          description: "공식 포털 안내",
          fields: [{ label: "주소", value: "https://www.mois.go.kr" }],
        },
        {
          id: "img1",
          component: "Image",
          images: [{ alt: "로고", url: "https://example.org/logo.png" }],
        },
        {
          id: "file1",
          component: "FileCard",
          file_id: "f-123",
          name: "report.pdf",
          size: 2048,
        },
        { id: "btn1", component: "Button", query: "관련 통계 더 알려줘" },
      ],
      sources: {
        "10": {
          title: "열 번째 출처",
          url: "https://ten.example.com/a",
        },
        "2": {
          title: "두 번째 출처",
          url: "https://www.mois.go.kr",
          summary: "행안부 홈페이지",
          documentIdentity: { originalId: "orig-2" },
        },
        "1": {
          title: "첫 번째 출처",
          url: "https://www.gov.kr",
          publisher: "정부24",
          documentIdentity: { gsid: "web-gov24" },
        },
      },
    });

    expect(rendered.markdown).toContain("### 요약");
    expect(rendered.markdown).toContain("핵심 결과입니다.[^1][^2]");
    expect(rendered.markdown).toContain("1. 첫째 항목");
    expect(rendered.markdown).toContain("2. 둘째 항목");
    expect(rendered.markdown).toContain("| 항목 | 값 |");
    expect(rendered.markdown).toContain("| A | 10 |");
    expect(rendered.markdown).toContain("```ts\nconst x = 1;\n```");
    expect(rendered.markdown).toContain("$$E = mc^2$$");
    expect(rendered.markdown).toContain("**행정안전부**");
    expect(rendered.markdown).toContain("![로고](https://example.org/logo.png)");
    expect(rendered.markdown).toContain("report.pdf");
    expect(rendered.markdown).not.toContain("관련 통계 더 알려줘");

    expect(rendered.followups).toEqual(["관련 통계 더 알려줘"]);
    expect(rendered.sources.map((s) => s.id)).toEqual(["1", "2", "10"]);
    expect(rendered.sources[0]?.publisher).toBe("정부24");
    expect(rendered.sources[0]?.docId).toBe("web-gov24");
    expect(rendered.sources[1]?.publisher).toBe("mois.go.kr");
    expect(rendered.sources[1]?.docId).toBe("orig-2");
  });

  test("resets reducer state on envelope.reset=true (#1b)", () => {
    const reducer = createAuroraReducer();
    reducer.apply({
      kind: "checkpoint",
      cursor: 5,
      document: {
        root: "root",
        components: [{ id: "root", component: "Text", text: "old" }],
        sources: { "1": { title: "Old", url: "https://old.example.com" } },
      },
    });
    expect(reducer.current()?.components).toHaveLength(1);

    const afterBareReset = reducer.apply({ reset: true });
    expect(afterBareReset).toBeNull();
    expect(reducer.current()).toBeNull();
  });

  test("deduplicates identical source URLs across sourcesMap and inline component sources (#10)", () => {
    const rendered = renderAuroraDocument({
      root: "root",
      components: [
        {
          id: "root",
          component: "Text",
          text: "body",
          sources: [{ title: "Same Article", url: "https://news.example.com/1" }],
        },
      ],
      sources: {
        "1": { title: "Same Article", url: "https://news.example.com/1" },
      },
    });
    expect(rendered.sources).toHaveLength(1);
    expect(rendered.sources[0]?.id).toBe("1");
  });

  test("uses longer backtick fence when Code contains triple backticks and numbers TextList sequentially skipping blanks (#11)", () => {
    const rendered = renderAuroraDocument({
      root: "root",
      components: [
        { id: "root", component: "Column", children: ["c1", "l1"] },
        { id: "c1", component: "Code", language: "md", code: "```ts\nconst a = 1;\n```" },
        {
          id: "l1",
          component: "TextList",
          ordered: true,
          items: ["첫째", "   ", { text: "둘째" }],
        },
      ],
    });
    expect(rendered.markdown).toContain("````md\n```ts\nconst a = 1;\n```\n````");
    expect(rendered.markdown).toContain("1. 첫째\n2. 둘째");
  });

  test("renders Text heading variants (h1-h6), escapes Image brackets, and preserves Image link/caption (#3, #4)", () => {
    const rendered = renderAuroraDocument({
      root: "root",
      components: [
        { id: "root", component: "Column", children: ["h2", "h3", "img"] },
        { id: "h2", component: "Text", text: "주요 요약", variant: "h2" },
        { id: "h3", component: "Text", text: "현재 시세", variant: "h3" },
        {
          id: "img",
          component: "Image",
          title: "관련 이미지",
          images: [
            {
              alt: "삼전닉스 분석 [주식R]",
              caption: "한국경제TV · 삼전닉스 분석",
              link: "https://v.daum.net/v/123",
              url: "https://search4.kakaocdn.net/a.jpg",
            },
          ],
        },
      ],
    });
    expect(rendered.markdown).toContain("## 주요 요약");
    expect(rendered.markdown).toContain("### 현재 시세");
    expect(rendered.markdown).toContain(
      "[![삼전닉스 분석 \\[주식R\\]](https://search4.kakaocdn.net/a.jpg)](https://v.daum.net/v/123)",
    );
    expect(rendered.markdown).toContain("한국경제TV · 삼전닉스 분석");
  });

  test("renders Weather, Finance, and unknown structured widgets without dropping key data (#2)", () => {
    const rendered = renderAuroraDocument({
      root: "root",
      components: [
        { id: "root", component: "Column", children: ["w1", "f1", "x1"] },
        {
          id: "w1",
          component: "Weather",
          location: "서울특별시",
          temperature: 5.7,
          feelsLike: 3.6,
          condition: "cloudy",
          humidity: 64,
          windSpeed: 2.7,
          windDirection: "ne",
          uvIndex: 0,
          airQuality: {
            items: [
              { kind: "pm10", value: 5, grade: "good" },
              { kind: "pm25", value: 2, grade: "good" },
            ],
          },
        },
        {
          id: "f1",
          component: "Finance",
          name: "삼성전자",
          code: "005930",
          market: "KOSPI",
          price: 172000,
          change: -3500,
          changeRate: -1.99,
          unit: "원",
          observedAt: "2026-12-15",
          basis: "장종료",
          source: "다음 금융",
          sourceUrl: "https://finance.daum.net/quotes/A005930",
        },
        {
          id: "x1",
          component: "Exchange",
          title: "원/달러 환율",
          rate: 1432.5,
          currency: "USD/KRW",
        },
      ],
    });

    expect(rendered.markdown).toContain("서울특별시");
    expect(rendered.markdown).toContain("5.7°C");
    expect(rendered.markdown).toContain("PM10 5 (good)");
    expect(rendered.markdown).toContain("PM2.5 2 (good)");

    expect(rendered.markdown).toContain("삼성전자");
    expect(rendered.markdown).toContain("005930");
    expect(rendered.markdown).toContain("172,000원");
    expect(rendered.markdown).toContain("-1.99%");
    expect(rendered.markdown).toContain("https://finance.daum.net/quotes/A005930");

    expect(rendered.markdown).toContain("원/달러 환율");
    expect(rendered.markdown).toContain("1432.5");
  });

  test("falls back to fallbackText when document is null or empty and deduplicates component sources", () => {
    const fallback = renderAuroraDocument(null, "평문 응답입니다.");
    expect(fallback.markdown).toBe("평문 응답입니다.");
    expect(fallback.sources).toEqual([]);

    const dedup = extractSources(
      [
        {
          id: "c1",
          component: "Text",
          text: "hi",
          sources: [
            { id: "1", title: "Dup", url: "https://dup.example.com" },
            { id: "1", title: "Dup", url: "https://dup.example.com" },
          ],
        },
      ],
      { "1": { title: "Dup", url: "https://dup.example.com" } },
    );
    expect(dedup).toHaveLength(1);
  });
});
