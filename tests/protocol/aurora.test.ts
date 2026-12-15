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
