import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/api/app.ts";
import { VirtualClock, localDay } from "../src/core/clock.ts";
import { loadOrCreateConfig, mergeMemoryMcpConfig, saveConfig } from "../src/core/config.ts";
import { commitMemoryPaths, getMemoryHeadCommit, readMemoryGitLog } from "../src/core/git.ts";
import { AsyncMutex } from "../src/core/mutex.ts";
import { bootPsyberRuntime, type PsyberRuntime } from "../src/index.ts";
import { ulid } from "../src/core/ulid.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

let ctx: TestContext | null = null;
let runtime: PsyberRuntime | null = null;
const tempDirs: string[] = [];

afterEach(async () => {
  if (runtime) {
    await runtime.stop({ waitTimeoutMs: 2_000 });
    runtime = null;
  }
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = path.join(os.tmpdir(), `psyber-replay-mcp-test-${crypto.randomUUID()}`);
  tempDirs.push(dir);
  return dir;
}

function mcpRpc(
  method: string,
  params?: Record<string, unknown>,
  id: number | string = 1,
): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
}

async function callMcpTool(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: mcpRpc("tools/call", { name, arguments: args }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
    error?: { message?: string };
  };
  if (body.error) {
    return { isError: true, text: body.error.message ?? "RPC error" };
  }
  return {
    isError: Boolean(body.result?.isError),
    text: body.result?.content?.[0]?.text ?? "",
  };
}

function insertHistoricalEvent(
  c: Pick<TestContext, "db">,
  input: {
    seq: number;
    atMs: number;
    role: "user" | "assistant";
    kind?: "chat" | "wake" | "door_note";
    status?: "active" | "retracted" | "deleted";
    turnId: string;
    sessionId?: string;
    content: string;
    metadata?: Record<string, unknown>;
  },
): string {
  const id = ulid(input.atMs);
  c.db
    .query(
      `INSERT INTO events (
        id, seq, session_id, turn_id, client_message_id,
        group_id, version, status, role, kind,
        source, fonds, activity, content, thinking, metadata, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?, ?, 'import', 'test-import', NULL, ?, NULL, ?, ?)`,
    )
    .run(
      id,
      input.seq,
      input.sessionId ?? "import-sess-1",
      input.turnId,
      `import:test:${input.seq}`,
      input.status ?? "active",
      input.role,
      input.kind ?? "chat",
      input.content,
      input.metadata ? JSON.stringify(input.metadata) : null,
      input.atMs,
    );
  return id;
}

function extractStepId(output: string): string {
  const m = /^step_id:\s*(.+)$/m.exec(output);
  if (!m) throw new Error(`未能从任务包提取 step_id:\n${output.slice(0, 300)}`);
  return m[1]!.trim();
}

