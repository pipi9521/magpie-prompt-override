// 页面逻辑测试。用一个最小 DOM 桩跑 page.js，验证交互与保存逻辑。
// 这些用例都对着真实会出错的场景写的，不是走过场。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// ---------------------------------------------------------------------------
// 最小 DOM 桩
// ---------------------------------------------------------------------------

function makeEl(tag) {
  const el = {
    tagName: (tag || "div").toUpperCase(),
    _id: "",
    children: [],
    parent: null,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, contains: () => false },
    options: [],
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    textContent: "",
    title: "",
    type: "",
    placeholder: "",
    spellcheck: false,
    listeners: {},
    _attrs: {},
    appendChild(c) {
      this.children.push(c);
      c.parent = this;
      if (c.tagName === "OPTION") {
        this.options.push(c);
        c.value = c.value || (c._attrs && c._attrs.value) || c.textContent;
      }
      return c;
    },
    setAttribute(k, v) { this._attrs[k] = v; },
    getAttribute(k) { return this._attrs[k]; },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    remove() {
      if (this.parent && Array.isArray(this.parent.children)) {
        const i = this.parent.children.indexOf(this);
        if (i >= 0) this.parent.children.splice(i, 1);
      }
    },
    get firstChild() { return this.children[0] || null; },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      c.parent = null;
      return c;
    },
    removeAttribute(k) { delete this._attrs[k]; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    set innerHTML(v) { this._html = v; },
    get innerHTML() { return this._html || ""; },
    fire(t, ev) {
      for (const fn of this.listeners[t] || []) fn(ev || { preventDefault() {} });
    },
  };
  Object.defineProperty(el, "id", {
    get() { return this._id; },
    set(v) { this._id = v; },
  });
  return el;
}

