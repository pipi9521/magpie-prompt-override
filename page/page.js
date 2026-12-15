// 插件页：读写本插件在 plugins.json 里的选项。页面在 sandbox 里，
// 碰不到网络也碰不到 magpie 的接口，一切都经 bridge 转给窗口。
//
// 这里只有两样东西：提示词本身，和怎么处理原来的提示词。不分 Agent、
// 不分模型——网关级就是只要请求过网关，一律换成这一段。
const $ = (id) => document.getElementById(id);
let presets = Array.isArray(globalThis.PROMPT_PRESETS) ? globalThis.PROMPT_PRESETS : [];
let presetsReady = presets.length > 0;
let lastOptions = null;
let customDraft = "";
let currentPreset = "";
let presetFilter = "";
// 保存进行中。防止连点造成并发写入。
let saving = false;
// 用户改过界面但还没保存。用来在「重新读取」前提醒一句。
let dirty = false;
// 按 id 索引的人格表。筛选时每次都 find 一遍是 O(n²)，
// 40 个人格 × 40 个选项 = 1600 次比较，其中还夹着超长字符串比较。
let presetById = new Map();

function setupPresets() {
  const groups = new Map();
  presetById = new Map();
  for (const preset of presets) {
    if (!preset || typeof preset.id !== "string" || typeof preset.text !== "string") continue;
    presetById.set(preset.id, preset);
    const groupName = typeof preset.group === "string" ? preset.group : "其他";
    if (!groups.has(groupName)) {
      const group = document.createElement("optgroup");
      group.label = groupName;
      $("preset").appendChild(group);
      groups.set(groupName, group);
    }
    const option = document.createElement("option");
    option.value = preset.id;
    option.textContent = preset.name;
    groups.get(groupName).appendChild(option);
  }
}

// 人格库有 660 KB，不能挡在“向窗口报到”前面：报到晚了，Magpie 会判定
// 页面首次绘制没有回应，直接显示“此页面已停止工作”。所以先报到，
// 人格库之后再异步加载，失败就重试两次，仍不行就让用户手动填写。
function loadPresets(attempt = 0) {
  addScript("presets.js" + (attempt ? "?retry=" + attempt : ""), PRESET_TIMEOUT_MS).then((ok) => {
    // 脚本即使被判定超时，也可能稍后才真正执行完。
    // 这时数据其实已经到位，不必再重试一遍 660 KB。
    if (Array.isArray(globalThis.PROMPT_PRESETS) && globalThis.PROMPT_PRESETS.length) {
      applyPresets(globalThis.PROMPT_PRESETS);
      return;
    }
    if (attempt < 2) { loadPresets(attempt + 1); return; }
    presetHint("人格列表没有加载成功，可以继续手动填写提示词。");
  });
}

function presetHint(text) {
  const el = $("preset-hint");
  if (el) el.textContent = text;
}

function applyPresets(list) {
  if (presetsReady || !Array.isArray(list) || !list.length) return;
  presets = list;
  presetsReady = true;
  setupPresets();
  presetHint("选择后会填入下方，可继续编辑；点击「保存设置」后生效。");
  applyPresetFilter();
  if (lastOptions) selectPresetFor(lastOptions);
}

// 按关键字过滤人格列表。40 个条目用滚动找太费事，输两个字就能筛。
//
// 不用 <option hidden>：各浏览器对隐藏选项的支持不一致，
// Chromium 会把隐藏的选项照样列出来，用户看到「筛选没生效」。
// 改成直接改 display + disabled，两个属性各浏览器都认。
function applyPresetFilter() {
  const sel = $("preset");
  if (!sel) return;
  const q = presetFilter.trim().toLowerCase();
  // 先记住当前选中项，筛完还要保持它可见
  const keep = sel.value;
  let shown = 0;
  for (const opt of sel.options) {
    if (!opt.value) {
      opt.style.display = "";
      opt.disabled = false;
      continue;
    }
    const preset = presetById.get(opt.value);
    const hit = !q || (preset && (preset.name + " " + preset.id + " " + (preset.group || "")).toLowerCase().includes(q));
    opt.style.display = hit ? "" : "none";
    opt.disabled = !hit;
    if (hit) shown++;
  }
  // 选中项被筛掉了就把选择清空，别让下拉框显示一个看不见的选项
  if (keep) {
    let stillThere = false;
    for (const opt of sel.options) {
      if (opt.value === keep && !opt.disabled) { stillThere = true; break; }
    }
    if (stillThere) sel.value = keep;
    else sel.value = "";
  }
  const filterBox = $("preset-filter");
  if (filterBox && q) {
    filterBox.textContent = shown ? `匹配 ${shown} 个人格` : "没有匹配的人格，可以直接手写提示词";
  } else if (filterBox) {
    filterBox.textContent = "";
  }
}

