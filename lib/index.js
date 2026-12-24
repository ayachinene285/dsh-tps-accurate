/**
 * dsh-tps-accurate（宿主侧）
 *
 * 官方「会话统计」里的输出速度是 decodeTokens / decodeMs，而 decodeMs 的做法是
 * 「assistant/message 的落盘时间 − 首 token 时间」。这会把两类空档也算进去：
 *
 *   1. 机器息屏 / 挂起期间的时间（整段被算成了解码时间）；
 *   2. 一轮里发生 llm 重试时，首 token 时间还沿用重试之前那次失败的 attempt
 *      （官方在 assistant/attempt 里记录 firstTokenTime，重试时不会清掉）。
 *
 * 这里只对 sessionStats 这一个投影的 decodeMs 做修正：对每条 assistant/message，
 * 直接从它自带的 stream 记录里取「真实 token 到达时间」，把相邻 token 的间隔
 * 累加起来；间隔超过 MAX_TOKEN_GAP_MS 的（挂起 / 卡住）只按上限计。
 * decodeTokens、ttft、模型用时、工具用时都不动。
 *
 * 只挂到宿主进程内，不改任何官方文件；DSH 升级后如果内部结构变了会自动跳过。
 *
 * @module dsh-tps-accurate
 */

export const name = "dsh-tps-accurate";

/** sessionProjections 是唯一的依赖；拿不到就等待（Cordis inject）。 */
export const inject = ["sessionProjections", "sessionData"];

const PROJECTION_KEY = "sessionStats";

/** token 间隔超过这个值就当空档处理，不计入解码时间。 */
const MAX_TOKEN_GAP_MS = 3000;

/** 缓存状态版本号：改大一点让旧的 sessionStats 缓存作废、按新算法重算。 */
const CACHE_VERSION = 2;

const PATCHED = Symbol.for("dsh-tps-accurate.patched");

/** 客户端读取「最近几步」的接口。 */
const RECENT_ROUTE = "/api/dsh-tps-accurate/recent";

/** 接口返回的步数上限（和客户端 RECENT_STEPS 对齐）。 */
const RECENT_STEPS = 5;

function isTokenDelta(chunk) {
  switch (chunk.type) {
    case "text-delta":
    case "reasoning-delta":
      return chunk.text !== "";
    case "tool-call-delta":
      return chunk.argumentsDelta !== "" || chunk.name !== undefined;
    default:
      return false;
  }
}

/** 一条压缩 run（text-chunks / reasoning-chunks / tool-call-chunks）的第一个「token」时间。 */
function runFirstMemberTime(run, predicate) {
  const fragments = run.type === "tool-call-chunks" ? run.args : run.texts;
  if (!Array.isArray(fragments)) return undefined;
  let time = run.time0;
  for (let index = 0; index < fragments.length; index += 1) {
    if (index > 0) time += run.dt[index - 1] || 0;
    if (predicate(fragments[index])) return time;
  }
  return undefined;
}

/** 与 @deepseek-ai/dsh-llm 的 assistantStreamFirstTokenTime 同义：这条 stream 的第一个 token 时间。 */
export function firstTokenTime(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (const record of stream) {
    if (!record) continue;
    if (record.type === "chunk") {
      if (record.chunk && isTokenDelta(record.chunk)) return record.time;
      continue;
    }
    if (record.type === "tool-call-chunks" && record.name !== undefined) return record.time0;
    const first = runFirstMemberTime(record, (fragment) => fragment !== "");
    if (first !== undefined) return first;
  }
  return undefined;
}

/** 这条 stream 里所有 token 的到达时间（升序）。 */
export function tokenTimes(stream) {
  const times = [];
  if (!Array.isArray(stream)) return times;
  for (const record of stream) {
    if (!record) continue;
    if (record.type === "chunk") {
      if (record.chunk && isTokenDelta(record.chunk)) times.push(record.time);
      continue;
    }
    if (typeof record.time0 !== "number") continue;
    times.push(record.time0);
    let time = record.time0;
    const gaps = Array.isArray(record.dt) ? record.dt : [];
    for (const gap of gaps) {
      time += gap || 0;
      times.push(time);
    }
  }
  times.sort((a, b) => a - b);
  return times;
}

/**
 * 真实解码耗时：从首 token 开始，把相邻 token 的间隔加起来；
 * 超过 MAX_TOKEN_GAP_MS 的间隔只按上限算（息屏 / 挂起 / 长时间卡住）。
 */