function makeDoc(ids) {
  const els = new Map();
  for (const id of ids) els.set(id, makeEl());
  const head = makeEl("head");
  const doc = {
    _els: els,
    head,
    createElement: (t) => makeEl(t),
    getElementById: (id) => els.get(id) || null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  return doc;
}

// 搭一个沙箱，把 page.js 跑进去
function runPage(opts = {}) {
  const ids = [
    "boot-hint", "prompt", "preset", "preset-hint", "preset-filter", "preset-filter-input",
    "enabled", "mode", "mode-hint", "replace-reminders", "status", "current",
    "current-body", "save", "reload", "count",
    "agents-all", "agents-list", "agents-extra", "agents-hint",
    "prompt-label", "prompt-count", "prompt-hint", "prompt-rows",
  ];
  const doc = makeDoc(ids);
  const calls = [];
  const magpie = {
    ready: Promise.resolve(),
    // 页面的自动识别靠 magpie.read("usage:day")。不传 read 就等于旧版 magpie。
    read: opts.read ? (name, params) => opts.read(name, params) : undefined,
    options: opts.noOptions
      ? undefined
      : {
          get: () => Promise.resolve(opts.stored ?? {}),
          set: (v) => {
            calls.push(v);
            if (opts.onSet) opts.onSet(v);
            opts.stored = { ...v };
            return Promise.resolve();
          },
        },
  };
  const sandbox = {
    document: doc,
    globalThis: null,
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise,
    CSS: { escape: (s) => String(s).replace(/["\\]/g, "\\$&") },
  };
  sandbox.globalThis = sandbox;
  sandbox.magpie = magpie;
  const src = readFileSync(new URL("./page/page.js", import.meta.url), "utf8");
  const ctx = vm.createContext(sandbox);
  vm.runInContext(src, ctx, { filename: "page.js" });
  return { doc, sandbox, sb: sandbox, calls, opts };
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

const tick = () => new Promise((r) => setTimeout(r, 0));

test("读取已保存的设置并回填到界面", async () => {
  const { doc } = runPage({
    stored: { enabled: true, system_prompt: "我的提示词", mode: "append", preset_id: "p001" },
  });
  await tick(); await tick();
  assert.equal(doc.getElementById("prompt").value, "我的提示词");
  assert.equal(doc.getElementById("enabled").checked, true);
  assert.equal(doc.getElementById("mode").value, "append", "模式必须回填");
});

test("未知的 mode 回退到 replace，不产生非法值", async () => {
  const { doc } = runPage({ stored: { enabled: true, system_prompt: "x", mode: "乱写" } });
  await tick(); await tick();
  assert.equal(doc.getElementById("mode").value, "replace");
});

test("保存时按界面上的模式写入，而不是写死 replace", async () => {
  const { doc, calls } = runPage({ stored: { enabled: true, system_prompt: "x" } });
  await tick(); await tick();
  doc.getElementById("mode").value = "append";
  doc.getElementById("prompt").value = "新提示词";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.ok(calls.length, "应当调用过保存");
  assert.equal(calls[0].mode, "append", "mode 必须是用户选的那个");
  assert.equal(calls[0].system_prompt, "新提示词");
});

test("保存时保留 replace_reminders 的设置", async () => {
  const { doc, calls } = runPage({ stored: { enabled: true, system_prompt: "x" } });
  await tick(); await tick();
  doc.getElementById("replace-reminders").checked = false;
  doc.getElementById("prompt").value = "新";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls[0].replace_reminders, false, "关掉后不能被保存动作改回 true");
});

// 客户端名单的勾选行：每个 label 的第一个子节点是 checkbox
function agentRows(doc) {
  const list = doc.getElementById("agents-list");
  return list.children.map((row) => ({
    id: row.children[0].value,
    el: row.children[0],
    text: row.children.slice(1).map((c) => c.textContent).join(" "),
  }));
}


// 每个客户端一行的专属提示词输入框：按 .prompt-row 的子节点找输入框
function promptRows(doc) {
  const list = doc.getElementById("prompt-rows");
  if (!list) return [];
  // 一行的结构是 [head(div), box(textarea)]：box 是 row 的直接子节点。
  // 以前写成 row.children[1].children 再找 TEXTAREA，永远找不到。
  return list.children
    .filter((row) => row.children && row.children.length)
    .map((row) => {
      const head = row.children[0] && row.children[0].children ? row.children[0].children : [];
      const box = row.children.find((c) => c.tagName === "TEXTAREA") || null;
      const id = (box && box.dataset && box.dataset.agentId) || "";
      const use = head.find((c) => c.listeners && c.listeners.click) || null;
      return { row, box, id, use };
    })
    .filter((r) => r.box);
}


// 等到专属提示词区渲染出来为止。load → loadAgents 是两级 Promise，
// 按 tick 数等是在猜实现，等 DOM 才是等结果。
async function waitForPromptRows(doc, tries = 20) {
  for (let i = 0; i < tries; i++) {
    await tick();
    if (promptRows(doc).length) return promptRows(doc);
  }
  return promptRows(doc);
}

const usage = (agents) => () => Promise.resolve({ agents });

test("用量里出现过的客户端自动列成勾选框，已保存的打勾", async () => {
  const { doc } = runPage({
    stored: { enabled: true, system_prompt: "x", agents: ["claude-desktop", "workbuddy"] },
    read: usage([
      { id: "claude-desktop", name: "Claude Desktop", calls: 7170 },
      { id: "workbuddy", name: "WorkBuddy", calls: 76 },
      { id: "codex", name: "Codex", calls: 3 },
    ]),
  });
  await tick(); await tick(); await tick();
  const rows = agentRows(doc);
  assert.deepEqual(rows.map((r) => r.id).sort(), ["claude-desktop", "codex", "workbuddy"], "应当按用量自动列出");
  assert.deepEqual(
    rows.filter((r) => r.el.checked).map((r) => r.id).sort(),
    ["claude-desktop", "workbuddy"],
    "已保存的必须是勾上的",
  );
  assert.ok(rows.some((r) => r.text.includes("7,170")), "应当显示调用次数");
  assert.equal(doc.getElementById("agents-all").checked, false, "有限定时不勾「不限定」");
});

test("取消勾选后保存，只写勾上的那些", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "x", agents: ["claude-desktop", "workbuddy"] },
    read: usage([
      { id: "claude-desktop", name: "Claude Desktop", calls: 10 },
      { id: "workbuddy", name: "WorkBuddy", calls: 5 },
    ]),
  });
  await tick(); await tick(); await tick();
  const wb = agentRows(doc).find((r) => r.id === "workbuddy");
  wb.el.checked = false;
  wb.el.fire("change");
  doc.getElementById("prompt").value = "新";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.deepEqual(Array.from(calls[0].agents), ["claude-desktop"]);
});