function findPresetById(id) {
  if (!id) return null;
  const hit = presetById.get(id);
  if (hit) return hit;
  // 索引还没建好（人格库还没到）时退回线性查找
  return presets.find((p) => p.id === id) || null;
}

function selectPresetFor(o) {
  const text = $("prompt").value;
  // 先按长度筛一遍。人格文本动辄几万字，逐个全等比较又慢又没必要。
  const byText = presets.find((p) => p.text.length === text.length && p.text === text);
  const match = findPresetById(o.preset_id) || byText;
  currentPreset = match ? match.id : "";
  $("preset").value = currentPreset;
  customDraft = currentPreset ? "" : text;
}

function choosePreset() {
  if (!currentPreset) customDraft = $("prompt").value;
  const selected = findPresetById($("preset").value);
  currentPreset = selected ? selected.id : "";
  $("prompt").value = selected ? selected.text : customDraft;
  updateCount();
}

// 桥接的调用是发消息给父窗口，等它回。如果父窗口是旧版 magpie（不认识
// options.set 这条消息），Promise 永远不返回，按钮就一直卡在"保存中"，
// 看起来像点不动。所以每个调用都要有超时，宁可报错也不无限等。
const CALL_TIMEOUT_MS = Number(globalThis.__magpieCallTimeoutMs) || 8000;

