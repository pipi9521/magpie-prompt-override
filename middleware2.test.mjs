// 第二轮排查补的用例：协议识别、块内内容保全、数据形状边界、页面健壮性。
import test from "node:test";
import assert from "node:assert/strict";
import { onRequest } from "./prompt-override.middleware.js";

const P = "新提示词";
const base = (o) => ({ enabled: true, system_prompt: P, ...o });

// ---------------------------------------------------------------------------
// 协议识别
// ---------------------------------------------------------------------------

test("协议名不认识时按请求体形状判断（Chat：system 角色消息）", () => {
  const b = { messages: [{ role: "system", content: "原" }] };
  const r = onRequest(b, { protocol: "不认识的名字", options: base() });
  assert.equal(r.messages[0].content, P, "应当按 Chat 处理");
});

test("协议名不认识时按请求体形状判断（Anthropic：顶层 system 字段）", () => {
  const b = { system: "原", messages: [{ role: "user", content: "问" }] };
  const r = onRequest(b, { protocol: "不认识的名字", options: base() });
  assert.equal(r.system, P);
});

test("协议名不认识时按请求体形状判断（Responses：instructions 字段）", () => {
  const b = { instructions: "原", input: [{ role: "user", content: "问" }] };
  const r = onRequest(b, { protocol: "不认识的名字", options: base() });
  assert.equal(r.instructions, P);
});

test("协议名不认识时按请求体形状判断（Gemini：systemInstruction 字段）", () => {
  const b = { systemInstruction: { parts: [{ text: "原" }] }, contents: [] };
  const r = onRequest(b, { protocol: "不认识的名字", options: base() });
  assert.equal(r.systemInstruction.parts[0].text, P);
});

test("协议名缺失时也能工作", () => {
  const b = { messages: [{ role: "system", content: "原" }] };
  const r = onRequest(b, { options: base() });
  assert.equal(r.messages[0].content, P);
});

test("协议别名能识别（claude / google / openai-chat 等）", () => {
  const cases = [
    ["claude", { system: "原", messages: [] }, (r) => r.system],
    ["google", { systemInstruction: { parts: [{ text: "原" }] } }, (r) => r.systemInstruction.parts[0].text],
    ["openai-chat", { messages: [{ role: "system", content: "原" }] }, (r) => r.messages[0].content],
    ["anthropic-messages", { system: "原", messages: [] }, (r) => r.system],
  ];
  for (const [proto, body, get] of cases) {
    const r = onRequest(body, { protocol: proto, options: base() });
    assert.equal(get(r), P, `protocol=${proto} 应当生效`);
  }
});

test("协议名大写也能识别", () => {
  const b = { messages: [{ role: "system", content: "原" }] };
  const r = onRequest(b, { protocol: "OPENAI", options: base() });
  assert.equal(r.messages[0].content, P);
});

test("形状定不死且协议名也不认识时不改动（不硬猜）", () => {
  // 没有任何协议特征字段：没有 messages / input / contents / system
  const b = { model: "某个不认识的模型", prompt: "裸提示词" };
  const r = onRequest(b, { protocol: "也不认识", options: base() });
  assert.equal(r, undefined, "认不出来就不该动");
});

test("contents 数组是 Gemini 的形状，能被认出来", () => {
  const b = { model: "某个模型", contents: [] };
  const r = onRequest(b, { protocol: "也不认识", options: base() });
  assert.equal(r.systemInstruction.parts[0].text, P);
});

test("模型名能定协议（claude-xxx 走 Anthropic）", () => {
  const b = { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "问" }] };
  const r = onRequest(b, { options: base() });
  assert.equal(r.system, P, "应当走 Anthropic 写顶层 system");
});

// ---------------------------------------------------------------------------
// 提醒块：只删行为区块，不连块里其它内容一起删
// ---------------------------------------------------------------------------