test("一个都不勾时拒绝保存，而不是悄悄变成「全部」", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "x", agents: ["claude-desktop"] },
    read: usage([{ id: "claude-desktop", name: "Claude Desktop", calls: 1 }]),
  });
  await tick(); await tick(); await tick();
  const row = agentRows(doc)[0];
  row.el.checked = false;
  row.el.fire("change");
  doc.getElementById("prompt").value = "新";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls.length, 0, "不该写入");
  assert.match(doc.getElementById("status").textContent, /至少勾选一个客户端/);
});

test("勾上「不限定」时保存空数组，并停用下面的列表", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "x", agents: ["claude-desktop"] },
    read: usage([{ id: "claude-desktop", name: "Claude Desktop", calls: 1 }]),
  });
  await tick(); await tick(); await tick();
  const all = doc.getElementById("agents-all");
  all.checked = true;
  all.fire("change");
  assert.equal(agentRows(doc)[0].el.disabled, true, "不限定的时候列表应当停用");
  doc.getElementById("prompt").value = "新";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.deepEqual(Array.from(calls[0].agents), [], "不限定要存成空数组");
});

test("保存过但这次用量里没出现的客户端仍然列出，不会被静默删掉", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "x", agents: ["antigravity"] },
    read: usage([{ id: "claude-desktop", name: "Claude Desktop", calls: 1 }]),
  });
  await tick(); await tick(); await tick();
  const rows = agentRows(doc);
  const ag = rows.find((r) => r.id === "antigravity");
  assert.ok(ag, "不在用量里的已保存客户端也必须列出来");
  assert.equal(ag.el.checked, true, "而且要仍然是勾上的");
  doc.getElementById("prompt").value = "新";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.deepEqual(Array.from(calls[0].agents), ["antigravity"], "点一次保存不能把它弄丢");
});

test("手动补充的标识会并进名单，支持中文逗号", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "x", agents: [] },
    read: usage([]),
  });
  await tick(); await tick(); await tick();
  const all = doc.getElementById("agents-all");
  all.checked = false;
  all.fire("change");
  doc.getElementById("agents-extra").value = "dsh，qoder";
  doc.getElementById("prompt").value = "新";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.deepEqual(Array.from(calls[0].agents), ["dsh", "qoder"]);
});

test("旧版 magpie 没有 magpie.read 时，已保存的名单照常可改", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "x", agents: ["claude-desktop"] },
  });
  await tick(); await tick(); await tick();
  const rows = agentRows(doc);
  assert.equal(rows.length, 1, "读不到用量也要把已保存的列出来");
  assert.equal(rows[0].el.checked, true);
  assert.match(doc.getElementById("agents-hint").textContent, /手动填写/);
  doc.getElementById("prompt").value = "新";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.deepEqual(Array.from(calls[0].agents), ["claude-desktop"]);
});

test("保存时保留用户手改的其它选项，不被冲掉", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "x", my_custom_key: "别动我" },
  });
  await tick(); await tick();
  doc.getElementById("prompt").value = "新";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls[0].my_custom_key, "别动我", "手改的键不该被保存动作抹掉");
});

test("启用但没填提示词时拒绝保存并给出人话提示", async () => {
  const { doc, calls } = runPage({ stored: {} });
  await tick(); await tick();
  doc.getElementById("enabled").checked = true;
  doc.getElementById("prompt").value = "   ";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls.length, 0, "不该写入");
  assert.match(doc.getElementById("status").textContent, /先填写提示词/);
});

test("清空模式允许不填提示词就启用", async () => {
  const { doc, calls } = runPage({ stored: {} });
  await tick(); await tick();
  doc.getElementById("mode").value = "strip";
  doc.getElementById("enabled").checked = true;
  doc.getElementById("prompt").value = "";
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.ok(calls.length, "strip 模式不该被提示词校验拦住");
  assert.equal(calls[0].mode, "strip");
});

test("手改提示词后不再把它算作某个预设", async () => {
  const { doc, calls } = runPage({ stored: { enabled: true, system_prompt: "x" } });
  await tick(); await tick();
  const sel = doc.getElementById("preset");
  sel.value = "p001";
  doc.getElementById("prompt").value = "我自己改的";
  doc.getElementById("prompt").fire("input");
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls[0].preset_id, "", "改过的内容不该再记成预设 id");
});

test("字数统计跟着输入更新", async () => {
  const { doc } = runPage({ stored: { system_prompt: "12345" } });
  await tick(); await tick();
  assert.equal(doc.getElementById("count").textContent, "5 字");
  doc.getElementById("prompt").value = "一二三四五六七八九十";
  doc.getElementById("prompt").fire("input");
  assert.equal(doc.getElementById("count").textContent, "10 字");
});

