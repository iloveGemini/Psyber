import type { Hono } from "hono";
import {
  DiagnosticsRedactionError,
  readOptionalJsonBody,
  type DiagnosticsService,
  type LogFilterLevel,
} from "./diagnostics_service.ts";

const VALID_LOG_LEVELS = new Set<LogFilterLevel>([
  "all",
  "warn_error",
  "error",
  "warn",
  "info",
  "debug",
]);

const VALID_CLEAR_SCOPES = new Set(["stats", "logs", "all"]);

/**
 * 注册运行诊断只读/导出/清空 HTTP 接口（挂载于 `/api/v1/*` Bearer Token 鉴权中间件之后）：
 * - GET /api/v1/diagnostics/summary
 * - GET /api/v1/diagnostics/logs
 * - GET /api/v1/diagnostics/turns/:turnId
 * - POST /api/v1/diagnostics/export
 * - DELETE /api/v1/diagnostics/stats?scope=stats|logs|all
 */
export function registerDiagnosticsRoutes(
  app: Hono,
  getService: () => DiagnosticsService | null,
): void {
  const unavailable = (c: { json: (body: unknown, status: 503) => Response }) =>
    c.json(
      { error: { code: "DIAGNOSTICS_UNAVAILABLE", message: "运行诊断服务尚未就绪" } },
      503,
    );

  app.get("/api/v1/diagnostics/summary", async (c) => {
    const svc = getService();
    if (!svc) return unavailable(c);
    const rawDays = c.req.query("days")?.trim();
    let days = 7;
    if (rawDays !== undefined && rawDays !== "") {
      if (!/^\d+$/.test(rawDays)) {
        return c.json(
          { error: { code: "INVALID_PARAM", message: "days 参数须为正整数" } },
          400,
        );
      }
      days = Math.max(1, Math.min(90, Number(rawDays)));
    }
    const summary = await svc.getSummary(days);
    return c.json(summary);
  });

  app.get("/api/v1/diagnostics/logs", (c) => {
    const svc = getService();
    if (!svc) return unavailable(c);

    const rawLevel = c.req.query("level")?.trim() || "warn_error";
    if (!VALID_LOG_LEVELS.has(rawLevel as LogFilterLevel)) {
      return c.json(
        {
          error: {
            code: "INVALID_PARAM",
            message: "level 参数仅支持 all、warn_error、error、warn、info 或 debug",
          },
        },
        400,
      );
    }

    const rawBeforeTs = c.req.query("beforeTs")?.trim();
    let beforeTs: number | undefined;
    if (rawBeforeTs !== undefined && rawBeforeTs !== "") {
      const parsed = Number(rawBeforeTs);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return c.json(
          { error: { code: "INVALID_PARAM", message: "beforeTs 参数须为非负数字" } },
          400,
        );
      }
      beforeTs = parsed;
    }

    const rawBeforeCursor = c.req.query("beforeCursor")?.trim();
    if (rawBeforeCursor !== undefined && rawBeforeCursor !== "" && !/^\d+:\d+:\d+$/.test(rawBeforeCursor)) {
      return c.json(
        { error: { code: "INVALID_PARAM", message: "beforeCursor 参数格式不合法" } },
        400,
      );
    }

    const rawLimit = c.req.query("limit")?.trim();
    let limit = 80;
    if (rawLimit !== undefined && rawLimit !== "") {
      if (!/^\d+$/.test(rawLimit)) {
        return c.json(
          { error: { code: "INVALID_PARAM", message: "limit 参数须为正整数" } },
          400,
        );
      }
      limit = Math.max(1, Math.min(200, Number(rawLimit)));
    }

    const result = svc.querySystemLogs({
      level: rawLevel as LogFilterLevel,
      module: c.req.query("module")?.trim() || undefined,
      turnId: c.req.query("turnId")?.trim() || undefined,
      q: c.req.query("q")?.trim() || undefined,
      beforeTs,
      beforeCursor: rawBeforeCursor || undefined,
      limit,
    });
    return c.json(result);
  });

  app.get("/api/v1/diagnostics/turns/:turnId", (c) => {
    const svc = getService();
    if (!svc) return unavailable(c);
    const turnId = c.req.param("turnId").trim();
    if (!turnId || turnId.length > 128) {
      return c.json(
        { error: { code: "INVALID_PARAM", message: "turnId 参数不合法" } },
        400,
      );
    }
    return c.json(svc.getTurnDiagnostics(turnId));
  });

  app.post("/api/v1/diagnostics/export", async (c) => {
    const svc = getService();
    if (!svc) return unavailable(c);

    const parsedBody = await readOptionalJsonBody(c.req.raw);
    if (!parsedBody.ok) {
      return c.json(
        { error: { code: "INVALID_JSON", message: parsedBody.error } },
        400,
      );
    }
    const rawClientLogs = parsedBody.value.clientLogs;
    if (rawClientLogs !== undefined && !Array.isArray(rawClientLogs)) {
      return c.json(
        { error: { code: "INVALID_PARAM", message: "clientLogs 须为数组" } },
        400,
      );
    }

    try {
      const { filename, json } = await svc.buildExportBundle(
        rawClientLogs as unknown[] | undefined,
      );
      return new Response(json, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="${filename}"`,
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      if (err instanceof DiagnosticsRedactionError) {
        return c.json(
          {
            error: {
              code: err.code,
              message: err.message,
            },
          },
          500,
        );
      }
      return c.json(
        {
          error: {
            code: "EXPORT_FAILED",
            message: "生成诊断包失败，请查看运行日志",
          },
        },
        500,
      );
    }
  });

  // 严格只从查询参数读取 ?scope=，绝不解析 DELETE 请求体防误清空
  app.delete("/api/v1/diagnostics/stats", (c) => {
    const svc = getService();
    if (!svc) return unavailable(c);
    const scope = c.req.query("scope")?.trim() ?? "";
    if (!VALID_CLEAR_SCOPES.has(scope)) {
      return c.json(
        {
          error: {
            code: "INVALID_SCOPE",
            message: "scope 查询参数仅支持 stats、logs 或 all",
          },
        },
        400,
      );
    }
    return c.json(svc.clear(scope as "stats" | "logs" | "all"));
  });
}