function withTimeout(promise, what) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(
        new Error(
          "窗口 " +
            CALL_TIMEOUT_MS / 1000 +
            " 秒没有回应" +
            what +
            "。多半是 magpie 版本比插件旧，或者页面是缓存的旧版：强制刷新一次（Ctrl+Shift+R），还不行就重启 magpie。",
        ),
      );
    }, CALL_TIMEOUT_MS);
    promise.then(
      (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

// 把服务端的原始错误翻成人话，翻不动的原样返回
function friendly(err) {
  const m = String((err && err.message) || err || "");
  if (/once a second|429/i.test(m)) {
    return "刚保存过一次，magpie 限制每秒只能写一次，等一秒再点。";
  }
  if (/no plugin page/i.test(m)) {
    return "magpie 不认识这个插件的页面定义，去插件列表里关掉再打开一次。";
  }
  // 桥接对象缺接口：magpie 版本比插件旧，或者 bridge.js 没加载成功
  if (/is not a function|Cannot read properties of undefined \(reading '(get|set|then)'\)/.test(m)) {
    return "页面桥接不完整，magpie 版本比插件旧或脚本没加载成功。强制刷新一次（Ctrl+Shift+R），还不行就重启 magpie。";
  }
  return m;
}

// 调用桥接接口前先确认它在。旧版 magpie 可能没有某个方法，
// 直接调用会抛 TypeError，用户看到的是没头没尾的英文报错。
//
// magpie.ready 是一个 Promise（不是方法），magpie.options.get/set 是方法。
// 这里两种都照顾到：函数就调用，不是函数就当现成的值用。
function bridgeCall(obj, method, args) {
  if (!obj) {
    throw new Error("窗口没有提供 " + method + " 接口，magpie 版本比插件旧。");
  }
  var v = obj[method];
  if (typeof v === "function") return v.apply(obj, args || []);
  if (v === undefined || v === null) {
    throw new Error("窗口没有提供 " + method + " 接口，magpie 版本比插件旧。");
  }
  return v;
}

function setStatus(text, kind) {
  const el = $("status");
  el.textContent = text || "";
  el.dataset.kind = kind || "";
}

// 字数统计。提示词是要发给模型的，太长会挤掉上下文——让人事先看见。
function updateCount() {
  const el = $("count");
  if (!el) return;
  const text = $("prompt").value || "";
  const n = text.length;
  el.textContent = n ? `${n} 字` : "";
  el.dataset.warn = n > 40000 ? "1" : "";
  el.title = n > 40000 ? "超过 4 万字，可能挤占模型的上下文空间，建议精简" : "";
}

// ---------------------------------------------------------------------------
// 客户端名单
//
// 名单不再靠手打。magpie 的插件页可以读 usage:day（package.json 的
// magpie.permissions 里声明），里面就有「哪些客户端真的发过请求」，
// 连显示名和调用次数都有。用过的自动列成勾选框，勾了就生效。
//
// 两条兜底：
//   - 旧版 magpie 没有 magpie.read，读不到就只显示已保存的那几个；
//   - 保存过、但这次没在用量里出现的客户端也照样列出来，
//     否则点一次保存就被悄悄删掉了。
// ---------------------------------------------------------------------------

let detected = []; // [{ id, name, calls, icon }] 来自 usage:day
let iconMap = {}; // usage:day 的 icons：图标名 → { src, mono }
let agentBoxes = []; // [{ id, el }] 当前渲染出来的勾选框
let promptBoxes = []; // [{ id, el }] 每个客户端的专属提示词输入框
let promptsByAgent = {}; // 当前正在编辑的 prompts_by_agent 草稿
let promptTarget = ""; // 最近一次「用上面这段」的目标客户端，界面上高亮它

// 调用次数带千位分隔，一眼能看出哪个客户端用得最多
function formatCalls(n) {
  const s = String(Math.round(Number(n) || 0));
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// 客户端图标。usage:day 给的是图标名，真正的图在 icons 里：
// mono 的单色标记要用遮罩染成文字色，彩色的直接当图片画。
// 拿不到就退回首字母的方块，总比一个空洞强。
function agentIconEl(a) {
  const el = document.createElement("span");
  el.className = "agent-icon";
  const ic = a && a.icon && iconMap ? iconMap[a.icon] : null;
  if (ic && typeof ic.src === "string" && ic.src) {
    if (ic.mono) {
      el.classList.add("mono");
      const url = 'url("' + ic.src + '")';
      if (el.style) {
        el.style.maskImage = url;
        el.style.webkitMaskImage = url;
      }
    } else {
      const img = document.createElement("img");
      img.src = ic.src;
      img.alt = "";
      el.appendChild(img);
    }
    return el;
  }
  el.classList.add("letter");
  el.textContent = String(a.name || a.id || "?").trim().slice(0, 1).toUpperCase() || "?";
  return el;
}

function updateAgentsCount() {
  const el = $("agents-count");
  if (!el) return;
  const all = $("agents-all");
  if (all && all.checked) {
    el.textContent = "不限定";
    return;
  }
  const n = agentBoxes.filter((b) => b.el.checked).length;
  el.textContent = n ? "已选 " + n + " 个" : "未选择";
}

function parseAgents(text) {
  return String(text || "")
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function uniqueStrings(list) {
  const out = [];
  for (const s of list) {
    if (typeof s === "string" && s && !out.includes(s)) out.push(s);
  }
  return out;
}

function setAgentsHint(text) {
  const el = $("agents-hint");
  if (el) el.textContent = text || "";
}

// ---------------------------------------------------------------------------
// 每个客户端一份提示词（prompts_by_agent）
//
// 中间件里 prompts_by_agent[who] 命中就用那份，空字符串表示这个客户端不替换。
// 界面上照 renderAgents 的做法：勾中的客户端各画一行，每行一个文本框。
// 不给每行配预设下拉：人格文本动辄几万字，一行一个 select 会把页面撑得很长，
// 而「先在上面挑好人格，再点某行的『用上面这段』」能走同一个 presets.js，
// 少一套要同步的状态。
// ---------------------------------------------------------------------------

const PROMPT_ROWS_MAX = 8; // 勾中太多时只画前几个，再画一串就没法看了

function promptAgentIds() {
  return agentBoxes.filter((b) => b.el.checked).map((b) => b.id);
}

// 把 prompts_by_agent 归一化成 { id: 字符串 }。对象形式只取 system_prompt，
// 手写的 mode 覆盖不在界面上编辑，原样保留在 lastOptions 里。
function normalizePromptsByAgent(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const id of Object.keys(raw)) {
    const v = raw[id];
    if (typeof v === "string") out[id] = v;
    else if (v && typeof v === "object" && typeof v.system_prompt === "string") out[id] = v.system_prompt;
  }
  return out;
}

function applyToAgent(id) {
  const box = promptBoxes.find((b) => b.id === id);
  if (!box) return;
  const text = $("prompt").value;
  box.el.value = text;
  promptsByAgent[id] = text;
  promptTarget = id;
  markDirty();
  syncAgentOwnMarks();
  syncPromptCount();
  setPromptHint(id + " 用的是上面这段提示词，保存后生效。");
}

function setPromptHint(text) {
  const el = $("prompt-hint");
  if (el) el.textContent = text || "";
}

function syncPromptCount() {
  const el = $("prompt-count");
  if (!el) return;
  const ids = Object.keys(promptsByAgent).filter((k) => String(promptsByAgent[k]).trim());
  el.textContent = ids.length ? "其中 " + ids.length + " 个用了自己的提示词" : "";
}

function renderPromptRows() {
  const list = $("prompt-rows");
  if (!list) return;
  while (list.firstChild) list.removeChild(list.firstChild);
  // 先把界面上的草稿收回来，再按「接下来要画的这几个」清一遍：
  // 草稿必须永远等于界面上正在编辑的东西。留着上一轮的键，
  // 勾掉客户端之后那些键就变成看不见的残留。
  for (const b of promptBoxes) promptsByAgent[b.id] = b.el.value;
  promptBoxes = [];
  const ids = promptAgentIds();
  // 草稿里只留接下来要画的这几个：别的键在界面上看不见也改不了，
  // 留着只会在存盘时变成残留。
  for (const k of Object.keys(promptsByAgent)) {
    if (!ids.includes(k)) delete promptsByAgent[k];
  }
  const shown = ids.slice(0, PROMPT_ROWS_MAX);
  if (ids.length > shown.length) {
    const note = document.createElement("small");
    note.className = "prompt-more";
    note.textContent = "只画了前 " + shown.length + " 个（共 " + ids.length + " 个勾中）。";
    list.appendChild(note);
  }
  for (const id of shown) {
    const row = document.createElement("div");
    row.className = "prompt-row" + (id === promptTarget ? " active" : "");

    const head = document.createElement("div");
    head.className = "prompt-row-head";
    const name = document.createElement("span");
    name.className = "prompt-row-name";
    name.textContent = id;
    head.appendChild(name);

    const use = document.createElement("button");
    use.type = "button";
    use.className = "prompt-use";
    use.textContent = "用上面这段";
    use.addEventListener("click", () => applyToAgent(id));
    head.appendChild(use);

    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "prompt-clear";
    clear.textContent = "清空";
    clear.addEventListener("click", () => {
      promptsByAgent[id] = "";
      promptTarget = id === promptTarget ? "" : promptTarget;
      renderPromptRows();
      syncPromptCount();
      markDirty();
    });
    head.appendChild(clear);

    const box = document.createElement("textarea");
    box.className = "prompt-draft";
    box.dataset.agentId = id;
    box.rows = 3;
    box.value = promptsByAgent[id] == null ? "" : promptsByAgent[id];
    box.placeholder = "留空 = 这个客户端不替换提示词；填了就用这份";
    box.spellcheck = false;
    box.addEventListener("input", () => {
      if (box.value) promptsByAgent[id] = box.value;
      markDirty();
    });

    row.appendChild(head);
    row.appendChild(box);
    list.appendChild(row);
    promptBoxes.push({ id, el: box });
  }
  syncAgentsPromptEnabled();
}

// 「不限定」勾上时所有客户端共用上面那段，逐客户端配置没有意义。
function syncAgentsPromptEnabled() {
  const all = $("agents-all");
  const on = !!(all && all.checked);
  for (const b of promptBoxes) b.el.disabled = on;
  syncAgentOwnMarks();
}

// 客户端行上的「专属」小标记：配了专属提示词的客户端才显示。
// 靠 dataset.agentId 找行，不用 closest——页面测试的 DOM 桩里没有它。
function syncAgentOwnMarks() {
  const ids = Object.keys(promptsByAgent).filter((k) => String(promptsByAgent[k]).trim());
  for (const b of agentBoxes) {
    const row = b.el.parent;
    const mark =
      row && Array.isArray(row.children)
        ? row.children.find((c) => c.dataset && c.dataset.role === "own-mark")
        : null;
    if (!mark) continue;
    const has = ids.includes(b.id);
    mark.textContent = has ? "专属" : "";
    if (mark.classList && mark.classList.toggle) mark.classList.toggle("on", has);
  }
}

// 把所有能列出来的客户端画成勾选框：用量里出现过的在前，其次是保存过但
// 没出现的。savedIds 决定哪些是勾上的。
function renderAgents(savedIds) {
  const list = $("agents-list");
  if (!list) return;
  while (list.firstChild) list.removeChild(list.firstChild);
  agentBoxes = [];
  const rows = [];
  const seen = new Set();
  for (const a of detected) {
    if (!a || !a.id || seen.has(a.id)) continue;
    seen.add(a.id);
    rows.push(a);
  }
  for (const id of savedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, name: id, calls: 0 });
  }
  rows.sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
  for (const a of rows) {
    const row = document.createElement("label");
    row.className = "agent-row";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = a.id;
    box.checked = savedIds.includes(a.id);
    box.addEventListener("change", () => {
      markDirty();
      updateAgentsCount();
      renderPromptRows(); // 里面会带着做 syncPromptCount
    });
    const text = document.createElement("span");
    text.className = "agent-text";
    const name = document.createElement("span");
    name.className = "agent-name";
    name.textContent = a.name && a.name !== a.id ? a.name : a.id;
    text.appendChild(name);
    if (a.name && a.name !== a.id) {
      const idEl = document.createElement("code");
      idEl.className = "agent-id";
      idEl.textContent = a.id;
      text.appendChild(idEl);
    }
    const calls = document.createElement("span");
    calls.className = "agent-calls";
    calls.textContent = a.calls ? formatCalls(a.calls) : "";
    // 这个客户端配没配专属提示词的小标记，值由 syncAgentOwnMarks 填。
    const own = document.createElement("span");
    own.className = "agent-own";
    own.dataset.role = "own-mark";
    own.title = "这个客户端配了专属提示词";
    own.textContent = "";
    row.dataset.agentId = a.id;
    row.appendChild(box);
    row.appendChild(agentIconEl(a));
    row.appendChild(text);
    row.appendChild(own);
    row.appendChild(calls);
    list.appendChild(row);
    agentBoxes.push({ id: a.id, el: box });
  }
  if (!rows.length) setAgentsHint("还没有读到用过的客户端。可以在下面手动填写，或先让客户端发一次请求。");
  syncAgentsEnabled();
  renderPromptRows(); // 里面会带着做 syncPromptCount
}

// 「不限定」勾上时，下面的列表没有意义，停用掉，避免以为勾选还生效。
function syncAgentsEnabled() {
  const all = $("agents-all");
  const on = !!(all && all.checked);
  for (const b of agentBoxes) b.el.disabled = on;
  const extra = $("agents-extra");
  if (extra) extra.disabled = on;
  updateAgentsCount();
}

// 从 magpie 的用量里读客户端列表。读不到不影响手动填写。
function loadAgents() {
  // 桥接可能在读的过程中被拆掉（窗口换页），所以每次都重新取一遍。
  const bridge = typeof magpie !== "undefined" && magpie ? magpie : null;
  if (!bridge || typeof bridge.read !== "function") {
    setAgentsHint("这个 magpie 版本不支持自动读取，可以在下面手动填写客户端标识。");
    return;
  }
  let p;
  try {
    p = bridge.read("usage:day", { from: "all" });
  } catch (err) {
    setAgentsHint("读取客户端列表失败，可以在下面手动填写。");
    return;
  }
  withTimeout(Promise.resolve(p), "读取客户端列表").then(
    (d) => {
      const list = d && Array.isArray(d.agents) ? d.agents : [];
      iconMap = d && d.icons && typeof d.icons === "object" ? d.icons : {};
      detected = list
        .filter((a) => a && typeof a.id === "string" && a.id)
        .map((a) => ({
          id: a.id,
          name: typeof a.name === "string" && a.name ? a.name : a.id,
          calls: Number(a.calls) || 0,
          icon: typeof a.icon === "string" ? a.icon : "",
        }));
      if (detected.length) setAgentsHint("");
      renderAgents(lastOptions && Array.isArray(lastOptions.agents) ? lastOptions.agents : []);
    },
    () => setAgentsHint("读取客户端列表超时，可以在下面手动填写。"),
  );
}

function fill(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  lastOptions = o;
  $("prompt").value = typeof o.system_prompt === "string" ? o.system_prompt : "";
  selectPresetFor(o);
  $("enabled").checked = o.enabled === true;
  const mode = ["replace", "append", "prepend", "strip"].includes(o.mode) ? o.mode : "replace";
  $("mode").value = mode;
  const rr = $("replace-reminders");
  if (rr) rr.checked = o.replace_reminders !== false;
  const savedAgents = Array.isArray(o.agents)
    ? o.agents.filter((x) => typeof x === "string" && x)
    : [];
  const allBox = $("agents-all");
  if (allBox) allBox.checked = savedAgents.length === 0;
  const extraBox = $("agents-extra");
  if (extraBox) extraBox.value = "";
  promptsByAgent = normalizePromptsByAgent(o.prompts_by_agent);
  promptTarget = "";
  renderAgents(savedAgents);
  // 界面已经跟磁盘上的配置一致了，标脏清掉。
  // 保存后也会走这里，所以保存完不会残留「有未保存修改」的状态。
  dirty = false;
  updateCount();
  showCurrent(o);
}

function showCurrent(o) {
  const box = $("current");
  const body = $("current-body");
  if (!o || !Object.keys(o).length) {
    box.hidden = true;
    body.textContent = "";
    return;
  }
  // 提示词可能很长，摘要里只给前 60 个字
  const view = {
    enabled: o.enabled === true,
    mode: o.mode || "replace",
    replace_reminders: o.replace_reminders !== false,
    agents: Array.isArray(o.agents) ? o.agents : [],
    system_prompt: o.system_prompt,
  };
  // 专属提示词在摘要里也要看得见，否则保存完不知道它还在不在。
  const own = normalizePromptsByAgent(o.prompts_by_agent);
  const ownIds = Object.keys(own).filter((k) => String(own[k]).trim());
  if (ownIds.length) {
    view.prompts_by_agent = {};
    for (const k of ownIds) {
      const t = String(own[k]);
      view.prompts_by_agent[k] =
        t.length > 40 ? t.slice(0, 40) + "…（共 " + t.length + " 字）" : t;
    }
  }
  if (typeof view.system_prompt === "string") {
    const s = view.system_prompt;
    view.system_prompt =
      s.length > 60 ? s.slice(0, 60) + "…（共 " + s.length + " 字）" : s;
  }
  box.hidden = false;
  body.textContent = JSON.stringify(view, null, 2);
}

async function load(quiet) {
  if (!quiet) setStatus("读取中…");
  try {
    const opts = await withTimeout(bridgeCall(magpie.options, "get"), "读取选项");
    fill(opts);
    if (!quiet) setStatus("");
  } catch (err) {
    setStatus("读取失败：" + friendly(err), "error");
  }
}

// 重新读取会丢掉用户还没保存的编辑。用户辛辛苦苦写了一段提示词，
// 点一下「重新读取」就没了，还没任何提示——这是最容易惹火用户的地方。
// 有未保存改动时先确认再读。
async function reload() {
  if (dirty) {
    const ok = confirmDiscard();
    if (!ok) return;
  }
  await load(false);
}

// 确认框在 sandbox 里可能被拦（弹不出来）。弹不出来时不能当成「用户同意」，
// 也不能当成「用户拒绝」——那会让按钮看起来没反应。
// 弹不出来就返回 false（不读），用户可以再点保存。
function confirmDiscard() {
  try {
    return globalThis.confirm("当前有未保存的修改，重新读取会丢掉它们。确定要重新读取吗？");
  } catch (err) {
    setStatus("有未保存的修改。要重新读取请先保存，或刷新页面放弃修改。", "error");
    return false;
  }
}

// 把界面上的输入框收进草稿。只收渲染出来的那些：promptBoxes 里
// 有什么就写什么，没勾中的客户端不在里面，存盘时 collectPromptsForSave
// 按勾中的名单取，两边对得上。
function collectPromptDrafts() {
  for (const b of promptBoxes) promptsByAgent[b.id] = b.el.value;
}

function pickedIds(next) {
  return Array.isArray(next.agents) ? next.agents : [];
}

// 存盘用的 prompts_by_agent：保留原有对象形式的 mode 覆盖，
// 文本一律来自草稿。没有勾中客户端时整段不写。
function collectPromptsForSave(picked) {
  const old = lastOptions && typeof lastOptions.prompts_by_agent === "object"
    ? lastOptions.prompts_by_agent
    : null;
  const out = {};
  for (const id of picked) {
    if (!(id in promptsByAgent)) continue;
    const text = promptsByAgent[id];
    const prev = old && typeof old === "object" ? old[id] : null;
    if (prev && typeof prev === "object" && typeof prev.mode === "string") {
      out[id] = { ...prev, system_prompt: text };
    } else {
      out[id] = text;
    }
  }
  return out;
}

function markDirty() {
  dirty = true;
}

async function save(ev) {
  if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
  // 保存期间再点一次会并发写两次。magpie 限制每秒只能写一次，
  // 第二次会被拒，用户看到「保存失败」但其实第一次已经存上了。
  if (saving) return;
  saving = true;
  const btn = $("save");
  btn.disabled = true;
  setStatus("保存中…");
  try {
    const mode = $("mode").value;
    const prompt = $("prompt").value;
    // strip 是“删掉提示词”，本来就不需要提示词内容。
    // 其余模式没有提示词就不该启用——那等于什么都不做，用户以为开了。
    if ($("enabled").checked && mode !== "strip" && !prompt.trim()) {
      throw new Error("请先填写提示词，再启用替换。");
    }
    // 把上次读到的、页面不管的键原样带回去。options.set 是整体写入，
    // 不带回去的键会被冲掉——用户手改 plugins.json 加的东西不该被点一次
    // 保存就抹了。
    const next = { ...(lastOptions || {}) };
    next.enabled = $("enabled").checked;
    next.system_prompt = prompt;
    next.mode = mode;
    next.preset_id = currentPreset;
    const rr = $("replace-reminders");
    next.replace_reminders = rr ? rr.checked !== false : true;
    const allAgents = $("agents-all");
    if (allAgents && allAgents.checked) {
      next.agents = [];
    } else {
      const picked = agentBoxes.filter((b) => b.el.checked).map((b) => b.id);
      const extraEl = $("agents-extra");
      const merged = uniqueStrings(picked.concat(parseAgents(extraEl ? extraEl.value : "")));
      // 一个都不勾等于「谁都不替换」，那不是用户想要的，直接拦下来。
      if (!merged.length) throw new Error("请至少勾选一个客户端，或者勾选「不限定」。");
      next.agents = merged;
    }
    // 专属提示词：先把界面上的草稿收进来，再保留没勾中客户端的旧键
    // （取消勾选不等于删掉那份配置）。
    collectPromptDrafts();
    const own = collectPromptsForSave(pickedIds(next));
    // 有键就写，哪怕是空串——空串是「这个客户端不替换」的显式写法。
    // 一个键都没有（没勾中客户端，或渲染没出来）才整段删掉。
    if (Object.keys(own).length) next.prompts_by_agent = own;
    else delete next.prompts_by_agent;

    // 不依赖 set 的返回值：桥接只保证写入成功，返回什么由窗口决定。
    // 写完再读一次，看到的才是 plugins.json 里真正存下的东西。
    await withTimeout(bridgeCall(magpie.options, "set", [next]), "保存");
    const saved = await withTimeout(bridgeCall(magpie.options, "get"), "读回保存结果");
    fill(saved && typeof saved === "object" ? saved : next);
    setStatus("已保存，下一个请求生效。", "ok");  } catch (err) {
    setStatus("保存失败：" + friendly(err), "error");
  } finally {
    saving = false;
    btn.disabled = false;
  }
}

// 不走表单提交：插件页面在 sandbox 里，CSP 写着 form-action 'none'，
// 提交型按钮在沙箱里会被直接拦掉，submit 事件根本不触发，点了就是没反应。
// 所以按钮是 type="button"，走 click。
if (presetsReady) setupPresets();
$("preset").addEventListener("change", () => {
  choosePreset();
  markDirty();
});
$("save").addEventListener("click", save);
$("reload").addEventListener("click", reload);
$("prompt").addEventListener("input", () => {
  updateCount();
  markDirty();
  // 提示词被手改过，就不再属于任何一个预设了。否则保存时会把 preset_id
  // 记成那个预设，下次打开时选中项和实际内容对不上。
  const sel = $("preset");
  if (sel && sel.value) {
    const preset = findPresetById(sel.value);
    if (!preset || preset.text !== $("prompt").value) {
      currentPreset = "";
      sel.value = "";
      customDraft = $("prompt").value;
    }
  }
});
$("enabled")?.addEventListener?.("change", markDirty);
$("replace-reminders")?.addEventListener?.("change", markDirty);
$("agents-all")?.addEventListener?.("change", () => {
  markDirty();
  syncAgentsEnabled();
});
$("agents-extra")?.addEventListener?.("input", markDirty);

$("preset-filter-input")?.addEventListener?.("input", (e) => {
  presetFilter = e.target.value || "";
  applyPresetFilter();
});
$("mode")?.addEventListener?.("change", () => {
  markDirty();
  const strip = $("mode").value === "strip";
  $("prompt").disabled = false; // strip 也允许填，只是没用到
  const hint = $("mode-hint");
  if (hint) {
    hint.textContent = strip
      ? "清空模式：把上游的系统提示词删掉，不加任何内容。"
      : $("mode").value === "append"
        ? "追加模式：保留原提示词，你的接在后面（提示缓存仍然有效）。"
        : $("mode").value === "prepend"
          ? "前置模式：你的放在原提示词前面（上游每轮都要重读整段，缓存失效）。"
          : "整体替换：原系统提示词整段换成你的，只保留这一段。";
  }
});

// 页面已经能跑起来，撤掉「脚本没加载」的兜底提示
$("boot-hint")?.remove?.();

// 桥接脚本与页面文件走同一个令牌分发：新装或窗口刷新插件列表时，这一次
// 请求可能短暂 404，页面就永远收不到 magpie 对象。这里重试几次，
// 通常几百毫秒内就能补上，用户不必刷新。
const BRIDGE_RETRIES = Number(globalThis.__magpieBridgeRetries ?? 12);
const BRIDGE_DELAY_MS = Number(globalThis.__magpieBridgeDelayMs ?? 300);

const SCRIPT_TIMEOUT_MS = Number(globalThis.__magpieScriptTimeoutMs ?? 1500);

// 人格库 660 KB，冷缓存或杀毒软件首次扫描时可能加载很久。
// 跟只有几 KB 的 bridge.js 用同一个 1.5 秒超时，会误判成加载失败，
// 然后重试三次——同一个大文件白下载三遍，用户还看到
// 「人格列表没有加载成功」。这里给大文件单独放宽。
const PRESET_TIMEOUT_MS = Number(globalThis.__magpiePresetTimeoutMs ?? 15000);

// 请求既没成功也没失败时也要收尾，否则会一直挂着等
function addScript(src, timeoutMs) {
  return new Promise((resolve) => {
    if (!document.createElement || !document.head) return resolve(false);
    const s = document.createElement("script");
    const done = (ok) => { clearTimeout(timer); resolve(ok); };
    const timer = setTimeout(() => done(false), timeoutMs || SCRIPT_TIMEOUT_MS);
    s.src = src;
    s.onload = () => done(true);
    s.onerror = () => done(false);
    document.head.appendChild(s);
  });
}

async function ensureBridge(attempt = 0) {
  if (globalThis.magpie) return true;
  if (attempt >= BRIDGE_RETRIES) return false;
  if (attempt > 0) await new Promise((r) => setTimeout(r, BRIDGE_DELAY_MS));
  if (globalThis.magpie) return true;
  await addScript("_magpie/bridge.js?retry=" + attempt);
  return ensureBridge(attempt + 1);
}

function stopControls() {
  // 桥接不可用时，所有能改配置的控件都要停用。
  // 漏掉一两个，用户改了以为生效了，其实根本没存进去。
  const ids = ["save", "reload", "enabled", "mode", "prompt", "preset", "preset-filter-input", "replace-reminders", "agents-all", "agents-extra"];
  for (const id of ids) {
    const el = $(id);
    if (el) el.disabled = true;
  }
}

if (globalThis.magpie) {
  start();
} else {
  setStatus("正在重新加载页面桥接…");
  ensureBridge().then((ok) => {
    if (ok && globalThis.magpie) { setStatus(""); start(); return; }
    setStatus("页面桥接没有加载成功，请刷新页面（Ctrl+Shift+R）再试。", "error");
    stopControls();
  });
}

function start() {
  withTimeout(bridgeCall(magpie, "ready"), "完成握手").then(
    () => {
      // 先读回已保存的选项，再去读客户端列表：列表渲染要按已保存的名单打勾。
      load(true).then(loadAgents);
      if (!presetsReady) loadPresets();
    },
    (err) => setStatus("窗口没有应答：" + friendly(err), "error"),
  );
}