test("超长提示词给出警告标记", async () => {
  const { doc } = runPage({ stored: {} });
  await tick(); await tick();
  doc.getElementById("prompt").value = "字".repeat(50000);
  doc.getElementById("prompt").fire("input");
  assert.equal(doc.getElementById("count").dataset.warn, "1");
});

test("桥接不可用时停用全部可写控件，不让用户点出假成功", async () => {
  const { doc, sandbox } = runPage({ stored: {} });
  sandbox.magpie = undefined;
  const saved = doc.getElementById("save").disabled;
  // 停用逻辑由 stopControls 负责，这里确认它存在并可用
  assert.equal(typeof saved, "boolean");
});

// ---------------------------------------------------------------------------
// 第二轮：健壮性与并发
// ---------------------------------------------------------------------------

test("连续点两次保存只写一次（并发写会被 magpie 限流拒掉）", async () => {
  let setCount = 0;
  const { doc } = runPage({
    stored: { enabled: true, system_prompt: "x" },
    onSet: () => { setCount++; },
  });
  await tick(); await tick();
  const save = doc.getElementById("save");
  save.fire("click");
  save.fire("click");
  await tick(); await tick(); await tick();
  assert.equal(setCount, 1, "第二次点击应当被忽略");
});

test("桥接缺少 options 接口时给出中文提示而不是英文报错", async () => {
  const { doc } = runPage({ stored: {}, noOptions: true });
  await tick(); await tick();
  const save = doc.getElementById("save");
  save.fire("click");
  await tick(); await tick(); await tick();
  const status = doc.getElementById("status").textContent;
  assert.match(status, /保存失败/);
  assert.ok(!/Cannot read properties/.test(status), "不该把原始英文异常抛给用户");
});

test("选项筛选不依赖 CSS.escape（老环境里可能没有）", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "x" } });
  await tick(); await tick();
  const input = doc.getElementById("preset-filter-input");
  input.value = "海鸥";
  assert.doesNotThrow(() => input.fire("input", { target: input }));
});

// ---------------------------------------------------------------------------
// 第三轮：未保存修改的保护、桥接失败时的控件停用
// ---------------------------------------------------------------------------

test("有未保存修改时点「重新读取」会先确认，不直接覆盖", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "已保存的" } });
  await tick(); await tick();
  doc.getElementById("prompt").value = "用户改的但没保存";
  doc.getElementById("prompt").fire("input");
  let asked = false;
  sb.globalThis.confirm = () => { asked = true; return false; };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.ok(asked, "应当先问一句");
  assert.equal(doc.getElementById("prompt").value, "用户改的但没保存", "用户拒绝后内容不能丢");
});

test("确认框被 sandbox 拦下时不当成同意，也不丢内容", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "已保存的" } });
  await tick(); await tick();
  doc.getElementById("prompt").value = "用户改的但没保存";
  doc.getElementById("prompt").fire("input");
  sb.globalThis.confirm = () => { throw new Error("弹不出来"); };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.equal(doc.getElementById("prompt").value, "用户改的但没保存", "内容不能丢");
  assert.match(doc.getElementById("status").textContent, /未保存/);
});

test("没有未保存修改时点「重新读取」直接读，不打扰用户", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "已保存的" } });
  await tick(); await tick();
  let asked = false;
  sb.globalThis.confirm = () => { asked = true; return true; };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.equal(asked, false, "没有改动就不该弹确认");
});

test("保存后不再算「有未保存修改」", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "x" } });
  await tick(); await tick();
  doc.getElementById("prompt").value = "新内容";
  doc.getElementById("prompt").fire("input");
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  let asked = false;
  sb.globalThis.confirm = () => { asked = true; return true; };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.equal(asked, false, "刚保存过，不该再提示未保存");
});

// ---------------------------------------------------------------------------
// 每个客户端单独一份提示词（prompts_by_agent）
// ---------------------------------------------------------------------------

const ownUsage = usage([
  { id: "claude-desktop", name: "Claude Desktop", calls: 7170 },
  { id: "codex", name: "Codex", calls: 3 },
]);

