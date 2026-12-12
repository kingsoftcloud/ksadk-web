import { describe, expect, it } from "vitest";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { rehypeWorkspaceFilePaths, splitWorkspaceFilePaths, WORKSPACE_FILE_PATH_RE as FILE_PATH_RE } from "../utils/workspace-file-paths.js";

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  children?: HastNode[];
  properties?: Record<string, unknown>;
}

function process(markdown: string): HastNode {
  const tree = unified()
    .use(remarkParse)
    .use(remarkRehype)
    .use(rehypeWorkspaceFilePaths)
    .runSync(unified().use(remarkParse).use(remarkRehype).parse(markdown));
  return tree as HastNode;
}

function collectAnchors(node: HastNode): Array<Record<string, unknown>> {
  const found: Array<Record<string, unknown>> = [];
  for (const child of node.children || []) {
    if (child.tagName === "a" && child.properties?.["dataWorkspaceFile"]) {
      found.push(child.properties);
    }
    found.push(...collectAnchors(child));
  }
  return found;
}

describe("rehypeWorkspaceFilePaths", () => {
  it("linkifies workspace file paths in prose", () => {
    const tree = process("文件已经创建：/Users/xiayu/studio-test/AI芯片最新消息_2026年9月.md 可以查看");
    const anchors = collectAnchors(tree);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]["dataWorkspaceFile"]).toBe(
      "/Users/xiayu/studio-test/AI芯片最新消息_2026年9月.md",
    );
  });

  it("linkifies paths inside code blocks so tool output stays clickable", () => {
    const tree = process("`cat /tmp/notes.md`");
    const anchors = collectAnchors(tree);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]["dataWorkspaceFile"]).toBe("/tmp/notes.md");
  });

  it("does not linkify plain directories without extensions", () => {
    const tree = process("请查看 /etc 目录下的配置");
    expect(collectAnchors(tree)).toHaveLength(0);
  });

  it("does not rewrite existing links", () => {
    const tree = process("[报告](/tmp/report.md)");
    const anchors = collectAnchors(tree);
    expect(anchors).toHaveLength(0);
  });

  it("handles relative workspace paths", () => {
    FILE_PATH_RE.lastIndex = 0;
    expect(FILE_PATH_RE.test("./builds/output.md")).toBe(true);
    FILE_PATH_RE.lastIndex = 0;
  });
});

describe("splitWorkspaceFilePaths", () => {
  it("splits tool log text into text and file segments", () => {
    const segments = splitWorkspaceFilePaths("文件路径: /Users/xiayu/studio-test/AI芯片最新消息_2026年9月.md 已创建");
    expect(segments.filter(s => s.type === "file")).toHaveLength(1);
    expect(segments[0].type).toBe("text");
    expect(segments.at(-1)).toEqual({ type: "text", value: " 已创建" });
  });

  it("returns a single text segment when no path appears", () => {
    const segments = splitWorkspaceFilePaths("命令执行完成");
    expect(segments).toEqual([{ type: "text", value: "命令执行完成" }]);
  });
});

describe("download URLs and code samples", () => {
  const url = "https://files.example.invalid/bucket/report.csv?Expires=123&name=a%2Fb&Signature=fake%2Bvalue";
  const local = "/tmp/report.csv";

  it("keeps URLs intact in code spans and tool output", () => {
    expect(collectAnchors(process("`" + url + "`"))).toEqual([]);
    expect(splitWorkspaceFilePaths(url)).toEqual([{ type: "text", value: url }]);
  });

  it("leaves a fenced block literal even when it also contains a local file", () => {
    const sample = [url, local, "cat ./file.txt"].join("\n");
    const tree = process(["```text", sample, "```"].join("\n"));
    const code = tree.children?.[0]?.children?.[0];
    expect(code?.tagName).toBe("code");
    expect(code?.children).toEqual([expect.objectContaining({ type: "text", value: sample + "\n" })]);
  });

  it("keeps local previews next to network URLs, including URL query paths", () => {
    const text = url + "&next=/sub/file.csv 和 //cdn.example.invalid/file.png ";
    const mixed = text + local;
    expect(splitWorkspaceFilePaths(mixed)).toEqual([{ type: "text", value: text }, { type: "file", value: local }]);
    expect(collectAnchors(process(mixed)).map(a => a.dataWorkspaceFile)).toEqual([local]);
  });

  it("retains previews in inline code and ordinary text", () => {
    const anchors = collectAnchors(process("`cat " + local + "` 以及 ./draft.md"));
    expect(anchors.map(a => a.dataWorkspaceFile)).toEqual([local, "./draft.md"]);
  });
});
