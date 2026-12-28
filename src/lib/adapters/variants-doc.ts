import { readFileSync } from "node:fs";

// 读 docs/provider-variants.md：每一行的编号、每节的合成样例、哪些行与小节已弃用、哪些样例标明"旧解析会失败"。
export type VariantsDoc = { rows: string[]; deprecated: string[]; samples: Record<string, unknown>; mustBreakOld: string[] };

export function readVariantsDoc(path = "docs/provider-variants.md"): VariantsDoc {
  const text = readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
  const sections = text.split(/\n(?=## \d+\. )/);
  const rows: string[] = [];
  const deprecated: string[] = [];
  const samples: Record<string, unknown> = {};
  const sampleRows: Array<{ name: string; rows: string[] }> = [];
  for (const sec of sections) {
    if (!/^## \d+\. /.test(sec)) continue;
    const head = sec.split("\n").slice(0, 6).join("\n");
    const note = /^> .*弃用.*$/m.exec(head)?.[0] ?? "";
    const range = /([A-Z]+)-(\d{2}) 到 \1-(\d{2})/.exec(note);
    const wholeSection = note !== "" && !range;
    for (const line of sec.split("\n")) {
      const m = /^\| ([A-Z]+-\d{2})([^|]*)\|/.exec(line);
      if (m && m[1]) {
        const id = m[1];
        const [prefix, num] = id.split("-") as [string, string];
        const inRange = range && prefix === range[1] && Number(num) >= Number(range[2]) && Number(num) <= Number(range[3]);
        if (wholeSection || inRange || (m[2] ?? "").includes("弃用")) deprecated.push(id);
        else rows.push(id);
      }
      const s = /^\| `([a-z0-9-]+)` \| ([^|]*)\|[^|]*\| ([^|]*)\|/.exec(line);
      if (s && s[1] && (s[3] ?? "").includes("旧解析会失败")) sampleRows.push({ name: s[1], rows: (s[2] ?? "").match(/[A-Z]+-\d{2}/g) ?? [] });
    }
    for (const block of sec.matchAll(/```json\n([\s\S]*?)\n```/g)) Object.assign(samples, JSON.parse(block[1] ?? "{}"));
  }
  const mustBreakOld = sampleRows.filter((x) => x.rows.some((r) => !deprecated.includes(r))).map((x) => x.name);
  return { rows: [...new Set(rows)], deprecated: [...new Set(deprecated)], samples, mustBreakOld: [...new Set(mustBreakOld)] };
}