describe("对外记忆 MCP 第二阶段（单工具 memory_replay 搬家工具链）", () => {
  test("三重门控：replayToolsEnabled=false / read_only / 单令牌降权均隐藏并拒绝，/settings 校验生效", async () => {
    const c = (ctx = await createTestContext());
    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });

    const authHeaders = {
      authorization: `Bearer ${c.authToken}`,
      "content-type": "application/json",
    };

    const rwTokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "rw-client" }),
    });
    const rwToken = ((await rwTokRes.json()) as { token: string }).token;

    const roTokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "ro-client", accessMode: "read_only" }),
    });
    const roToken = ((await roTokRes.json()) as { token: string }).token;

    // 1. /settings 非法 replayToolsEnabled 校验
    const badPatch = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ memoryMcp: { replayToolsEnabled: "yes" } }),
    });
    expect(badPatch.status).toBe(400);

    // 2. 开启 MCP + read_write，但默认 replayToolsEnabled=false -> 不暴露且拒绝
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ memoryMcp: { enabled: true, accessMode: "read_write" } }),
    });
    const list1 = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${rwToken}`, "content-type": "application/json" },
      body: mcpRpc("tools/list"),
    });
    const tools1 = ((await list1.json()) as { result: { tools: Array<{ name: string }> } }).result.tools;
    expect(tools1.map((t) => t.name)).not.toContain("memory_replay");

    const call1 = await callMcpTool(app, rwToken, "memory_replay", { action: "status" });
    expect(call1.isError).toBe(true);
    expect(call1.text).toContain("replayToolsEnabled");

    // 3. 开启 replayToolsEnabled=true，但在全局 read_only 或令牌降权 read_only 下仍隐藏并拒绝
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ memoryMcp: { accessMode: "read_only", replayToolsEnabled: true } }),
    });
    const listGlobalRo = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${rwToken}`, "content-type": "application/json" },
      body: mcpRpc("tools/list"),
    });
    expect(
      ((await listGlobalRo.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(
        (t) => t.name,
      ),
    ).not.toContain("memory_replay");

    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ memoryMcp: { accessMode: "read_write", replayToolsEnabled: true } }),
    });
    const listTokenRo = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${roToken}`, "content-type": "application/json" },
      body: mcpRpc("tools/list"),
    });
    expect(
      ((await listTokenRo.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(
        (t) => t.name,
      ),
    ).not.toContain("memory_replay");
    const callTokenRo = await callMcpTool(app, roToken, "memory_replay", { action: "status" });
    expect(callTokenRo.isError).toBe(true);

    // 4. 三重门控全开后可见且可执行
    const listOk = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${rwToken}`, "content-type": "application/json" },
      body: mcpRpc("tools/list"),
    });
    expect(
      ((await listOk.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(
        (t) => t.name,
      ),
    ).toContain("memory_replay");
    const callOk = await callMcpTool(app, rwToken, "memory_replay", { action: "status" });
    expect(callOk.isError).toBe(false);
    expect(callOk.text).toContain("status: idle");
  });

  test("完整多日搬家闭环：低量日顺延、超长日不拆 turn 且豁免全局截断、历史时钟与 protectCoreFiles 分级放行、单步统一 Commit 与 replay_state 同步", async () => {
    // 真实当前时间为 2026-11-20，而搬家历史在 2026-06-12..15
    const c = (ctx = await createTestContext({
      initialTimeMs: Date.UTC(2026, 10, 20, 4, 0, 0),
    }));

    await c.tools.write(
      "core/self.md",
      "---\ntitle: 自我档案\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\n---\n我是 TestPsyber。",
    );
    await c.tools.write(
      "core/user.md",
      "---\ntitle: 对方档案\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\nname: 小林\npronoun: 她\n---\n对方叫小林。",
    );
    await c.tools.write(
      "threads/REGISTRY.yaml",
      "spaces:\n  walks:\n    title: 散步笔记\n    triggers: [散步, 公园]\n    decay: none\n    card_style: \"记录每次散步细节\"\n",
    );
    await c.tools.write(
      "threads/walks/park.md",
      "---\ntitle: 公园长椅\nkind: note\nstatus: active\ncreated: 2026-06-10\nupdated: 2026-06-10\n---\n六月初第一次路过南门那排槐树下的长椅。",
    );
    await commitMemoryPaths(
      c.dataDir,
      ["core/self.md", "core/user.md", "threads/REGISTRY.yaml", "threads/walks/park.md"],
      "memory(genesis): init baseline",
    );

    // 写入模拟 replay.ts --init --import-only 留下的 replay_state.json
    await fs.writeFile(
      path.join(c.dataDir, "replay_state.json"),
      JSON.stringify(
        {
          version: 1,
          sourcePath: "/tmp/synthetic.jsonl",
          importedDays: ["2026-06-12", "2026-06-13", "2026-06-14", "2026-06-15"],
          tidiedDays: [],
          results: {
            "2026-06-12": { day: "2026-06-12", importedAt: "2026-11-20T00:00:00Z", importedEvents: 2, importedAttachments: 0 },
            "2026-06-13": { day: "2026-06-13", importedAt: "2026-11-20T00:00:00Z", importedEvents: 2, importedAttachments: 0 },
            "2026-06-14": { day: "2026-06-14", importedAt: "2026-11-20T00:00:00Z", importedEvents: 4, importedAttachments: 0 },
            "2026-06-15": { day: "2026-06-15", importedAt: "2026-11-20T00:00:00Z", importedEvents: 2, importedAttachments: 0 },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // 2026-06-12 (周五) 正常日（> 500 字）+ 1 条不可泄露的用户撤回 & 1 条已删除消息
    let seq = 1;
    const t0612 = Date.UTC(2026, 5, 12, 12, 0, 0);
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t0612,
      role: "user",
      turnId: "t-0612-1",
      content:
        "周五晚上下班买了一杯手冲耶加雪菲，边走边听歌，还拍了照片。晚风很舒服，路过面包店时又顺便带了两只可颂回家，打算周末早上烤热了配咖啡吃。".repeat(8),
      metadata: { attachments: ["hash_coffee_01"] },
    });
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t0612 + 30_000,
      role: "assistant",
      turnId: "t-0612-1",
      content: "听起来这一周收尾得很松弛，花香调的豆子配晚风正好，可颂留到明早配咖啡一定很香。",
    });
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t0612 + 60_000,
      role: "user",
      status: "retracted",
      turnId: "t-0612-2",
      content: "SECRET_RETRACTED_TEXT_MUST_NOT_LEAK",
    });
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t0612 + 90_000,
      role: "user",
      status: "deleted",
      turnId: "t-0612-3",
      content: "SECRET_DELETED_TEXT_MUST_NOT_LEAK",
    });

    // 2026-06-13 (周六) 低量日（< 500 字），应当自动顺延并入 2026-06-14
    const t0613 = Date.UTC(2026, 5, 13, 13, 0, 0);
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t0613,
      role: "user",
      turnId: "t-0613-1",
      content: "周六午后打了个盹，懒洋洋的。",
    });
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t0613 + 20_000,
      role: "assistant",
      turnId: "t-0613-1",
      content: "周末本来就该留一点发呆的空隙。",
    });

    // 2026-06-14 (周日) 超长日：2 个 turn 共约 5400 字；配合 max_chars=4000 拆为 2 批且不切断同 turn，且总输出 > maxOutputChars(2000) 不被截断
    const t0614 = Date.UTC(2026, 5, 14, 14, 0, 0);
    const turn1User = "周日去河滨公园走了很远的路，看到很多有趣的小摊和街头艺人。" + "河风吹过树梢，".repeat(260);
    const turn1Asst = "能连续走那么久说明状态恢复得不错，我把河滨这段路记在心里。" + "细节很清晰，".repeat(260);
    const turn2User = "晚上回家后在阳台一起核对了接下来的读书单和散步路线，发现槐树长椅那边修好了。" + "路线补充，".repeat(260);
    const turn2Asst = "太好了，下回正好再去南门长椅坐一会儿。结尾标记：TAIL_MARKER_0614";
    insertHistoricalEvent(c, { seq: seq++, atMs: t0614, role: "user", turnId: "t-0614-1", content: turn1User });
    insertHistoricalEvent(c, { seq: seq++, atMs: t0614 + 20_000, role: "assistant", turnId: "t-0614-1", content: turn1Asst });
    insertHistoricalEvent(c, { seq: seq++, atMs: t0614 + 40_000, role: "user", turnId: "t-0614-2", content: turn2User });
    insertHistoricalEvent(c, { seq: seq++, atMs: t0614 + 60_000, role: "assistant", turnId: "t-0614-2", content: turn2Asst });

    // 2026-06-15 (周一) 正常日（> 500 字）
    const t0615 = Date.UTC(2026, 5, 15, 11, 0, 0);
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t0615,
      role: "user",
      turnId: "t-0615-1",
      content: "周一早上重新整理了书桌和日程本，把这周要读的两本书摆到台灯旁边，心情比上个月笃定很多。".repeat(8),
    });
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t0615 + 20_000,
      role: "assistant",
      turnId: "t-0615-1",
      content: "新的周一开局很稳，我在旁边陪你把节奏慢慢接住。".repeat(4),
    });

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });

    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "claude-desktop" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;

    // 故意把全局 maxOutputChars 调小为 2000，验证 memory_replay 豁免全局截断且 protectCoreFiles=true
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: {
          enabled: true,
          accessMode: "read_write",
          protectCoreFiles: true,
          replayToolsEnabled: true,
          maxOutputChars: 2000,
        },
      }),
    });

    // Step 1: start(all=true, max_chars=4000, min_chars=500) -> 拿到 2026-06-12 wrapup
    const s1 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "start",
      all: true,
      max_chars: 4000,
      min_chars: 500,
    });
    expect(s1.isError).toBe(false);
    expect(s1.text).toContain("day: 2026-06-12");
    expect(s1.text).toContain("phase: wrapup");
    expect(s1.text).toContain("media/hash_coffee_01");
    expect(s1.text).toContain("小林撤回了一条消息");
    expect(s1.text).not.toContain("SECRET_RETRACTED_TEXT_MUST_NOT_LEAK");
    expect(s1.text).not.toContain("SECRET_DELETED_TEXT_MUST_NOT_LEAK");
    const step1Id = extractStepId(s1.text);

    // 验证 protectCoreFiles=true 时搬家内放行 core/state.md 但拦截 core/self.md
    const blockedSelf = await callMcpTool(app, mcpToken, "memory_edit", {
      path: "core/self.md",
      old_string: "我是 TestPsyber。",
      new_string: "篡改自我",
    });
    expect(blockedSelf.isError).toBe(true);
    expect(blockedSelf.text).toContain("protectCoreFiles");

    const wState = await callMcpTool(app, mcpToken, "memory_write", {
      path: "core/state.md",
      content:
        "---\ntitle: 近期状态\nkind: note\nstatus: active\ncreated: 2026-06-12\nupdated: 2026-06-12\n---\n## 短期状态与待办\n- [至 2026-06-18] 本周整理散步路线（[[06-12 晚风手冲]]）\n",
    });
    expect(wState.isError).toBe(false);
    expect(wState.text).toContain("已暂存至当前搬家步骤");

    const wEp1 = await callMcpTool(app, mcpToken, "memory_write", {
      path: "episodes/2026/06/12/ep-coffee.md",
      content:
        "---\ntitle: 06-12 晚风手冲\nkind: episode\nstatus: active\ncreated: 2026-06-12\nupdated: 2026-06-12\n---\n买了一杯花香调的耶加雪菲，拍了 [照片](media/hash_coffee_01)。",
    });
    expect(wEp1.isError).toBe(false);

    // 确认步内未碎提交 git
    const headBeforeNext = await getMemoryHeadCommit(c.dataDir);
    const logBeforeNext = await readMemoryGitLog(c.dataDir, { limit: 10 });
    expect(logBeforeNext.ok).toBe(true);
    if (logBeforeNext.ok) {
      expect(logBeforeNext.stdout).not.toContain("06-12");
    }

    // 交卷 Step 1 -> 无日反思/雷达线索时跳过 bedtime 核实，直接进入独立纯净 phase: gist（隔离 <user>/注册表/雷达，并拦截非 gists/ 写入）
    const s2 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: step1Id,
      summary: "记06-12晚风手冲",
    });
    expect(s2.isError).toBe(false);
    expect(s2.text).toContain("day: 2026-06-12");
    expect(s2.text).toContain("phase: gist");
    expect(s2.text).toContain("<gist_rules>");
    expect(s2.text).toContain("<gist_context>");
    expect(s2.text).not.toContain("<user>");
    expect(s2.text).not.toContain("threads/REGISTRY.yaml");
    const blockedNonGist = await callMcpTool(app, mcpToken, "memory_write", {
      path: "core/state.md",
      content: "---\ntitle: 禁止改\nkind: note\nstatus: active\ncreated: 2026-06-12\nupdated: 2026-06-12\n---\n应被拦截",
    });
    expect(blockedNonGist.isError).toBe(true);
    expect(blockedNonGist.text).toContain("phase: gist");
    const headAfterStep1 = await getMemoryHeadCommit(c.dataDir);
    expect(headAfterStep1).not.toBe(headBeforeNext);

    const wIdx1 = await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-06-12.md",
      content:
        "---\ntitle: 2026-06-12 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-12\nupdated: 2026-06-12\n---\n周五晚买了一杯耶加雪菲散步放松，周末节奏慢了下来。",
    });
    expect(wIdx1.isError).toBe(false);

    // Step 3: 交卷 2026-06-12 bedtime -> 2026-06-13 为低量日(<500字)自动顺延，直接进入 2026-06-14 wrapup 1/2（携带 06-13 对话）
    const step2Id = extractStepId(s2.text);
    const s3 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: step2Id,
      summary: "06-12日梗概",
    });
    expect(s3.isError).toBe(false);
    expect(s3.text).toContain("day: 2026-06-14");
    expect(s3.text).toContain("phase: wrapup");
    expect(s3.text).toContain("wrapup_part: 1/2");
    expect(s3.text).toContain("低量顺延 1 天");
    expect(s3.text).toContain("周六午后打了个盹");
    expect(s3.text).toContain("周日去河滨公园");
    expect(s3.text).toContain("能连续走那么久说明状态恢复得不错");
    // 确认 turn1 完整保留且不被全局 maxOutputChars=2000 截断
    expect(s3.text.length).toBeGreaterThan(2500);
    expect(s3.text).not.toContain("记忆输出已截断");
    expect(s3.text).not.toContain("TAIL_MARKER_0614");

    // Step 4: 交卷 2026-06-14 wrapup 1/2 -> 进入 2026-06-14 wrapup 2/2
    const s4 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s3.text),
      summary: "06-13至14前半整理",
    });
    expect(s4.isError).toBe(false);
    expect(s4.text).toContain("day: 2026-06-14");
    expect(s4.text).toContain("phase: wrapup");
    expect(s4.text).toContain("wrapup_part: 2/2");
    expect(s4.text).toContain("TAIL_MARKER_0614");

    // 编辑历史卡 threads/walks/park.md，验证 updated_at 保持历史日期 2026-06-14 而非现实 2026-11-20
    const editPark = await callMcpTool(app, mcpToken, "memory_edit", {
      path: "threads/walks/park.md",
      old_string: "updated: 2026-06-10\n---\n六月初第一次路过南门那排槐树下的长椅。",
      new_string: "updated: 2026-06-14\n---\n六月初第一次路过南门那排槐树下的长椅，6月14日再看已修缮完毕。",
    });
    expect(editPark.isError).toBe(false);
    const parkRow = c.index.getRow("threads/walks/park.md");
    expect(parkRow).not.toBeNull();
    expect(localDay(parkRow!.updated_at, "Asia/Shanghai")).toBe("2026-06-14");

    // 交卷 2026-06-14 wrapup 2/2 -> 进入 2026-06-14 独立纯净 gist
    const s5 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s4.text),
      summary: "06-14后半与长椅更新",
    });
    expect(s5.isError).toBe(false);
    expect(s5.text).toContain("day: 2026-06-14");
    expect(s5.text).toContain("phase: gist");
    expect(s5.text).toContain("gists/days/2026-06-14.md");

    // 写 2026-06-14 日梗概并交卷 -> 周日触发 reflect_weekly
    const wIdx2 = await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-06-14.md",
      content:
        "---\ntitle: 2026-06-14 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-14\nupdated: 2026-06-14\n---\n河滨长走后复盘散步路线，南门槐树长椅也修好了。",
    });
    expect(wIdx2.isError).toBe(false);

    const s6 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s5.text),
      summary: "06-14日梗概",
    });
    expect(s6.isError).toBe(false);
    expect(s6.text).toContain("day: 2026-06-14");
    expect(s6.text).toContain("phase: reflect_weekly");
    expect(s6.text).toContain("core/open.md");

    // 周反思期放行 core/open.md，继续拦截 core/self.md
    const wOpen = await callMcpTool(app, mcpToken, "memory_write", {
      path: "core/open.md",
      content:
        "---\ntitle: 未完挂念\nkind: note\nstatus: active\ncreated: 2026-06-14\nupdated: 2026-06-14\n---\n- 下次再去南门槐树长椅坐坐。\n",
    });
    expect(wOpen.isError).toBe(false);

    // 交卷周反思 -> 进入 2026-06-15 wrapup -> bedtime -> finished
    const s7 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s6.text),
      summary: "首周周反思",
    });
    expect(s7.isError).toBe(false);
    expect(s7.text).toContain("day: 2026-06-15");
    expect(s7.text).toContain("phase: wrapup");

    const s8 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s7.text),
      summary: "06-15切片跳过",
    });
    expect(s8.isError).toBe(false);
    expect(s8.text).toContain("day: 2026-06-15");
    expect(s8.text).toContain("phase: gist");

    await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-06-15.md",
      content:
        "---\ntitle: 2026-06-15 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-15\nupdated: 2026-06-15\n---\n周一整理书桌与书单，状态笃定。",
    });
    const sDone = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s8.text),
      summary: "06-15日梗概",
    });
    expect(sDone.isError).toBe(false);
    expect(sDone.text).toContain("status: finished");
    expect(sDone.text).toContain("共完成 3 天");
    expect(sDone.text).toContain("低量顺延 1 天");

    // 搬家退出活跃步骤后，非搬家态下 protectCoreFiles=true 重新拦死 core/state.md
    const blockedAfterReplay = await callMcpTool(app, mcpToken, "memory_edit", {
      path: "core/state.md",
      old_string: "本周整理散步路线",
      new_string: "擅自篡改",
    });
    expect(blockedAfterReplay.isError).toBe(true);
    expect(blockedAfterReplay.text).toContain("protectCoreFiles");

    // replay_state.json 同步检查（含低量顺延、processedEvents 与周反思新写卡片）
    const replayStateRaw = JSON.parse(
      await fs.readFile(path.join(c.dataDir, "replay_state.json"), "utf8"),
    ) as {
      tidiedDays: string[];
      results: Record<
        string,
        { deferredToNext?: boolean; processedEvents?: number; touchedMemoryPaths?: string[] }
      >;
    };
    expect(replayStateRaw.tidiedDays).toEqual(["2026-06-12", "2026-06-13", "2026-06-14", "2026-06-15"]);
    expect(replayStateRaw.results["2026-06-12"]?.processedEvents).toBe(3);
    expect(replayStateRaw.results["2026-06-13"]?.deferredToNext).toBe(true);
    expect(replayStateRaw.results["2026-06-14"]?.processedEvents).toBe(6);
    expect(replayStateRaw.results["2026-06-14"]?.touchedMemoryPaths).toContain("core/open.md");
  });

  test("断线/换窗口不传或错传 step_id 原样续接防跳步；abort(rollback=true) 安全回滚且保留用户未跟踪杂文件", async () => {
    const c = (ctx = await createTestContext());
    await c.tools.write(
      "threads/REGISTRY.yaml",
      "spaces:\n  walks:\n    title: 散步笔记\n    triggers: [散步]\n    decay: none\n    card_style: \"记录每次散步\"\n",
    );
    await c.tools.write(
      "threads/walks/park.md",
      "---\ntitle: 公园长椅\nkind: note\nstatus: active\ncreated: 2026-06-10\nupdated: 2026-06-10\n---\n原版公园长椅内容。",
    );
    await commitMemoryPaths(
      c.dataDir,
      ["threads/REGISTRY.yaml", "threads/walks/park.md"],
      "memory(genesis): base",
    );

    const t0 = Date.UTC(2026, 5, 20, 12, 0, 0);
    insertHistoricalEvent(c, {
      seq: 1,
      atMs: t0,
      role: "user",
      turnId: "t-1",
      content: "今天又去公园散步，顺便带了相机拍槐花。",
    });
    insertHistoricalEvent(c, {
      seq: 2,
      atMs: t0 + 10_000,
      role: "assistant",
      turnId: "t-1",
      content: "六月槐花快落了吧，拍下来刚好留个影。",
    });

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });
    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "cursor" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: { enabled: true, accessMode: "read_write", replayToolsEnabled: true },
      }),
    });

    const startRes = await callMcpTool(app, mcpToken, "memory_replay", { action: "start", days: 1 });
    const stepId = extractStepId(startRes.text);

    // 步骤内新建卡片 + 修改旧卡片 + 用户自己放了一个未跟踪杂文件
    await callMcpTool(app, mcpToken, "memory_write", {
      path: "episodes/2026/06/20/ep-draft.md",
      content: "---\ntitle: 06-20 槐花草稿\nkind: episode\nstatus: active\ncreated: 2026-06-20\nupdated: 2026-06-20\n---\n草稿",
    });
    await callMcpTool(app, mcpToken, "memory_edit", {
      path: "threads/walks/park.md",
      old_string: "原版公园长椅内容。",
      new_string: "中途写歪的长椅修改。",
    });
    const scratchPath = path.join(c.dataDir, "memory", "user-scratch.txt");
    await fs.writeFile(scratchPath, "KEEP_USER_SCRATCH_SAFE", "utf8");

    // 模拟新窗口不传 step_id 或错传 step_id 调 next / start -> 必须原样续接，不推进游标
    const resumeNoId = await callMcpTool(app, mcpToken, "memory_replay", { action: "next" });
    expect(resumeNoId.text).toContain(`step_id: ${stepId}`);
    expect(resumeNoId.text).toContain("续接上次未提交步骤");
    expect(resumeNoId.text).toContain("episodes/2026/06/20/ep-draft.md");
    expect(c.events.getCursor("daily_wrapup")).toBeNull();

    const resumeWrongId = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: "wrong-id",
    });
    expect(resumeWrongId.text).toContain(`step_id: ${stepId}`);
    expect(c.events.getCursor("daily_wrapup")).toBeNull();

    const resumeStart = await callMcpTool(app, mcpToken, "memory_replay", { action: "start", days: 1 });
    expect(resumeStart.text).toContain(`step_id: ${stepId}`);
    expect(resumeStart.text).toContain("续接上次未提交步骤");

    // abort(rollback=true) 安全回滚
    const abortRes = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "abort",
      rollback: true,
    });
    expect(abortRes.isError).toBe(false);
    expect(abortRes.text).toContain("status: aborted");

    // 新建草稿被删除，旧卡恢复原貌，用户未跟踪杂文件完好，索引已清除草稿，游标未推进
    await expect(
      fs.access(path.join(c.dataDir, "memory", "episodes/2026/06/20/ep-draft.md")),
    ).rejects.toThrow();
    expect(
      await fs.readFile(path.join(c.dataDir, "memory", "threads/walks/park.md"), "utf8"),
    ).toContain("原版公园长椅内容。");
    expect(await fs.readFile(scratchPath, "utf8")).toBe("KEEP_USER_SCRATCH_SAFE");
    expect(c.index.getRow("episodes/2026/06/20/ep-draft.md")).toBeNull();
    expect(c.events.getCursor("daily_wrapup")).toBeNull();
  });

  test("搬家完毕关闭 MCP 回家后（热切换 + 重启开机），绝不对历史已搬家日期误跑 bedtime 或全量反思", async () => {
    const dataDir = await makeTempDir();
    // 当前时间：2026-11-26 14:00（白天清醒期，最容易触发 catchUpMissedBedtime）
    const clock = new VirtualClock(Date.UTC(2026, 10, 26, 6, 0, 0), "Asia/Shanghai");
    const mockChat = new MockChatModel();

    runtime = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: mockChat,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      writeLocalPairFile: false,
    });

    // 插入一条半年前的历史导入对话（2026-06-10）
    insertHistoricalEvent(runtime, {
      seq: 1,
      atMs: Date.UTC(2026, 5, 10, 12, 0, 0),
      role: "user",
      turnId: "t-hist-1",
      content: "六月十号聊过的老事情，搬家时要整理掉。",
    });
    insertHistoricalEvent(runtime, {
      seq: 2,
      atMs: Date.UTC(2026, 5, 10, 12, 1, 0),
      role: "assistant",
      turnId: "t-hist-1",
      content: "好，我记下来。",
    });

    const authToken = "psb_home_check_01";
    const { hashBearerToken } = await import("../src/api/pairing.ts");
    const devEntry = {
      deviceId: "dev-home-1",
      tokenHash: hashBearerToken(authToken),
      deviceName: "Home Mac",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    };
    runtime.config.auth.devices.push(devEntry);
    runtime.config.circadian = {
      ...(runtime.config.circadian ?? {
        sleepStart: "23:30",
        sleepEnd: "07:30",
        heartbeatIntervalMin: 15,
        proactiveEnabled: false,
        proactiveMinGapMin: 240,
        proactiveCooldownMin: 180,
      }),
      proactiveEnabled: false,
    };
    runtime.config.memoryMcp = mergeMemoryMcpConfig(runtime.config.memoryMcp, {
      enabled: true,
      accessMode: "read_write",
      replayToolsEnabled: true,
    });
    await saveConfig(dataDir, runtime.config);
    await runtime.reloadMemoryMcpConfigFromDisk();

    const authHeaders = { authorization: `Bearer ${authToken}`, "content-type": "application/json" };
    const tokRes = await runtime.app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "migrator" }),
    });
    expect(tokRes.status).toBe(201);
    const mcpToken = ((await tokRes.json()) as { token: string }).token;

    // 跑完这 1 天搬家（wrapup + bedtime）
    const s1 = await callMcpTool(runtime.app, mcpToken, "memory_replay", { action: "start", all: true });
    await callMcpTool(runtime.app, mcpToken, "memory_write", {
      path: "episodes/2026/06/10/ep-old.md",
      content: "---\ntitle: 06-10 往事\nkind: episode\nstatus: active\ncreated: 2026-06-10\nupdated: 2026-06-10\n---\n六月十号的老事情。",
    });
    const s2 = await callMcpTool(runtime.app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s1.text),
      summary: "记06-10往事",
    });
    await callMcpTool(runtime.app, mcpToken, "memory_write", {
      path: "gists/days/2026-06-10.md",
      content: "---\ntitle: 2026-06-10 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-10\nupdated: 2026-06-10\n---\n记下了六月十号往事。",
    });
    const sEnd = await callMcpTool(runtime.app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s2.text),
      summary: "06-10日梗概",
    });
    expect(sEnd.text).toContain("status: finished");

    // 1. 热切换关闭 MCP 回家：tickHeartbeat 绝不触发 sleep_tidy
    const offCfg = await loadOrCreateConfig(dataDir, clock.now());
    offCfg.memoryMcp = mergeMemoryMcpConfig(offCfg.memoryMcp, { enabled: false });
    await saveConfig(dataDir, offCfg);
    await runtime.reloadMemoryMcpConfigFromDisk();

    const hb = await runtime.tickHeartbeat();
    expect(hb.action).toBe("idle");
    expect(mockChat.requests).toHaveLength(0);

    // 2. 停机后以 catchUpMissedBedtime: true 重启，仍绝不对 2026-06-10 重跑 bedtime
    await runtime.stop({ waitTimeoutMs: 2_000 });
    runtime = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: mockChat,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: true,
      writeLocalPairFile: false,
    });
    await runtime.waitForIdle(2_000);
    expect(mockChat.requests).toHaveLength(0);
    expect(runtime.events.getBedtimeNightDate()).toBe("2026-06-10");
    const headCommit = await getMemoryHeadCommit(dataDir);
    const weeklyRow = runtime.db
      .query("SELECT last_event_id FROM task_cursors WHERE task_key = 'reflect_weekly'")
      .get() as { last_event_id: string } | null;
    expect(weeklyRow?.last_event_id).toBe(headCommit!);
  });

  test("CLI 脚本 scripts/memory_mcp.ts 支持 --replay 开关与 disable 未收尾搬家步骤提醒", async () => {
    const c = (ctx = await createTestContext());
    insertHistoricalEvent(c, {
      seq: 1,
      atMs: Date.UTC(2026, 5, 18, 12, 0, 0),
      role: "user",
      turnId: "t-cli-1",
      content: "CLI 搬家提醒测试对话。",
    });
    // 先释放 db 句柄避免影响 CLI 只读打开检查
    const dataDir = c.dataDir;
    const scriptPath = path.resolve(import.meta.dir, "../scripts/memory_mcp.ts");
    const runCli = async (args: string[]) => {
      const proc = Bun.spawn(["bun", "run", scriptPath, "--data-dir", dataDir, ...args], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout, stderr };
    };

    const en = await runCli(["enable", "--mode", "read_write", "--replay"]);
    expect(en.code).toBe(0);
    expect(en.stdout).toContain("replayToolsEnabled=true");

    const st = await runCli(["status"]);
    expect(st.code).toBe(0);
    expect(st.stdout).toContain("开启（允许 memory_replay）");

    // 开启一个未结算步骤后执行 disable，应打印提醒
    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });
    const reloaded = await loadOrCreateConfig(dataDir, c.clock.now());
    c.config.memoryMcp = reloaded.memoryMcp;
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "cli-test" }),
    });
    expect(tokRes.status).toBe(201);
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await callMcpTool(app, mcpToken, "memory_replay", { action: "start", days: 1 });

    const dis = await runCli(["disable"]);
    expect(dis.code).toBe(0);
    expect(dis.stderr).toContain("检测到仍有未结算的搬家步骤");
  });

  test("并发回归与无基准提交回滚：并发 next/write 零死锁不重复结算，空仓回滚显式警告无法还原的旧文件", async () => {
    const c = (ctx = await createTestContext());
    // 空 Git 仓库（无任何 commit，baseCommit === null），但磁盘上预先有一个未提交旧卡片
    await c.tools.write(
      "lessons/preexisting.md",
      "---\ntitle: 经验·既有旧卡\nkind: lesson\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\nwhen_to_recall: 测试空仓回滚\n---\n旧内容。",
    );

    const t1 = Date.UTC(2026, 5, 22, 12, 0, 0);
    insertHistoricalEvent(c, {
      seq: 1,
      atMs: t1,
      role: "user",
      turnId: "t-c-1",
      content: "并发与空仓回滚测试对话第一句。",
    });
    insertHistoricalEvent(c, {
      seq: 2,
      atMs: t1 + 10_000,
      role: "assistant",
      turnId: "t-c-1",
      content: "并发与空仓回滚测试对话第二句。",
    });

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });
    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "race-client" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: { enabled: true, accessMode: "read_write", replayToolsEnabled: true },
      }),
    });

    // 1. 空仓（baseCommit === null）修改已有文件 + 新建文件 -> abort(rollback=true) 删新建并显式警告旧文件无法还原
    const s0 = await callMcpTool(app, mcpToken, "memory_replay", { action: "start", days: 1 });
    expect(s0.isError).toBe(false);
    await callMcpTool(app, mcpToken, "memory_edit", {
      path: "lessons/preexisting.md",
      old_string: "旧内容。",
      new_string: "被改后的内容。",
    });
    await callMcpTool(app, mcpToken, "memory_write", {
      path: "episodes/2026/06/22/ep-temp.md",
      content:
        "---\ntitle: 06-22 临时卡\nkind: episode\nstatus: active\ncreated: 2026-06-22\nupdated: 2026-06-22\n---\n临时内容。",
    });

    const abortNoBase = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "abort",
      rollback: true,
    });
    expect(abortNoBase.isError).toBe(false);
    expect(abortNoBase.text).toContain("删除新建 1 个");
    expect(abortNoBase.text).toContain("[警告]");
    expect(abortNoBase.text).toContain("lessons/preexisting.md");
    await expect(
      fs.access(path.join(c.dataDir, "memory", "episodes/2026/06/22/ep-temp.md")),
    ).rejects.toThrow();

    // 2. 并发发送两个相同 step_id 的 next + 一个 memory_write：在 gitMutex 内严格串行，零死锁且不跳过 bedtime
    const s1 = await callMcpTool(app, mcpToken, "memory_replay", { action: "start", days: 1 });
    const wrapupStepId = extractStepId(s1.text);
    const [n1, n2, wConcurrent] = await Promise.all([
      callMcpTool(app, mcpToken, "memory_replay", {
        action: "next",
        step_id: wrapupStepId,
        summary: "并发交卷1",
      }),
      callMcpTool(app, mcpToken, "memory_replay", {
        action: "next",
        step_id: wrapupStepId,
        summary: "并发交卷2",
      }),
      callMcpTool(app, mcpToken, "memory_write", {
        path: "episodes/2026/06/22/ep-race.md",
        content:
          "---\ntitle: 06-22 并发写卡\nkind: episode\nstatus: active\ncreated: 2026-06-22\nupdated: 2026-06-22\n---\n并发写入内容。",
      }),
    ]);

    expect(n1.isError).toBe(false);
    expect(n2.isError).toBe(false);
    // 若 wConcurrent 排在 next 之前则正常落入 wrapup，若排在 next 之后切入 phase: gist 则应被独立梗概轮边界安全拦截
    if (wConcurrent.isError) {
      expect(wConcurrent.text).toContain("phase: gist");
    }
    // 两者之一结算 wrapup 进入 gist，另一者在锁内看到已进入 gist 且 step_id 不匹配 -> 原样续接 gist，绝不跳过
    expect(n1.text).toContain("phase: gist");
    expect(n2.text).toContain("phase: gist");
    expect([n1.text, n2.text].some((t) => t.includes("续接上次未提交步骤"))).toBe(true);
    expect(c.events.getBedtimeNightDate()).toBeNull();
  });

  test("工具 annotations、compact_rules（含新窗口自动回退完整规则）、跨批低量顺延与 stepSeq 连续递增", async () => {
    const c = (ctx = await createTestContext());
    await c.tools.write(
      "core/self.md",
      "---\ntitle: 关于我\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\n---\n我是 Roy。",
    );
    await c.tools.write(
      "core/user.md",
      "---\ntitle: 关于TA\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\nname: Joy\n---\n对方叫 Joy。",
    );
    await commitMemoryPaths(c.dataDir, ["core/self.md", "core/user.md"], "memory(genesis): init");

    // 2026-06-23 正常日（> 500 字），2026-06-24 低量日（< 500 字），2026-06-28 周日（验证跨批顺延合并 + compact_rules 下周反思仍完整下发 <reflect_rules>）
    let seq = 1;
    const t23 = Date.UTC(2026, 5, 23, 12, 0, 0);
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t23,
      role: "user",
      turnId: "t-23",
      content: "第一天正常长度对话。".repeat(60),
    });
    const t24 = Date.UTC(2026, 5, 24, 12, 0, 0);
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t24,
      role: "user",
      turnId: "t-24",
      content: "第二天很短",
    });
    const t28 = Date.UTC(2026, 5, 28, 12, 0, 0);
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: t28,
      role: "user",
      turnId: "t-28",
      content: "周日正常对话。".repeat(60),
    });

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });
    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "annot-client" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: { enabled: true, accessMode: "read_write", replayToolsEnabled: true },
      }),
    });

    // 1. 校验 tools/list 所有工具 annotations 均为 destructiveHint: false，且读写标注准确
    const listRes = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
      body: mcpRpc("tools/list"),
    });
    const tools = (
      (await listRes.json()) as {
        result: {
          tools: Array<{
            name: string;
            annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
          }>;
        };
      }
    ).result.tools;
    expect(tools).toHaveLength(9);
    for (const t of tools) {
      expect(t.annotations?.destructiveHint).toBe(false);
      expect(t.annotations?.openWorldHint).toBe(false);
      const isWrite = t.name === "memory_write" || t.name === "memory_edit" || t.name === "memory_replay";
      expect(t.annotations?.readOnlyHint).toBe(!isWrite);
    }

    // 2. start(days=2, min_chars=500, compact_rules=true)：首步保留完整规则，stepSeq = #1
    const s1 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "start",
      days: 2,
      min_chars: 500,
      compact_rules: true,
    });
    expect(s1.isError).toBe(false);
    expect(extractStepId(s1.text)).toBe("2026-06-23:wrapup:1#1");
    expect(s1.text).toContain("<tidy_rules>");
    expect(s1.text).toContain("<self>");

    // 3. 连续 next 进入 gist：compact_rules 生效省略重复规则，stepSeq = #2
    const s2 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: "2026-06-23:wrapup:1#1",
      summary: "06-23切片",
    });
    expect(s2.isError).toBe(false);
    expect(extractStepId(s2.text)).toBe("2026-06-23:gist:1#2");
    expect(s2.text).toContain("compact_rules");
    expect(s2.text).not.toContain("<gist_rules>\n");
    expect(s2.text).not.toContain("<self>\n");

    // 4. 新窗口续接（不传 step_id）：自动回退为完整规则
    const resumed = await callMcpTool(app, mcpToken, "memory_replay", { action: "next" });
    expect(resumed.isError).toBe(false);
    expect(extractStepId(resumed.text)).toBe("2026-06-23:gist:1#2");
    expect(resumed.text).toContain("续接上次未提交步骤");
    expect(resumed.text).toContain("<gist_rules>");
    expect(resumed.text).toContain("<self>");

    // 5. 结算 06-23 gist 后，窗口末尾的 06-24（低量 < 500）自动顺延并拉入 06-28 合并消化，stepSeq 连续为 #3（无空跳）
    const s3 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: "2026-06-23:gist:1#2",
      summary: "06-23日梗概",
    });
    expect(s3.isError).toBe(false);
    expect(extractStepId(s3.text)).toBe("2026-06-28:wrapup:1#3");
    expect(s3.text).toContain("低量顺延 1 天");
    expect(s3.text).toContain("第二天很短");
    expect(s3.text).toContain("周日正常对话");
    expect(s3.text).toContain("四个整理问题");
    expect(s3.text).toContain("felt");
    expect(s3.text).toContain("source_seq");

    // 6. 写入一张实质卡片并推进到周反思：即使开启了 compact_rules，reflect_weekly 也必须完整下发 <reflect_rules>、<self>、<user>
    await callMcpTool(app, mcpToken, "memory_write", {
      path: "episodes/2026/06/28/ep-sunday.md",
      content:
        "---\ntitle: 06-28 周日记录\nkind: episode\nstatus: active\ncreated: 2026-06-28\nupdated: 2026-06-28\n---\n周日对话记录。",
    });
    const s4 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: "2026-06-28:wrapup:1#3",
      summary: "06-28切片",
    });
    expect(extractStepId(s4.text)).toBe("2026-06-28:gist:1#4");
    const s5 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: "2026-06-28:gist:1#4",
      summary: "06-28日梗概",
    });
    expect(s5.isError).toBe(false);
    expect(extractStepId(s5.text)).toBe("2026-06-28:reflect_weekly:1#5");
    expect(s5.text).toContain("<reflect_rules>");
    expect(s5.text).toContain("<self>");
    expect(s5.text).not.toContain("规则模式：compact_rules");
  });

  test("高敏私密区（sensitive/）在搬家期间准写不准读：支持新建与同步改写，禁覆写既有卡、禁编辑读取且不回流 bedtime 摘要", async () => {
    const c = (ctx = await createTestContext());
    await c.tools.write(
      "sensitive/health-existing.md",
      "---\ntitle: 健康·既有隐私\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\nwhen_to_recall: 过敏史\n---\nEXISTING_SECRET_DO_NOT_OVERWRITE",
    );
    await commitMemoryPaths(c.dataDir, ["sensitive/health-existing.md"], "memory(genesis): sensitive base");

    const t0 = Date.UTC(2026, 5, 29, 14, 0, 0);
    insertHistoricalEvent(c, {
      seq: 1,
      atMs: t0,
      role: "user",
      turnId: "t-sens-1",
      content: "今晚聊了些很私密的事，记得单独收好。",
    });
    insertHistoricalEvent(c, {
      seq: 2,
      atMs: t0 + 10_000,
      role: "assistant",
      turnId: "t-sens-1",
      content: "嗯，我收进私密抽屉，不在普通日记里写细节。",
    });

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });
    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "sens-client" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: { enabled: true, accessMode: "read_write", replayToolsEnabled: true },
      }),
    });

    // 1. 非搬家态：仍禁止写入 sensitive/
    const blockedOutside = await callMcpTool(app, mcpToken, "memory_write", {
      path: "sensitive/intimacy-outside.md",
      content:
        "---\ntitle: 亲密·非搬家写入\nkind: episode\nstatus: active\ncreated: 2026-06-29\nupdated: 2026-06-29\nwhen_to_recall: 测试\n---\n不应成功。",
    });
    expect(blockedOutside.isError).toBe(true);
    expect(blockedOutside.text).toContain("禁止读写");

    // 2. 开启搬家步骤：准写新卡 + 允许同步修订自己刚新建的卡
    const s1 = await callMcpTool(app, mcpToken, "memory_replay", { action: "start", days: 1 });
    expect(s1.isError).toBe(false);
    const step1Id = extractStepId(s1.text);

    const wNew = await callMcpTool(app, mcpToken, "memory_write", {
      path: "sensitive/intimacy-0629.md",
      content:
        "---\ntitle: 亲密·06-29私密记录\nkind: episode\nstatus: active\ncreated: 2026-06-29\nupdated: 2026-06-29\nwhen_to_recall: 聊到私密互动习惯时\n---\nSENSITIVE_BODY_SECRET_V1",
    });
    expect(wNew.isError).toBe(false);
    expect(wNew.text).toContain("已暂存至当前搬家步骤");

    const wSameStepUpdate = await callMcpTool(app, mcpToken, "memory_write", {
      path: "sensitive/intimacy-0629.md",
      content:
        "---\ntitle: 亲密·06-29私密记录\nkind: episode\nstatus: active\ncreated: 2026-06-29\nupdated: 2026-06-29\nwhen_to_recall: 聊到私密互动习惯时\n---\nSENSITIVE_BODY_SECRET_V2",
    });
    expect(wSameStepUpdate.isError).toBe(false);

    // 3. 搬家期间仍严禁覆写既有私密卡、严禁 edit / read / glob / grep
    const blockedOverwrite = await callMcpTool(app, mcpToken, "memory_write", {
      path: "sensitive/health-existing.md",
      content:
        "---\ntitle: 健康·试图覆盖\nkind: note\nstatus: active\ncreated: 2026-06-29\nupdated: 2026-06-29\nwhen_to_recall: 过敏史\n---\nOVERWRITTEN",
    });
    expect(blockedOverwrite.isError).toBe(true);
    expect(blockedOverwrite.text).toContain("禁止覆写已存在文件");
    expect(
      await fs.readFile(path.join(c.dataDir, "memory", "sensitive/health-existing.md"), "utf8"),
    ).toContain("EXISTING_SECRET_DO_NOT_OVERWRITE");

    const blockedEdit = await callMcpTool(app, mcpToken, "memory_edit", {
      path: "sensitive/intimacy-0629.md",
      old_string: "SENSITIVE_BODY_SECRET_V2",
      new_string: "EDITED",
    });
    expect(blockedEdit.isError).toBe(true);
    expect(blockedEdit.text).toContain("仅支持单向新建写入");

    const blockedRead = await callMcpTool(app, mcpToken, "memory_read", {
      path: "sensitive/intimacy-0629.md",
    });
    expect(blockedRead.isError).toBe(true);
    expect(blockedRead.text).toContain("屏蔽高敏私密区");

    const blockedGlob = await callMcpTool(app, mcpToken, "memory_glob", { pattern: "sensitive/*" });
    expect(blockedGlob.isError).toBe(true);

    // 4. 结算进入 gist：新私密卡已落盘并提交，但 gist 素材绝不回流敏感正文
    const s2 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: step1Id,
      summary: "记06-29私密卡",
    });
    expect(s2.isError).toBe(false);
    expect(s2.text).toContain("phase: gist");
    expect(s2.text).not.toContain("SENSITIVE_BODY_SECRET_V2");
    expect(s2.text).not.toContain("sensitive/intimacy-0629.md");
    expect(
      await fs.readFile(path.join(c.dataDir, "memory", "sensitive/intimacy-0629.md"), "utf8"),
    ).toContain("SENSITIVE_BODY_SECRET_V2");

    // 5. 收尾结束搬家后，再次禁止写入 sensitive/
    const sDone = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s2.text),
      summary: "06-29日梗概",
    });
    expect(sDone.text).toContain("status: finished");

    const blockedAfter = await callMcpTool(app, mcpToken, "memory_write", {
      path: "sensitive/intimacy-after.md",
      content:
        "---\ntitle: 亲密·结束后写入\nkind: episode\nstatus: active\ncreated: 2026-06-29\nupdated: 2026-06-29\nwhen_to_recall: 测试\n---\n不应成功。",
    });
    expect(blockedAfter.isError).toBe(true);
    expect(blockedAfter.text).toContain("禁止读写");
  });

  test("output_to_file=true 将完整任务包落盘到 .tmp/replay_step.md 并仅返回极简指针，结算完成后自动清理", async () => {
    const c = (ctx = await createTestContext());
    const t0 = Date.UTC(2026, 5, 30, 14, 0, 0);
    insertHistoricalEvent(c, {
      seq: 1,
      atMs: t0,
      role: "user",
      turnId: "t-file-1",
      content: "测试落盘模式原始对话：<plan>保留原文不折叠</plan>",
    });
    insertHistoricalEvent(c, {
      seq: 2,
      atMs: t0 + 10_000,
      role: "assistant",
      turnId: "t-file-1",
      content: "收到，落盘文件应保留完整正文。",
    });

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });
    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "file-client" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: { enabled: true, accessMode: "read_write", replayToolsEnabled: true },
      }),
    });

    const s1 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "start",
      days: 1,
      output_to_file: true,
    });
    expect(s1.isError).toBe(false);
    expect(s1.text).toContain("status: step");
    expect(s1.text).toContain("task_file:");
    expect(s1.text).not.toContain("<tidy_rules>");
    expect(s1.text).not.toContain("保留原文不折叠");

    const fileMatch = /^task_file:\s*(.+)$/m.exec(s1.text);
    expect(fileMatch).not.toBeNull();
    const taskFilePath = fileMatch![1]!.trim();
    const fileContent1 = await fs.readFile(taskFilePath, "utf8");
    expect(fileContent1).toContain("<tidy_rules>");
    expect(fileContent1).toContain("<plan>保留原文不折叠</plan>");

    // next 自动继承 output_to_file=true，覆盖同一临时文件并继续返回指针
    const s2 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s1.text),
      summary: "06-30切片",
    });
    expect(s2.isError).toBe(false);
    expect(s2.text).toContain("phase: gist");
    expect(s2.text).toContain(`task_file: ${taskFilePath}`);
    const fileContent2 = await fs.readFile(taskFilePath, "utf8");
    expect(fileContent2).toContain("phase: gist");

    // 计划收尾后自动清理临时文件
    const sDone = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s2.text),
      summary: "06-30日梗概",
    });
    expect(sDone.isError).toBe(false);
    expect(sDone.text).toContain("status: finished");
    await expect(fs.access(taskFilePath)).rejects.toThrow();
  });

  test("compact_rules 附带硬约束清单、bedtime 补传注册表、合并日反思与核心区水位提示", async () => {
    const c = (ctx = await createTestContext());
    await c.tools.write(
      "core/self.md",
      "---\ntitle: 关于我\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\n---\n我是 Roy。",
    );
    await c.tools.write(
      "core/mirror.md",
      "---\ntitle: 全局自省\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\n---\n- " +
        "这是一条故意超过八十字的全局自省提醒用来测试水位提示能否精准识别超限条数与字数并在反思轮提醒合并瘦身。".repeat(2),
    );
    await c.tools.write(
      "threads/REGISTRY.yaml",
      "spaces:\n  book-club:\n    title: 共读书单\n    triggers: [看书, 书单]\n    decay: none\n    card_style: \"每本书单独立卡\"\n",
    );
    await c.tools.write(
      "entities/REGISTRY.yaml",
      "entities:\n  xiaoju:\n    name: 小橘\n    aliases: [橘猫]\n    category: pets\n    relation: 楼下橘猫\n    first_seen: 2026-06-01\n",
    );
    await commitMemoryPaths(
      c.dataDir,
      ["core/self.md", "core/mirror.md", "threads/REGISTRY.yaml", "entities/REGISTRY.yaml"],
      "memory(genesis): init base",
    );

    const t0 = Date.UTC(2026, 6, 1, 14, 0, 0);
    insertHistoricalEvent(c, {
      seq: 1,
      atMs: t0,
      role: "user",
      turnId: "t-dr-1",
      content: "今晚认真聊了边界和共读书单，觉得这种坦诚沟通很安心。",
    });
    insertHistoricalEvent(c, {
      seq: 2,
      atMs: t0 + 10_000,
      role: "assistant",
      turnId: "t-dr-1",
      content: "嗯，我记住这份边界感，也把书单挂进长线。",
    });

    const mockDecision = {
      decide: async (req: { questions: Record<string, unknown> }) => {
        const answers: Record<string, { noul: number }> = {};
        for (const k of Object.keys(req.questions)) {
          answers[k] = { noul: 0.9 };
        }
        return { answers };
      },
    };

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      decisionClient: mockDecision,
      memoryGitMutex: new AsyncMutex(),
    });
    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "daily-reflect-client" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: {
          enabled: true,
          accessMode: "read_write",
          protectCoreFiles: true,
          replayToolsEnabled: true,
        },
      }),
    });

    const s1 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "start",
      days: 1,
      compact_rules: true,
    });
    expect(s1.isError).toBe(false);

    // 写入一张实质切片，触发 bedtime 日反思门控
    await callMcpTool(app, mcpToken, "memory_write", {
      path: "episodes/2026/07/01/ep-boundary-talk.md",
      content:
        "---\ntitle: 07-01 坦诚聊边界\nkind: episode\nstatus: active\ncreated: 2026-07-01\nupdated: 2026-07-01\n---\n今晚认真聊了边界与共读书单。",
    });

    const s2 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s1.text),
      summary: "07-01切片",
    });
    expect(s2.isError).toBe(false);
    expect(s2.text).toContain("phase: bedtime");
    expect(s2.text).toContain("daily_reflect: enabled");
    expect(s2.text).toContain("<compact_checklist>");
    expect(s2.text).toContain("<daily_reflect_guide>");
    expect(s2.text).toContain("# 常驻核心区篇幅水位");
    expect(s2.text).toContain("超限 1 条");
    expect(s2.text).toContain("# threads/REGISTRY.yaml");
    expect(s2.text).toContain("book-club");
    expect(s2.text).toContain("# entities/REGISTRY.yaml");
    expect(s2.text).toContain("xiaoju");

    // 睡前日反思步骤（phase: bedtime）在 protectCoreFiles=true 下放行 core/open.md，并禁写 gists/
    const blockedGistInBedtime = await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-07-01.md",
      content:
        "---\ntitle: 2026-07-01 日梗概\nkind: note\nstatus: active\ncreated: 2026-07-01\nupdated: 2026-07-01\n---\n应被拦截。",
    });
    expect(blockedGistInBedtime.isError).toBe(true);
    expect(blockedGistInBedtime.text).toContain("phase: bedtime");

    const wOpen = await callMcpTool(app, mcpToken, "memory_write", {
      path: "core/open.md",
      content:
        "---\ntitle: 未完挂念\nkind: note\nstatus: active\ncreated: 2026-07-01\nupdated: 2026-07-01\n---\n- 跟进共读书单第一本。\n",
    });
    expect(wOpen.isError).toBe(false);

    // 交卷 bedtime -> 自动进入独立纯净时间梗概轮（phase: gist）
    const s3Gist = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s2.text),
      summary: "07-01日反思与看板核实",
    });
    expect(s3Gist.isError).toBe(false);
    expect(s3Gist.text).toContain("phase: gist");
    expect(s3Gist.text).toContain("<compact_checklist>");
    expect(s3Gist.text).toContain("写入范围锁定");
    expect(s3Gist.text).not.toContain("threads/REGISTRY.yaml");

    const wGist0701 = await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-07-01.md",
      content:
        "---\ntitle: 2026-07-01 日梗概\nkind: note\nstatus: active\ncreated: 2026-07-01\nupdated: 2026-07-01\n---\n今晚聊了彼此的边界与共读书单，心里很踏实。",
    });
    expect(wGist0701.isError).toBe(false);

    const sDone = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s3Gist.text),
      summary: "07-01日梗概",
    });
    expect(sDone.isError).toBe(false);
    expect(sDone.text).toContain("status: finished");

    const logRes = await readMemoryGitLog(c.dataDir, { limit: 5 });
    expect(logRes.ok).toBe(true);
    if (logRes.ok) {
      expect(logRes.stdout).toContain("import-bedtime+reflect-2026-07-01");
      expect(logRes.stdout).toContain("import-gist-2026-07-01");
    }
  });

  test("回归：core/open.md 保留多行换行，合并日反思零禁令冲突且共享底座不重复，readPrompt 拦截越权 include", async () => {
    const c = (ctx = await createTestContext());
    await c.tools.write(
      "core/open.md",
      "---\ntitle: 未完挂念\nkind: note\nstatus: active\ncreated: 2026-07-01\nupdated: 2026-07-01\n---\n# 未完挂念\n\n- 挂念一：保留第一行\n- 挂念二：保留第二行\n",
    );
    await commitMemoryPaths(c.dataDir, ["core/open.md"], "memory(genesis): init open");

    const t0 = Date.UTC(2026, 6, 2, 14, 0, 0);
    insertHistoricalEvent(c, {
      seq: 1,
      atMs: t0,
      role: "user",
      turnId: "t-reg-1",
      content: "今晚测试合并日反思提示词与 core/open.md 换行保留。",
    });
    insertHistoricalEvent(c, {
      seq: 2,
      atMs: t0 + 10_000,
      role: "assistant",
      turnId: "t-reg-1",
      content: "好，记下来验证。",
    });

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });
    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "reg-client" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: { enabled: true, accessMode: "read_write", replayToolsEnabled: true },
      }),
    });

    const s1 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "start",
      days: 1,
      daily_reflect: true,
    });
    expect(s1.isError).toBe(false);
    // wrapup 正向白名单，不含负向白熊清单
    expect(s1.text).toContain("允许改动范围仅限");
    expect(s1.text).not.toContain("本轮不写 index.md");

    await callMcpTool(app, mcpToken, "memory_write", {
      path: "episodes/2026/07/02/ep-reg.md",
      content:
        "---\ntitle: 07-02 回归验证\nkind: episode\nstatus: active\ncreated: 2026-07-02\nupdated: 2026-07-02\n---\n验证提示词拼装。",
    });

    const s2 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s1.text),
      summary: "07-02切片",
    });
    expect(s2.isError).toBe(false);
    expect(s2.text).toContain("daily_reflect: enabled");
    // core/open.md 必须保留原有换行
    expect(s2.text).toContain("- 挂念一：保留第一行\n- 挂念二：保留第二行");
    // 合并模式无互相打架禁令，且共享机制与 Schema 底座只出现 1 次
    expect(s2.text).not.toContain("本轮不写也不改");
    expect(s2.text).not.toContain("严禁修改 `episodes/` 下已写好的");
    const schemaCount = s2.text.split("# 记忆系统怎么运行").length - 1;
    expect(schemaCount).toBe(1);

    // readPrompt 越权 include 拦截
    const { readPrompt } = await import("../src/core/prompts.ts");
    await expect(
      readPrompt(PROMPTS_DIR, "reflect.md", {
        SHARED_SCHEMA_BLOCK: "{{> ../package.json}}",
        REFLECT_SCOPE_BLOCK: "test",
      }),
    ).rejects.toThrow("escapes promptsDir");
  });

  test("精简搬家 mode=lite 与 mode=auto：单步 lite_day 免 ep-*.md、带历史时间距离、周反思直递 7 天日梗概", async () => {
    // 当前现实时间：2026-11-20；90 天前分界日为 2026-08-22
    const c = (ctx = await createTestContext({
      initialTimeMs: Date.UTC(2026, 10, 20, 4, 0, 0),
    }));
    await c.tools.write(
      "core/self.md",
      "---\ntitle: 关于我\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\n---\n我是阿白。",
    );
    await commitMemoryPaths(c.dataDir, ["core/self.md"], "memory(genesis): init");

    // 插入两段历史：
    // 1) 2026-06-14（周日，距今约 5.3 个月前，严格早于 90 天分界日）
    // 2) 2026-10-15（距今约 36 天前，晚于 90 天分界日 -> auto 模式下走 full）
    let seq = 1;
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: Date.UTC(2026, 5, 14, 12, 0, 0),
      role: "user",
      turnId: "t-lite-1",
      content: "六月十四号周日我们聊了夏天的旅行计划和最喜欢的海边小镇，聊了很久。".repeat(12),
    });
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: Date.UTC(2026, 5, 14, 12, 5, 0),
      role: "assistant",
      turnId: "t-lite-1",
      content: "听起来海边小镇很适合放空，我记下这个心愿。",
    });
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: Date.UTC(2026, 9, 15, 12, 0, 0),
      role: "user",
      turnId: "t-recent-1",
      content: "十月中旬刚换了新咖啡机，每天早上自己萃一杯拿铁，生活节奏稳了很多。".repeat(12),
    });
    insertHistoricalEvent(c, {
      seq: seq++,
      atMs: Date.UTC(2026, 9, 15, 12, 5, 0),
      role: "assistant",
      turnId: "t-recent-1",
      content: "早上有一杯稳定的拿铁真的很治愈。",
    });

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });
    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "lite-client" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: { enabled: true, accessMode: "read_write", replayToolsEnabled: true },
      }),
    });

    // 开启 mode=auto：2026-06-14 应进入 lite_day，并附带 historical_context 时间距离说明
    const s1 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "start",
      all: true,
      mode: "auto",
      min_chars: 0,
    });
    expect(s1.isError).toBe(false);
    expect(s1.text).toContain("day: 2026-06-14");
    expect(s1.text).toContain("phase: lite_day");
    expect(s1.text).toContain("replay_mode: auto");
    expect(s1.text).toContain("historical_context:");
    expect(s1.text).toContain("距今约");
    expect(s1.text).toContain("跳过 episodes/ 情景切片");
    expect(s1.text).toContain("gists/days/2026-06-14.md");

    // 写入 2026-06-14 日梗概（不写任何 ep-*.md）
    const wDayGist = await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-06-14.md",
      content:
        "---\ntitle: 2026-06-14 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-14\nupdated: 2026-06-14\n---\n周日一起聊了夏天的海边小镇旅行计划，感觉彼此都挺期待放空一阵。",
    });
    expect(wDayGist.isError).toBe(false);

    // 交卷 2026-06-14 lite_day -> 直接跳过 bedtime，因周日且有本周日梗概，直通 lite reflect_weekly（递交 7 天日梗概）
    const s2 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s1.text),
      summary: "06-14精简日梗概",
    });
    expect(s2.isError).toBe(false);
    expect(s2.text).toContain("day: 2026-06-14");
    expect(s2.text).toContain("phase: reflect_weekly");
    expect(s2.text).toContain("weekly_mode: lite");
    expect(s2.text).toContain("本周日梗概汇总");
    expect(s2.text).toContain("海边小镇旅行计划");
    expect(s2.text).toContain("reflections/weeks/2026-W24-");
    expect(s2.text).toContain("gists/weeks/2026-W24.md");

    // 写入周反思与周梗概
    const wWeekRef = await callMcpTool(app, mcpToken, "memory_write", {
      path: "reflections/weeks/2026-W24-summer-pace.md",
      content:
        "---\ntitle: W24 反思·松弛感\nkind: reflection\nstatus: active\ncreated: 2026-06-14\nupdated: 2026-06-14\n---\n这一周聊起旅行时很放松。\n\n## 参考依据\n- 2026-06-14 日梗概\n\n## 分流去向\n- 无额外核心改写\n",
    });
    expect(wWeekRef.isError).toBe(false);

    // 交卷周反思 -> 切到 2026-10-15（90 天内），mode=auto 自动切回完整模式 phase: wrapup
    const s3 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s2.text),
      summary: "W24精简周反思",
    });
    expect(s3.isError).toBe(false);
    expect(s3.text).toContain("day: 2026-10-15");
    expect(s3.text).toContain("phase: wrapup");
    expect(s3.text).toContain("historical_context:");
  });

  test("精简搬家顺延补跑周反思：周日无消息在周一触发时，目标周与 7 天日梗概严格锚定到上周周日（防跨周偏移）", async () => {
    const c = (ctx = await createTestContext({
      initialTimeMs: Date.UTC(2026, 10, 20, 4, 0, 0),
    }));
    await c.tools.write(
      "core/self.md",
      "---\ntitle: 关于我\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\n---\n我是阿白。",
    );
    // 上周（2026-W24: 2026-06-08 周一 .. 2026-06-14 周日）周一 2026-06-08 有日梗概，周日 06-14 无消息
    await c.tools.write(
      "gists/days/2026-06-08.md",
      "---\ntitle: 2026-06-08 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-08\nupdated: 2026-06-08\n---\n上周一确定了六月读书计划（W24_MONDAY_MARKER）。",
    );
    await commitMemoryPaths(
      c.dataDir,
      ["core/self.md", "gists/days/2026-06-08.md"],
      "memory(genesis): init W24 monday gist",
    );

    // 数据库中有一条 2026-06-08 的已整理旧消息（让 isWeeklyReflectDue 知道上周已有记录）+ 一条新周周一 2026-06-15 的待整理消息
    const oldId = insertHistoricalEvent(c, {
      seq: 1,
      atMs: Date.UTC(2026, 5, 8, 12, 0, 0),
      role: "user",
      turnId: "t-w24-mon",
      content: "上周一聊读书计划。",
    });
    c.events.setCursor("daily_wrapup", oldId);
    c.events.setCursor("bedtime", oldId, { last_gist_date: "2026-06-08", last_run_at: Date.now() });

    insertHistoricalEvent(c, {
      seq: 2,
      atMs: Date.UTC(2026, 5, 15, 12, 0, 0),
      role: "user",
      turnId: "t-w25-mon",
      content: "新周周一 2026-06-15 聊了完全不同的新话题。".repeat(15),
    });

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });
    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "deferred-weekly-client" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: { enabled: true, accessMode: "read_write", replayToolsEnabled: true },
      }),
    });

    const s1 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "start",
      all: true,
      mode: "lite",
      min_chars: 0,
    });
    expect(s1.isError).toBe(false);
    expect(s1.text).toContain("day: 2026-06-15");
    expect(s1.text).toContain("phase: lite_day");

    // 写入新周周一 2026-06-15 的日梗概
    await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-06-15.md",
      content:
        "---\ntitle: 2026-06-15 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-15\nupdated: 2026-06-15\n---\n新周周一的新话题（W25_MONDAY_SHOULD_NOT_LEAK）。",
    });

    // 交卷 2026-06-15 -> 补触发 reflect_weekly，目标周必须锚定到 2026-W24（2026-06-08..2026-06-14）
    const s2 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s1.text),
      summary: "06-15精简日梗概",
    });
    expect(s2.isError).toBe(false);
    expect(s2.text).toContain("phase: reflect_weekly");
    expect(s2.text).toContain("reflections/weeks/2026-W24-");
    expect(s2.text).toContain("gists/weeks/2026-W24.md");
    expect(s2.text).toContain("W24_MONDAY_MARKER");
    expect(s2.text).not.toContain("W25_MONDAY_SHOULD_NOT_LEAK");
    expect(s2.text).not.toContain("reflections/weeks/2026-W25-");
  });

  test("精简搬家方案 A：lite_day 注入 _memory-schema + 双任务 + 历史连续性 <continuity>，拦截 episodes/ 并支持跨空白周补跑周反思", async () => {
    // 当前现实时间：2026-12-01（90 天分界日 2026-09-02；6–7 月全部走 lite）
    const c = (ctx = await createTestContext({
      initialTimeMs: Date.UTC(2026, 11, 1, 1, 0, 0),
    }));
    await c.tools.write(
      "core/self.md",
      "---\ntitle: 关于我\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\n---\n我是阿白。",
    );
    await c.tools.write(
      "core/glossary.md",
      "---\ntitle: 专属暗语\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\n---\n- 续命水 = 冰美式\n",
    );
    await commitMemoryPaths(c.dataDir, ["core/self.md", "core/glossary.md"], "memory(genesis): init");

    // 复现跨空白周场景：
    // - 2026-06-23（周二 W26）与 2026-06-26（周五 W26）有对话
    // - 2026-W27（06-29..07-05）整周断聊无消息
    // - 2026-07-06（周一 W28）恢复对话
    // - 2026-07-12（周日 W28）有对话（验证跨空白周结算游标不吞掉 07-06）
    let seq = 1;
    for (const [dayUtc, marker] of [
      [Date.UTC(2026, 5, 23, 12, 0, 0), "W26_TUE_CHAT"],
      [Date.UTC(2026, 5, 26, 12, 0, 0), "W26_FRI_CHAT"],
      [Date.UTC(2026, 6, 6, 12, 0, 0), "W28_MON_CHAT"],
      [Date.UTC(2026, 6, 12, 12, 0, 0), "W28_SUN_CHAT"],
    ] as Array<[number, string]>) {
      insertHistoricalEvent(c, {
        seq: seq++,
        atMs: dayUtc,
        role: "user",
        turnId: `t-${marker}`,
        content: `历史记录 ${marker} 聊了很多工作进展与共同习惯。`.repeat(10),
      });
      insertHistoricalEvent(c, {
        seq: seq++,
        atMs: dayUtc + 60_000,
        role: "assistant",
        turnId: `t-${marker}`,
        content: `收到 ${marker}，我记住啦。`,
      });
    }

    const app = createApp({
      version: "0.1.0",
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      getActiveSessionId: () => "sess-1",
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      db: c.db,
      memoryIndex: c.index,
      memoryTools: c.tools,
      memoryGitMutex: new AsyncMutex(),
    });
    const authHeaders = { authorization: `Bearer ${c.authToken}`, "content-type": "application/json" };
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "gap-week-client" }),
    });
    const mcpToken = ((await tokRes.json()) as { token: string }).token;
    await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        memoryMcp: { enabled: true, accessMode: "read_write", replayToolsEnabled: true },
      }),
    });

    // Day 1: 2026-06-23 lite_day -> 必须包含 <lite_replay_rules> + 共享规范底座 + 双任务 + 现行 glossary
    const s1 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "start",
      all: true,
      mode: "auto",
      min_chars: 0,
    });
    expect(s1.isError).toBe(false);
    expect(s1.text).toContain("day: 2026-06-23");
    expect(s1.text).toContain("phase: lite_day");
    expect(s1.text).toContain("<lite_replay_rules>");
    expect(s1.text).toContain("# 记忆系统怎么运行");
    expect(s1.text).toContain("# 最小 Schema 与系统依赖的硬约束");
    expect(s1.text).toContain("任务一");
    expect(s1.text).toContain("任务二");
    expect(s1.text).toContain("memory_glob");
    expect(s1.text).toContain("续命水 = 冰美式");
    expect(s1.text).not.toContain("<gist_rules>");

    // lite_day 拦截 episodes/ 写入，放行 gists/days/
    const blockedEp = await callMcpTool(app, mcpToken, "memory_write", {
      path: "episodes/2026/06/23/ep-should-block.md",
      content:
        "---\ntitle: 06-23 拦截测试\nkind: episode\nstatus: active\ncreated: 2026-06-23\nupdated: 2026-06-23\n---\n应被拦截。",
    });
    expect(blockedEp.isError).toBe(true);
    expect(blockedEp.text).toContain("phase: lite_day");

    const w0623 = await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-06-23.md",
      content:
        "---\ntitle: 2026-06-23 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-23\nupdated: 2026-06-23\n---\n周二定下了新项目架构草图（W26_TUE_GIST_MARKER）。",
    });
    expect(w0623.isError).toBe(false);

    // Day 2: 2026-06-26 lite_day -> 必须自动带入 <continuity>（含 06-23 日梗概）
    const s2 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s1.text),
      summary: "06-23日梗概",
    });
    expect(s2.isError).toBe(false);
    expect(s2.text).toContain("day: 2026-06-26");
    expect(s2.text).toContain("<continuity>");
    expect(s2.text).toContain("W26_TUE_GIST_MARKER");

    await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-06-26.md",
      content:
        "---\ntitle: 2026-06-26 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-26\nupdated: 2026-06-26\n---\n周五落地了多智能体底座（W26_FRI_GIST_MARKER）。",
    });

    // Day 3: 跨过整个空白周 W27 -> 2026-07-06（周一 W28），且附带待写周梗概 W26 的下层素材
    const s3 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s2.text),
      summary: "06-26日梗概",
    });
    expect(s3.isError).toBe(false);
    expect(s3.text).toContain("day: 2026-07-06");
    expect(s3.text).toContain("phase: lite_day");
    expect(s3.text).toContain("gists/weeks/2026-W26.md");
    expect(s3.text).toContain("W26_FRI_GIST_MARKER");

    // 模拟真实跨空白周场景：07-06 只写日梗概与 W26 周梗概，未写任何 threads/entities 专卡
    await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-07-06.md",
      content:
        "---\ntitle: 2026-07-06 日梗概\nkind: note\nstatus: active\ncreated: 2026-07-06\nupdated: 2026-07-06\n---\n休整一周后周一重新开工（W28_MON_GIST_MARKER）。",
    });
    await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/weeks/2026-W26.md",
      content:
        "---\ntitle: 2026-W26 周梗概\nkind: note\nstatus: active\ncreated: 2026-07-06\nupdated: 2026-07-06\n---\n这一周定下新架构并落地了多智能体底座。",
    });

    // 交卷 2026-07-06 -> 关键断言：绝不能被空白周 W27 吞掉，必须触发 2026-W26 的 reflect_weekly！
    const s4 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s3.text),
      summary: "07-06日梗概与W26周梗概",
    });
    expect(s4.isError).toBe(false);
    expect(s4.text).toContain("day: 2026-07-06");
    expect(s4.text).toContain("phase: reflect_weekly");
    expect(s4.text).toContain("weekly_mode: lite");
    expect(s4.text).toContain("reflections/weeks/2026-W26-");
    expect(s4.text).toContain("W26_TUE_GIST_MARKER");
    expect(s4.text).toContain("W26_FRI_GIST_MARKER");
    expect(s4.text).toContain("`gists/weeks/2026-W26.md` 已落盘");
    expect(s4.text).not.toContain("W28_MON_GIST_MARKER");
    expect(s4.text).not.toContain("reflections/weeks/2026-W27-");

    // 交卷 W26 周反思 -> 推进到 2026-07-12（周日 W28），且 reflect_weekly 游标应落到 2026-07-05（不吞掉 07-06）
    const s5 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s4.text),
      summary: "W26周反思",
    });
    expect(s5.isError).toBe(false);
    expect(s5.text).toContain("day: 2026-07-12");
    expect(s5.text).toContain("phase: lite_day");

    await callMcpTool(app, mcpToken, "memory_write", {
      path: "gists/days/2026-07-12.md",
      content:
        "---\ntitle: 2026-07-12 日梗概\nkind: note\nstatus: active\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n周日复盘一周进展（W28_SUN_GIST_MARKER）。",
    });

    // 交卷 2026-07-12 -> 触发 2026-W28 周反思，必须同时包含周一 07-06 与周日 07-12 的日梗概
    const s6 = await callMcpTool(app, mcpToken, "memory_replay", {
      action: "next",
      step_id: extractStepId(s5.text),
      summary: "07-12日梗概",
    });
    expect(s6.isError).toBe(false);
    expect(s6.text).toContain("phase: reflect_weekly");
    expect(s6.text).toContain("reflections/weeks/2026-W28-");
    expect(s6.text).toContain("W28_MON_GIST_MARKER");
    expect(s6.text).toContain("W28_SUN_GIST_MARKER");
  });

  test("脚本版精简搬家执行器 runLiteReplayDayTask：开放 5 工具、支持同轮捞长期专卡+写日梗概、拦截 episodes/ 并带历史连续性", async () => {
    const c = (ctx = await createTestContext({
      initialTimeMs: Date.UTC(2026, 5, 24, 15, 0, 0),
    }));
    await c.tools.write(
      "core/self.md",
      "---\ntitle: 关于我\nkind: note\nstatus: active\ncreated: 2026-06-01\nupdated: 2026-06-01\n---\n我是阿白。",
    );
    await c.tools.write(
      "gists/days/2026-06-23.md",
      "---\ntitle: 2026-06-23 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-23\nupdated: 2026-06-23\n---\n前一天聊了共读书单（PRIOR_DAY_GIST_0623）。",
    );
    // 放一份未来日梗概用于验证严格截断不剧透
    await c.tools.write(
      "gists/days/2026-06-28.md",
      "---\ntitle: 2026-06-28 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-28\nupdated: 2026-06-28\n---\n未来内容（FUTURE_SPOILER_0628）。",
    );
    await commitMemoryPaths(
      c.dataDir,
      ["core/self.md", "gists/days/2026-06-23.md", "gists/days/2026-06-28.md"],
      "memory(genesis): init lite runner test",
    );

    const { runLiteReplayDayTask } = await import("../src/engine/replay_lite.ts");
    const mockChat = new MockChatModel();
    // 第 1 步：尝试调用 glob、被拦截写 episodes/、以及正常写 threads/ 专卡 + gists/days/ 日梗概
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-glob",
        name: "glob",
        args: { pattern: "threads/**" },
      },
      {
        type: "tool_call",
        id: "tc-bad-ep",
        name: "write",
        args: {
          path: "episodes/2026/06/24/ep-blocked.md",
          content:
            "---\ntitle: 06-24 不该写\nkind: episode\nstatus: active\ncreated: 2026-06-24\nupdated: 2026-06-24\n---\n应被拦截。",
        },
      },
      {
        type: "tool_call",
        id: "tc-thread",
        name: "write",
        args: {
          path: "threads/lists/books.md",
          content:
            "---\ntitle: 书单·六月想读\nkind: note\nstatus: active\ncreated: 2026-06-24\nupdated: 2026-06-24\n---\n- 记下了一本关于海边小镇的散文集。",
        },
      },
      {
        type: "tool_call",
        id: "tc-gist",
        name: "write",
        args: {
          path: "gists/days/2026-06-24.md",
          content:
            "---\ntitle: 2026-06-24 日梗概\nkind: note\nstatus: active\ncreated: 2026-06-24\nupdated: 2026-06-24\n---\n聊了一本想读的海边散文集，已经收进书单里，整体节奏轻松。",
        },
      },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: '{"summary":"捞出书单专卡并写日梗概"}' }]);

    const res = await runLiteReplayDayTask(
      {
        dataDir: c.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: c.clock,
        memoryIndex: c.index,
        memoryTools: c.tools,
        chatModel: mockChat,
        getConfig: () => c.config,
      },
      {
        targetDay: "2026-06-24",
        transcript: "TA：这本海边小镇的散文集真不错，记进书单吧。\n我：好，我记下来。",
        historicalDistanceNote: "距今约 5.3 个月前（160 天前）",
      },
    );

    expect(res.ok).toBe(true);
    expect(res.committed).toBe(true);
    expect(res.touchedMemoryPaths).toContain("threads/lists/books.md");
    expect(res.touchedMemoryPaths).toContain("gists/days/2026-06-24.md");
    expect(res.touchedMemoryPaths).not.toContain("episodes/2026/06/24/ep-blocked.md");

    // 校验送模上下文：5 工具全开、含 _memory-schema + 历史距离 + 过去日梗概（绝不剧透未来）
    const firstReq = mockChat.requests[0]!;
    const toolNames = (firstReq.tools ?? []).map((t) => t.name);
    expect(toolNames).toEqual(expect.arrayContaining(["glob", "grep", "read", "write", "edit"]));
    expect(firstReq.systemPrompt).toContain("# 记忆系统怎么运行");
    expect(firstReq.systemPrompt).toContain("# 最小 Schema 与系统依赖的硬约束");
    expect(firstReq.systemPrompt).toContain("任务一");
    const userPrompt = String(firstReq.messages[0]?.content ?? "");
    expect(userPrompt).toContain("距今约 5.3 个月前");
    expect(userPrompt).toContain("<continuity>");
    expect(userPrompt).toContain("PRIOR_DAY_GIST_0623");
    expect(userPrompt).not.toContain("FUTURE_SPOILER_0628");

    // 校验第 2 轮工具结果中 episodes/ 被正确拦截
    const secondReq = mockChat.requests[1]!;
    const badEpResult = secondReq.messages.find(
      (m): m is Extract<(typeof secondReq.messages)[number], { role: "toolResult" }> =>
        m.role === "toolResult" && m.toolCallId === "tc-bad-ep",
    );
    expect(badEpResult?.isError).toBe(true);
    expect(String(badEpResult?.content ?? "")).toContain("跳过 episodes/");
  });
});
