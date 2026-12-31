import { normalizePath, getFrontMatterInfo, parseYaml, stringifyYaml, Vault, TFile, FileManager } from "obsidian";
import type { Idea } from "../types";

/** Use Obsidian's YAML parser so quoted and multiline fields round-trip. */
export function metadata(content: string): Record<string, unknown> {
  const info = getFrontMatterInfo(content);
  if (!info.exists) return {};
  const data = parseYaml(info.frontmatter);
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  return data;
}

function noteWithMetadata(data: Record<string, unknown>, body: string): string {
  return "---\n" + stringifyYaml(data).trimEnd() + "\n---\n" + body;
}

// Inspect full headings outside YAML and fenced code. Only replace known
// template placeholders. A second generation must never erase a draft.
export function addSection(content: string, heading: string, body: string): string {
  const start = getFrontMatterInfo(content).contentStart;
  const lines = content.slice(start).split(/\r?\n/);
  let fence = "";
  let found = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close?.[1].startsWith(fence)) fence = "";
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (open) { fence = open[1]; continue; }
    if (found >= 0 && /^ {0,3}#{1,2}\s/.test(line)) { end = i; break; }
    if (line.trimEnd() === "## " + heading) found = i;
  }
  if (fence) throw new Error("请先关闭笔记中未结束的代码块");
  if (found < 0) return content + "\n\n## " + heading + "\n\n" + body.trim() + "\n";
  let first = found + 1;
  while (first < end && !lines[first].trim()) first++;
  const placeholder = ["（待生成）", "（待写）", "（可调用命令「为当前论文笔记生成自测题」由 LLM 出题）"].includes(lines[first]);
  if (placeholder) lines.splice(first, 1, body.trim());
  else lines.splice(end, 0, "", body.trim(), "");
  return content.slice(0, start) + lines.join(content.includes("\r\n") ? "\r\n" : "\n");
}

function readCard(file: TFile, fm: Record<string, unknown>): Idea {
  const field = (key: string) => String(fm[key] ?? "");
  return {
    path: file.path,
    title: field("title") || file.basename,
    core: field("core"),
    characters: field("characters"),
    tone: field("tone"),
    tag: field("tag"),
    spare: field("spare"),
    avoid: field("avoid"),
    status: fm.status === "正文" || fm.status === "大纲" ? fm.status : "草稿",
    created: field("created"),
  };
}

function sanitizeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|#[\]]/g, "")
    .trim()
    .slice(0, 50) || "未命名脑洞";
}

function today(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export class IdeaStore {
  constructor(
    private vault: Vault,
    private fileManager: FileManager,
    private folder: string,
  ) {}

  /** 读取脑洞库下全部笔记，解析为 Idea 列表 */
  async list(): Promise<Idea[]> {
    const folder = normalizePath(this.folder);
    const files = this.vault
      .getMarkdownFiles()
      .filter((f) => f.path.startsWith(folder + "/"));

    const ideas: Idea[] = [];
    for (const file of files) {
      const content = await this.vault.read(file);
      let fm: Record<string, unknown>;
      try { fm = metadata(content); } catch { continue; }
      if (fm.type === "论文研读") continue;
      ideas.push(readCard(file, fm));
    }
    ideas.sort((a, b) => b.created.localeCompare(a.created));
    return ideas;
  }

  /** 新建脑洞笔记；返回保存后的路径 */
  async save(input: Omit<Idea, "path" | "created">): Promise<string> {
    const folder = normalizePath(this.folder);
    if (!this.vault.getFolderByPath(folder)) {
      await this.vault.createFolder(folder);
    }

    const base = sanitizeFileName(input.title);
    let path = normalizePath(`${folder}/${base}.md`);
    let counter = 2;
    while (this.vault.getAbstractFileByPath(path)) {
      path = normalizePath(`${folder}/${base}-${counter}.md`);
      counter += 1;
    }

    const created = today();
    await this.vault.create(path, noteWithMetadata(
      this.toFrontmatter(input, created), this.renderBody({ ...input, created }),
    ));
    return path;
  }

  /** 按路径更新已有脑洞的元数据与正文区块（不改 path） */
  async updateByPath(original: Idea, input: Omit<Idea, "path" | "created">): Promise<void> {
    const file = this.vault.getAbstractFileByPath(original.path);
    if (!(file instanceof TFile)) throw new Error("笔记已移动或删除，请刷新脑洞库");
    await this.vault.process(file, (content) => {
      const fm = metadata(content);
      if (fm.type === "论文研读") throw new Error("无法将论文作为脑洞保存");
      // Check the latest values inside the atomic write, not when opening the form.
      const current = readCard(file, fm);
      for (const key of Object.keys(input) as (keyof typeof input)[]) {
        if (current[key] !== original[key]) {
          throw new Error("笔记属性已变化，未覆盖。请复制未保存的修改，刷新脑洞库后重新编辑。");
        }
      }
      let body = content.slice(getFrontMatterInfo(content).contentStart);
      const oldTitle = "# " + (fm.title ?? file.basename);
      if (body.startsWith(oldTitle + "\n") || body.startsWith(oldTitle + "\r\n")) {
        body = "# " + input.title + body.slice(oldTitle.length);
      }
      // Keep handwritten changes. Update only exact, unmodified template mirrors.
      const fields = { core: "核心梗", characters: "出场人物", tone: "基调", spare: "碎片情节", avoid: "避雷" } as const;
      const eol = body.includes("\r\n") ? "\r\n" : "\n";
      const keys = Object.keys(fields) as (keyof typeof fields)[];
      for (const key of keys) {
        const heading = "## " + fields[key] + eol;
        const previous = String(fm[key] || "（待补充）").replace(/\r?\n/g, eol);
        const mirror = eol + heading + previous + eol + eol + "## ";
        const at = body.indexOf(mirror);
        if (at < 0 || !Object.prototype.hasOwnProperty.call(fm, key) || fm[key] === input[key]) continue;
        const from = at + eol.length + heading.length;
        body = body.slice(0, from) + (input[key] || "（待补充）").replace(/\r?\n/g, eol) +
          body.slice(from + previous.length);
      }
      return noteWithMetadata({ ...fm, ...input, created: fm.created || today() }, body);
    });
  }

  async remove(path: string): Promise<void> {
    const file = this.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) await this.fileManager.trashFile(file);
  }

  /** 把 AI 生成的结果写入指定区块（原子修改，不丢失光标与折叠状态） */
  async writeSection(path: string, heading: string, body: string): Promise<void> {
    const file = this.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error("笔记已移动或删除");
    await this.vault.process(file, (content) => addSection(content, heading, body));
  }

  private toFrontmatter(
    input: Omit<Idea, "path" | "created">,
    created: string,
  ): Record<string, string> {
    return {
      title: input.title,
      core: input.core,
      characters: input.characters,
      tone: input.tone,
      tag: input.tag,
      spare: input.spare,
      avoid: input.avoid,
      status: input.status,
      created,
    };
  }

  private renderBody(idea: Omit<Idea, "path">): string {
    return [
      `# ${idea.title}`,
      "",
      "## 核心梗",
      idea.core || "（待补充）",
      "",
      "## 出场人物",
      idea.characters || "（待补充）",
      "",
      "## 基调",
      idea.tone || "（待补充）",
      "",
      "## 碎片情节",
      idea.spare || "（待补充）",
      "",
      "## 避雷",
      idea.avoid || "（待补充）",
      "",
      "## 拓展思路",
      "（待生成）",
      "",
      "## 大纲",
      "（待生成）",
      "",
      "## 正文",
      "（待写）",
      "",
    ].join("\n");
  }
}
