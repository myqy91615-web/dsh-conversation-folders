/**
 * dsh-conversation-folders — 冒烟测试（假 ctx，不依赖 DSH 运行时）。
 *
 * 用最小化的 Cordis 风格 ctx 驱动插件的 apply()，验证完整生命周期：
 *   0) apply() 写入激活标记；
 *   1) 会话创建（无名，不建文件夹）；
 *   2) 首次使用（user/message）→ 创建专属文件夹 + working-directory/change + 对话记录文件头；
 *   3) 继续收发消息 → 对话记录追加用户/助手章节；合成消息（runtime-context）不记录；
 *   4) turn/end → 散落文件被分类归档并自动命名（调研1_…），对话记录追加整理清单；
 *   5) 记录被删除后再次收到消息 → 从会话事件回填全部历史对话；
 *   6) 会话停止/关机（disposed 但产物仍在）→ 文件夹保留；
 *   7) 真正删除会话（disposed 且产物消失）→ 文件夹连同内容彻底删除、映射清除。
 * 运行：node test/smoke-test.mjs
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, readdir, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, folderNameFor } from "../lib/index.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed += 1; console.log("  ok  " + name); })
    .catch((error) => {
      failed += 1;
      console.log("FAIL  " + name + "\n      " + (error && error.message ? error.message : String(error)));
    });
}

async function pathExists(p) {
  try { await stat(p); return true; } catch { return false; }
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), "dsh-cf-smoke-"));
  const fakeHome = join(root, "dsh-home");
  const wsRoot = join(root, "workspace");
  await mkdir(wsRoot, { recursive: true });
  console.log("smoke root: " + root);

  // ---- 假 DSH 环境 ----
  const listeners = new Map();
  const liveSessions = new Map();
  const workingDirState = new Map(); // sessionId -> current workingDirectory 投影
  const wsys = [{ id: "ws-1", path: wsRoot, title: "工作区" }];
  const config = {
    enabled: true,
    folderPrefix: "会话-",
    transcriptName: "对话记录.md",
    categorize: true,
    runNamePrefix: "调研",
    idleDelayMs: 300,
    renameToTitle: true,
    keepPaths: true,
    deleteToRecycleBin: false, // 测试环境不污染真实回收站：删除走彻底删除分支
    chooseOutputDir: true,
    autoPromptOutputDir: false, // 默认不自动弹：弹窗由面板按钮 / /pick-output-dir 手动触发
    settleDelayMs: 50,
    deleteTimeoutMs: 1500
  };
  const titles = new Map(); // sessionId -> { title, source: { kind: "provider", provider: "fake" } }
  /** 假目录选择器返回值：null = 用户取消；字符串 = 用户选的目录。 */
  let pickedDir = null;

  const ctx = {
    config,
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
      return () => {
        const arr = listeners.get(event);
        if (arr) { const i = arr.indexOf(handler); if (i >= 0) arr.splice(i, 1); }
      };
    },
    emit(event, ...args) {
      const arr = listeners.get(event);
      if (arr) for (const h of [...arr]) { try { h(...args); } catch (e) { console.log("listener error on " + event + ": " + e); } }
    },
    effect(fn) { fn(); },
    get(name) {
      if (name === "dshHomePath") return (...seg) => join(fakeHome, ...seg);
      if (name === "workspaceRegistry") return { list: () => wsys };
      if (name === "sessions") return { get: (id) => liveSessions.get(id) };
      if (name === "sessionTitle") return { get: (session) => titles.get(session.id) || { title: "", source: { kind: "fallback" }, messageSeqs: [], eventSeq: 0, updatedAt: 0 } };
      if (name === "sessionProjections") return { stateOf: (session, key) => key === "workingDirectory" ? workingDirState.get(session.id) ?? null : null };
      if (name === "sessionQuery") return {
        readSession: async (id) => {
          const live = liveSessions.get(id);
          return { session: live?.header ?? { id }, events: live ? [...live.events] : [] };
        }
      };
      if (name === "webServer") return { register: (spec) => { ctx.webSpec = spec; } };
      if (name === "directoryPicker") return { capability: () => ({ kind: "native", pick: async () => pickedDir }) };
      if (name === "agents" || name === "sessionPersistence") return {};
      return undefined;
    },
    logger: {
      info: (...a) => console.log("  [info] " + a.join(" ")),
      warn: (...a) => console.log("  [warn] " + a.join(" "))
    },
    webSpec: null
  };

  const makeSession = (id, cwd) => {
    const session = {
      id,
      header: { version: 4, id, createdAt: Date.now(), cwd, isSeeded: false },
      events: [],
      append(type, data) {
        const event = { type, seq: this.events.length, time: Date.now(), data };
        this.events.push(event);
        if (type === "working-directory/change") workingDirState.set(id, data.cwd);
        ctx.emit("session/event", this, event); // 模拟 DSH 的 session/event 分发
        return event;
      }
    };
    return session;
  };

  /** 记录事件到会话 events 后分发（模拟 DSH 先落盘再广播）。 */
  const fire = (session, event) => {
    session.events.push(event);
    ctx.emit("session/event", session, event);
  };

  let seq = 100;
  const nextSeq = () => ++seq;
  const userEvent = (text) => ({
    type: "user/message", seq: nextSeq(), time: Date.now(),
    data: { content: [{ type: "text", text }], source: { kind: "user", rpcId: "rpc-" + seq } }
  });
  const assistantEvent = (text) => ({
    type: "assistant/message", seq: nextSeq(), time: Date.now(),
    data: { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "reasoning", text: "..." }, { type: "text", text }] } }
  });
  const turnEndEvent = (turn) => ({
    type: "turn/end", seq: nextSeq(), time: Date.now(), data: { turn, reason: { kind: "completed" } }
  });

  console.log("== 0) apply() 激活 ==");
  apply(ctx, config);
  await check("写入激活标记 applied.log", async () => {
    const log = await readFile(join(fakeHome, "conversation-folders", "applied.log"), "utf8");
    assert.ok(log.includes("apply"), log);
  });
  const stateFile = join(fakeHome, "conversation-folders", "state.v1.json");

  const SESSION_ID = "session-29c06ebb-e914-417e-8ab1-5af0a83ddbce";
  const FOLDER_NAME = "会话-29c06ebbe914";
  const sourceFolder = join(wsRoot, FOLDER_NAME);
  const transcriptFile = join(sourceFolder, "对话记录.md");
  const sessionsRoot = join(fakeHome, "sessions");
  const sessionDir = join(sessionsRoot, "--D-workspace--", SESSION_ID);

  console.log("== 1) 会话创建但不建文件夹（空白占位不占坑） ==");
  let s1 = makeSession(SESSION_ID, wsRoot);
  liveSessions.set(SESSION_ID, s1);
  ctx.emit("session/created", s1);
  await sleep(80);
  await check("空闲会话不产生文件夹", async () => {
    assert.equal(await pathExists(sourceFolder), false);
  });

  console.log("== 2) 第一条用户消息 → 专属文件夹 + 工作目录引导 + 对话记录 ==");
  fire(s1, userEvent("帮我调研一下白酒行业，最后输出一张对比表格"));
  await sleep(150);
  await check("工作区下出现 会话-<短ID> 文件夹", async () => {
    assert.equal(await pathExists(sourceFolder), true);
  });
  await check("working-directory 投影指向专属文件夹", () => {
    assert.equal(workingDirState.get(SESSION_ID), sourceFolder);
  });
  await check("对话记录创建且含文件头与用户消息", async () => {
    const text = await readFile(transcriptFile, "utf8");
    assert.ok(text.includes("# 对话记录"), text);
    assert.ok(text.includes("## 用户 · "), text);
    assert.ok(text.includes("帮我调研一下白酒行业"), text);
  });
  await check("映射已持久化", async () => {
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.entries[SESSION_ID].folder, sourceFolder);
    assert.equal(state.entries[SESSION_ID].workspacePath, wsRoot);
  });
  await check("会话 header.cwd 保持不变（工作区归属不受影响）", () => {
    assert.equal(s1.header.cwd, wsRoot);
  });

  console.log("== 3) 助手回复与合成消息 → 只记录真实对话 ==");
  fire(s1, assistantEvent("好的，正在调研并整理表格。"));
  // 同一文本在不同回合重复出现时应各记录一次（防误判为重复而丢内容）
  fire(s1, assistantEvent("重复的一句话"));
  fire(s1, assistantEvent("重复的一句话"));
  // 合成消息（runtime-context）不应进入对话记录
  fire(s1, {
    type: "user/message", seq: nextSeq(), time: Date.now(),
    data: { content: [{ type: "text", text: "Current runtime context. This snapshot supersedes..." }], source: { kind: "runtime-context" } }
  });
  await sleep(150);
  await check("对话记录包含助手消息", async () => {
    const text = await readFile(transcriptFile, "utf8");
    assert.ok(text.includes("## 助手 · "), text);
    assert.ok(text.includes("好的，正在调研并整理表格。"), text);
  });
  await check("相同文本的两个助手消息都记录", async () => {
    const text = await readFile(transcriptFile, "utf8");
    assert.equal((text.match(/重复的一句话/g) ?? []).length, 2);
  });
  await check("合成 runtime-context 消息不记录", async () => {
    const text = await readFile(transcriptFile, "utf8");
    assert.equal(text.includes("Current runtime context"), false);
  });

  console.log("== 4) 对话进行中不整理 → 空闲后才分类归档 + 自动命名 + 整理清单 ==");
  await writeFile(join(sourceFolder, "行业数据对比.xlsx"), "xlsx-bytes");
  await writeFile(join(sourceFolder, "趋势图.png"), "png-bytes");
  await writeFile(join(sourceFolder, "调研1_已整理.csv"), "already-named");
  // 目标名已被占用（上一轮遗留）→ 自动去重
  await mkdir(join(sourceFolder, "01-表格"), { recursive: true });
  await writeFile(join(sourceFolder, "01-表格", "调研1_preexisting.xlsx"), "old");
  await writeFile(join(sourceFolder, "preexisting.xlsx"), "new");
  // 超长文件名 → 截断
  const longName = "x".repeat(200) + ".xlsx";
  await writeFile(join(sourceFolder, longName), "long");
  fire(s1, turnEndEvent(1));
  await sleep(80);
  await check("回合刚结束时文件仍在原位（对话中随时可查看）", async () => {
    assert.equal(await pathExists(join(sourceFolder, "行业数据对比.xlsx")), true);
    assert.equal(await pathExists(join(sourceFolder, "01-表格", "调研1_行业数据对比.xlsx")), false);
  });
  await sleep(600); // 超过 idleDelayMs，空闲整理触发
  await check("表格文件移入 01-表格 并自动命名", async () => {
    assert.equal(await pathExists(join(sourceFolder, "01-表格", "调研1_行业数据对比.xlsx")), true);
  });
  await check("归档后原文件名处保留可直接打开的入口（硬链接）", async () => {
    // 对话里点击旧路径（相对/绝对）依旧能打开：根目录保留同一份数据的入口
    assert.equal(await pathExists(join(sourceFolder, "行业数据对比.xlsx")), true);
    assert.equal(await readFile(join(sourceFolder, "行业数据对比.xlsx"), "utf8"), "xlsx-bytes");
    const kept = await stat(join(sourceFolder, "行业数据对比.xlsx"));
    const archived = await stat(join(sourceFolder, "01-表格", "调研1_行业数据对比.xlsx"));
    assert.equal(kept.size, archived.size);
    if (typeof kept.ino === "number" && kept.ino !== 0) assert.equal(kept.ino, archived.ino);
  });
  await check("图片文件移入 02-图表 并自动命名", async () => {
    assert.equal(await pathExists(join(sourceFolder, "02-图表", "调研1_趋势图.png")), true);
  });
  await check("已归档命名的文件不再重复移动", async () => {
    assert.equal(await pathExists(join(sourceFolder, "调研1_已整理.csv")), true);
  });
  await check("目标名被占用时自动去重", async () => {
    assert.equal(await readFile(join(sourceFolder, "01-表格", "调研1_preexisting.xlsx"), "utf8"), "old");
    assert.equal(await pathExists(join(sourceFolder, "01-表格", "调研1_preexisting_2.xlsx")), true);
    assert.equal(await readFile(join(sourceFolder, "preexisting.xlsx"), "utf8"), "new");
  });
  await check("超长文件名被截断", async () => {
    const names = await readdir(join(sourceFolder, "01-表格"));
    const capped = names.find((name) => name.startsWith("调研1_") && name.endsWith(".xlsx") && name.length <= 160 && name.includes("xxxx"));
    assert.ok(capped !== undefined, JSON.stringify(names));
  });
  await check("对话记录追加整理章节与清单", async () => {
    const text = await readFile(transcriptFile, "utf8");
    assert.ok(text.includes("## 整理 · "), text);
    assert.ok(text.includes("01-表格/调研1_行业数据对比.xlsx"), text);
    assert.ok(text.includes("02-图表/调研1_趋势图.png"), text);
  });
  await check("调研序号持久化到映射", async () => {
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.entries[SESSION_ID].run, 1);
  });
  await check("第二轮调研序号递增（仍等空闲后整理）", async () => {
    await writeFile(join(sourceFolder, "notes.md"), "md");
    fire(s1, turnEndEvent(2));
    await sleep(80);
    assert.equal(await pathExists(join(sourceFolder, "notes.md")), true);
    await sleep(600);
    assert.equal(await pathExists(join(sourceFolder, "03-文档", "调研2_notes.md")), true);
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.entries[SESSION_ID].run, 2);
  });

  console.log("== 5) 对话记录被删除后再次收到消息 → 从会话事件回填历史 ==");
  await rm(transcriptFile, { force: true });
  fire(s1, userEvent("继续调研，补充渠道数据"));
  await sleep(250);
  await check("重建的对话记录包含全部历史对话", async () => {
    const text = await readFile(transcriptFile, "utf8");
    assert.ok(text.includes("帮我调研一下白酒行业"), text);
    assert.ok(text.includes("好的，正在调研并整理表格。"), text);
    assert.ok(text.includes("继续调研，补充渠道数据"), text);
  });
  await check("回填带说明标记且不含合成消息", async () => {
    const text = await readFile(transcriptFile, "utf8");
    assert.ok(text.includes("以上为此前对话回填"), text);
    assert.equal(text.includes("Current runtime context"), false);
  });

  console.log("== 6) 会话停止/关机（disposed 但产物还在）→ 文件夹保留 ==");
  await mkdir(sessionDir, { recursive: true }); // 模拟磁盘上的会话产物
  liveSessions.delete(SESSION_ID);
  ctx.emit("session/disposed", s1);
  await sleep(1200); // 超过 deleteTimeoutMs，产物一直存在 → 保留
  await check("会话仍存续时文件夹保留", async () => {
    assert.equal(await pathExists(sourceFolder), true);
    assert.equal(await pathExists(transcriptFile), true);
  });

  console.log("== 7) 真正删除会话（disposed 且产物消失）→ 文件夹彻底删除 ==");
  await rm(sessionDir, { recursive: true, force: true }); // 会话产物被删除（dsh-session-manager 删除动作）
  ctx.emit("session/disposed", s1);
  await sleep(1200);
  await check("文件夹与全部内容被彻底删除", async () => {
    assert.equal(await pathExists(sourceFolder), false);
    assert.equal(await pathExists(join(sourceFolder, "01-表格")), false);
  });
  await check("映射记录被清除", async () => {
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.entries[SESSION_ID], undefined);
  });

  console.log("== 8) 工作区/文件夹被手动删除 → 删除会话后映射被清理 ==");
  const wsRoot2 = join(root, "workspace2");
  await mkdir(wsRoot2, { recursive: true });
  wsys.push({ id: "ws-2", path: wsRoot2, title: "工作区2" });
  const SESSION_ID_2 = "session-11111111-2222-3333-4444-555555555555";
  const s2 = makeSession(SESSION_ID_2, wsRoot2);
  liveSessions.set(SESSION_ID_2, s2);
  fire(s2, userEvent("第二个工作区的对话"));
  await sleep(250);
  await check("第二个工作区也分配了文件夹", async () => {
    assert.equal(await pathExists(join(wsRoot2, "会话-111111112222")), true);
  });
  await rm(wsRoot2, { recursive: true, force: true }); // 用户把整个工作区删了
  liveSessions.delete(SESSION_ID_2);
  ctx.emit("session/disposed", s2);
  await sleep(900);
  await check("工作区已删除时映射被清理（不永久残留）", async () => {
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.entries[SESSION_ID_2], undefined);
  });

  console.log("== 9) 会话菜单删除接口 → 删除会话产物与文件夹 ==");
  const SESSION_ID_3 = "session-99999999-aaaa-bbbb-cccc-dddddddddddd";
  const s3 = makeSession(SESSION_ID_3, wsRoot);
  liveSessions.set(SESSION_ID_3, s3);
  fire(s3, userEvent("第三个对话，测试菜单删除"));
  await sleep(250);
  const folder3 = join(wsRoot, "会话-99999999aaaa");
  const artifactDir3 = join(sessionsRoot, "--D-workspace--", SESSION_ID_3);
  await mkdir(artifactDir3, { recursive: true });
  await writeFile(join(artifactDir3, "session.v4.jsonl.zstd"), "x");
  await check("删除前文件夹与会话产物存在", async () => {
    assert.equal(await pathExists(folder3), true);
    assert.equal(await pathExists(artifactDir3), true);
  });
  await check("POST /delete-session 删除文件夹、会话产物并清映射", async () => {
    liveSessions.delete(SESSION_ID_3); // 模拟删除一个非活动会话
    const req = new EventEmitter();
    req.method = "POST";
    req.url = "/conversation-folders/api/delete-session";
    const res = {
      status: 0,
      body: "",
      writeHead(status) { this.status = status; },
      end(body) { this.body = String(body); }
    };
    const pending = ctx.webSpec.handler(req, res);
    req.emit("data", Buffer.from(JSON.stringify({ sessionId: SESSION_ID_3 })));
    req.emit("end");
    await pending;
    assert.equal(res.status, 200);
    const payload = JSON.parse(res.body);
    assert.equal(payload.ok, true, res.body);
    assert.equal(await pathExists(folder3), false);
    assert.equal(await pathExists(artifactDir3), false);
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.entries[SESSION_ID_3], undefined);
  });
  await check("删除接口对无效参数返回错误", async () => {
    const req = new EventEmitter();
    req.method = "POST";
    req.url = "/conversation-folders/api/delete-session";
    const res = {
      status: 0,
      body: "",
      writeHead(status) { this.status = status; },
      end(body) { this.body = String(body); }
    };
    const pending = ctx.webSpec.handler(req, res);
    req.emit("data", Buffer.from(JSON.stringify({ sessionId: "" })));
    req.emit("end");
    await pending;
    assert.equal(res.status, 500);
    assert.equal(JSON.parse(res.body).ok, false);
  });

  console.log("== 10) 第一轮结束后按对话标题重命名文件夹（只改一次），旧路径联接保留 ==");
  const SESSION_ID_4 = "session-abcdef12-3456-7890-abcd-ef1234567890";
  const s4 = makeSession(SESSION_ID_4, wsRoot);
  liveSessions.set(SESSION_ID_4, s4);
  fire(s4, userEvent("帮我写一份年度总结"));
  await sleep(200);
  const tokenFolder4 = join(wsRoot, "会话-abcdef123456");
  await check("标题未就绪时先用短 ID 文件夹", async () => {
    assert.equal(await pathExists(tokenFolder4), true);
  });
  const snapshot = (title) => ({ title, messageSeqs: [], source: { kind: "provider", provider: "fake" }, eventSeq: 0, updatedAt: Date.now() });
  titles.set(SESSION_ID_4, snapshot("年度总结:我的2026"));
  fire(s4, turnEndEvent(1));
  await sleep(700); // 空闲整理：改为标题名
  const titledFolder4 = join(wsRoot, "会话-年度总结 我的2026");
  await check("turn/end 后文件夹改为对话标题", async () => {
    assert.equal(await pathExists(titledFolder4), true);
    assert.equal(workingDirState.get(SESSION_ID_4), titledFolder4);
  });
  await check("改名后旧短 ID 路径仍能解析（目录联接）", async () => {
    assert.equal(await pathExists(tokenFolder4), true);
    const info = await lstat(tokenFolder4);
    assert.equal(info.isSymbolicLink(), true);
    // 旧路径能直接打开文件夹里的文件（对话里的旧绝对路径依旧可用）
    assert.equal(await pathExists(join(tokenFolder4, "对话记录.md")), true);
  });
  await check("改名后对话记录随文件夹移动并同步新路径", async () => {
    const text = await readFile(join(titledFolder4, "对话记录.md"), "utf8");
    assert.ok(text.includes("# 对话记录"), text);
    assert.ok(text.includes("- 文件夹: `" + titledFolder4 + "`"), text);
    assert.ok(!text.includes("- 文件夹: `" + tokenFolder4 + "`"), text);
  });
  titles.set(SESSION_ID_4, snapshot("另一个标题"));
  fire(s4, turnEndEvent(2));
  await sleep(700);
  await check("标题再次变化不再移动文件夹（只改一次）", async () => {
    assert.equal(await pathExists(titledFolder4), true);
    assert.equal(await pathExists(join(wsRoot, "会话-另一个标题")), false);
  });

  console.log("== 11) 旧短 ID 路径残留空目录时，整理时替换为目录联接 ==");
  const SESSION_ID_5 = "session-abcdef12-3456-7890-abcd-ef1234567891";
  const s5 = makeSession(SESSION_ID_5, wsRoot);
  liveSessions.set(SESSION_ID_5, s5);
  fire(s5, userEvent("测试孤儿空目录"));
  await sleep(200);
  const tokenFolder5 = join(wsRoot, folderNameFor(SESSION_ID_5));
  await check("标题未知时先用短 ID 文件夹", async () => {
    assert.equal(await pathExists(tokenFolder5), true);
  });
  // 模拟 v0.4.0 时代的遗留：文件夹被改成标题名后，旧短 ID 路径残留了一个空目录
  titles.set(SESSION_ID_5, snapshot("孤儿空目录测试"));
  fire(s5, turnEndEvent(1));
  await sleep(700); // 空闲整理：改为标题名，同时建旧路径联接
  const titledFolder5 = join(wsRoot, "会话-孤儿空目录测试");
  await check("文件夹改为对话标题", async () => {
    assert.equal(await pathExists(titledFolder5), true);
  });
  await check("旧短 ID 路径是目录联接且可解析", async () => {
    assert.equal(await pathExists(tokenFolder5), true);
    const info = await lstat(tokenFolder5);
    assert.equal(info.isSymbolicLink(), true);
  });
  // 制造孤儿空目录后修复：先删光文件夹内容模拟空目录残留
  await rm(tokenFolder5, { recursive: true, force: true });
  await mkdir(tokenFolder5, { recursive: true });
  await check("空目录残留可通过 organize-session 修复", async () => {
    // 触发整理（此时没有标题变化，走 ensurePathEntries 的补齐逻辑）
    fire(s5, turnEndEvent(2));
    await sleep(700);
    const info = await lstat(tokenFolder5);
    assert.equal(info.isSymbolicLink(), true);
    assert.equal(await pathExists(join(tokenFolder5, "对话记录.md")), true);
  });

  console.log("== 12) 默认不自动弹 → 手动选择输出目录 → 整理后生产文件复制到输出目录 ==");
  const SESSION_ID_6 = "session-12121212-3434-5656-7878-909090909090";
  const s6 = makeSession(SESSION_ID_6, wsRoot);
  liveSessions.set(SESSION_ID_6, s6);
  const outputRoot = join(root, "my-outputs");
  pickedDir = null; // 每次发消息都不该自动弹
  fire(s6, userEvent("帮我写一份调研报告"));
  await sleep(300);
  const folder6 = join(wsRoot, folderNameFor(SESSION_ID_6));
  await check("对话开始不自动弹目录选择框（outputPromoted 未置位）", async () => {
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.entries[SESSION_ID_6].outputPromoted, undefined);
    assert.equal(state.entries[SESSION_ID_6].outputDir, undefined);
  });
  // 用户（或面板按钮）手动触发：POST /pick-output-dir
  pickedDir = outputRoot; // 用户在弹框里选了输出目录
  await check("手动 pick-output-dir 设置输出目录", async () => {
    const req = new EventEmitter();
    req.method = "POST";
    req.url = "/conversation-folders/api/pick-output-dir";
    const res = {
      status: 0,
      body: "",
      writeHead(status) { this.status = status; },
      end(body) { this.body = String(body); }
    };
    const pending = ctx.webSpec.handler(req, res);
    req.emit("data", Buffer.from(JSON.stringify({ sessionId: SESSION_ID_6 })));
    req.emit("end");
    await pending;
    assert.equal(res.status, 200, res.body);
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.entries[SESSION_ID_6].outputDir, outputRoot);
    assert.equal(state.entries[SESSION_ID_6].outputPromoted, true); // 已提示过
  });
  await writeFile(join(folder6, "报告正文.docx"), "docx-bytes");
  await writeFile(join(folder6, "数据表.xlsx"), "xlsx-bytes");
  fire(s6, turnEndEvent(1));
  await sleep(600); // 空闲整理：归档 + 复制到输出目录
  await check("整理后生产文件复制到 <输出目录>/<会话文件夹名>/", async () => {
    const outSessionDir = join(outputRoot, folderNameFor(SESSION_ID_6));
    assert.equal(await pathExists(join(outSessionDir, "调研1_报告正文.docx")), true);
    assert.equal(await pathExists(join(outSessionDir, "调研1_数据表.xlsx")), true);
    assert.equal(await readFile(join(outSessionDir, "调研1_数据表.xlsx"), "utf8"), "xlsx-bytes");
  });
  await check("整理章节标注输出目录复制", async () => {
    const text = await readFile(join(folder6, "对话记录.md"), "utf8");
    assert.ok(text.includes("已复制 2 个生产文件到输出目录"), text);
  });
  await check("输出目录不在会话文件夹内部（不产生递归归档）", async () => {
    // 输出目录位于 workspace 之外，整理逻辑不会再把副本归档回去
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.ok(state.entries[SESSION_ID_6].outputDir.startsWith(root), state.entries[SESSION_ID_6].outputDir);
    const names = await readdir(join(folder6, "01-表格"));
    assert.equal(names.filter((n) => n.startsWith("调研1_")).length, 1);
  });

  console.log("== 13) 手动触发时取消选择 → 不设置输出目录 ==");
  const SESSION_ID_7 = "session-78787878-9090-1212-3434-565656565656";
  const s7 = makeSession(SESSION_ID_7, wsRoot);
  liveSessions.set(SESSION_ID_7, s7);
  pickedDir = null; // 用户点了取消
  fire(s7, userEvent("取消输出目录的选择"));
  await sleep(300);
  await check("对话开始不自动弹（新的会话同样不弹）", async () => {
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.entries[SESSION_ID_7].outputPromoted, undefined);
  });
  await check("手动触发时取消弹出框 → 未设置输出目录", async () => {
    const req = new EventEmitter();
    req.method = "POST";
    req.url = "/conversation-folders/api/pick-output-dir";
    const res = {
      status: 0,
      body: "",
      writeHead(status) { this.status = status; },
      end(body) { this.body = String(body); }
    };
    const pending = ctx.webSpec.handler(req, res);
    req.emit("data", Buffer.from(JSON.stringify({ sessionId: SESSION_ID_7 })));
    req.emit("end");
    await pending;
    assert.equal(res.status, 200, res.body);
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.entries[SESSION_ID_7].outputDir, undefined);
    assert.equal(state.entries[SESSION_ID_7].outputPromoted, true); // 已提示过，不会重复弹
  });

  console.log("== 14) 删除会话 → 输出目录副本一并彻底删除 ==");
  await check("删除会话后输出目录副本被清除", async () => {
    liveSessions.delete(SESSION_ID_6);
    const req = new EventEmitter();
    req.method = "POST";
    req.url = "/conversation-folders/api/delete-session";
    const res = {
      status: 0,
      body: "",
      writeHead(status) { this.status = status; },
      end(body) { this.body = String(body); }
    };
    const pending = ctx.webSpec.handler(req, res);
    req.emit("data", Buffer.from(JSON.stringify({ sessionId: SESSION_ID_6 })));
    req.emit("end");
    await pending;
    assert.equal(res.status, 200);
    assert.equal(await pathExists(join(outputRoot, folderNameFor(SESSION_ID_6))), false);
    assert.equal(await pathExists(folder6), false);
    // 输出根目录本身保留（用户选的位置不该被删）
    assert.equal(await pathExists(outputRoot), true);
  });

  console.log("== 15) 平铺模式（categorize: false）：文件留在根目录、对话记录给出文件夹路径 ==");
  {
    const root2 = await mkdtemp(join(tmpdir(), "dsh-cf-smoke-flat-"));
    const fakeHome2 = join(root2, "dsh-home");
    const wsRootFlat = join(root2, "workspace");
    await mkdir(wsRootFlat, { recursive: true });
    const listeners2 = new Map();
    const live2 = new Map();
    const wdir2 = new Map();
    const wsys2 = [{ id: "ws-flat", path: wsRootFlat, title: "平铺工作区" }];
    const titles2 = new Map();
    let picked2 = null;
    const config2 = { ...config, categorize: false, idleDelayMs: 300 };
    const ctx2 = {
      config: config2,
      on(event, handler) {
        if (!listeners2.has(event)) listeners2.set(event, []);
        listeners2.get(event).push(handler);
        return () => {};
      },
      emit(event, ...args) {
        const arr = listeners2.get(event);
        if (arr) for (const h of [...arr]) { try { h(...args); } catch (e) { console.log("listener error on " + event + ": " + e); } }
      },
      effect(fn) { fn(); },
      get(name) {
        if (name === "dshHomePath") return (...seg) => join(fakeHome2, ...seg);
        if (name === "workspaceRegistry") return { list: () => wsys2 };
        if (name === "sessions") return { get: (id) => live2.get(id) };
        if (name === "sessionTitle") return { get: (session) => titles2.get(session.id) || { title: "", source: { kind: "fallback" }, messageSeqs: [], eventSeq: 0, updatedAt: 0 } };
        if (name === "sessionProjections") return { stateOf: (session, key) => key === "workingDirectory" ? wdir2.get(session.id) ?? null : null };
        if (name === "sessionQuery") return {
          readSession: async (id) => {
            const live = live2.get(id);
            return { session: live?.header ?? { id }, events: live ? [...live.events] : [] };
          }
        };
        if (name === "webServer") return { register: (spec) => { ctx2.webSpec = spec; } };
        if (name === "directoryPicker") return { capability: () => ({ kind: "native", pick: async () => picked2 }) };
        if (name === "agents" || name === "sessionPersistence") return {};
        return undefined;
      },
      logger: {
        info: (...a) => console.log("  [info] " + a.join(" ")),
        warn: (...a) => console.log("  [warn] " + a.join(" "))
      },
      webSpec: null
    };
    apply(ctx2, config2);

    const FLAT_ID = "session-77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    const flatFolder = join(wsRootFlat, folderNameFor(FLAT_ID));
    const session2 = {
      id: FLAT_ID,
      header: { version: 4, id: FLAT_ID, createdAt: Date.now(), cwd: wsRootFlat, isSeeded: false },
      events: [],
      append(type, data) {
        const event = { type, seq: this.events.length, time: Date.now(), data };
        this.events.push(event);
        if (type === "working-directory/change") wdir2.set(FLAT_ID, data.cwd);
        ctx2.emit("session/event", this, event);
        return event;
      }
    };
    live2.set(FLAT_ID, session2);
    let seq2 = 500;
    const fire2 = (event) => { session2.events.push(event); ctx2.emit("session/event", session2, event); };

    fire2({
      type: "user/message", seq: ++seq2, time: Date.now(),
      data: { content: [{ type: "text", text: "帮我整理一批旧文件" }], source: { kind: "user", rpcId: "rpc-" + seq2 } }
    });
    await sleep(250);
    await check("平铺模式：首次消息创建会话文件夹", async () => {
      assert.equal(await pathExists(flatFolder), true);
    });
    await check("对话记录文件头写明文件夹绝对路径", async () => {
      const text = await readFile(join(flatFolder, "对话记录.md"), "utf8");
      assert.ok(text.includes("- 文件夹: `" + flatFolder + "`"), text);
    });

    // 模拟 v0.5.x 遗留的分类目录 + 用户新产出的文件
    await mkdir(join(flatFolder, "01-表格"), { recursive: true });
    await mkdir(join(flatFolder, "02-图表"), { recursive: true });
    await writeFile(join(flatFolder, "01-表格", "调研1_旧数据.xlsx"), "old-cells");
    await writeFile(join(flatFolder, "02-图表", "调研1_旧图.png"), "old-png");
    await writeFile(join(flatFolder, "新报告.docx"), "docx");

    picked2 = join(root2, "out");
    await check("设置输出目录", async () => {
      const req = new EventEmitter();
      req.method = "POST";
      req.url = "/conversation-folders/api/pick-output-dir";
      const res = { status: 0, body: "", writeHead(status) { this.status = status; }, end(body) { this.body = String(body); } };
      const pending = ctx2.webSpec.handler(req, res);
      req.emit("data", Buffer.from(JSON.stringify({ sessionId: FLAT_ID })));
      req.emit("end");
      await pending;
      assert.equal(res.status, 200, res.body);
    });

    fire2({ type: "turn/end", seq: ++seq2, time: Date.now(), data: { turn: 1, reason: { kind: "completed" } } });
    await sleep(800); // 超过 idleDelayMs，空闲整理：平铺迁移 + 输出目录复制
    await check("旧分类目录里的文件被收回根目录并恢复原名", async () => {
      assert.equal(await readFile(join(flatFolder, "旧数据.xlsx"), "utf8"), "old-cells");
      assert.equal(await readFile(join(flatFolder, "旧图.png"), "utf8"), "old-png");
      assert.equal(await pathExists(join(flatFolder, "01-表格")), false);
      assert.equal(await pathExists(join(flatFolder, "02-图表")), false);
      // 根目录新文件保持原名、不被分类
      assert.equal(await readFile(join(flatFolder, "新报告.docx"), "utf8"), "docx");
    });
    await check("对话记录整理章节写明文件位置与平铺说明", async () => {
      const text = await readFile(join(flatFolder, "对话记录.md"), "utf8");
      assert.ok(text.includes("文件位置：`" + flatFolder + "`"), text);
      assert.ok(text.includes("平铺"), text);
      assert.ok(text.includes("旧数据.xlsx"), text);
    });
    await check("输出目录复制根目录文件（跳过对话记录）", async () => {
      const outDir = join(root2, "out", folderNameFor(FLAT_ID));
      assert.equal(await readFile(join(outDir, "旧数据.xlsx"), "utf8"), "old-cells");
      assert.equal(await pathExists(join(outDir, "对话记录.md")), false);
    });
    await check("/status 返回 categorize=false", async () => {
      const req = new EventEmitter();
      req.method = "GET";
      req.url = "/conversation-folders/api/status";
      const res = { status: 0, body: "", writeHead(status) { this.status = status; }, end(body) { this.body = String(body); } };
      const pending = ctx2.webSpec.handler(req, res);
      req.emit("end");
      await pending;
      assert.equal(JSON.parse(res.body).categorize, false, res.body);
    });

    await rm(root2, { recursive: true, force: true });
  }

  console.log("== 16) v0.7.0 默认行为：第一轮后改名一次、之后固定、一个对话只有一个文件夹 ==");
  {
    const root3 = await mkdtemp(join(tmpdir(), "dsh-cf-smoke-v7-"));
    const fakeHome3 = join(root3, "dsh-home");
    const wsRootV7 = join(root3, "workspace");
    await mkdir(wsRootV7, { recursive: true });
    const listeners3 = new Map();
    const live3 = new Map();
    const wdir3 = new Map();
    const wsys3 = [{ id: "ws-v7", path: wsRootV7, title: "v0.7 工作区" }];
    const titles3 = new Map();
    let picked3 = null;
    const config3 = { ...config, categorize: false, keepPaths: false, renameToTitle: true, idleDelayMs: 300 };
    const ctx3 = {
      config: config3,
      on(event, handler) {
        if (!listeners3.has(event)) listeners3.set(event, []);
        listeners3.get(event).push(handler);
        return () => {};
      },
      emit(event, ...args) {
        const arr = listeners3.get(event);
        if (arr) for (const h of [...arr]) { try { h(...args); } catch (e) { console.log("listener error on " + event + ": " + e); } }
      },
      effect(fn) { fn(); },
      get(name) {
        if (name === "dshHomePath") return (...seg) => join(fakeHome3, ...seg);
        if (name === "workspaceRegistry") return { list: () => wsys3 };
        if (name === "sessions") return { get: (id) => live3.get(id) };
        if (name === "sessionTitle") return { get: (session) => titles3.get(session.id) || { title: "", source: { kind: "fallback" }, messageSeqs: [], eventSeq: 0, updatedAt: 0 } };
        if (name === "sessionProjections") return { stateOf: (session, key) => key === "workingDirectory" ? wdir3.get(session.id) ?? null : null };
        if (name === "sessionQuery") return {
          readSession: async (id) => {
            const live = live3.get(id);
            return { session: live?.header ?? { id }, events: live ? [...live.events] : [] };
          }
        };
        if (name === "webServer") return { register: (spec) => { ctx3.webSpec = spec; } };
        if (name === "directoryPicker") return { capability: () => ({ kind: "native", pick: async () => picked3 }) };
        if (name === "agents" || name === "sessionPersistence") return {};
        return undefined;
      },
      logger: {
        info: (...a) => console.log("  [info] " + a.join(" ")),
        warn: (...a) => console.log("  [warn] " + a.join(" "))
      },
      webSpec: null
    };
    apply(ctx3, config3);

    const V7_ID = "session-55555555-6666-7777-8888-999999999999";
    const shortFolder = join(wsRootV7, folderNameFor(V7_ID));
    const session3 = {
      id: V7_ID,
      header: { version: 4, id: V7_ID, createdAt: Date.now(), cwd: wsRootV7, isSeeded: false },
      events: [],
      append(type, data) {
        const event = { type, seq: this.events.length, time: Date.now(), data };
        this.events.push(event);
        if (type === "working-directory/change") wdir3.set(V7_ID, data.cwd);
        ctx3.emit("session/event", this, event);
        return event;
      }
    };
    live3.set(V7_ID, session3);
    let seq3 = 900;
    const fire3 = (event) => { session3.events.push(event); ctx3.emit("session/event", session3, event); };
    const snapshot3 = (title) => ({ title, messageSeqs: [], source: { kind: "provider", provider: "fake" }, eventSeq: 0, updatedAt: Date.now() });

    fire3({
      type: "user/message", seq: ++seq3, time: Date.now(),
      data: { content: [{ type: "text", text: "帮我评审一下产品需求" }], source: { kind: "user", rpcId: "rpc-" + seq3 } }
    });
    await sleep(250);
    await check("第一轮开始时先用 会话-<短ID> 文件夹", async () => {
      assert.equal(await pathExists(shortFolder), true);
    });

    titles3.set(V7_ID, snapshot3("产品需求评审"));
    fire3({ type: "turn/end", seq: ++seq3, time: Date.now(), data: { turn: 1, reason: { kind: "completed" } } });
    await sleep(400);
    const titledFolder = join(wsRootV7, "会话-产品需求评审");
    await check("第一轮结束就改为对话标题（不再等空闲）", async () => {
      assert.equal(await pathExists(titledFolder), true);
      assert.equal(wdir3.get(V7_ID), titledFolder);
    });
    await check("不再保留旧短 ID 入口（一个对话只有一个文件夹）", async () => {
      assert.equal(await pathExists(shortFolder), false);
    });
    await check("对话记录里的文件夹路径同步为新路径", async () => {
      const text = await readFile(join(titledFolder, "对话记录.md"), "utf8");
      assert.ok(text.includes("- 文件夹: `" + titledFolder + "`"), text);
      assert.ok(!text.includes("- 文件夹: `" + shortFolder + "`"), text);
    });

    titles3.set(V7_ID, snapshot3("完全不一样的标题"));
    fire3({
      type: "user/message", seq: ++seq3, time: Date.now(),
      data: { content: [{ type: "text", text: "继续下一轮" }], source: { kind: "user", rpcId: "rpc-" + seq3 } }
    });
    fire3({ type: "turn/end", seq: ++seq3, time: Date.now(), data: { turn: 2, reason: { kind: "completed" } } });
    await sleep(400);
    await check("标题再变化也不再移动文件夹（路径固定）", async () => {
      assert.equal(await pathExists(titledFolder), true);
      assert.equal(await pathExists(join(wsRootV7, "会话-完全不一样的标题")), false);
      assert.equal(await pathExists(join(wsRootV7, "会话-改过的标题")), false);
    });

    await rm(root3, { recursive: true, force: true });
  }

  await rm(root, { recursive: true, force: true });
  console.log("");
  console.log("结果: " + passed + " 通过, " + failed + " 失败");
  if (failed > 0) process.exit(1);
}

main().catch((error) => { console.error(error); process.exit(1); });