export function activeDecodeMs(stream, firstToken) {
  const times = tokenTimes(stream);
  if (times.length === 0) return 0;
  let previous = typeof firstToken === "number" ? firstToken : times[0];
  let total = 0;
  for (const time of times) {
    if (!(time > previous)) continue;
    const gap = time - previous;
    total += Math.min(gap, MAX_TOKEN_GAP_MS);
    previous = time;
  }
  return total;
}

/**
 * 包一层 sessionStats 投影的 apply：其它事件原样透传，只有 assistant/message
 * 这一步把 decodeMs 的增量换成按 stream 算出来的真实解码耗时。
 */
export function wrapApply(originalApply) {
  return function apply(state, event) {
    const next = originalApply(state, event);
    if (next === state || !event || event.type !== "assistant/message") return next;

    const added = next.decodeMs - state.decodeMs;
    if (!(added > 0)) return next;

    const stream = event.data && event.data.stream;
    const first = firstTokenTime(stream);
    if (first === undefined) return next;

    const active = activeDecodeMs(stream, first);
    if (!(active > 0)) return next;

    const decodeMs = state.decodeMs + Math.min(active, added);
    if (decodeMs === next.decodeMs) return next;
    return { ...next, decodeMs };
  };
}

/** 投影里 outputTokens 的校验方式（与官方一致）。 */
function outputTokensOf(usage) {
  if (usage === null || typeof usage !== "object") return null;
  const value = usage.outputTokens;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * 折叠整份事件日志，收集每一步（assistant/message）的真实输出 token 与有效解码时间。
 * 口径与 wrapApply 里对 decodeMs 的修正完全一致。
 */
export function foldSteps(events) {
  const steps = [];
  if (!Array.isArray(events)) return steps;
  let openStep = null;

  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "step/start") {
      openStep = { turn: event.data.turn, step: event.data.step, startTime: event.time, firstTokenTime: null };
      continue;
    }
    if (event.type === "assistant/attempt") {
      if (openStep === null || openStep.turn !== event.data.turn || openStep.step !== event.data.step) continue;
      const first = firstTokenTime(event.data.stream) ?? null;
      if (openStep.firstTokenTime === null && first !== null) openStep.firstTokenTime = first;
      continue;
    }
    if (event.type === "assistant/message") {
      if (openStep === null || openStep.turn !== event.data.turn || openStep.step !== event.data.step) continue;
      const first = openStep.firstTokenTime ?? firstTokenTime(event.data.stream) ?? null;
      const tokens = outputTokensOf(event.data.usage);
      if (first !== null && tokens !== null) {
        const added = Math.max(0, event.time - first);
        const active = activeDecodeMs(event.data.stream, first);
        const ms = active > 0 ? Math.min(active, added) : added;
        if (ms > 0 && tokens > 0) steps.push({ tokens: tokens, ms: ms, steps: 1 });
      }
      openStep = null;
      continue;
    }
    if (event.type === "step/end" || event.type === "turn/end") openStep = null;
  }
  return steps;
}

/** 取一个会话最近 N 步；优先内存里的活会话，其次 sessionQuery 读日志。 */
async function recentSteps(ctx, sessionId) {
  try {
    const live = typeof ctx.get === "function" ? ctx.get("sessions")?.get?.(sessionId) : undefined;
    if (live && typeof live.snapshotEvents === "function") {
      return foldSteps(live.snapshotEvents()).slice(-RECENT_STEPS);
    }
  } catch {
    /* 走下面的查询路径 */
  }
  const query = typeof ctx.get === "function" ? ctx.get("sessionQuery") : undefined;
  if (!query || typeof query.readSession !== "function") return null;
  const loaded = await query.readSession(sessionId);
  return foldSteps(loaded && loaded.events).slice(-RECENT_STEPS);
}

