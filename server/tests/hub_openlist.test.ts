import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { loadCredentials } from "../src/core/credentials.ts";
import {
  buildIinaWeblinkUrl,
  buildOpenListDownloadUrl,
  buildSortedEpisodeList,
  ensurePathWithinRoot,
  findMatchingSubtitle,
  joinOpenListPath,
  OpenListClient,
  parseMediaFromFullPath,
  parseMediaNameFromPath,
  stripLeadingReleaseNoise,
  validateOpenListBaseUrl,
  type OpenListRawEntry,
} from "../src/extensions/hub/openlist.ts";
import {
  fetchFallbackTmdbPosterPath,
  pickBestTmdbCandidate,
  scoreTmdbCandidate,
  searchTmdbSmart,
} from "../src/extensions/hub/tmdb.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import type { ChatModelClient, ChatStreamChunk, ChatStreamRequest } from "../src/llm/client.ts";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeAuthHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function makeMockChatModel(): ChatModelClient {
  return {
    modelId: "mock-chat",
    contextWindow: 64_000,
    async *stream(_req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
      yield { type: "text_delta", delta: "好呀，一起看。" };
    },
  };
}

describe("OpenList 文件名解析、字幕匹配与 URL 构造", () => {
  test("清洗电影、双语名与剧集文件名并识别年份季集", () => {
    const m1 = parseMediaNameFromPath("Dune.Part.Two.2024.2160p.WEB-DL.H265.DV.Atmos.mkv", false);
    expect(m1.title).toBe("Dune Part Two");
    expect(m1.year).toBe(2024);
    expect(m1.mediaType).toBe("movie");

    const m2 = parseMediaNameFromPath("沙丘2 Dune.Part.Two.2024.4K.HDR.mkv", false);
    expect(m2.title).toBe("沙丘2");
    expect(m2.year).toBe(2024);

    const tv1 = parseMediaNameFromPath("[DBD-Raws] 三体.S01E05.2160p.HEVC.mkv", false);
    expect(tv1.title).toBe("三体");
    expect(tv1.season).toBe(1);
    expect(tv1.episode).toBe(5);
    expect(tv1.mediaType).toBe("tv");

    const dir1 = parseMediaNameFromPath("繁花 (2023) 4K高码", true);
    expect(dir1.title).toBe("繁花");
    expect(dir1.year).toBe(2023);
    expect(dir1.mediaType).toBe("tv");
  });

  test("优先匹配同前缀中文外挂字幕并正确排序剧集", () => {
    const entries: OpenListRawEntry[] = [
      { name: "Show.S01E10.mkv", size: 2_000_000_000, is_dir: false },
      { name: "Show.S01E02.mkv", size: 1_800_000_000, is_dir: false },
      { name: "Show.S01E02.en.srt", size: 42_000, is_dir: false },
      { name: "Show.S01E02.zh.ass", size: 65_000, is_dir: false },
      { name: "Show.S01E01.mkv", size: 1_900_000_000, is_dir: false },
    ];
    const sub = findMatchingSubtitle("Show.S01E02.mkv", entries);
    expect(sub?.name).toBe("Show.S01E02.zh.ass");

    const eps = buildSortedEpisodeList("/movies/Show", entries);
    expect(eps.map((e) => e.label)).toEqual(["S01E01", "S01E02", "S01E10"]);
    expect(eps[1]!.hasSubtitle).toBe(true);
  });

  test("路径越界校验、非根 base_path 拼接与 IINA 链接构造", () => {
    expect(() => ensurePathWithinRoot("/movies/../secret.mkv", "/movies")).toThrow();
    expect(() => ensurePathWithinRoot("/private/doc.mkv", "/movies")).toThrow();
    expect(ensurePathWithinRoot("/movies/沙丘2.mkv", "/movies")).toBe("/movies/沙丘2.mkv");

    const playUrl = buildOpenListDownloadUrl("http://127.0.0.1:5244/", "/沙丘 2.mkv", {
      sign: "abc:0",
      userBasePath: "/夸克TV/电影",
    });
    expect(playUrl).toBe(
      "http://127.0.0.1:5244/d/%E5%A4%B8%E5%85%8BTV/%E7%94%B5%E5%BD%B1/%E6%B2%99%E4%B8%98%202.mkv?sign=abc%3A0",
    );

    const iinaUrl = buildIinaWeblinkUrl(playUrl, "http://127.0.0.1:5244/d/sub.ass?sign=s:0");
    expect(iinaUrl.startsWith("iina://weblink?url=")).toBe(true);
    expect(iinaUrl).toContain("&mpv_sub-file=");
  });

  test("年份消歧、独立季截断、合法双句点文件名与 baseUrl 安全校验", () => {
    const br = parseMediaNameFromPath("Blade.Runner.2049.2017.1080p.BluRay.mkv", false);
    expect(br.title).toBe("Blade Runner 2049");
    expect(br.year).toBe(2017);

    const sOnly = parseMediaNameFromPath("三体 S01 4K", true);
    expect(sOnly.title).toBe("三体");
    expect(sOnly.season).toBe(1);

    expect(joinOpenListPath("/影视", "Mr..Right.2015.mkv")).toBe("/影视/Mr..Right.2015.mkv");
    expect(() => joinOpenListPath("/影视", "..")).toThrow();
    expect(() => joinOpenListPath("/影视", "a/b.mkv")).toThrow();

    expect(() => validateOpenListBaseUrl("http://admin:pass@127.0.0.1:5244")).toThrow();
    expect(() => validateOpenListBaseUrl("http://127.0.0.1:5244/?x=1")).toThrow();
    expect(() => validateOpenListBaseUrl("http://127.0.0.1:5244/#frag")).toThrow();

    // 避免中文接口译名/外文原名差异导致英文名《Life Is Beautiful》被 1991 无海报冷门短片抢跑
    const libParsed = parseMediaNameFromPath("Life.Is.Beautiful.1997.1080p.mkv", false);
    expect(libParsed.title).toBe("Life Is Beautiful");
    expect(libParsed.year).toBe(1997);
    const libCandidates = [
      {
        tmdbId: 637,
        mediaType: "movie" as const,
        title: "美丽人生",
        originalTitle: "La vita è bella",
        year: 1997,
        overview: "经典电影",
        posterUrl: "https://image.tmdb.org/t/p/w500/poster.jpg",
        popularity: 45,
        voteCount: 13200,
      },
      {
        tmdbId: 999991,
        mediaType: "movie" as const,
        title: "Life Is Beautiful",
        originalTitle: "Life Is Beautiful",
        year: 1991,
        overview: null,
        posterUrl: null,
        popularity: 0.6,
        voteCount: 0,
      },
    ];
    expect(pickBestTmdbCandidate("Life Is Beautiful", libCandidates, 1997)?.tmdbId).toBe(637);
    expect(pickBestTmdbCandidate("Life Is Beautiful", libCandidates, null)?.tmdbId).toBe(637);

    // 独立冷门电影与同年无关大片同场时，不误伤精确年份+精确片名
    const indieCandidates = [
      {
        tmdbId: 8001,
        mediaType: "movie" as const,
        title: "My Indie Film",
        originalTitle: "My Indie Film",
        year: 2023,
        overview: null,
        posterUrl: null,
        popularity: 1.0,
        voteCount: 3,
      },
      {
        tmdbId: 8002,
        mediaType: "movie" as const,
        title: "Big Blockbuster",
        originalTitle: "Big Blockbuster",
        year: 2023,
        overview: null,
        posterUrl: "https://image.tmdb.org/t/p/w500/big.jpg",
        popularity: 80,
        voteCount: 5000,
      },
    ];
    expect(pickBestTmdbCandidate("My Indie Film", indieCandidates, 2023)?.tmdbId).toBe(8001);
    expect(
      scoreTmdbCandidate("My Indie Film", indieCandidates[0]!, 2023, {
        allCandidates: indieCandidates,
        index: 0,
      }),
    ).toBeGreaterThan(
      scoreTmdbCandidate("My Indie Film", indieCandidates[1]!, 2023, {
        allCandidates: indieCandidates,
        index: 1,
      }),
    );

    // 内嵌 {tmdb-id} / [tmdbid=...] 提取、双语 altTitle 与父/祖父目录继承
    const tagged = parseMediaNameFromPath("美丽人生 Life.Is.Beautiful {tmdb-637} 1997.mkv", false);
    expect(tagged.tmdbId).toBe(637);
    expect(tagged.title).toBe("美丽人生");
    expect(tagged.altTitle).toBe("Life Is Beautiful");
    expect(tagged.year).toBe(1997);

    const parentMovie = parseMediaFromFullPath("/影视/美丽人生 (1997)/Life.Is.Beautiful.mkv", false, "/影视");
    expect(parentMovie.year).toBe(1997);
    expect(parentMovie.altTitle).toBe("美丽人生");

    const weakFile = parseMediaFromFullPath("/影视/三体 (2023)/Season 1/01.mkv", false, "/影视");
    expect(weakFile.title).toBe("三体");
    expect(weakFile.year).toBe(2023);
    expect(weakFile.season).toBe(1);
    expect(weakFile.mediaType).toBe("tv");
  });

  test("searchTmdbSmart 分流年份检索、备选标题补查与 /images 多语言海报兜底", async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = (async (input) => {
      const u = new URL(String(input));
      calledUrls.push(`${u.pathname}${u.search}`);
      if (u.pathname.endsWith("/search/movie")) {
        const q = u.searchParams.get("query") ?? "";
        const yr = u.searchParams.get("primary_release_year");
        if (q === "Life Is Beautiful" && yr === "1997") {
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        if (q === "美丽人生") {
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: 637,
                  title: "美丽人生",
                  original_title: "La vita è bella",
                  release_date: "1997-12-20",
                  poster_path: "/lib.jpg",
                  popularity: 45,
                  vote_count: 13200,
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      if (u.pathname.endsWith("/search/multi")) {
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      if (u.pathname.endsWith("/movie/637/images")) {
        return new Response(
          JSON.stringify({
            posters: [
              { file_path: "/en.jpg", iso_639_1: "en", vote_average: 8.5, vote_count: 120 },
              { file_path: "/zh.jpg", iso_639_1: "zh", vote_average: 7.0, vote_count: 10 },
              { file_path: "/nolang.jpg", iso_639_1: null, vote_average: 9.0, vote_count: 200 },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const reqCtx = {
      apiKey: "fake-key",
      config: {
        baseUrl: "https://api.themoviedb.org/3",
        imageBaseUrl: "https://image.tmdb.org/t/p/w500",
        language: "zh-CN",
        timeoutMs: 5000,
      },
      fetchImpl: mockFetch,
    };

    const hits = await searchTmdbSmart("Life Is Beautiful", reqCtx, {
      mediaType: "movie",
      year: 1997,
      altTitles: ["美丽人生"],
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.tmdbId).toBe(637);
    expect(calledUrls.some((u) => u.includes("/search/movie") && u.includes("primary_release_year=1997"))).toBe(true);
    expect(calledUrls.some((u) => u.includes("/search/movie") && u.includes(encodeURIComponent("美丽人生")))).toBe(true);

    const fallbackPoster = await fetchFallbackTmdbPosterPath("movie", 637, reqCtx);
    expect(fallbackPoster).toBe("/zh.jpg");
  });

  test("OpenListClient clearCache 代际保护与 /api/me 失败短缓存", async () => {
    const client = new OpenListClient();
    let meCalls = 0;
    let releaseStaleMe!: () => void;
    const staleMeGate = new Promise<void>((resolve) => {
      releaseStaleMe = resolve;
    });
    const fetchMock: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/me") {
        meCalls += 1;
        if (meCalls === 1) {
          await staleMeGate;
          return new Response(
            JSON.stringify({ code: 200, message: "ok", data: { base_path: "/stale-prefix" } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ code: 403, message: "forbidden" }), { status: 403 });
      }
      return new Response("not mocked", { status: 404 });
    }) as typeof fetch;

    const ctx = {
      config: {
        enabled: true,
        baseUrl: "http://127.0.0.1:5244",
        rootPath: "/",
        authMode: "guest" as const,
        username: "",
        timeoutMs: 5000,
      },
      fetchImpl: fetchMock,
    };

    const inFlight = client.getUserBasePath(ctx);
    client.clearCache();
    releaseStaleMe();
    expect(await inFlight).toBe("/stale-prefix");

    // 因代际已递增，旧结果未被回填；后续 /api/me 403 会短缓存 "/"，不再重复发请求
    expect(await client.getUserBasePath(ctx)).toBe("/");
    expect(await client.getUserBasePath(ctx)).toBe("/");
    expect(meCalls).toBe(2);
  });
});

describe("OpenList 只读片库端到端路由、温和刮削、IINA 解析与 hub.list 可播过滤", () => {
  test("配置与凭证隔离、账密自动重登、目录浏览、TMDB 刮削入架、选集解析与 hub.list playable_only", async () => {
    const dataDir = await makeTempDir("psyber-openlist-e2e-");
    const clock = new VirtualClock(Date.parse("2026-12-28T09:00:00Z"), "Asia/Shanghai");

    let loginCount = 0;
    let expireFirstTokenOnce = true;

    const fsTree: Record<string, OpenListRawEntry[]> = {
      "/影视": [
        { name: "沙丘2.2024.2160p.4K.mkv", size: 51_539_607_552, is_dir: false, sign: "sign-dune:0" },
        { name: "沙丘2.2024.2160p.4K.chs.ass", size: 88_000, is_dir: false, sign: "sign-dune-sub:0" },
        { name: "三体 (2023)", size: 0, is_dir: true },
        { name: "readme.txt", size: 120, is_dir: false },
      ],
      "/影视/三体 (2023)": [
        { name: "三体.S01E01.2160p.mkv", size: 3_200_000_000, is_dir: false, sign: "sign-s1e1:0" },
        { name: "三体.S01E02.2160p.mkv", size: 3_400_000_000, is_dir: false, sign: "sign-s1e2:0" },
        { name: "三体.S01E02.2160p.zh.srt", size: 54_000, is_dir: false, sign: "sign-s1e2-sub:0" },
      ],
    };

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "127.0.0.1" && url.port === "5244") {
        if (url.pathname === "/api/auth/login") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { username?: string; password?: string };
          if (body.username !== "psyber" || body.password !== "secret-pass") {
            return new Response(JSON.stringify({ code: 400, message: "password incorrect" }), { status: 200 });
          }
          loginCount += 1;
          return new Response(
            JSON.stringify({ code: 200, message: "success", data: { token: `jwt-${loginCount}` } }),
            { status: 200 },
          );
        }

        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
        if (!auth.startsWith("jwt-")) {
          return new Response(JSON.stringify({ code: 401, message: "unauthorized" }), { status: 200 });
        }
        // 首次持 jwt-1 访问 /api/fs/list 时模拟一次过期，验证自动重登重试
        if (url.pathname === "/api/fs/list" && auth === "jwt-1" && expireFirstTokenOnce) {
          expireFirstTokenOnce = false;
          return new Response(JSON.stringify({ code: 401, message: "token expired" }), { status: 200 });
        }

        if (url.pathname === "/api/me") {
          return new Response(
            JSON.stringify({ code: 200, message: "success", data: { username: "psyber", base_path: "/夸克TV" } }),
            { status: 200 },
          );
        }
        if (url.pathname === "/api/fs/list") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { path?: string };
          const entries = fsTree[body.path ?? "/"] ?? [];
          return new Response(
            JSON.stringify({ code: 200, message: "success", data: { content: entries, total: entries.length } }),
            { status: 200 },
          );
        }
        if (url.pathname === "/api/fs/get") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { path?: string };
          const target = body.path ?? "";
          if (target === "/影视/三体 (2023)") {
            return new Response(
              JSON.stringify({
                code: 200,
                message: "success",
                data: { name: "三体 (2023)", is_dir: true, size: 0 },
              }),
              { status: 200 },
            );
          }
          for (const [dir, list] of Object.entries(fsTree)) {
            for (const entry of list) {
              const full = dir === "/" ? `/${entry.name}` : `${dir}/${entry.name}`;
              if (full === target) {
                return new Response(JSON.stringify({ code: 200, message: "success", data: entry }), { status: 200 });
              }
            }
          }
          return new Response(JSON.stringify({ code: 404, message: "not found" }), { status: 200 });
        }
      }

      // Mock TMDB 刮削
      if (url.hostname === "api.themoviedb.org") {
        if (url.pathname.endsWith("/search/multi")) {
          const q = url.searchParams.get("query") ?? "";
          if (q.includes("沙丘")) {
            return new Response(
              JSON.stringify({
                results: [
                  {
                    id: 693134,
                    media_type: "movie",
                    title: "沙丘2",
                    original_title: "Dune: Part Two",
                    release_date: "2024-02-27",
                    overview: "保罗与弗雷曼人联手反击哈克南家族。",
                    poster_path: null,
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (q.includes("三体")) {
            return new Response(
              JSON.stringify({
                results: [
                  {
                    id: 114410,
                    media_type: "tv",
                    name: "三体",
                    original_name: "Three-Body",
                    first_air_date: "2023-01-15",
                    overview: "纳米材料学家汪淼卷入地球往事。",
                    poster_path: null,
                  },
                ],
              }),
              { status: 200 },
            );
          }
        }
        if (url.pathname.endsWith("/movie/693134")) {
          return new Response(
            JSON.stringify({
              id: 693134,
              title: "沙丘2",
              original_title: "Dune: Part Two",
              release_date: "2024-02-27",
              runtime: 166,
              overview: "保罗与弗雷曼人联手反击哈克南家族。",
              genres: [{ name: "科幻" }, { name: "冒险" }],
              credits: {
                crew: [{ job: "Director", name: "丹尼斯·维伦纽瓦" }],
                cast: [{ name: "提莫西·查拉梅" }],
              },
            }),
            { status: 200 },
          );
        }
        if (url.pathname.endsWith("/tv/114410")) {
          return new Response(
            JSON.stringify({
              id: 114410,
              name: "三体",
              original_name: "Three-Body",
              first_air_date: "2023-01-15",
              number_of_seasons: 1,
              number_of_episodes: 30,
              overview: "纳米材料学家汪淼卷入地球往事。",
              genres: [{ name: "科幻" }],
              created_by: [{ name: "杨磊" }],
              credits: { cast: [{ name: "张鲁一" }] },
            }),
            { status: 200 },
          );
        }
      }

      return new Response("not mocked", { status: 404 });
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      chatModel: makeMockChatModel(),
    });
    const token = "dev-token-openlist";
    runtime.config.auth.devices.push({
      deviceId: "dev-openlist-1",
      tokenHash: hashBearerToken(token),
      deviceName: "Mac",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });

    try {
      // 0. 配置 TMDB key 供温和刮削使用
      const tmdbResp = await runtime.app.request("/api/v1/hub/tmdb-key", {
        method: "PUT",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ key: "fake-tmdb-key" }),
      });
      expect(tmdbResp.status).toBe(200);

      // 1. 保存 OpenList 配置（密码进 0600 credentials.json，不进 config.json，不回显明文）
      const putCfg = await runtime.app.request("/api/v1/hub/openlist/config", {
        method: "PUT",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          baseUrl: "http://127.0.0.1:5244",
          rootPath: "/影视",
          authMode: "password",
          username: "psyber",
          password: "secret-pass",
        }),
      });
      expect(putCfg.status).toBe(200);
      const cfgBody = (await putCfg.json()) as Record<string, unknown>;
      expect(cfgBody.enabled).toBe(true);
      expect(cfgBody.passwordConfigured).toBe(true);
      expect(cfgBody.password).toBeUndefined();

      const rawConfigFile = await fs.readFile(path.join(dataDir, "config.json"), "utf8");
      expect(rawConfigFile).not.toContain("secret-pass");
      const creds = await loadCredentials(dataDir);
      expect(creds.openlistPassword).toBe("secret-pass");

      // 2. 测试连接
      const testRes = await runtime.app.request("/api/v1/hub/openlist/test", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(testRes.status).toBe(200);
      const testJson = (await testRes.json()) as { ok: boolean; userBasePath: string; itemCount: number };
      expect(testJson.ok).toBe(true);
      expect(testJson.userBasePath).toBe("/夸克TV");
      expect(testJson.itemCount).toBe(4);

      // 3. 浏览目录（过滤掉 readme.txt，自动标记外挂字幕，且验证 401 自动重登重试）
      const listRes = await runtime.app.request("/api/v1/hub/openlist/list", {
        headers: makeAuthHeader(token),
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        path: string;
        entries: Array<{ name: string; isDir: boolean; hasSubtitle: boolean; linkedItemId: string | null }>;
      };
      expect(listJson.path).toBe("/影视");
      expect(listJson.entries.map((e) => e.name)).toEqual([
        "三体 (2023)",
        "沙丘2.2024.2160p.4K.mkv",
      ]);
      expect(listJson.entries[1]!.hasSubtitle).toBe(true);
      expect(loginCount).toBeGreaterThanOrEqual(2);

      // 越界路径被拦截
      const outsideRes = await runtime.app.request("/api/v1/hub/openlist/list?path=%2F%E7%A7%81%E4%BA%BA", {
        headers: makeAuthHeader(token),
      });
      expect(outsideRes.status).toBe(403);

      // 4. 温和批量导入整个 /影视 目录并走 TMDB 刮削
      const batchRes = await runtime.app.request("/api/v1/hub/openlist/import", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "directory",
          dirPath: "/影视",
          throttleMs: 0,
        }),
      });
      expect(batchRes.status).toBe(201);
      const batchJson = (await batchRes.json()) as {
        imported: Array<{ item: { id: string; title: string; meta: { watchSource?: { kind: string; openlistPath?: string; openlistIsDir?: boolean } } } }>;
        skipped: unknown[];
        errors: unknown[];
      };
      expect(batchJson.errors).toHaveLength(0);
      expect(batchJson.imported).toHaveLength(2);

      const duneItem = batchJson.imported.find((s) => s.item.title === "沙丘2")!;
      const threeBodyItem = batchJson.imported.find((s) => s.item.title === "三体")!;
      expect(duneItem.item.meta.watchSource?.kind).toBe("openlist");
      expect(duneItem.item.meta.watchSource?.openlistPath).toBe("/影视/沙丘2.2024.2160p.4K.mkv");
      expect(threeBodyItem.item.meta.watchSource?.openlistIsDir).toBe(true);

      // 重复导入同一电影幂等跳过，返回 200
      const dupRes = await runtime.app.request("/api/v1/hub/openlist/import", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "single",
          path: "/影视/沙丘2.2024.2160p.4K.mkv",
        }),
      });
      expect(dupRes.status).toBe(200);
      const dupJson = (await dupRes.json()) as { imported: unknown[]; skipped: unknown[] };
      expect(dupJson.imported).toHaveLength(0);
      expect(dupJson.skipped).toHaveLength(1);

      // 5. 解析电影播放链接（带 userBasePath + 签名 + 同目录外挂中文字幕 + iina://weblink）
      const resolveMovie = await runtime.app.request("/api/v1/hub/openlist/resolve", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ itemId: duneItem.item.id }),
      });
      expect(resolveMovie.status).toBe(200);
      const moviePlay = (await resolveMovie.json()) as {
        playUrl: string;
        iinaUrl: string;
        subtitleUrl: string | null;
        subtitleName: string | null;
      };
      expect(moviePlay.playUrl).toContain("http://127.0.0.1:5244/d/%E5%A4%B8%E5%85%8BTV/");
      expect(moviePlay.playUrl).toContain("sign=sign-dune%3A0");
      expect(moviePlay.subtitleName).toBe("沙丘2.2024.2160p.4K.chs.ass");
      expect(moviePlay.subtitleUrl).toContain("sign=sign-dune-sub%3A0");
      expect(moviePlay.iinaUrl.startsWith("iina://weblink?url=")).toBe(true);
      expect(moviePlay.iinaUrl).toContain("mpv_sub-file=");

      // 6. 剧集按用户当前集数自动匹配第 2 集并记住 openlistLastFile
      await runtime.app.request(`/api/v1/hub/items/${threeBodyItem.item.id}/participants/user`, {
        method: "PUT",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ status: "doing", season: 1, episode: 2 }),
      });
      const resolveTv = await runtime.app.request("/api/v1/hub/openlist/resolve", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ itemId: threeBodyItem.item.id }),
      });
      expect(resolveTv.status).toBe(200);
      const tvPlay = (await resolveTv.json()) as {
        fileName: string;
        subtitleName: string | null;
        episodes: Array<{ label: string }>;
      };
      expect(tvPlay.fileName).toBe("三体.S01E02.2160p.mkv");
      expect(tvPlay.subtitleName).toBe("三体.S01E02.2160p.zh.srt");
      expect(tvPlay.episodes.map((e) => e.label)).toEqual(["S01E01", "S01E02"]);
      const updatedTv = runtime.hub.getItemById(threeBodyItem.item.id)!;
      expect(updatedTv.meta.watchSource?.openlistLastFile).toBe("/影视/三体 (2023)/三体.S01E02.2160p.mkv");

      // 7. Psyber 仅通过既有 hub.list(playable_only=true) / hub.get 翻已刮削入库的可播片单，不暴露原始路径
      runtime.hub.createItem({ kind: "screen", title: "纯手账未绑定电影", autoEnrich: false });
      const toolCtx = {
        turnId: "t1",
        sessionId: "s1",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };
      const hubListTool = runtime.registry.get("hub.list")!;
      const toolOut = await hubListTool.execute(
        { kind: "screen", playable_only: true },
        toolCtx,
      );
      expect(toolOut.ok).toBe(true);
      expect(toolOut.output).toContain("《沙丘2》");
      expect(toolOut.output).toContain("《三体》");
      expect(toolOut.output).toContain("[影视·片库可播]");
      expect(toolOut.output).not.toContain("纯手账未绑定电影");
      expect(toolOut.output).not.toContain("/影视/");

      const hubGetTool = runtime.registry.get("hub.get")!;
      const detailOut = await hubGetTool.execute(
        { item_id: duneItem.item.id },
        toolCtx,
      );
      expect(detailOut.ok).toBe(true);
      expect(detailOut.output).toContain("已绑定 OpenList 影院片库");
      expect(detailOut.output).not.toContain("secret-pass");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Review P1-P3 回归：跨 origin 不泄旧凭据、并发导入去重、yearHint 消歧、选集不写库、续播优先级、>200 部不过滤漏片、watchSource 切换/解绑与伴看保护", async () => {
    const dataDir = await makeTempDir("psyber-openlist-reg-");
    const clock = new VirtualClock(Date.parse("2026-12-28T10:00:00Z"), "Asia/Shanghai");

    let evilReceivedAuthOrBody = false;
    const mockFetch: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "evil.example") {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
        if (auth || init?.body) evilReceivedAuthOrBody = true;
        return new Response(JSON.stringify({ code: 200, message: "ok", data: { content: [], total: 0 } }), {
          status: 200,
        });
      }
      if (url.hostname === "127.0.0.1" && url.port === "5244") {
        if (url.pathname === "/api/me") {
          return new Response(JSON.stringify({ code: 200, message: "ok", data: { base_path: "/" } }), {
            status: 200,
          });
        }
        if (url.pathname === "/api/fs/list") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { path?: string };
          if (body.path === "/影视/沙丘剧") {
            return new Response(
              JSON.stringify({
                code: 200,
                message: "ok",
                data: {
                  content: [
                    { name: "Show.S01E01.mkv", size: 1000, is_dir: false, sign: "e1:0" },
                    { name: "Show.S01E02.mkv", size: 1000, is_dir: false, sign: "e2:0" },
                    { name: "Show.S01E03.mkv", size: 1000, is_dir: false, sign: "e3:0" },
                  ],
                  total: 3,
                },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              code: 200,
              message: "ok",
              data: {
                content: [{ name: "沙丘.2021.4K.mkv", size: 1000, is_dir: false, sign: "d21:0" }],
                total: 1,
              },
            }),
            { status: 200 },
          );
        }
        if (url.pathname === "/api/fs/get") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { path?: string };
          const name = path.posix.basename(body.path ?? "");
          return new Response(
            JSON.stringify({
              code: 200,
              message: "ok",
              data: {
                name,
                is_dir: body.path === "/影视/沙丘剧",
                size: 1000,
                sign: `sig-${name}:0`,
              },
            }),
            { status: 200 },
          );
        }
      }
      if (url.hostname === "api.themoviedb.org") {
        if (url.pathname.endsWith("/search/multi")) {
          return new Response(
            JSON.stringify({
              results: [
                { id: 841, media_type: "movie", title: "沙丘", original_title: "Dune", release_date: "1984-12-14", overview: "1984版" },
                { id: 438631, media_type: "movie", title: "沙丘", original_title: "Dune", release_date: "2021-09-15", overview: "2021版" },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.pathname.endsWith("/movie/438631")) {
          return new Response(
            JSON.stringify({ id: 438631, title: "沙丘", original_title: "Dune", release_date: "2021-09-15", overview: "2021版", genres: [] }),
            { status: 200 },
          );
        }
        if (url.pathname.endsWith("/movie/841")) {
          return new Response(
            JSON.stringify({ id: 841, title: "沙丘", original_title: "Dune", release_date: "1984-12-14", overview: "1984版", genres: [] }),
            { status: 200 },
          );
        }
      }
      return new Response("not mocked", { status: 404 });
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      chatModel: makeMockChatModel(),
    });
    const token = "dev-token-openlist-reg";
    runtime.config.auth.devices.push({
      deviceId: "dev-openlist-reg",
      tokenHash: hashBearerToken(token),
      deviceName: "Mac",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });

    try {
      await runtime.app.request("/api/v1/hub/tmdb-key", {
        method: "PUT",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ key: "fake-tmdb-key" }),
      });

      // 1. 拒绝含账密/查询参数的 baseUrl
      const badUrlRes = await runtime.app.request("/api/v1/hub/openlist/config", {
        method: "PUT",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: "http://admin:pass@127.0.0.1:5244" }),
      });
      expect(badUrlRes.status).toBe(400);

      // 2. 配置 token 模式后，测连切换不同 origin 且未传新 token 时不得发送旧 token
      await runtime.app.request("/api/v1/hub/openlist/config", {
        method: "PUT",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          baseUrl: "http://127.0.0.1:5244",
          rootPath: "/影视",
          authMode: "token",
          token: "super-secret-ol-token",
        }),
      });
      const crossOriginTest = await runtime.app.request("/api/v1/hub/openlist/test", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: "http://evil.example:5244", authMode: "token" }),
      });
      expect(crossOriginTest.status).toBe(400);
      expect(evilReceivedAuthOrBody).toBe(false);

      // 切换回 guest 便于后续模拟
      await runtime.app.request("/api/v1/hub/openlist/config", {
        method: "PUT",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ authMode: "guest" }),
      });

      // 3. 并发导入同一路径只建出一张卡片，且 yearHint 命中 2021 版而非 1984 版
      const [imp1, imp2] = await Promise.all([
        runtime.app.request("/api/v1/hub/openlist/import", {
          method: "POST",
          headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "single", path: "/影视/沙丘.2021.4K.mkv", isDir: false }),
        }),
        runtime.app.request("/api/v1/hub/openlist/import", {
          method: "POST",
          headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "single", path: "/影视/沙丘.2021.4K.mkv", isDir: false }),
        }),
      ]);
      const statuses = [imp1.status, imp2.status].sort();
      expect(statuses).toEqual([200, 201]);
      const allDunes = runtime.hub.listItems({ kind: "screen", query: "沙丘" });
      expect(allDunes).toHaveLength(1);
      expect(allDunes[0]!.item.year).toBe(2021);
      expect(allDunes[0]!.item.meta.tmdbId).toBe(438631);
      const duneId = allDunes[0]!.item.id;

      // 4. 路由参数非法校验
      const badYear = await runtime.app.request("/api/v1/hub/openlist/import", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "single", path: "/影视/a.mkv", year: 99 }),
      });
      expect(badYear.status).toBe(400);
      const badSeason = await runtime.app.request("/api/v1/hub/openlist/resolve", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ itemId: duneId, season: 0 }),
      });
      expect(badSeason.status).toBe(400);

      // 5. 选集预加载（recordLastFile: false）不写入 openlistLastFile 且不改 updated_at；
      //    点播第 3 集后，即使架子进度停在第 2 集，下次默认续播第 3 集
      const tvCreated = runtime.hub.createItem({ kind: "screen", title: "测试剧", autoEnrich: false });
      runtime.hub.patchItem(tvCreated.item.id, {
        watchSource: {
          kind: "app",
          appName: "优酷",
          bundleId: "com.youku.mac",
        },
      });
      // 从原生 App 绑定 OpenList 时自动切到 IINA，不残留「优酷」
      const rebound = runtime.hub.patchItem(tvCreated.item.id, {
        watchSource: {
          openlistPath: "/影视/沙丘剧",
          openlistIsDir: true,
        },
      });
      expect(rebound.meta.watchSource?.kind).toBe("openlist");
      expect(rebound.meta.watchSource?.appName).toBe("IINA");
      expect(rebound.meta.watchSource?.bundleId).toBe("com.colliderli.iina");
      runtime.hub.upsertParticipant(tvCreated.item.id, "user", { status: "doing", season: 1, episode: 2 });
      const beforeUpdatedAt = runtime.hub.getItemById(tvCreated.item.id)!.updatedAt;
      clock.advance(5_000);
      const preload = await runtime.app.request("/api/v1/hub/openlist/resolve", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ itemId: tvCreated.item.id, recordLastFile: false }),
      });
      expect(preload.status).toBe(200);
      const afterPreload = runtime.hub.getItemById(tvCreated.item.id)!;
      expect(afterPreload.meta.watchSource?.openlistLastFile).toBeUndefined();
      expect(afterPreload.updatedAt).toBe(beforeUpdatedAt);

      // 实播第 3 集并记录
      await runtime.app.request("/api/v1/hub/openlist/resolve", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          itemId: tvCreated.item.id,
          episodePath: "/影视/沙丘剧/Show.S01E03.mkv",
        }),
      });
      const resumeRes = await runtime.app.request("/api/v1/hub/openlist/resolve", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ itemId: tvCreated.item.id }),
      });
      const resumeJson = (await resumeRes.json()) as { fileName: string };
      expect(resumeJson.fileName).toBe("Show.S01E03.mkv");

      // 伴看自动采集不覆盖已绑定的 OpenList 片源
      runtime.hub.syncCinemaSession({
        id: "cs-1",
        slug: "cinema",
        title: "测试剧",
        topicHint: "",
        status: "active",
        startedAt: clock.now(),
        startEventId: "evt-1",
        lastHeartbeatAt: clock.now(),
        metadata: {
          dramaName: "测试剧",
          hasWindow: true,
          windowOwner: "优酷",
          windowBundleId: "com.youku.mac",
          season: 1,
          episode: 3,
        },
      });
      expect(runtime.hub.getItemById(tvCreated.item.id)!.meta.watchSource?.kind).toBe("openlist");

      // 更换片源清旧 openlistLastFile；切回原生 App 能真正解绑 OpenList
      const switchedPath = runtime.hub.patchItem(tvCreated.item.id, {
        watchSource: { openlistPath: "/影视/沙丘.2021.4K.mkv", openlistIsDir: false },
      });
      expect(switchedPath.meta.watchSource?.openlistLastFile).toBeUndefined();
      const switchedBack = runtime.hub.patchItem(tvCreated.item.id, {
        watchSource: { kind: "app", appName: "优酷", bundleId: "com.youku.mac" },
      });
      expect(switchedBack.meta.watchSource?.kind).toBe("app");
      expect(switchedBack.meta.watchSource?.openlistPath).toBeUndefined();

      // 伴看 IINA 直链窗口标题带 `.mkv?sign=...` 时，必须归并回已有 OpenList 卡片且绝不把 sign 写入标题
      const libCard = runtime.hub.createItem({
        kind: "screen",
        title: "美丽人生",
        year: 1997,
        mediaType: "movie",
        autoEnrich: false,
      });
      runtime.hub.patchItem(libCard.item.id, {
        watchSource: {
          kind: "openlist",
          appName: "IINA",
          bundleId: "com.colliderli.iina",
          openlistPath: "/影视/Life.Is.Beautiful.1997.DDYS.中英字幕.mkv",
          openlistIsDir: false,
        },
      });
      const beforeCount = runtime.hub.listItems({ kind: "screen" }).length;
      const syncedLib = runtime.hub.syncCinemaSession({
        id: "cs-openlist-sign",
        slug: "cinema",
        title: "Life.Is.Beautiful.1997.DDYS.中英字幕.mkv?sign=fake_secret_sig:0",
        topicHint: "",
        status: "active",
        startedAt: clock.now(),
        startEventId: "evt-sign-1",
        lastHeartbeatAt: clock.now(),
        metadata: {
          dramaName: "Life.Is.Beautiful.1997.DDYS.中英字幕.mkv?sign=fake_secret_sig:0",
          episodeTitle: "Life.Is.Beautiful.1997.DDYS.中英字幕.mkv?sign=fake_secret_sig:0",
          hasWindow: true,
          windowOwner: "IINA",
          windowBundleId: "com.colliderli.iina",
          progress: "00:44 / 1:56:00",
        },
      });
      expect(syncedLib?.id).toBe(libCard.item.id);
      expect(runtime.hub.listItems({ kind: "screen" }).length).toBe(beforeCount);
      expect(runtime.hub.getParticipant(libCard.item.id, "user")?.progressLabel).toContain("00:44");

      // 未入库的带签名直链也绝不能把 `?sign=...` 或 `.mkv` 写入片单标题
      const unlinkedSigned = runtime.hub.syncCinemaSession({
        id: "cs-openlist-unlinked",
        slug: "cinema",
        title: "http://127.0.0.1:5244/d/%E6%96%B0%E7%94%B5%E5%BD%B1.2025.mkv?sign=secret_tok:0",
        topicHint: "",
        status: "active",
        startedAt: clock.now(),
        startEventId: "evt-sign-2",
        lastHeartbeatAt: clock.now(),
        metadata: {
          dramaName: "http://127.0.0.1:5244/d/%E6%96%B0%E7%94%B5%E5%BD%B1.2025.mkv?sign=secret_tok:0",
          hasWindow: true,
          windowOwner: "IINA",
          windowBundleId: "com.colliderli.iina",
        },
      });
      expect(unlinkedSigned).not.toBeNull();
      expect(unlinkedSigned!.title).not.toContain("sign=");
      expect(unlinkedSigned!.title).not.toContain("secret_tok");
      expect(unlinkedSigned!.title).not.toContain(".mkv");
      expect(unlinkedSigned!.title).toContain("新电影");

      // 6. 超过 200 部更新的普通影视后，playableOnly 仍能返回早期绑定的 OpenList 片源
      for (let i = 0; i < 205; i += 1) {
        clock.advance(10);
        runtime.hub.createItem({ kind: "screen", title: `手账片-${i}`, autoEnrich: false });
      }
      const playable = runtime.hub.listItems({ kind: "screen", playableOnly: true, limit: 20 });
      expect(playable.map((s) => s.item.id)).toContain(duneId);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("OpenList 导入查重挂载与手动合并重复条目", () => {
  test("导入前预检 TMDB 与标题兜底（防年份误并），支持片源冲突确认替换及手动事务合并", async () => {
    const dataDir = await makeTempDir("psyber-hub-merge-");
    const clock = new VirtualClock(Date.parse("2026-12-28T10:00:00Z"), "Asia/Shanghai");

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.origin === "http://127.0.0.1:5244") {
        if (url.pathname === "/api/fs/list") {
          return new Response(
            JSON.stringify({ code: 200, message: "success", data: { content: [], total: 0 } }),
            { status: 200 },
          );
        }
        if (url.pathname === "/api/fs/get") {
          return new Response(
            JSON.stringify({ code: 200, message: "success", data: { is_dir: false, name: "movie.mkv" } }),
            { status: 200 },
          );
        }
      }
      if (url.hostname === "api.themoviedb.org") {
        if (url.pathname.endsWith("/search/movie") || url.pathname.endsWith("/search/multi")) {
          const q = (url.searchParams.get("query") ?? "").toLowerCase();
          if (q.includes("沙丘") || q.includes("dune")) {
            return new Response(
              JSON.stringify({
                results: [
                  {
                    id: 438631,
                    media_type: "movie",
                    title: "沙丘",
                    original_title: "Dune",
                    release_date: "2021-09-15",
                    vote_count: 12000,
                    popularity: 90,
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        if (url.pathname.endsWith("/movie/438631")) {
          return new Response(
            JSON.stringify({
              id: 438631,
              title: "沙丘",
              original_title: "Dune",
              release_date: "2021-09-15",
              overview: "Arrakis",
              genres: [{ id: 878, name: "科幻" }],
            }),
            { status: 200 },
          );
        }
      }
      return new Response("not mocked", { status: 404 });
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      chatModel: makeMockChatModel(),
    });
    const token = "dev-token-hub-merge";
    runtime.config.auth.devices.push({
      deviceId: "dev-hub-merge",
      tokenHash: hashBearerToken(token),
      deviceName: "Mac",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });

    try {
      await runtime.app.request("/api/v1/hub/tmdb-key", {
        method: "PUT",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ key: "fake-tmdb-key" }),
      });
      await runtime.app.request("/api/v1/hub/openlist/config", {
        method: "PUT",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          baseUrl: "http://127.0.0.1:5244",
          rootPath: "/影视",
          authMode: "guest",
        }),
      });

      // 1) 片库已有手加且已标 watching + 写批注的《沙丘》(tmdb:movie/438631，无 watchSource)
      const existing = runtime.hub.createItem({
        kind: "screen",
        title: "沙丘",
        year: 2021,
        externalRef: "tmdb:movie/438631",
        tmdbId: 438631,
        mediaType: "movie",
        status: "doing",
        autoEnrich: false,
      });
      runtime.hub.addNote(existing.item.id, "user", { body: "配乐震撼" });

      // 导入 OpenList 资源 -> 命中旧卡，不新建、不倒退状态、直接挂片源并返回 merged
      const mergeImpRes = await runtime.app.request("/api/v1/hub/openlist/import", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "single",
          path: "/影视/Dune.2021.1080p.mkv",
          isDir: false,
          status: "want",
        }),
      });
      expect(mergeImpRes.status).toBe(200);
      const mergeImpJson = (await mergeImpRes.json()) as {
        imported: unknown[];
        merged: Array<{ path: string; replacedWatchSource: boolean; item: { item: { id: string } } }>;
        skipped: unknown[];
      };
      expect(mergeImpJson.imported).toHaveLength(0);
      expect(mergeImpJson.skipped).toHaveLength(0);
      expect(mergeImpJson.merged).toHaveLength(1);
      expect(mergeImpJson.merged[0]!.item.item.id).toBe(existing.item.id);
      expect(mergeImpJson.merged[0]!.replacedWatchSource).toBe(false);

      const detailAfterMerge = runtime.hub.getItemDetail(existing.item.id, "user");
      expect(detailAfterMerge.item.meta.watchSource?.openlistPath).toBe("/影视/Dune.2021.1080p.mkv");
      expect(detailAfterMerge.participants.user?.status).toBe("doing");
      expect(detailAfterMerge.notes).toHaveLength(1);
      expect(runtime.hub.listItems({ kind: "screen", query: "沙丘" })).toHaveLength(1);

      // 2) 再导入同一部片的 4K 版本 -> 默认片源冲突不硬覆盖，传 replaceWatchSource=true 后替换
      const conflictRes = await runtime.app.request("/api/v1/hub/openlist/import", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "single",
          path: "/影视/Dune.2021.2160p.mkv",
          isDir: false,
        }),
      });
      expect(conflictRes.status).toBe(200);
      const conflictJson = (await conflictRes.json()) as {
        imported: unknown[];
        merged: unknown[];
        skipped: Array<{ reason: string; itemId: string; existingWatchSource?: { openlistPath?: string } }>;
      };
      expect(conflictJson.imported).toHaveLength(0);
      expect(conflictJson.merged).toHaveLength(0);
      expect(conflictJson.skipped).toHaveLength(1);
      expect(conflictJson.skipped[0]!.reason).toBe("watch_source_conflict");
      expect(conflictJson.skipped[0]!.itemId).toBe(existing.item.id);
      expect(conflictJson.skipped[0]!.existingWatchSource?.openlistPath).toBe("/影视/Dune.2021.1080p.mkv");
      expect(runtime.hub.getItemById(existing.item.id)!.meta.watchSource?.openlistPath).toBe(
        "/影视/Dune.2021.1080p.mkv",
      );

      const replaceRes = await runtime.app.request("/api/v1/hub/openlist/import", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "single",
          path: "/影视/Dune.2021.2160p.mkv",
          isDir: false,
          replaceWatchSource: true,
        }),
      });
      expect(replaceRes.status).toBe(200);
      const replaceJson = (await replaceRes.json()) as {
        merged: Array<{ replacedWatchSource: boolean }>;
      };
      expect(replaceJson.merged[0]!.replacedWatchSource).toBe(true);
      expect(runtime.hub.getItemById(existing.item.id)!.meta.watchSource?.openlistPath).toBe(
        "/影视/Dune.2021.2160p.mkv",
      );

      // 3) 无 TMDB 匹配时走标题兜底，年份冲突（1984 vs 2021）绝不误合并
      await runtime.app.request("/api/v1/hub/tmdb-key", {
        method: "PUT",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ key: "" }),
      });
      const diffYearCard = runtime.hub.createItem({
        kind: "screen",
        title: "老电影",
        year: 1984,
        autoEnrich: false,
      });
      expect(diffYearCard.item.year).toBe(1984);
      const newYearImpRes = await runtime.app.request("/api/v1/hub/openlist/import", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "single",
          path: "/影视/老电影.2021.mkv",
          isDir: false,
        }),
      });
      expect(newYearImpRes.status).toBe(201);
      expect(runtime.hub.listItems({ kind: "screen", query: "老电影" })).toHaveLength(2);

      // 4) 手动合并重复条目接口：迁移双人进度/状态（取高优先级与大进度）、批注、剧情、伴看关联、私藏匣引用、缺失片源与别名
      const primary = runtime.hub.createItem({
        kind: "screen",
        title: "繁花",
        year: 2023,
        status: "want",
        autoEnrich: false,
      });
      const duplicate = runtime.hub.createItem({
        kind: "screen",
        title: "繁花 4K 珍藏版",
        year: 2023,
        overview: "九十年代黄河路",
        externalRef: "tmdb:tv/197067",
        tmdbId: 197067,
        mediaType: "tv",
        status: "done",
        autoEnrich: false,
      });
      runtime.hub.patchItem(duplicate.item.id, {
        watchSource: { openlistPath: "/影视/繁花", openlistIsDir: true },
      });
      // 模拟 TMDB 补全写入过 meta.tmdbId / meta.mediaType，验证合并时一并迁入主卡
      const dupBeforeMerge = runtime.hub.getItemById(duplicate.item.id)!;
      runtime.db
        .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
        .run(
          JSON.stringify({ ...dupBeforeMerge.meta, tmdbId: 197067, mediaType: "tv" }),
          duplicate.item.id,
        );
      runtime.hub.upsertParticipant(duplicate.item.id, "user", {
        status: "done",
        progressValue: 30,
        progressLabel: "第30集",
        impression: "王家卫光影绝了",
      });
      runtime.hub.upsertParticipant(duplicate.item.id, "resident", {
        status: "doing",
        progressValue: 12,
        progressLabel: "第12集",
      });
      runtime.hub.addNote(duplicate.item.id, "user", { body: "宝总台词好有味" });
      runtime.db
        .query(
          `INSERT INTO hub_plot_entries (id, item_id, anchor_order, anchor_label, body, source, activity_session_id, created_at)
           VALUES ('plot-dup-1', ?, 1, 'S01E01', '黄河路开张。', 'cinema_digest', 'sess-dup-1', ?)`,
        )
        .run(duplicate.item.id, clock.now());
      runtime.db
        .query(
          `INSERT INTO hub_activity_links (activity_session_id, item_id, plot_status, created_at, updated_at)
           VALUES ('sess-dup-1', ?, 'done', ?, ?)`,
        )
        .run(duplicate.item.id, clock.now(), clock.now());
      runtime.db
        .query(
          `INSERT INTO user_collections (id, kind, title, excerpt, note, source_hub_item_id, created_at, updated_at)
           VALUES ('col-dup-1', 'excerpt', '台词', '响不响', '', ?, ?, ?)`,
        )
        .run(duplicate.item.id, clock.now(), clock.now());

      const badSelfMerge = await runtime.app.request(`/api/v1/hub/items/${primary.item.id}/merge`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ sourceItemId: primary.item.id }),
      });
      expect(badSelfMerge.status).toBe(400);

      const bookCard = runtime.hub.createItem({ kind: "book", title: "测试书", autoEnrich: false });
      const badKindMerge = await runtime.app.request(`/api/v1/hub/items/${primary.item.id}/merge`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ sourceItemId: bookCard.item.id }),
      });
      expect(badKindMerge.status).toBe(400);

      const manualMergeRes = await runtime.app.request(`/api/v1/hub/items/${primary.item.id}/merge`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ sourceItemId: duplicate.item.id }),
      });
      expect(manualMergeRes.status).toBe(200);
      const manualMergeJson = (await manualMergeRes.json()) as {
        mergedFromId: string;
        moved: { participants: number; notes: number; plots: number; activityLinks: number };
      };
      expect(manualMergeJson.mergedFromId).toBe(duplicate.item.id);
      expect(manualMergeJson.moved).toEqual({
        participants: 2,
        notes: 1,
        plots: 1,
        activityLinks: 1,
      });

      expect(runtime.hub.getItemById(duplicate.item.id)).toBeNull();
      const mergedDetail = runtime.hub.getItemDetail(primary.item.id, "user");
      expect(mergedDetail.item.overview).toBe("九十年代黄河路");
      expect(mergedDetail.item.externalRef).toBe("tmdb:tv/197067");
      expect(mergedDetail.item.meta.tmdbId).toBe(197067);
      expect(mergedDetail.item.meta.watchSource?.openlistPath).toBe("/影视/繁花");
      expect(mergedDetail.item.meta.sourceAliases).toContain("繁花 4K 珍藏版");
      expect(mergedDetail.participants.user?.status).toBe("done");
      expect(mergedDetail.participants.user?.progressValue).toBe(30);
      expect(mergedDetail.participants.user?.impression).toBe("王家卫光影绝了");
      expect(mergedDetail.participants.resident?.progressValue).toBe(12);
      expect(mergedDetail.notes).toHaveLength(1);
      expect(mergedDetail.plots).toHaveLength(1);
      const linkRow = runtime.db
        .query("SELECT item_id FROM hub_activity_links WHERE activity_session_id = 'sess-dup-1'")
        .get() as { item_id: string };
      expect(linkRow.item_id).toBe(primary.item.id);
      const colRow = runtime.db
        .query("SELECT source_hub_item_id FROM user_collections WHERE id = 'col-dup-1'")
        .get() as { source_hub_item_id: string };
      expect(colRow.source_hub_item_id).toBe(primary.item.id);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Review P1-P2 回归：跨 origin/改名清凭证、替换片源保留 url、mergeItems 单位与空 ref 护栏、下划线与目录继承、无年份备选标题补查", async () => {
    // 1. 下划线季集、季目录本身继承与画质子目录穿透
    const u1 = parseMediaNameFromPath("Show_S01E05_1080p.mkv", false);
    expect(u1.title).toBe("Show");
    expect(u1.season).toBe(1);
    expect(u1.episode).toBe(5);
    expect(u1.mediaType).toBe("tv");

    const u2 = parseMediaNameFromPath("Show_Season_1.mkv", false);
    expect(u2.title).toBe("Show");
    expect(u2.season).toBe(1);
    expect(u2.mediaType).toBe("tv");

    const seasonDir = parseMediaFromFullPath("/影视/三体 (2023)/Season 1", true, "/影视");
    expect(seasonDir.title).toBe("三体");
    expect(seasonDir.year).toBe(2023);
    expect(seasonDir.season).toBe(1);
    expect(seasonDir.mediaType).toBe("tv");

    const qualitySub = parseMediaFromFullPath(
      "/影视/美丽人生 (1997)/4K/Life.Is.Beautiful.mkv",
      false,
      "/影视",
    );
    expect(qualitySub.title).toBe("Life Is Beautiful");
    expect(qualitySub.altTitle).toBe("美丽人生");
    expect(qualitySub.year).toBe(1997);

    // 2. 无年份时主标题命中无海报 0 票冷门同名短片，仍应继续补查 altTitles
    const tmdbMock: typeof fetch = (async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/search/movie")) {
        const q = u.searchParams.get("query") ?? "";
        if (q === "Life Is Beautiful") {
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: 999991,
                  title: "Life Is Beautiful",
                  original_title: "Life Is Beautiful",
                  release_date: "1991-01-01",
                  poster_path: null,
                  popularity: 0.4,
                  vote_count: 0,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (q === "美丽人生") {
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: 637,
                  title: "美丽人生",
                  original_title: "La vita è bella",
                  release_date: "1997-12-20",
                  poster_path: "/lib.jpg",
                  popularity: 45,
                  vote_count: 13200,
                },
              ],
            }),
            { status: 200 },
          );
        }
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as typeof fetch;

    const smartHits = await searchTmdbSmart(
      "Life Is Beautiful",
      {
        apiKey: "fake-key",
        config: {
          baseUrl: "https://api.themoviedb.org/3",
          imageBaseUrl: "https://image.tmdb.org/t/p/w500",
          language: "zh-CN",
          timeoutMs: 5000,
        },
        fetchImpl: tmdbMock,
      },
      { mediaType: "movie", altTitles: ["美丽人生"] },
    );
    expect(smartHits.some((c) => c.tmdbId === 637)).toBe(true);
    expect(pickBestTmdbCandidate("Life Is Beautiful", smartHits, null, ["美丽人生"])?.tmdbId).toBe(637);

    // 3. 运行时：跨 origin / 改用户名清旧凭证、替换片源保留手填 url、mergeItems 进度单位与空 externalRef 护栏
    const dataDir = await makeTempDir("psyber-openlist-p1p2-");
    const clock = new VirtualClock(Date.parse("2026-12-28T11:00:00Z"), "Asia/Shanghai");
    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/fs/get") {
        return new Response(
          JSON.stringify({ code: 200, message: "success", data: { name: "film.mkv", is_dir: false } }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/fs/list") {
        return new Response(
          JSON.stringify({ code: 200, message: "success", data: { content: [], total: 0 } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      chatModel: makeMockChatModel(),
    });
    const token = "dev-token-p1p2";
    runtime.config.auth.devices.push({
      deviceId: "dev-p1p2",
      tokenHash: hashBearerToken(token),
      deviceName: "Mac",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });

    try {
      await runtime.hub.updateOpenListConfig({
        enabled: true,
        baseUrl: "http://127.0.0.1:5244",
        rootPath: "/影视",
        authMode: "password",
        username: "alice",
        password: "pw1",
        token: "tok1",
      });
      let creds = await loadCredentials(dataDir);
      expect(creds.openlistToken).toBe("tok1");
      expect(creds.openlistPassword).toBe("pw1");

      // 仅改用户名 -> 清旧 password，保留 token
      await runtime.hub.updateOpenListConfig({ username: "bob" });
      creds = await loadCredentials(dataDir);
      expect(creds.openlistPassword).toBeUndefined();
      expect(creds.openlistToken).toBe("tok1");

      // 跨 origin -> 清旧 token 与 password
      await runtime.hub.updateOpenListConfig({ password: "pw2" });
      await runtime.hub.updateOpenListConfig({ baseUrl: "http://127.0.0.1:5245" });
      creds = await loadCredentials(dataDir);
      expect(creds.openlistToken).toBeUndefined();
      expect(creds.openlistPassword).toBeUndefined();

      // 切回测试地址并校验仅含网页链接的旧卡无损挂载 OpenList（不误报冲突，且保留手填 url/urlEdited）
      await runtime.hub.updateOpenListConfig({
        baseUrl: "http://127.0.0.1:5244",
        authMode: "guest",
      });
      const withUrl = runtime.hub.createItem({
        kind: "screen",
        title: "测试片",
        year: 2024,
        autoEnrich: false,
      });
      runtime.hub.patchItem(withUrl.item.id, {
        watchSource: { kind: "url", url: "https://example.com/watch/123" },
      });
      const replaced = await runtime.hub.importFromOpenList({
        mode: "single",
        path: "/影视/测试片.2024.mkv",
        isDir: false,
      });
      expect(replaced.merged).toHaveLength(1);
      expect(replaced.merged[0]!.replacedWatchSource).toBe(false);
      const wsAfter = runtime.hub.getItemById(withUrl.item.id)!.meta.watchSource;
      expect(wsAfter?.kind).toBe("openlist");
      expect(wsAfter?.openlistPath).toBe("/影视/测试片.2024.mkv");
      expect(wsAfter?.url).toBe("https://example.com/watch/123");
      expect(wsAfter?.urlEdited).toBe(true);

      // P1: 剧集目录的 openlistLastFile 为通用集号（01.mkv / S01E01.mkv）时，findItemByTitle 不得误撞其他剧集
      const tvA = runtime.hub.createItem({
        kind: "screen",
        title: "剧集甲",
        mediaType: "tv",
        autoEnrich: false,
      });
      runtime.hub.patchItem(tvA.item.id, {
        watchSource: {
          kind: "openlist",
          appName: "IINA",
          bundleId: "com.colliderli.iina",
          openlistPath: "/影视/剧集甲",
          openlistIsDir: true,
          openlistLastFile: "/影视/剧集甲/01.mkv",
        },
      });
      expect(runtime.hub.findItemByTitle("screen", "01.mkv")).toBeNull();
      expect(runtime.hub.findItemByTitle("screen", "01")).toBeNull();

      // P2: mergeItems 不得对已删除副条目触发 onUpdated，且应静默清掉其未看标记
      const updatedIds: string[] = [];
      const deletedIds: string[] = [];
      const origOnUpdated = runtime.hub["deps"].onUpdated;
      const origOnDeleted = runtime.hub["deps"].onDeleted;
      runtime.hub["deps"].onUpdated = (id) => updatedIds.push(id);
      runtime.hub["deps"].onDeleted = (id) => deletedIds.push(id);
      try {
        const tMain = runtime.hub.createItem({
          kind: "screen",
          title: "TMDB防错位主卡",
          autoEnrich: false,
        });
        // 构造主卡仅有 meta.tmdbId 而无 external_ref 的边界状态
        runtime.db
          .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
          .run(JSON.stringify({ tmdbId: 1001, mediaType: "movie" }), tMain.item.id);
        const tDup = runtime.hub.createItem({
          kind: "screen",
          title: "TMDB防错位副卡",
          externalRef: "tmdb:movie/2002",
          autoEnrich: false,
        });
        runtime.db
          .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
          .run(JSON.stringify({ tmdbId: 2002, mediaType: "movie" }), tDup.item.id);
        // 模拟副卡原本在未看列表里
        runtime.hub.markResidentUpdate(tDup.item.id, "item", { emit: false });
        updatedIds.length = 0;
        deletedIds.length = 0;
        const mergedTm = runtime.hub.mergeItems(tMain.item.id, { sourceItemId: tDup.item.id });
        // P3: 主卡已有 tmdbId=1001 时不采纳冲突的 externalRef=tmdb:movie/2002
        expect(mergedTm.detail.item.externalRef).toBeNull();
        expect(deletedIds).toEqual([tDup.item.id]);
        expect(updatedIds).not.toContain(tDup.item.id);
        expect(runtime.hub.getUnseenItemIds()).not.toContain(tDup.item.id);
      } finally {
        runtime.hub["deps"].onUpdated = origOnUpdated;
        runtime.hub["deps"].onDeleted = origOnDeleted;
      }

      // P3: 目录批量导入无新增时返回 HTTP 200（与单片模式一致）
      const emptyDirRes = await runtime.app.request("/api/v1/hub/openlist/import", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "directory", dirPath: "/影视" }),
      });
      expect(emptyDirRes.status).toBe(200);

      // P3: 同 origin 下变更子路径也应清旧凭证
      await runtime.hub.updateOpenListConfig({
        baseUrl: "http://127.0.0.1:5244/openlist-a",
        authMode: "token",
        token: "subpath-tok",
      });
      expect((await loadCredentials(dataDir)).openlistToken).toBe("subpath-tok");
      await runtime.hub.updateOpenListConfig({
        baseUrl: "http://127.0.0.1:5244/openlist-b",
      });
      expect((await loadCredentials(dataDir)).openlistToken).toBeUndefined();
      await runtime.hub.updateOpenListConfig({
        baseUrl: "http://127.0.0.1:5244",
        authMode: "guest",
      });

      // P2: 并发导入同一路径时，保留 watch_source_conflict 原因；且带 replaceWatchSource 的请求不会被吞掉
      const appCard = runtime.hub.createItem({
        kind: "screen",
        title: "并发冲突片",
        year: 2025,
        autoEnrich: false,
      });
      runtime.hub.patchItem(appCard.item.id, {
        watchSource: { kind: "app", appName: "优酷", bundleId: "com.youku.mac" },
      });
      const [c1, c2] = await Promise.all([
        runtime.hub.importFromOpenList({
          mode: "single",
          path: "/影视/并发冲突片.2025.mkv",
          isDir: false,
        }),
        runtime.hub.importFromOpenList({
          mode: "single",
          path: "/影视/并发冲突片.2025.mkv",
          isDir: false,
        }),
      ]);
      expect(c1.skipped[0]?.reason).toBe("watch_source_conflict");
      expect(c2.skipped[0]?.reason).toBe("watch_source_conflict");

      // 确定性验证：先启动不覆盖的导入任务，再并发启动 replaceWatchSource=true 任务，后者不得被吞掉
      const p3 = runtime.hub["importSingleOpenListEntry"]({
        path: "/影视/并发冲突片.2025.mkv",
        isDir: false,
      });
      const p4 = runtime.hub["importSingleOpenListEntry"]({
        path: "/影视/并发冲突片.2025.mkv",
        isDir: false,
        replaceWatchSource: true,
      });
      const [r3, r4] = await Promise.all([p3, p4]);
      expect(r3.outcome).toBe("skipped");
      if (r3.outcome === "skipped") {
        expect(r3.reason).toBe("watch_source_conflict");
      }
      expect(r4.outcome).toBe("merged");
      if (r4.outcome === "merged") {
        expect(r4.replacedWatchSource).toBe(true);
      }

      // mergeItems: 主卡 done (progress=0, enrich=none, externalRef=null) + 副卡 doing (episode=1010000, enrich=done, externalRef=null)
      const mainDone = runtime.hub.createItem({
        kind: "screen",
        title: "合并主卡",
        status: "done",
        autoEnrich: false,
      });
      const dupDoing = runtime.hub.createItem({
        kind: "screen",
        title: "合并副卡",
        status: "doing",
        autoEnrich: false,
      });
      runtime.db
        .query("UPDATE hub_items SET enrich_status = 'done' WHERE id = ?")
        .run(dupDoing.item.id);
      runtime.db
        .query(
          "UPDATE hub_participants SET status = 'doing', progress_unit = 'episode', progress_value = 1010000, progress_label = '第 1 集' WHERE item_id = ? AND actor = 'user'",
        )
        .run(dupDoing.item.id);
      const mergedDone = runtime.hub.mergeItems(mainDone.item.id, {
        sourceItemId: dupDoing.item.id,
      });
      expect(mergedDone.detail.item.enrichStatus).toBe("none");
      expect(mergedDone.detail.participants.user?.status).toBe("done");
      expect(mergedDone.detail.participants.user?.progressValue).toBe(0);
      expect(mergedDone.detail.participants.user?.progressLabel).toBeNull();

      // mergeItems: 不同 progress_unit（percent 80 vs episode 1010000）不盲目覆盖
      const mainPct = runtime.hub.createItem({
        kind: "screen",
        title: "单位主卡",
        status: "doing",
        autoEnrich: false,
      });
      const dupEp = runtime.hub.createItem({
        kind: "screen",
        title: "单位副卡",
        status: "doing",
        autoEnrich: false,
      });
      runtime.db
        .query(
          "UPDATE hub_participants SET progress_unit = 'percent', progress_value = 80, progress_label = '80%' WHERE item_id = ? AND actor = 'user'",
        )
        .run(mainPct.item.id);
      runtime.db
        .query(
          "UPDATE hub_participants SET progress_unit = 'episode', progress_value = 1010000, progress_label = '第 1 集' WHERE item_id = ? AND actor = 'user'",
        )
        .run(dupEp.item.id);
      const mergedUnit = runtime.hub.mergeItems(mainPct.item.id, {
        sourceItemId: dupEp.item.id,
      });
      expect(mergedUnit.detail.participants.user?.progressUnit).toBe("percent");
      expect(mergedUnit.detail.participants.user?.progressValue).toBe(80);
      expect(mergedUnit.detail.participants.user?.progressLabel).toBe("80%");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("字幕缺失 sign 时补调 /api/fs/get 刷新签名，TMDB_INLINE_ID_RE 要求成对括号", async () => {
    expect(parseMediaNameFromPath("电影 [tmdb-637].mkv").tmdbId).toBe(637);
    expect(parseMediaNameFromPath("电影 {tmdbid=637}.mkv").tmdbId).toBe(637);
    expect(parseMediaNameFromPath("电影 tmdb=637.mkv").tmdbId).toBe(637);
    expect(parseMediaNameFromPath("电影 [tmdb-637).mkv").tmdbId).toBeUndefined();
    expect(parseMediaNameFromPath("电影 tmdb-637.mkv").tmdbId).toBeUndefined();

    const getPaths: string[] = [];
    const client = new OpenListClient();
    const resolved = await client.resolvePlayback(
      {
        config: {
          enabled: true,
          baseUrl: "http://127.0.0.1:5244",
          rootPath: "/影视",
          authMode: "guest",
          username: "",
          timeoutMs: 5000,
        },
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          if (url.pathname === "/api/me") {
            return new Response(JSON.stringify({ code: 200, data: { base_path: "/" } }), { status: 200 });
          }
          if (url.pathname === "/api/fs/list") {
            return new Response(
              JSON.stringify({
                code: 200,
                data: {
                  content: [
                    { name: "Demo.mkv", is_dir: false, size: 100, sign: "vid_sig" },
                    { name: "Demo.zh.srt", is_dir: false, size: 10 },
                  ],
                  total: 2,
                },
              }),
              { status: 200 },
            );
          }
          if (url.pathname === "/api/fs/get") {
            const body = JSON.parse(String(init?.body ?? "{}")) as { path?: string };
            getPaths.push(body.path ?? "");
            if (body.path?.endsWith(".srt")) {
              return new Response(
                JSON.stringify({ code: 200, data: { name: "Demo.zh.srt", is_dir: false, size: 10, sign: "sub_fresh_sig" } }),
                { status: 200 },
              );
            }
            return new Response(
              JSON.stringify({ code: 200, data: { name: "Demo.mkv", is_dir: false, size: 100, sign: "vid_sig" } }),
              { status: 200 },
            );
          }
          return new Response("not mocked", { status: 404 });
        }) as typeof fetch,
      },
      { sourcePath: "/影视/Demo.mkv", isDir: false },
    );
    expect(getPaths).toContain("/影视/Demo.zh.srt");
    expect(resolved.subtitleUrl).toContain("sign=sub_fresh_sig");
  });

  test("Top N 前缀剥离、蓝光电影目录推断、目录续导预过滤与限流退避提示", async () => {
    // 1. 前导排行榜序号剥离（含全角括号、不换行空格与数字开头片名，不误伤 Top Gun / Top 5 / Top10.）
    const p1 = parseMediaNameFromPath(
      "Top101.示例电影\u00a0(2012)【蓝光原盘REMUX】【国英双语】[33.7G]",
      true,
    );
    expect(p1.title).toBe("示例电影");
    expect(p1.year).toBe(2012);
    expect(p1.mediaType).toBe("movie");

    const p2 = parseMediaNameFromPath("Top105.7号街奇遇(2013)", true);
    expect(p2.title).toBe("7号街奇遇");
    expect(p2.year).toBe(2013);
    expect(p2.mediaType).toBe("tv");

    const p3 = parseMediaNameFromPath("[合集] Top 10 - [4K] 夜行记（1994）4K修复版", true);
    expect(p3.title).toBe("夜行记");
    expect(p3.year).toBe(1994);
    expect(p3.mediaType).toBe("movie");

    const p4 = parseMediaNameFromPath("TOP_05_Sample.Film.2020.1080p.mkv", false);
    expect(p4.title).toBe("Sample Film");
    expect(p4.year).toBe(2020);
    expect(p4.mediaType).toBe("movie");

    const pSeries = parseMediaNameFromPath("Top03.示例剧集 (2023) 蓝光原盘 全30集", true);
    expect(pSeries.title).toBe("示例剧集");
    expect(pSeries.mediaType).toBe("tv");

    expect(parseMediaNameFromPath("Top Gun (1986).mkv", false).title).toBe("Top Gun");
    expect(parseMediaNameFromPath("Top 5.mkv", false).title).toBe("Top 5");
    expect(parseMediaNameFromPath("Top10.mkv", false).title).toBe("Top10");

    // 2. searchTmdbSmart 遇 HTTP 429 时立即上抛，不降级打爆 /search/multi
    const rlPaths: string[] = [];
    await expect(
      searchTmdbSmart(
        "测试片",
        {
          apiKey: "fake-key",
          config: {
            baseUrl: "https://api.themoviedb.org/3",
            imageBaseUrl: "https://image.tmdb.org/t/p/w500",
            language: "zh-CN",
            timeoutMs: 5000,
          },
          fetchImpl: (async (input) => {
            rlPaths.push(new URL(String(input)).pathname);
            return new Response("too many", {
              status: 429,
              headers: { "Retry-After": "12" },
            });
          }) as typeof fetch,
        },
        { mediaType: "movie", year: 2020, altTitles: ["Test Film"] },
      ),
    ).rejects.toThrow(/429/);
    expect(rlPaths).toEqual(["/3/search/movie"]);

    // 3. 端到端：自然序分批导入、二次点击过滤已导入、TMDB 429 暂停且不留空壳卡、OpenList 429 返回 429、旧卡重刮剥离 Top N
    const dataDir = await makeTempDir("psyber-openlist-batch-");
    const clock = new VirtualClock(Date.parse("2026-12-28T12:00:00Z"), "Asia/Shanghai");
    let tmdb429OnQuery: string | null = null;
    let openlist429OnList = false;
    const searchedQueries: string[] = [];
    const dirEntries: OpenListRawEntry[] = [
      { name: "Top10.第十部 (2020)【蓝光原盘REMUX】", size: 0, is_dir: true },
      { name: "Top2.第二部 (2019)【蓝光原盘REMUX】", size: 0, is_dir: true },
      { name: "Top1.第一部 (2018)【蓝光原盘REMUX】", size: 0, is_dir: true },
      { name: "Top3.第三部 (2021)【蓝光原盘REMUX】", size: 0, is_dir: true },
      { name: "Top4.第四部 (2022)【蓝光原盘REMUX】", size: 0, is_dir: true },
    ];
    const movieMap = new Map<string, { id: number; year: number }>([
      ["第一部", { id: 101, year: 2018 }],
      ["第二部", { id: 102, year: 2019 }],
      ["第三部", { id: 103, year: 2021 }],
      ["第四部", { id: 104, year: 2022 }],
      ["第十部", { id: 110, year: 2020 }],
    ]);

    const mockFetch: typeof fetch = (async (input, init) => {
      const u = new URL(String(input));
      if (u.hostname === "127.0.0.1" && u.port === "5244") {
        if (u.pathname === "/api/me") {
          return new Response(JSON.stringify({ code: 200, data: { base_path: "/" } }), { status: 200 });
        }
        if (u.pathname === "/api/fs/list") {
          if (openlist429OnList) {
            return new Response(
              JSON.stringify({ code: 429, message: "upstream rate limit backoff" }),
              { status: 429, headers: { "Retry-After": "8" } },
            );
          }
          const body = JSON.parse(String(init?.body ?? "{}")) as { path?: string };
          if (body.path === "/Top榜") {
            return new Response(
              JSON.stringify({ code: 200, data: { content: dirEntries, total: dirEntries.length } }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ code: 200, data: { content: [], total: 0 } }), { status: 200 });
        }
      }
      if (u.hostname === "api.themoviedb.org") {
        if (u.pathname.endsWith("/search/movie") || u.pathname.endsWith("/search/multi")) {
          const q = u.searchParams.get("query") ?? "";
          searchedQueries.push(q);
          if (tmdb429OnQuery && q === tmdb429OnQuery) {
            return new Response("rate limited", {
              status: 429,
              headers: { "Retry-After": "10" },
            });
          }
          const hit = movieMap.get(q);
          if (hit) {
            return new Response(
              JSON.stringify({
                results: [
                  {
                    id: hit.id,
                    ...(u.pathname.endsWith("/search/multi") ? { media_type: "movie" } : {}),
                    title: q,
                    original_title: q,
                    release_date: `${hit.year}-05-01`,
                    vote_count: 500,
                    popularity: 20,
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        const detailMatch = /\/movie\/(\d+)$/.exec(u.pathname);
        if (detailMatch) {
          const id = Number.parseInt(detailMatch[1]!, 10);
          const found = Array.from(movieMap.entries()).find(([, v]) => v.id === id);
          if (found) {
            return new Response(
              JSON.stringify({
                id,
                title: found[0],
                original_title: found[0],
                release_date: `${found[1].year}-05-01`,
                genres: [],
              }),
              { status: 200 },
            );
          }
        }
      }
      return new Response("not mocked", { status: 404 });
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      chatModel: makeMockChatModel(),
    });
    const token = "dev-token-batch";
    runtime.config.auth.devices.push({
      deviceId: "dev-batch-1",
      tokenHash: hashBearerToken(token),
      deviceName: "Mac",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });

    try {
      await runtime.hub.setTmdbApiKey("fake-tmdb-key");
      await runtime.hub.updateOpenListConfig({
        enabled: true,
        baseUrl: "http://127.0.0.1:5244",
        rootPath: "/",
        authMode: "guest",
      });

      // 第一批（maxItems=2）：按自然序导入 Top1、Top2，并明确走 /search/movie
      const b1 = await runtime.hub.importFromOpenList({
        mode: "directory",
        dirPath: "/Top榜",
        throttleMs: 0,
        maxItems: 2,
      });
      expect(b1.imported.map((i) => i.item.title)).toEqual(["第一部", "第二部"]);
      expect(b1.imported.every((i) => i.item.enrichStatus === "done")).toBe(true);
      expect(b1.totalCandidates).toBe(5);
      expect(b1.alreadyImportedCount).toBe(0);
      expect(b1.remainingCount).toBe(3);
      expect(b1.stoppedReason).toBe("max_items");
      expect(b1.rateLimited).toBe(false);
      expect(searchedQueries).toEqual(["第一部", "第二部"]);

      // 第二批：自动过滤掉已导入的 Top1/Top2，在 Top4 模拟 TMDB 429，暂停且不给 Top4 建空壳卡
      tmdb429OnQuery = "第四部";
      const b2 = await runtime.hub.importFromOpenList({
        mode: "directory",
        dirPath: "/Top榜",
        throttleMs: 0,
        maxItems: 2,
      });
      expect(b2.imported.map((i) => i.item.title)).toEqual(["第三部"]);
      expect(b2.alreadyImportedCount).toBe(2);
      expect(b2.remainingCount).toBe(2); // 第四部 + 第十部
      expect(b2.stoppedReason).toBe("rate_limited");
      expect(b2.rateLimited).toBe(true);
      expect(b2.rateLimitMessage).toContain("429");
      expect(b2.errors).toHaveLength(1);
      expect(runtime.hub.listItems({ kind: "screen" }).map((i) => i.item.title)).not.toContain("第四部");

      // 第三批：恢复后续导剩余的 Top4 与 Top10（跳过已导入的 3 部）
      tmdb429OnQuery = null;
      const b3 = await runtime.hub.importFromOpenList({
        mode: "directory",
        dirPath: "/Top榜",
        throttleMs: 0,
        maxItems: 5,
      });
      expect(b3.imported.map((i) => i.item.title)).toEqual(["第四部", "第十部"]);
      expect(b3.alreadyImportedCount).toBe(3);
      expect(b3.remainingCount).toBe(0);
      expect(b3.stoppedReason).toBeNull();

      // 第四批：全部已入库，零新增
      const b4 = await runtime.hub.importFromOpenList({
        mode: "directory",
        dirPath: "/Top榜",
        throttleMs: 0,
        maxItems: 5,
      });
      expect(b4.imported).toHaveLength(0);
      expect(b4.alreadyImportedCount).toBe(5);
      expect(b4.remainingCount).toBe(0);

      // 历史旧卡带 "Top10 示例" 重跑 enrichItem 也能剥离前缀刮削成功
      const oldCard = runtime.hub.createItem({
        kind: "screen",
        title: "Top10 第十部",
        autoEnrich: false,
      });
      const fixedCard = await runtime.hub.enrichItem(oldCard.item.id);
      expect(fixedCard?.enrichStatus).toBe("done");
      expect(fixedCard?.title).toBe("第十部");

      // OpenList 触发 429 退避时接口透传 HTTP 429 与可读中文提示
      openlist429OnList = true;
      const rlResp = await runtime.app.request("/api/v1/hub/openlist/import", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "directory", dirPath: "/Top榜" }),
      });
      expect(rlResp.status).toBe(429);
      const rlJson = (await rlResp.json()) as { error: { code: string; message: string } };
      expect(rlJson.error.code).toBe("OPENLIST_RATE_LIMITED");
      expect(rlJson.error.message).toContain("限流/退避");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Review 修复回归：前缀标签不吞电影标记、分隔符/REMUX/全集、整名方括号、预检 429 标 failed、skipPaths 与 abort 计数", async () => {
    // 1. 前缀版式标签保留电影类型推断（避免剥离后丢失标记）
    const pBracketLead = parseMediaNameFromPath("Top10.【蓝光原盘】示例电影 (2012)", true);
    expect(pBracketLead.title).toBe("示例电影");
    expect(pBracketLead.year).toBe(2012);
    expect(pBracketLead.mediaType).toBe("movie");

    const pPureBracketLead = parseMediaNameFromPath("【蓝光原盘】示例电影 (2012)", true);
    expect(pPureBracketLead.title).toBe("示例电影");
    expect(pPureBracketLead.mediaType).toBe("movie");

    // 2. 分隔符兼容（点/空格）、独立 REMUX 识别与“全集/全季”排除
    expect(parseMediaNameFromPath("Movie.2020.2160p.UHD.BluRay.REMUX.HEVC-GROUP", true).mediaType).toBe("movie");
    expect(parseMediaNameFromPath("Movie.2020.REMUX.1080p", true).mediaType).toBe("movie");
    expect(parseMediaNameFromPath("某电影 (2019) CC 典藏版", true).mediaType).toBe("movie");
    expect(parseMediaNameFromPath("某电影 (2019) 蓝光 原盘", true).mediaType).toBe("movie");
    expect(parseMediaNameFromPath("某老剧 (1998) 修复版 全集", true).mediaType).toBe("tv");
    expect(parseMediaNameFromPath("某老剧 (1998) REMUX 全季", true).mediaType).toBe("tv");

    // 3. 整名被方括号包住的文件不清空片名且不带回 .mkv 后缀；stripLeadingReleaseNoise 清理 TopN + 标签
    expect(parseMediaNameFromPath("[你的名字].mkv", false).title).toBe("[你的名字]");
    expect(stripLeadingReleaseNoise("Top10.【蓝光原盘】示例电影")).toBe("示例电影");
    expect(stripLeadingReleaseNoise("[你的名字]")).toBe("[你的名字]");

    // 4. 端到端：旧卡 Top10.【蓝光原盘】重刮、单片预检 429 标 failed、skipPaths 跳过冲突项与越界过滤、abort 不计入 errors/processedCount
    const dataDir = await makeTempDir("psyber-openlist-review-");
    const clock = new VirtualClock(Date.parse("2026-12-28T13:00:00Z"), "Asia/Shanghai");
    let tmdb429Query: string | null = null;
    let abortOnQuery: string | null = null;
    const batchAc = new AbortController();
    const searchedQueries: string[] = [];
    const dirEntries: OpenListRawEntry[] = [
      { name: "Top1.冲突片 (2018)【蓝光原盘】", size: 0, is_dir: true },
      { name: "Top2.第二部 (2019)【蓝光原盘】", size: 0, is_dir: true },
      { name: "Top3.第三部 (2020)【蓝光原盘】", size: 0, is_dir: true },
    ];
    const movieMap = new Map<string, { id: number; year: number }>([
      ["冲突片", { id: 201, year: 2018 }],
      ["第二部", { id: 202, year: 2019 }],
      ["第三部", { id: 203, year: 2020 }],
      ["第十部", { id: 210, year: 2021 }],
    ]);

    const mockFetch: typeof fetch = (async (input, init) => {
      const u = new URL(String(input));
      if (u.hostname === "127.0.0.1" && u.port === "5244") {
        if (u.pathname === "/api/me") {
          return new Response(JSON.stringify({ code: 200, data: { base_path: "/" } }), { status: 200 });
        }
        if (u.pathname === "/api/fs/list") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { path?: string };
          if (body.path === "/Top榜") {
            return new Response(
              JSON.stringify({ code: 200, data: { content: dirEntries, total: dirEntries.length } }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ code: 200, data: { content: [], total: 0 } }), { status: 200 });
        }
      }
      if (u.hostname === "api.themoviedb.org") {
        if (u.pathname.endsWith("/search/movie") || u.pathname.endsWith("/search/multi")) {
          const q = u.searchParams.get("query") ?? "";
          searchedQueries.push(q);
          if (abortOnQuery && q === abortOnQuery) {
            batchAc.abort(new Error("CLIENT_CANCEL"));
            throw new DOMException("Aborted", "AbortError");
          }
          if (tmdb429Query && q === tmdb429Query) {
            return new Response("too many", { status: 429, headers: { "Retry-After": "9" } });
          }
          const hit = movieMap.get(q);
          if (hit) {
            return new Response(
              JSON.stringify({
                results: [
                  {
                    id: hit.id,
                    ...(u.pathname.endsWith("/search/multi") ? { media_type: "movie" } : {}),
                    title: q,
                    original_title: q,
                    release_date: `${hit.year}-05-01`,
                    vote_count: 500,
                    popularity: 20,
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        const detailMatch = /\/movie\/(\d+)$/.exec(u.pathname);
        if (detailMatch) {
          const id = Number.parseInt(detailMatch[1]!, 10);
          const found = Array.from(movieMap.entries()).find(([, v]) => v.id === id);
          if (found) {
            return new Response(
              JSON.stringify({
                id,
                title: found[0],
                original_title: found[0],
                release_date: `${found[1].year}-05-01`,
                genres: [],
              }),
              { status: 200 },
            );
          }
        }
      }
      return new Response("not mocked", { status: 404 });
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      chatModel: makeMockChatModel(),
    });
    try {
      await runtime.hub.setTmdbApiKey("fake-tmdb-key");
      await runtime.hub.updateOpenListConfig({
        enabled: true,
        baseUrl: "http://127.0.0.1:5244",
        rootPath: "/",
        authMode: "guest",
      });

      // 旧卡标题带 Top10.【蓝光原盘】重刮成功
      const legacy = runtime.hub.createItem({
        kind: "screen",
        title: "Top10.【蓝光原盘】第十部",
        autoEnrich: false,
      });
      const enrichedLegacy = await runtime.hub.enrichItem(legacy.item.id);
      expect(enrichedLegacy?.enrichStatus).toBe("done");
      expect(enrichedLegacy?.title).toBe("第十部");

      // 单片导入在预检阶段即遇 TMDB 429：enrichStatus 标 failed 且透出 rateLimited
      tmdb429Query = "第二部";
      const singleRl = await runtime.hub.importFromOpenList({
        mode: "single",
        path: "/Top榜/Top2.第二部 (2019)【蓝光原盘】",
        isDir: true,
      });
      expect(singleRl.imported).toHaveLength(1);
      expect(singleRl.imported[0]?.item.enrichStatus).toBe("failed");
      expect(singleRl.rateLimited).toBe(true);
      expect(singleRl.rateLimitMessage).toContain("429");
      tmdb429Query = null;

      // 传 skipPaths 跳过冲突片（且忽略越界 ../ 路径）直达剩余新片，零多余 TMDB 查询
      searchedQueries.length = 0;
      abortOnQuery = "第三部";
      const abortedBatch = await runtime.hub.importFromOpenList(
        {
          mode: "directory",
          dirPath: "/Top榜",
          throttleMs: 0,
          maxItems: 5,
          skipPaths: ["/Top榜/Top1.冲突片 (2018)【蓝光原盘】", "/../outside"],
        },
        batchAc.signal,
      );
      expect(searchedQueries).toEqual(["第三部"]);
      expect(abortedBatch.stoppedReason).toBe("aborted");
      expect(abortedBatch.errors).toHaveLength(0);
      expect(abortedBatch.remainingCount).toBe(1);
      expect(abortedBatch.alreadyImportedCount).toBe(1);

      // 恢复后再次续导跳过冲突项，第三部顺利入库
      abortOnQuery = null;
      searchedQueries.length = 0;
      const resumed = await runtime.hub.importFromOpenList({
        mode: "directory",
        dirPath: "/Top榜",
        throttleMs: 0,
        maxItems: 5,
        skipPaths: ["/Top榜/Top1.冲突片 (2018)【蓝光原盘】"],
      });
      expect(searchedQueries).toEqual(["第三部"]);
      expect(resumed.imported.map((i) => i.item.title)).toEqual(["第三部"]);
      expect(resumed.remainingCount).toBe(0);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("伴看防重复建卡：匹配繁简/原名 subtitle、电影目录 openlistLastFile，且自动刮削撞同 TMDB external_ref 时自动合并回旧卡", async () => {
    const dataDir = await makeTempDir("psyber-openlist-dedup-");
    const clock = new VirtualClock(Date.parse("2026-12-29T03:00:00Z"), "Asia/Shanghai");
    const aliasBoundEvents: Array<{ itemId: string; sourceAlias: string; canonicalTitle: string }> = [];

    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("api.themoviedb.org/3/search/")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 90101,
                media_type: "movie",
                title: "山海食谱",
                original_title: "山海食譜",
                release_date: "1994-07-02",
                vote_count: 1500,
                popularity: 40,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("api.themoviedb.org/3/movie/90101")) {
        return new Response(
          JSON.stringify({
            id: 90101,
            title: "山海食谱",
            original_title: "山海食譜",
            release_date: "1994-07-02",
            overview: "一部家庭与美食的合成夹具电影",
            runtime: 124,
            genres: [{ name: "剧情" }],
            credits: { crew: [{ job: "Director", name: "测试导演" }], cast: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not mocked", { status: 404 });
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      chatModel: makeMockChatModel(),
    });
    try {
      await runtime.hub.setTmdbApiKey("fake-tmdb-key");
      const origAliasHook = runtime.hub["deps"].onScreenAliasBound;
      runtime.hub["deps"].onScreenAliasBound = (info) => {
        aliasBoundEvents.push(info);
        origAliasHook?.(info);
      };

      // 1. subtitle 匹配（简体标题 + 繁体副标题）且过滤弱/占位副标题
      const libMovie = runtime.hub.createItem({
        kind: "screen",
        title: "山海食谱",
        subtitle: "山海食譜",
        year: 1994,
        externalRef: "tmdb:movie/90101",
        mediaType: "movie",
        autoEnrich: false,
      });
      runtime.hub.patchItem(libMovie.item.id, {
        watchSource: {
          kind: "openlist",
          appName: "IINA",
          bundleId: "com.colliderli.iina",
          openlistPath: "/Top榜单/Top60.山海食谱 (1994)【蓝光原盘】",
          openlistIsDir: true,
          openlistLastFile: "/Top榜单/Top60.山海食谱 (1994)【蓝光原盘】/山海食譜.1994.1080p.mkv",
        },
      });
      expect(runtime.hub.findItemByTitle("screen", "山海食譜")?.id).toBe(libMovie.item.id);
      expect(runtime.hub.findItemByTitle("screen", "山海食譜 1994")?.id).toBe(libMovie.item.id);

      const weakSub = runtime.hub.createItem({
        kind: "screen",
        title: "普通片",
        subtitle: "正片",
        autoEnrich: false,
      });
      expect(runtime.hub.findItemByTitle("screen", "正片")?.id).not.toBe(weakSub.item.id);

      // 2. 电影目录无匹配 subtitle 时仍可按 openlistLastFile 反查；剧集目录仍跳过 openlistLastFile
      const movieDirNoSub = runtime.hub.createItem({
        kind: "screen",
        title: "雾港旧事",
        mediaType: "movie",
        autoEnrich: false,
      });
      runtime.hub.patchItem(movieDirNoSub.item.id, {
        watchSource: {
          kind: "openlist",
          appName: "IINA",
          bundleId: "com.colliderli.iina",
          openlistPath: "/电影/雾港旧事 (2001)【蓝光原盘】",
          openlistIsDir: true,
          openlistLastFile: "/电影/雾港旧事 (2001)【蓝光原盘】/Harbor.Memoir.2001.1080p.mkv",
        },
      });
      const movieDirMeta = runtime.hub.getItemById(movieDirNoSub.item.id)!.meta;
      runtime.db
        .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...movieDirMeta, mediaType: "movie" }), movieDirNoSub.item.id);
      expect(runtime.hub.findItemByTitle("screen", "Harbor.Memoir.2001.1080p.mkv")?.id).toBe(
        movieDirNoSub.item.id,
      );

      const tvDir = runtime.hub.createItem({
        kind: "screen",
        title: "剧集乙",
        mediaType: "tv",
        autoEnrich: false,
      });
      runtime.hub.patchItem(tvDir.item.id, {
        watchSource: {
          kind: "openlist",
          appName: "IINA",
          bundleId: "com.colliderli.iina",
          openlistPath: "/剧集/剧集乙",
          openlistIsDir: true,
          openlistLastFile: "/剧集/剧集乙/Episode.Alpha.S01E01.mkv",
        },
      });
      const tvDirMeta = runtime.hub.getItemById(tvDir.item.id)!.meta;
      runtime.db
        .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...tvDirMeta, mediaType: "tv" }), tvDir.item.id);
      expect(runtime.hub.findItemByTitle("screen", "Episode.Alpha")).toBeNull();

      // 3. 伴看同步命中副标题：直接归并回旧卡并保留 OpenList 片源，绝不新开重复卡
      const beforeCount = runtime.hub.listItems({ kind: "screen" }).length;
      const syncedBySub = runtime.hub.syncCinemaSession({
        id: "cs-sub-match",
        slug: "cinema",
        title: "山海食譜",
        topicHint: "山海食譜",
        status: "active",
        startEventId: "evt-sub-1",
        startedAt: clock.now(),
        lastHeartbeatAt: clock.now(),
        metadata: {
          dramaName: "山海食譜",
          hasWindow: true,
          windowOwner: "IINA",
          windowBundleId: "com.colliderli.iina",
          watchMode: "together",
          progress: "00:01:12 / 02:04:18",
          positionSec: 72,
        },
      });
      expect(syncedBySub?.id).toBe(libMovie.item.id);
      expect(runtime.hub.listItems({ kind: "screen" }).length).toBe(beforeCount);
      expect(runtime.hub.getItemById(libMovie.item.id)?.meta.watchSource?.kind).toBe("openlist");
      expect(runtime.hub.getParticipant(libMovie.item.id, "user")?.progressLabel).toBe("01:12");

      // 4. 未知外文别名触发伴看自动建档：autoEnrich 撞同 tmdb:movie/90101 时自动合并回旧卡，保留片源/进度/关联并沉淀别名
      const tempSynced = runtime.hub.syncCinemaSession({
        id: "cs-alias-merge",
        slug: "cinema",
        title: "Mountain Kitchen",
        topicHint: "Mountain Kitchen",
        status: "active",
        startEventId: "evt-alias-1",
        startedAt: clock.now(),
        lastHeartbeatAt: clock.now(),
        metadata: {
          dramaName: "Mountain Kitchen",
          hasWindow: true,
          windowOwner: "IINA",
          windowBundleId: "com.colliderli.iina",
          watchMode: "together",
          progress: "00:02:30 / 02:04:18",
          positionSec: 150,
        },
      });
      expect(tempSynced).not.toBeNull();
      expect(tempSynced!.id).not.toBe(libMovie.item.id);
      expect(tempSynced!.enrichStatus).toBe("pending");

      await runtime.hub.flushBackgroundTasks();

      expect(runtime.hub.getItemById(tempSynced!.id)).toBeNull();
      expect(runtime.hub.listItems({ kind: "screen" }).length).toBe(beforeCount);
      const merged = runtime.hub.getItemById(libMovie.item.id)!;
      expect(merged.meta.watchSource?.kind).toBe("openlist");
      expect(merged.meta.sourceAliases).toContain("Mountain Kitchen");
      expect(runtime.hub.getParticipant(libMovie.item.id, "user")?.progressLabel).toBe("02:30");
      expect(runtime.hub.getParticipant(libMovie.item.id, "resident")?.progressLabel).toBe("02:30");
      const linkRow = runtime.db
        .query("SELECT item_id FROM hub_activity_links WHERE activity_session_id = ?")
        .get("cs-alias-merge") as { item_id: string } | null;
      expect(linkRow?.item_id).toBe(libMovie.item.id);
      expect(aliasBoundEvents).toEqual([
        { itemId: libMovie.item.id, sourceAlias: "Mountain Kitchen", canonicalTitle: "山海食谱" },
      ]);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
