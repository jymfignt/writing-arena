const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const YAML = require("yaml");

// Exercise the shipped entry point with a small in-memory Obsidian host.
// No real vault, user settings or network access.
function host() {
  const files = new Map(), commands = new Map(), requests = [], notices = [];
  let active, modal;
  const vault = {
    getFolderByPath: () => ({}),
    async create(path, content) {
      assert.ok(!files.has(path));
      const file = Object.assign(new TFile(), { path, content, extension: "md", basename: path.split("/").pop().slice(0, -3) });
      files.set(path, file);
      return file;
    },
    getAbstractFileByPath: path => files.get(path),
    getMarkdownFiles: () => [...files.values()],
    read: async file => file.content,
    async process(file, change) { file.content = change(file.content); }
  };
  class TFile {}
  class Plugin {
    app = {
      vault, workspace: {
        getActiveFile: () => active,
        openLinkText: path => { active = files.get(path); },
        getLeavesOfType: () => []
      },
      fileManager: { trashFile: file => files.delete(file.path) }
    };
    addCommand(command) { commands.set(command.id, command.callback); }
    registerView() {}
    addRibbonIcon() {}
    addSettingTab() {}
    loadData() { return {}; }
  }
  const obsidian = {
    TFile, Plugin, Modal: class { open() { modal = this; } }, ItemView: class {}, PluginSettingTab: class {},
    Notice: class { constructor(message) { notices.push(message); } hide() {} },
    normalizePath: path => path, parseYaml: YAML.parse, stringifyYaml: YAML.stringify,
    getFrontMatterInfo(content) {
      const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
      return { exists: !!match, frontmatter: match?.[1], contentStart: match?.[0].length ?? 0 };
    }
  };
  const bundle = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve("../main.js"), "utf8"), {
    module: bundle, require(name) { assert.equal(name, "obsidian"); return obsidian; },
    async fetch(url, opts) { requests.push(opts.body); throw new Error("offline"); }
  });
  const plugin = new bundle.exports.default();
  return { plugin, vault, modal: () => modal, requests, notices, files, activate: f => { active = f; },
    run: id => commands.get(id)() };
}

const idea = { title: "起点: #1", core: "第一行\n第二行", spare: "", tone: "", characters: "",
  avoid: "", tag: "可直接写", status: "草稿" };

test("editing a card retains custom properties, manual sections and draft text", async () => {
  const { plugin, files } = host();
  await plugin.onload();
  const store = plugin.ideaStore();
  const path = await store.save(idea);
  const file = files.get(path);
  const [saved] = await store.list();
  assert.equal(saved.title, idea.title);
  assert.equal(saved.core, idea.core);
  file.content = file.content.replace("---\n", "---\naliases: [extra]\n")
    .replace("## 基调\n（待补充）", "## 基调\n手写基调")
    .replace("（待写）", "手写正文\n## 附录\n补充");
  await store.writeSection(path, "大纲", "已有大纲");
  await store.updateByPath(saved, { ...idea, core: "新设定", title: "新标题", tone: "悬疑" });
  for (const fragment of ["extra", "已有大纲", "# 新标题", "## 核心梗\n新设定", "手写基调", "手写正文\n## 附录\n补充"]) {
    assert.ok(file.content.includes(fragment), fragment);
  }
  assert.equal((await store.list())[0].created, saved.created);
  assert.notEqual(await store.save(idea), path);
  await store.remove(path);
  await assert.rejects(store.updateByPath(saved, idea), /移动或删除/);
});

test("generation respects exact headings, code fences, and literal dollar signs", async () => {
  const { plugin, vault } = host();
  await plugin.onload();
  const store = plugin.ideaStore();
  const file = await vault.create("test.md", "~~~\n## 正文\n~~~\n## 正文附录\n附录\n## 正文\n（待写）\n## 其他\n尾");
  await store.writeSection(file.path, "正文", "$& $1");
  await store.writeSection(file.path, "正文", "继续写");
  assert.match(file.content, /~~~\n## 正文\n~~~\n## 正文附录\n附录\n## 正文\n\$& \$1\n+继续写\n+## 其他\n尾/);
});

test("quiz rejects unrelated notes before any external request or write", async () => {
  const { plugin, vault, activate, run, requests } = host();
  await plugin.onload();
  plugin.settings.llmEnabled = true;
  for (const [path, content] of [["创作/脑洞库/a.md", "---\ntype: 论文研读\n---\n私人"],
    ["创作/论文研读/b.md", "非论文"], ["创作/论文研读同名/c.md", "---\ntype: 论文研读\n---\n私人"]]) {
    const file = await vault.create(path, content);
    activate(file);
    await run("paper-quiz");
    assert.equal(file.content, content);
  }
  assert.equal(requests.length, 0);
});

test("paper commands allow rapid creation and preserve answers on offline fallback", async () => {
  const { plugin, run, requests, files } = host();
  await plugin.onload();
  await run("new-paper-note");
  await run("new-paper-note");
  assert.equal(files.size, 2);
  const [first, second] = files.values();
  const original = first.content;
  await run("paper-quiz");
  assert.equal(requests.length, 0);
  assert.match(second.content, /基础概念/);
  second.content += "\n作答：我的答案";
  plugin.settings.llmEnabled = true;
  await run("paper-quiz");
  assert.equal(requests.length, 1);
  assert.equal(first.content, original);
  assert.match(second.content, /我的答案/);
  assert.equal(second.content.match(/基础概念/g).length, 2);
});

test("stale edit modal cannot overwrite newer properties and handwritten text", async () => {
  const h = host();
  await h.plugin.onload();
  const store = h.plugin.ideaStore();
  const path = await store.save(idea);
  const [card] = await store.list();
  h.plugin.openEditIdea(card);
  const file = h.files.get(path);
  file.content = file.content.replace("status: 草稿", "status: 正文") + "\n新增正文";
  const newer = file.content;
  assert.equal((await store.list())[0].status, "正文");
  await assert.rejects(h.modal().onSubmit({ ...idea, title: "旧窗口" }), /刷新/);
  assert.equal(file.content, newer);
  h.plugin.openEditIdea((await store.list())[0]);
  await h.modal().onSubmit({ ...idea, status: "正文", title: "重新编辑" });
  assert.equal((await store.list())[0].title, "重新编辑");
  assert.ok(file.content.includes("新增正文"));
});