/** 找到注册表里 sessionStats 这一项并打补丁；找不到返回 false（稍后重试）。 */
export function patchRegistry(registry, sessionData) {
  // DSH 0.2/0.3 的旧注册表结构：def 直接挂在 registrations 上。
  if (registry && registry.registrations && typeof registry.registrations.get === "function") {
    const registration = registry.registrations.get(PROJECTION_KEY);
    if (!registration || !registration.def) return false;
    const def = registration.def;
    if (def[PATCHED]) return true;
    def.apply = wrapApply(def.apply);
    def[PATCHED] = true;
    def.stateVersion = CACHE_VERSION;
    return true;
  }

  // DSH 0.4：真正的 transition 定义在 ctx.sessionData.states.entries 里；
  // sessionProjections.viewCells 这一表只保留 wire 视图（def 里没有 apply）。
  const entry = sessionData && sessionData.states && sessionData.states.entries && typeof sessionData.states.entries.get === "function"
    ? sessionData.states.entries.get(PROJECTION_KEY)
    : undefined;
  if (!entry || !entry.def) return false;
  const def = entry.def;
  if (def[PATCHED]) return true;
  def.apply = wrapApply(def.apply);
  def[PATCHED] = true;
  // 让旧缓存（ver 1）失效，打开会话时会按新算法重新折叠整份日志。
  def.stateVersion = CACHE_VERSION;
  // 已经建好的实时 cell 仍按旧算法累加过；丢掉它们，下一次读取会从 init 重新折叠。
  try {
    if (entry.cells instanceof WeakMap) entry.cells = new WeakMap();
  } catch {
  }
  // 视图注册表里那份 erased def 的 stateVersion 同步改掉（读 cache 的 meta 用它）。
  try {
    const view = registry && registry.viewCells && typeof registry.viewCells.get === "function"
      ? registry.viewCells.get(PROJECTION_KEY)
      : undefined;
    if (view && view.def && !view.def[PATCHED]) {
      view.def.stateVersion = CACHE_VERSION;
      view.def[PATCHED] = true;
    }
  } catch {
  }
  return true;
}

export function apply(ctx) {
  try {
    const registry = ctx.sessionProjections;
    if (!registry || typeof registry !== "object") {
      ctx.logger?.warn?.("tps-accurate: 拿不到 sessionProjections，已跳过");
      return () => {};
    }

    let timer = null;
    const sessionData = ctx.sessionData ?? (typeof ctx.get === "function" ? ctx.get("sessionData") : undefined);
    const tryPatch = () => {
      try {
        return patchRegistry(registry, sessionData);
      } catch (error) {
        ctx.logger?.warn?.("tps-accurate: 打补丁失败：" + String(error && error.message ? error.message : error));
        return true;
      }
    };

    if (!tryPatch()) {
      let tries = 0;
      timer = setInterval(() => {
        tries += 1;
        if (tryPatch() || tries > 120) {
          clearInterval(timer);
          timer = null;
        }
      }, 500);
      if (typeof timer.unref === "function") timer.unref();
    }

    ctx.logger?.info?.("tps-accurate: 已接管 sessionStats 的 TPS 计算（空档上限 " + MAX_TOKEN_GAP_MS + "ms，缓存版本 " + CACHE_VERSION + "）");

    // 「最近几步」接口：切会话 / 重开页面时客户端用它立刻拿到数值，不用等下一步。
    try {
      ctx.inject(["webServer"], (webCtx) => {
        webCtx.effect(() => webCtx.webServer.register({
          kind: "exact",
          path: RECENT_ROUTE,
          handler: (request, response) => {
            const respond = (status, payload) => {
              try {
                const body = JSON.stringify(payload);
                response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
                response.end(request.method === "HEAD" ? undefined : body);
              } catch {
                /* 连接已断 */
              }
            };
            if (request.method !== "GET" && request.method !== "HEAD") {
              respond(405, { ok: false, error: "method not allowed" });
              return;
            }
            let sessionId = "";
            try {
              const url = new URL(request.url, "http://localhost");
              sessionId = String(url.searchParams.get("sessionId") || "");
            } catch {
              sessionId = "";
            }
            if (!/^[A-Za-z0-9._:-]{1,200}$/.test(sessionId)) {
              respond(400, { ok: false, error: "bad sessionId" });
              return;
            }
            Promise.resolve()
              .then(() => recentSteps(ctx, sessionId))
              .then((steps) => {
                if (steps === null) respond(503, { ok: false, error: "session query unavailable" });
                else respond(200, { ok: true, sessionId: sessionId, steps: steps });
              })
              .catch((error) => respond(500, { ok: false, error: String(error && error.message ? error.message : error) }));
          },
        }), "tps-accurate: recent route");
      });
    } catch (error) {
      ctx.logger?.warn?.("tps-accurate: 注册最近几步接口失败：" + String(error && error.message ? error.message : error));
    }

    return () => {
      if (timer !== null) clearInterval(timer);
      // 进程内不回滚 def（回滚会把累加状态弄乱）；DSH 重启即恢复原样。
    };
  } catch (error) {
    ctx.logger?.warn?.("tps-accurate: 初始化失败，已跳过：" + String(error && error.message ? error.message : error));
    return () => {};
  }
}

/** 供测试使用。 */
export const __test = { isTokenDelta, firstTokenTime, tokenTimes, activeDecodeMs, wrapApply, patchRegistry, foldSteps, MAX_TOKEN_GAP_MS, CACHE_VERSION, RECENT_STEPS };