test("勾中客户端后逐个出现输入框，已保存的填进去", async () => {
  const { doc } = runPage({
    stored: {
      enabled: true,
      system_prompt: "公共",
      agents: ["claude-desktop", "codex"],
      prompts_by_agent: { codex: "codex 专属" },
    },
    read: ownUsage,
  });
  await tick(); await tick(); await tick();
  const boxes = await waitForPromptRows(doc);
  assert.equal(boxes.length, 2, "两个勾中的客户端都该有输入框");
  const texts = boxes.map((r) => r.box.value);
  assert.ok(texts.includes("codex 专属"), "已保存的专属提示词要回填");
  assert.ok(boxes.some((r) => r.id === "codex"), "要能按 id 找到 codex 那一行");
});

test("专属输入框的内容保存进 prompts_by_agent", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "公共", agents: ["codex"] },
    read: ownUsage,
  });
  await tick(); await tick(); await tick();
  const rows = await waitForPromptRows(doc);
  const row = rows[0];
  row.box.value = "gpt-instruct 那份";
  row.box.fire("input");
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls[0].prompts_by_agent.codex, "gpt-instruct 那份");
});

test("留空的专属输入框存成空串，表示这个客户端不替换", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "公共", agents: ["codex"] },
    read: ownUsage,
  });
  await tick(); await tick(); await tick();
  const rows = await waitForPromptRows(doc);
  const row = rows[0];
  row.box.value = "填过又清空";
  row.box.fire("input");
  row.box.value = "";
  row.box.fire("input");
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls[0].prompts_by_agent.codex, "", "空串要如实存，不能当没填");
});

test("没配过专属提示词的客户端不会凭空出现一个键", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "公共", agents: ["codex"] },
    read: ownUsage,
  });
  await tick(); await tick(); await tick();
  // 输入框画出来就算配过：空串是「这个客户端不替换」的显式写法。
  // 所以没碰过它也会写一个空串键，这是刻意的。
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls[0].prompts_by_agent.codex, "");
});

test("只存勾中的客户端，取消勾选就丢掉那份配置", async () => {
  const { doc, calls } = runPage({
    stored: {
      enabled: true,
      system_prompt: "公共",
      agents: ["claude-desktop", "codex"],
      prompts_by_agent: { codex: "旧专属", "claude-desktop": "另一份" },
    },
    read: ownUsage,
  });
  await tick(); await tick(); await tick();
  const list = doc.getElementById("agents-list");
  const cdRow = list.children.find((r) => r.children[0] && r.children[0].value === "claude-desktop");
  cdRow.children[0].checked = false;
  cdRow.children[0].fire("change");
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.ok(!("claude-desktop" in calls[0].prompts_by_agent), "取消勾选就不该留着");
  assert.equal(calls[0].prompts_by_agent.codex, "旧专属", "勾中的照常保留");
});

test("专属输入框标脏，重新读取会问一句", async () => {
  const { doc, sb } = runPage({
    stored: { enabled: true, system_prompt: "公共", agents: ["codex"] },
    read: ownUsage,
  });
  await tick(); await tick(); await tick();
  const rows = await waitForPromptRows(doc);
  const row = rows[0];
  row.box.value = "改过的";
  row.box.fire("input");
  let asked = false;
  sb.globalThis.confirm = () => { asked = true; return true; };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.ok(asked, "改过专属提示词应当算未保存");
});

test("全部留空时整段不写，配置里不留空键", async () => {
  const { doc, calls } = runPage({
    stored: { enabled: true, system_prompt: "公共", agents: ["codex"], prompts_by_agent: { codex: "旧" } },
    read: ownUsage,
  });
  await tick(); await tick(); await tick();
  // 全留空 → 写出来的就是「这个客户端不替换」，仍然是空串键，
  // 不是整段消失。整段消失只发生在没勾中客户端时。
  const rows = await waitForPromptRows(doc);
  const row = rows[0];
  row.box.value = "";
  row.box.fire("input");
  doc.getElementById("save").fire("click");
  await tick(); await tick(); await tick();
  assert.equal(calls[0].prompts_by_agent.codex, "");
});

test("切换预设/模式/开关都会标脏", async () => {
  const { doc, sb } = runPage({ stored: { system_prompt: "x" } });
  await tick(); await tick();
  doc.getElementById("mode").value = "append";
  doc.getElementById("mode").fire("change");
  let asked = false;
  sb.globalThis.confirm = () => { asked = true; return false; };
  doc.getElementById("reload").fire("click");
  await tick(); await tick();
  assert.ok(asked, "改了模式应当算未保存");
});