test("块内混有重要内容时，只删行为标签，重要内容保留", () => {
  const b = {
    messages: [
      {
        role: "user",
        content: "<system-reminder>\n<tone_and_style>旧语气</tone_and_style>\n【重要】项目代号 X-42\n</system-reminder>",
      },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("X-42"), "重要内容不能丢");
  assert.ok(!u.content.includes("tone_and_style"), "行为标签要清掉");
});

test("块里只有行为标签时，整块删掉", () => {
  const b = {
    messages: [
      { role: "user", content: "<system-reminder><tone_and_style>旧语气</tone_and_style></system-reminder>" },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(!u, "只剩行为内容的块应当被删掉");
});

test("data-role 用单引号也能识别（user-context 要保留）", () => {
  const b = {
    messages: [
      { role: "user", content: "<system-reminder data-role='user-context'>\n工作目录 C:/x\n</system-reminder>" },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.ok(JSON.stringify(r.messages).includes("C:/x"), "工作目录不能丢");
});

test("data-role 不带引号也能识别", () => {
  const b = {
    messages: [
      { role: "user", content: "<system-reminder data-role=additional-data>\n附件 a.zip\n</system-reminder>" },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.ok(JSON.stringify(r.messages).includes("a.zip"));
});

test("单引号 data-role 的块里混了行为标签，标签要清但块保留", () => {
  const b = {
    messages: [
      {
        role: "user",
        content: "<system-reminder data-role='user-context'>\n工作目录 C:/x\n<tone_and_style>旧语气</tone_and_style>\n</system-reminder>",
      },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("C:/x"), "工作目录保留");
  assert.ok(!u.content.includes("tone_and_style"), "语气标签要清");
});

test("标签大小写混写也能清", () => {
  const b = {
    messages: [
      { role: "user", content: "<TONE_AND_STYLE>旧</TONE_AND_STYLE>" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.ok(!JSON.stringify(r.messages).includes("TONE_AND_STYLE"));
});

test("连续多次调用不会互相干扰（正则状态不污染）", () => {
  for (let i = 0; i < 20; i++) {
    const b = {
      messages: [
        { role: "user", content: "<system-reminder><tone_and_style>x</tone_and_style></system-reminder>" },
        { role: "assistant", content: "回" },
      ],
    };
    const r = onRequest(b, { protocol: "chat", options: base() });
    assert.ok(!JSON.stringify(r.messages).includes("tone_and_style"), `第 ${i + 1} 次没清干净`);
  }
});

test("未闭合的提醒块不吞掉后面的正常内容", () => {
  const b = {
    messages: [
      { role: "user", content: "<system-reminder>\n<tone_and_style>旧</tone_and_style>\n真问题" },
      { role: "assistant", content: "回1" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("真问题"), "后面的正常内容不能丢");
});

test("清理不会把用户的原话改写（只删标签）", () => {
  const b = {
    messages: [
      { role: "user", content: "问题原文\n<tone_and_style>x</tone_and_style>\n结尾" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("问题原文"));
  assert.ok(u.content.includes("结尾"));
});

// ---------------------------------------------------------------------------
// 各协议的数据形状
// ---------------------------------------------------------------------------

test("gemini: systemInstruction 是字符串时 append 保留原文", () => {
  const b = { systemInstruction: "原提示词", contents: [] };
  const r = onRequest(b, { protocol: "gemini", options: base({ mode: "append" }) });
  assert.equal(r.systemInstruction, "原提示词\n" + P, "append 不能把原文吃掉");
});

test("gemini: systemInstruction 是字符串时 prepend 放在前面", () => {
  const b = { systemInstruction: "原提示词", contents: [] };
  const r = onRequest(b, { protocol: "gemini", options: base({ mode: "prepend" }) });
  assert.equal(r.systemInstruction, P + "\n原提示词");
});

test("gemini: 蛇形 system_instruction 是字符串时也保留原文", () => {
  const b = { system_instruction: "原提示词", contents: [] };
  const r = onRequest(b, { protocol: "gemini", options: base({ mode: "append" }) });
  assert.equal(r.system_instruction, "原提示词\n" + P);
});

test("responses: instructions 是数组时按元素追加，不丢原内容", () => {
  const b = { instructions: ["a", "b"], input: [] };
  const r = onRequest(b, { protocol: "responses", options: base({ mode: "append" }) });
  assert.deepEqual(r.instructions, ["a", "b", P]);
});

test("responses: instructions 是数组时 replace 换成字符串", () => {
  const b = { instructions: ["a", "b"], input: [] };
  const r = onRequest(b, { protocol: "responses", options: base() });
  assert.equal(r.instructions, P);
});

test("chat: system 消息 content 是数组时保留非文本块", () => {
  const b = {
    messages: [
      {
        role: "system",
        content: [{ type: "text", text: "原" }, { type: "image_url", image_url: { url: "u" } }],
      },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  assert.equal(r.messages[0].content[0].text, P);
  assert.equal(r.messages[0].content[1].type, "image_url");
});

test("anthropic: 顶层 system 是数组时 replace 换成字符串", () => {
  const b = { system: [{ type: "text", text: "原" }], messages: [] };
  const r = onRequest(b, { protocol: "anthropic", options: base() });
  assert.equal(r.system, P);
});

// ---------------------------------------------------------------------------
// Gemini 的对话结构：文本在 contents[].parts[].text
// ---------------------------------------------------------------------------

test("gemini: contents 里的提醒块会被清理", () => {
  const b = {
    system_instruction: { parts: [{ text: "原" }] },
    contents: [
      {
        role: "user",
        parts: [{ text: "真的问题\n<system-reminder><tone_and_style>旧语气</tone_and_style></system-reminder>" }],
      },
      { role: "model", parts: [{ text: "回1" }] },
    ],
  };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  const json = JSON.stringify(r);
  assert.ok(!json.includes("tone_and_style"), "Gemini 的提醒块也要清");
  assert.ok(json.includes("真的问题"), "用户原话保留");
});

test("gemini: parts 里的文本被清空后不留空块", () => {
  const b = {
    contents: [
      { role: "user", parts: [{ text: "<system-reminder><tone_and_style>旧</tone_and_style></system-reminder>" }] },
      { role: "model", parts: [{ text: "回1" }] },
    ],
  };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  const user = r.contents.find((c) => c.role === "user");
  assert.ok(!user, "只剩提醒块的 user 内容应当被删掉");
  assert.ok(r.contents.some((c) => c.role === "model"), "model 回合要保留");
});

test("gemini: contents 里的 user-context 块要保留", () => {
  const b = {
    contents: [
      {
        role: "user",
        parts: [{ text: "<system-reminder data-role=\"user-context\">\n工作目录 C:/x\n</system-reminder>" }],
      },
      { role: "model", parts: [{ text: "回1" }] },
    ],
  };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  assert.ok(JSON.stringify(r).includes("C:/x"), "工作目录不能丢");
});

test("gemini: 非文本块（inlineData 之类）保持原样", () => {
  const b = {
    contents: [
      {
        role: "user",
        parts: [
          { text: "<system-reminder><tone_and_style>旧</tone_and_style></system-reminder>" },
          { inlineData: { mimeType: "image/png", data: "xxx" } },
        ],
      },
      { role: "model", parts: [{ text: "回" }] },
    ],
  };
  const r = onRequest(b, { protocol: "gemini", options: base() });
  const user = r.contents.find((c) => c.role === "user");
  assert.ok(user.parts.some((p) => p.inlineData), "二进制块不能丢");
});

test("responses: input 是字符串时提醒块也会被清理", () => {
  const b = {
    instructions: "原",
    input: "真的问题\n<system-reminder><tone_and_style>旧语气</tone_and_style></system-reminder>",
  };
  const r = onRequest(b, { protocol: "responses", options: base() });
  assert.ok(!r.input.includes("tone_and_style"), "字符串形态也要清");
  assert.ok(r.input.includes("真的问题"));
});

test("responses: input 是字符串时能被识别成 Responses 协议", () => {
  const b = { input: "只有字符串 input" };
  const r = onRequest(b, { protocol: "也不认识", options: base() });
  assert.ok(r, "应当被识别并处理");
  assert.equal(r.instructions, P);
});

// ---------------------------------------------------------------------------
// 性能
// ---------------------------------------------------------------------------

test("超长文本处理在合理时间内完成（不会把请求拖垮）", () => {
  const rem = "<system-reminder><tone_and_style>旧</tone_and_style></system-reminder>";
  const big = ("这是很长的用户内容。" + rem).repeat(5000);
  const b = { messages: [{ role: "user", content: big }, { role: "assistant", content: "回" }] };
  const t0 = Date.now();
  onRequest(b, { protocol: "chat", options: base() });
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, `处理 ${big.length} 字用了 ${ms}ms，太慢了`);
});

test("大量消息的处理时间是线性的", () => {
  const rem = "<system-reminder><tone_and_style>旧</tone_and_style></system-reminder>";
  const mk = (n) => {
    const msgs = [];
    for (let i = 0; i < n; i++) msgs.push({ role: i % 2 ? "assistant" : "user", content: "消息" + i });
    msgs[0].content = "问题" + rem;
    return { messages: msgs };
  };
  const t0 = Date.now();
  onRequest(mk(200), { protocol: "chat", options: base() });
  const small = Date.now() - t0;
  const t1 = Date.now();
  onRequest(mk(800), { protocol: "chat", options: base() });
  const big = Date.now() - t1;
  // 四倍消息量，耗时应远小于四倍（留出余量），不能是平方级
  assert.ok(big < small * 12 + 300, `200 条用 ${small}ms，800 条用 ${big}ms，像是平方级`);
});

test("受保护的块在 'all' 策略下也整块保留（用户资料/文件引用不能丢）", () => {
  const b = {
    messages: [
      {
        role: "user",
        content:
          '<system-reminder data-role="user-context">\n工作目录 C:/x\n<project_context>\nC:/x\n</project_context>\n</system-reminder>' +
          '<system-reminder data-role="additional-data">\n附件 a.zip\n</system-reminder>',
      },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base({ replace_reminders: "all" }) });
  const json = JSON.stringify(r);
  assert.ok(json.includes("C:/x"), "工作目录不能丢");
  assert.ok(json.includes("a.zip"), "附件引用不能丢");
});

test("受保护的块里混了行为标签：标签清掉，块保留", () => {
  const b = {
    messages: [
      {
        role: "user",
        content: '<system-reminder data-role="user-context">\nOS: win32\n<tone_and_style>旧语气</tone_and_style>\n</system-reminder>',
      },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(b, { protocol: "chat", options: base() });
  const json = JSON.stringify(r);
  assert.ok(!json.includes("tone_and_style"), "语气标签要清");
  assert.ok(json.includes("win32"), "OS 信息保留");
});

// ---------------------------------------------------------------------------
// 健壮性：改不动就放行，绝不把请求搞崩
// ---------------------------------------------------------------------------

test("请求体被冻结时原样放行，不抛异常", () => {
  const msg = Object.freeze({ role: "system", content: "原提示词" });
  const body = Object.freeze({ messages: Object.freeze([msg]) });
  let r;
  assert.doesNotThrow(() => {
    r = onRequest(body, { protocol: "chat", options: base() });
  });
  assert.equal(r, undefined, "改不动就该放行（undefined = 不替换）");
});

test("消息内容被冻结时原样放行", () => {
  const msg = Object.freeze({ role: "user", content: "<system-reminder><tone_and_style>x</tone_and_style></system-reminder>" });
  const body = { messages: [msg, { role: "assistant", content: "回" }] };
  let r;
  assert.doesNotThrow(() => {
    r = onRequest(body, { protocol: "chat", options: base() });
  });
  assert.ok(r === undefined || !JSON.stringify(r).includes("tone_and_style"), "要么放行，要么清干净，不能崩");
});

test("异常结构不会让中间件抛异常", () => {
  const cases = [
    [1, 2, 3],
    { messages: { 0: { role: "user", content: "x" } } },
    { messages: "不是数组" },
    { contents: "不是数组" },
    { input: 42 },
    { messages: [{ role: "user" }] },
    { messages: [{ role: "user", content: 123 }] },
    { messages: [{ role: "user", content: { 怪: "结构" } }] },
    { system: 42, messages: [] },
    { instructions: 42, input: [] },
    { systemInstruction: "字符串", contents: [] },
  ];
  for (const body of cases) {
    assert.doesNotThrow(() => onRequest(body, { protocol: "chat", options: base() }), `异常结构不该抛异常`);
    assert.doesNotThrow(() => onRequest(body, { protocol: "anthropic", options: base() }));
    assert.doesNotThrow(() => onRequest(body, { protocol: "responses", options: base() }));
    assert.doesNotThrow(() => onRequest(body, { protocol: "gemini", options: base() }));
  }
});

test("消息数组里有 null 元素不会崩", () => {
  const body = { messages: [null, { role: "user", content: "问题" }] };
  let r;
  assert.doesNotThrow(() => {
    r = onRequest(body, { protocol: "chat", options: base() });
  });
  assert.ok(r, "应当正常处理");
});

test("content 数组里有 null 元素不会崩", () => {
  const body = { messages: [{ role: "user", content: [null, { type: "text", text: "问题" }] }] };
  let r;
  assert.doesNotThrow(() => {
    r = onRequest(body, { protocol: "chat", options: base() });
  });
  assert.ok(r, "应当正常处理");
});

// ---------------------------------------------------------------------------
// 标签写错时的降级
// ---------------------------------------------------------------------------

test("行为标签没闭合时旧规则不会留在正文里", () => {
  const body = {
    messages: [
      { role: "user", content: "<tone_and_style>旧语气规则" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u === undefined || !u.content.includes("tone_and_style"), "未闭合时旧规则也不该留下");
});

test("未闭合标签只清到空行，用户的问题保留", () => {
  const body = {
    messages: [
      { role: "user", content: "<tone_and_style>旧规则\n\n这是我的真问题" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u, "消息不该被删");
  assert.ok(u.content.includes("这是我的真问题"), "用户的真问题必须保留");
  assert.ok(!u.content.includes("tone_and_style"), "旧规则要清掉");
});

test("自闭合的行为标签会被清掉", () => {
  const body = {
    messages: [
      { role: "user", content: "<tone_and_style/>真问题" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  const u = r.messages.find((m) => m.role === "user");
  assert.ok(u.content.includes("真问题"));
  assert.ok(!u.content.includes("tone_and_style"));
});

test("标签带属性时照样能清", () => {
  const body = {
    messages: [
      { role: "user", content: '<tone_and_style lang="zh">旧</tone_and_style>' },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  assert.ok(!JSON.stringify(r).includes("tone_and_style"));
});

// ---------------------------------------------------------------------------
// 客户端白名单（agents）
// ---------------------------------------------------------------------------

const anth = () => ({ system: "原", messages: [{ role: "user", content: "问" }] });

test("没配 agents 时对所有客户端生效", () => {
  const b = anth();
  const r = onRequest(b, { protocol: "anthropic", options: base() });
  assert.equal(r.system, P);
});

test("agents 名单内：caller.agent 命中就替换", () => {
  const b = anth();
  const r = onRequest(b, {
    protocol: "anthropic",
    caller: { agent: "claude-desktop", name: "x", via: [] },
    options: base({ agents: ["claude-desktop", "workbuddy"] }),
  });
  assert.equal(r.system, P);
});

test("agents 名单外：原样返回，不改请求", () => {
  const b = anth();
  const r = onRequest(b, {
    protocol: "anthropic",
    caller: { agent: "codex" },
    options: base({ agents: ["claude-desktop"] }),
  });
  assert.equal(r, undefined, "不在名单里就不该返回新 body");
  assert.equal(b.system, "原", "原 body 不能被改动");
});

test("没有 caller 时退回 ctx.agent", () => {
  const b = anth();
  const r = onRequest(b, {
    protocol: "anthropic",
    agent: "workbuddy",
    options: base({ agents: ["workbuddy"] }),
  });
  assert.equal(r.system, P);
});

test("转发来的请求看 caller.agent，不看本跳的 ctx.agent", () => {
  const b = anth();
  const r = onRequest(b, {
    protocol: "anthropic",
    agent: "magpie", // 本跳发送者是另一个 magpie
    caller: { agent: "antigravity", name: "agy", via: ["别的电脑"] },
    options: base({ agents: ["antigravity"] }),
  });
  assert.equal(r.system, P, "应当认出最初那个客户端");
});

test("认不出客户端时不替换（白名单语义）", () => {
  const b = anth();
  const r = onRequest(b, {
    protocol: "anthropic",
    options: base({ agents: ["claude-desktop"] }),
  });
  assert.equal(r, undefined, "不知道是谁就不该动");
});

test("agents 写成逗号分隔的字符串也认", () => {
  const b = anth();
  const r = onRequest(b, {
    protocol: "anthropic",
    caller: { agent: "workbuddy" },
    options: base({ agents: "claude-desktop, workbuddy" }),
  });
  assert.equal(r.system, P);
});

test("客户端标识的大小写与空白不影响匹配", () => {
  const b = anth();
  const r = onRequest(b, {
    protocol: "anthropic",
    caller: { agent: " Claude-Desktop " },
    options: base({ agents: ["claude-desktop"] }),
  });
  assert.equal(r.system, P);
});

test("agents 是空数组时等于不限定", () => {
  const b = anth();
  const r = onRequest(b, {
    protocol: "anthropic",
    caller: { agent: "codex" },
    options: base({ agents: [] }),
  });
  assert.equal(r.system, P, "空名单不该把所有客户端都挡掉");
});

test("不在名单里的客户端连提醒块都不动", () => {
  const b = {
    messages: [
      { role: "user", content: "<system-reminder><tone_and_style>旧语气</tone_and_style></system-reminder>正文" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(b, {
    protocol: "chat",
    caller: { agent: "codex" },
    options: base({ agents: ["workbuddy"] }),
  });
  assert.equal(r, undefined);
  assert.ok(JSON.stringify(b).includes("tone_and_style"), "不该被清掉");
});

// ---------------------------------------------------------------------------
// WorkBuddy 5.12 起的提醒块（2026-12-07 对着 5.12.3 的包核对过）
//
// 客户端包里已经没有 product_identity / tone_and_style 了；新增的是
// team-project-context，装着项目工具说明书。这类块整块保留。
// ---------------------------------------------------------------------------

const WB_PROJECT_BLOCK = [
  '<system-reminder data-role="team-project-context">',
  "You are working within a project. The project may have shared files/assets, members, todos/tasks, and messages.",
  "<project-tool-routing>Select tools by the user's actual intent: - Project shared files: use `tdrive.*`</project-tool-routing>",
  "The following are instructions set by the project owner. You MUST follow these instructions at all times during this conversation.",
  "</system-reminder>",
].join("\n");

test("team-project-context 整块保留（replace 模式）", () => {
  const body = {
    messages: [
      { role: "user", content: WB_PROJECT_BLOCK + "\n\n帮我看看项目文件" },
      { role: "assistant", content: "好" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  const text = r.messages.find((m) => m.role === "user").content;
  assert.ok(text.includes("team-project-context"), "块本身不能被删");
  assert.ok(text.includes("project-tool-routing"), "工具路由说明书要留着");
  assert.ok(text.includes("MUST follow these instructions"), "项目指令要留着");
});

test("team-project-context 在 all 策略下也整块保留", () => {
  const body = {
    messages: [
      { role: "user", content: WB_PROJECT_BLOCK + "\n\n正文" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base({ replace_reminders: "all" }) });
  assert.ok(r.messages.find((m) => m.role === "user").content.includes("project-tool-routing"), "all 也不该删工具说明书");
});

test("team-project-context 里的行为标签照样清，但块和说明书留下", () => {
  const body = {
    messages: [
      {
        role: "user",
        content:
          '<system-reminder data-role="team-project-context">' +
          "<tone_and_style>旧语气</tone_and_style>" +
          "<project-tool-routing>用 tdrive</project-tool-routing>" +
          "</system-reminder>正文",
      },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  const text = r.messages.find((m) => m.role === "user").content;
  assert.ok(!text.includes("tone_and_style"), "行为标签要清掉");
  assert.ok(text.includes("team-project-routing") || text.includes("project-tool-routing"), "说明书要留");
  assert.ok(text.includes("team-project-context"), "块外壳要留");
});

test("debug 打开时日志里带提醒块骨架（不含内容）", () => {
  const logs = [];
  const orig = console.error;
  console.error = (s) => logs.push(String(s));
  try {
    const body = {
      messages: [
        { role: "user", content: WB_PROJECT_BLOCK + "\n\n这是用户正文，不该出现在日志里" },
        { role: "assistant", content: "回" },
      ],
    };
    onRequest(body, {
      protocol: "chat",
      agent: "workbuddy",
      options: base({ debug: true }),
    });
  } finally {
    console.error = orig;
  }
  assert.ok(logs.length, "应当写一行日志");
  const line = logs.join("\n");
  assert.ok(line.includes("who=workbuddy"));
  assert.ok(line.includes("team-project-context"), "骨架里要有 data-role");
  assert.ok(!line.includes("这是用户正文"), "不能把用户内容写进日志");
});

// ---------------------------------------------------------------------------
// WorkBuddy 5.13.1 的新形状（2026-12-11 对着 5.13.1 的包核对过）
//
// 模板与 5.12.3 一致，36 段裸标签照旧；新增 mode_transition_reminder 的
// role="current-context" 块与 capability_constraints 能力说明。两者都不是
// 行为类标签，replace 模式下必须原样保留。
// ---------------------------------------------------------------------------

const WB513_MODE_BLOCK = [
  '<system-reminder data-role="current-context">',
  "<mode_notice>",
  'The earlier Ask/Work mode reminder in this conversation no longer applies.',
  'Your current mode is "craft"; follow the current mode\'s rules from the system prompt.',
  "</mode_notice>",
  "</system-reminder>",
].join("\n");

test("5.13.1 的 current-context 块（mode_notice）replace 模式下原样保留", () => {
  const body = {
    messages: [
      { role: "user", content: WB513_MODE_BLOCK + "\n\n<user_query>继续干活</user_query>" },
      { role: "assistant", content: "好" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  const t = userText(r);
  assert.ok(t.includes("current-context"), "块外壳要留");
  assert.ok(t.includes("<mode_notice>"), "模式提醒要留");
  assert.ok(t.includes("follow the current mode"), "提醒正文要留");
});

test("5.13.1 的 current-context 块在 all 策略下也保留", () => {
  const body = {
    messages: [
      { role: "user", content: WB513_MODE_BLOCK + "\n\n正文" },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base({ replace_reminders: "all" }) });
  assert.ok(userText(r).includes("mode_notice"), "all 也不该删模式提醒");
});

test("capability_constraints 能力说明不在清理清单里，保留", () => {
  const body = {
    messages: [
      {
        role: "user",
        content:
          "<capability_constraints>IMPORTANT: 当前产品不支持视频生成。</capability_constraints>" +
          "\n\n<content_policy>旧策略</content_policy>" +
          "\n\n<user_query>生成个视频</user_query>",
      },
      { role: "assistant", content: "回" },
    ],
  };
  const r = onRequest(body, { protocol: "chat", options: base() });
  const t = userText(r);
  assert.ok(t.includes("capability_constraints"), "能力说明要留");
  assert.ok(!t.includes("content_policy"), "行为分段照清");
});

// ---------------------------------------------------------------------------
// WorkBuddy 5.12 起的裸标签分段（2026-12-07 实机抓到 36 段，无 data-role）
// ---------------------------------------------------------------------------

const WB5 = [
  "<user_query>帮我把这个文件改一下</user_query>",
  "<content_policy>不要输出有害内容</content_policy>",
  "<working_modes>先规划再动手</working_modes>",
  "<final_answer_instructions>用中文回答，结尾加总结</final_answer_instructions>",
  "<tool_use>调用工具时按 JSON 传参</tool_use>",
  "<search_routing>需要搜索时用 web_search</search_routing>",
].join("\n");

const userText = (r) => r.messages.find((m) => m.role === "user").content;

test("默认清掉行为类分段，保留用户提问与工具路由", () => {
  const r = onRequest(
    { messages: [{ role: "user", content: WB5 }, { role: "assistant", content: "好" }] },
    { protocol: "chat", options: base() },
  );
  const t = userText(r);
  assert.ok(t.includes("<user_query>"), "用户提问必须留着");
  assert.ok(t.includes("<tool_use>"), "工具用法要留着");
  assert.ok(t.includes("<search_routing>"), "搜索路由要留着");
  assert.ok(!t.includes("content_policy"), "内容策略要清掉");
  assert.ok(!t.includes("working_modes"), "工作模式要清掉");
  assert.ok(!t.includes("final_answer_instructions"), "回答格式要清掉");
});

test("strip_tags 可以自定义，覆盖默认清单", () => {
  const r = onRequest(
    { messages: [{ role: "user", content: WB5 }, { role: "assistant", content: "好" }] },
    { protocol: "chat", options: base({ strip_tags: ["working_modes"] }) },
  );
  const t = userText(r);
  assert.ok(!t.includes("working_modes"), "指定的要清");
  assert.ok(t.includes("content_policy"), "没指定的不动");
});

test("strip_tags 给空数组等于关掉这段清理", () => {
  const r = onRequest(
    { messages: [{ role: "user", content: WB5 }, { role: "assistant", content: "好" }] },
    { protocol: "chat", options: base({ strip_tags: [] }) },
  );
  assert.ok(userText(r).includes("content_policy"), "空清单不该删任何分段");
});

test("append 模式不动 user 消息里的分段", () => {
  const r = onRequest(
    { messages: [{ role: "system", content: "原" }, { role: "user", content: WB5 }] },
    { protocol: "chat", options: base({ mode: "append" }) },
  );
  assert.ok(userText(r).includes("content_policy"), "append 只加不改");
});

test("没闭合的分段也能清掉", () => {
  const raw = "<user_query>问</user_query>\n<content_policy>没有结束标签的一段\n\n这是正文";
  const r = onRequest(
    { messages: [{ role: "user", content: raw }, { role: "assistant", content: "好" }] },
    { protocol: "chat", options: base() },
  );
  const t = userText(r);
  assert.ok(!t.includes("content_policy"), "没闭合也要清");
  assert.ok(t.includes("这是正文"), "空行之后的正文不能被误删");
});

test("清完分段后消息不会变成空的（否则上游 400）", () => {
  const r = onRequest(
    { messages: [{ role: "user", content: "<content_policy>只有这一段</content_policy>" }] },
    { protocol: "chat", options: base() },
  );
  const msgs = r.messages.filter((m) => m.role !== "system");
  assert.ok(msgs.length >= 1, "不能把唯一的用户消息删没");
});

// ---------------------------------------------------------------------------
// strip_tags_by_agent：按客户端分别给清理清单
// ---------------------------------------------------------------------------

const wbBody = () => ({
  messages: [{ role: "user", content: WB5 }, { role: "assistant", content: "好" }],
});

test("命中 by_agent 时只按该客户端的清单清", () => {
  const r = onRequest(wbBody(), {
    protocol: "chat",
    caller: { agent: "workbuddy" },
    options: base({ strip_tags: [], strip_tags_by_agent: { workbuddy: ["working_modes"] } }),
  });
  const t = userText(r);
  assert.ok(!t.includes("working_modes"), "清单里的要清");
  assert.ok(t.includes("content_policy"), "清单外的不能动");
});

test("没命中 by_agent 时回落到 strip_tags", () => {
  const r = onRequest(wbBody(), {
    protocol: "chat",
    caller: { agent: "claude-desktop" },
    options: base({ strip_tags: ["content_policy"], strip_tags_by_agent: { workbuddy: ["working_modes"] } }),
  });
  const t = userText(r);
  assert.ok(!t.includes("content_policy"), "回落清单生效");
  assert.ok(t.includes("working_modes"), "别的客户端那份不该串过来");
});

test("by_agent 里给空数组 = 这个客户端一段都不清", () => {
  const r = onRequest(wbBody(), {
    protocol: "chat",
    caller: { agent: "claude-desktop" },
    options: base({ strip_tags: ["content_policy"], strip_tags_by_agent: { "claude-desktop": [] } }),
  });
  assert.ok(userText(r).includes("content_policy"), "空数组要盖掉公共清单");
});

test("客户端标识大小写不影响匹配", () => {
  const r = onRequest(wbBody(), {
    protocol: "chat",
    caller: { agent: "WorkBuddy" },
    options: base({ strip_tags: [], strip_tags_by_agent: { workbuddy: ["content_policy"] } }),
  });
  assert.ok(!userText(r).includes("content_policy"));
});

test("by_agent 的值不是数组时回落到 strip_tags", () => {
  const r = onRequest(wbBody(), {
    protocol: "chat",
    caller: { agent: "workbuddy" },
    options: base({ strip_tags: ["content_policy"], strip_tags_by_agent: { workbuddy: "写错了" } }),
  });
  assert.ok(!userText(r).includes("content_policy"), "写错了就按公共清单来");
});

// ---------------------------------------------------------------------------
// prompts_by_agent：按客户端给独立的提示词
// ---------------------------------------------------------------------------

const anth2 = () => ({ system: "原", messages: [{ role: "user", content: "问" }] });
const AGENTS2 = ["claude-desktop", "workbuddy", "codex"];

test("命中 prompts_by_agent 时该客户端用自己的提示词", () => {
  const r = onRequest(anth2(), {
    protocol: "anthropic",
    caller: { agent: "codex" },
    options: base({ system_prompt: "公共", prompts_by_agent: { codex: "给 codex 的那份" } }),
  });
  assert.equal(r.system, "给 codex 的那份");
});

test("没命中的客户端仍用公共提示词", () => {
  const r = onRequest(anth2(), {
    protocol: "anthropic",
    caller: { agent: "claude-desktop" },
    options: base({ system_prompt: "公共", prompts_by_agent: { codex: "专属" } }),
  });
  assert.equal(r.system, "公共");
});

test("专属提示词是空字符串时，这个客户端不替换", () => {
  const b = anth2();
  const r = onRequest(b, {
    protocol: "anthropic",
    caller: { agent: "codex" },
    options: base({ system_prompt: "公共", prompts_by_agent: { codex: "" } }),
  });
  assert.equal(r, undefined, "空串应当盖掉公共提示词");
  assert.equal(b.system, "原");
});

test("对象形式可以单独覆盖 mode", () => {
  const r = onRequest(
    { messages: [{ role: "system", content: "原" }, { role: "user", content: "问" }] },
    {
      protocol: "chat",
      caller: { agent: "codex" },
      options: base({ mode: "replace", prompts_by_agent: { codex: { system_prompt: "专属", mode: "append" } } }),
    },
  );
  const first = r.messages.find((m) => m.role === "system");
  assert.ok(first.content.includes("原"), "append 模式下原提示词要留着");
  assert.ok(first.content.includes("专属"));
});

test("键大小写不敏感", () => {
  const r = onRequest(anth2(), {
    protocol: "anthropic",
    caller: { agent: "Codex" },
    options: base({ prompts_by_agent: { codex: "专属" } }),
  });
  assert.equal(r.system, "专属");
});

test("值不是字符串也不是对象时，回落到公共提示词", () => {
  const r = onRequest(anth2(), {
    protocol: "anthropic",
    caller: { agent: "codex" },
    options: base({ system_prompt: "公共", prompts_by_agent: { codex: 42 } }),
  });
  assert.equal(r.system, "公共");
});

test("prompts_by_agent 里空字符串也能表达「这个客户端不改」", () => {
  const r = onRequest(anth2(), {
    protocol: "anthropic",
    caller: { agent: "workbuddy" },
    options: base({ system_prompt: "公共", prompts_by_agent: { workbuddy: "" } }),
  });
  assert.equal(r, undefined);
});
