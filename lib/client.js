/**
 * dsh-tps-accurate（客户端侧）
 *
 * 官方输入框下方那个「… tok/s」是**整个会话**的累计平均（decodeTokens / decodeMs），
 * 会话有几百步之后，新的一步只会让平均值变动百分之零点几，看起来就像「固定死了」。
 *
 * 这里在同一个 dock（conversation.composer.dock）里再加一个小药丸：
 * 只用最近 RECENT_STEPS 步的增量来算速度 —— 每完成一步（assistant/message）更新一次。
 * 数据直接取宿主侧的 sessionStats 投影（已经被 dsh-tps-accurate 宿主插件把 decodeMs 修过）。
 *
 * 最近几步的明细会按会话缓存进 localStorage，切回来 / 重启页面还能立刻显示，
 * 不会因为「组件刚挂载还没等到下一步」而消失。
 *
 * @module dsh-tps-accurate/client
 */

window.__ModuleLoader__.load({
  id: "dsh-tps-accurate",
  factory: (require) => {
    const React = require("react");
    const module = { exports: {} };
    const exports = module.exports;

    const inject = ["slots", "locale"];

    const SLOT_NAME = "conversation.composer.dock";
    const ENTRY_ID = "tps-accurate-recent";
    const RECENT_STEPS = 5;
    const STYLE_ATTR = "data-dsh-tps-accurate-style";
    const STORE_KEY = "dsh-tps-accurate.recent.v1";
    const RECENT_URL = "/api/dsh-tps-accurate/recent?sessionId=";

    const ZH = {
      recent: function (n) { return "近 " + n + " 步"; },
      title: function (n) {
        return "最近 " + n + " 步的加权平均：输出 token ÷ 有效解码时间（超过 3 秒的空档按 3 秒算）";
      },
    };
    const EN = {
      recent: function (n) { return "last " + n + (n === 1 ? " step" : " steps"); },
      title: function (n) {
        return "Weighted average of the last " + n + (n === 1 ? " step" : " steps") + ": output tokens ÷ active decode time (gaps over 3 s count as 3 s)";
      },
    };

    function textsFor(zh) {
      return zh ? ZH : EN;
    }

    function detectZh() {
      try {
        const lang = String((document.documentElement && document.documentElement.lang) || navigator.language || "");
        return lang.toLowerCase().indexOf("zh") === 0;
      } catch (_) {
        return true;
      }
    }

    function createTextStore(initial) {
      let state = initial;
      const listeners = new Set();
      return {
        getSnapshot: function () { return state; },
        subscribe: function (listener) {
          listeners.add(listener);
          return function () { listeners.delete(listener); };
        },
        set: function (next) {
          if (next === state) return;
          state = next;
          listeners.forEach(function (listener) {
            try { listener(); } catch (_) { /* 忽略单个订阅者 */ }
          });
        },
      };
    }

    const CSS = [
      ".tps-accurate-pill{display:inline-flex;align-items:center;gap:4px;font:inherit;font-variant-numeric:tabular-nums;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));color:var(--dsw-alias-label-tertiary,#9ca3af);white-space:nowrap;padding:1px 8px;border-radius:999px;cursor:default}",
      ".tps-accurate-value{color:var(--dsw-alias-label-secondary,#cbd5e1);font-weight:600}",
    ].join("");

    function ensureStyle() {
      try {
        if (document.querySelector("style[" + STYLE_ATTR + "]")) return;
        const style = document.createElement("style");
        style.setAttribute(STYLE_ATTR, "");
        style.dataset.plugin = "dsh-tps-accurate";
        style.dataset.pluginCss = "dsh-tps-accurate/styles";
        style.textContent = CSS;
        document.head.appendChild(style);
      } catch (_) {
        // 样式挂不上只影响观感。
      }
    }

    function messageOf(error) {
      if (error === null || error === undefined) return "未知错误";
      if (typeof error === "string") return error;
      return String(error.message || error);
    }

    /** 与官方一致的显示规则：10 以上取整，10 以下保留一位小数。 */
    function formatTps(tps) {
      const clamped = Math.max(0, tps);
      return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10);
    }

    // ------------------------------------------------------------ 每会话的最近几步

    function emptyEntry() {
      return { tokens: 0, ms: 0, steps: 0, recent: [] };
    }

    function sanitizeRecent(list) {
      if (!Array.isArray(list)) return [];
      return list
        .filter(function (item) {
          return item && typeof item.tokens === "number" && item.tokens > 0 && typeof item.ms === "number" && item.ms > 0;
        })
        .map(function (item) {
          return {
            tokens: item.tokens,
            ms: item.ms,
            steps: typeof item.steps === "number" && item.steps > 0 ? Math.floor(item.steps) : 1,
          };
        });
    }

    function sanitizeEntry(raw) {
      if (!raw || typeof raw !== "object") return null;
      return {
        tokens: typeof raw.tokens === "number" ? raw.tokens : 0,
        ms: typeof raw.ms === "number" ? raw.ms : 0,
        steps: typeof raw.steps === "number" ? raw.steps : 0,
        recent: sanitizeRecent(raw.recent),
      };
    }

    function loadMap() {
      try {
        const raw = window.localStorage.getItem(STORE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch (_) {
        return {};
      }
    }

    function saveMap(map) {
      try {
        window.localStorage.setItem(STORE_KEY, JSON.stringify(map));
      } catch (_) {
        // 存不下就算了，只是切会话后可能暂时看不到。
      }
    }

    function trimRecent(recent) {
      let steps = 0;
      const kept = [];
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        if (steps >= RECENT_STEPS) break;
        kept.unshift(recent[i]);
        steps += recent[i].steps;
      }
      return kept;
    }

    function totalSteps(recent) {
      let steps = 0;
      for (const item of recent) steps += item.steps;
      return steps;
    }

    function sumRecent(recent) {
      let tokens = 0;
      let ms = 0;
      for (const item of recent) {
        tokens += item.tokens;
        ms += item.ms;
      }
      return { tokens: tokens, ms: ms };
    }

    /**
     * 纯函数：把旧的基线和新的 sessionStats 投影值对齐。
     * 返回下一份 { tokens, ms, steps, recent }。
     */
    function advance(baseline, stats) {
      if (!stats || typeof stats.decodeTokens !== "number" || typeof stats.decodeMs !== "number") return baseline;
      const dTokens = stats.decodeTokens - baseline.tokens;
      const dMs = stats.decodeMs - baseline.ms;
      const nextSteps = typeof stats.steps === "number" ? stats.steps : baseline.steps;
      if (dTokens < 0 || dMs < 0) {
        return { tokens: stats.decodeTokens, ms: stats.decodeMs, steps: nextSteps, recent: [] };
      }
      if (dTokens > 0 && dMs > 0) {
        const steps = Math.max(1, nextSteps - baseline.steps);
        const recent = trimRecent(baseline.recent.concat([{ tokens: dTokens, ms: dMs, steps: steps }]));
        return { tokens: stats.decodeTokens, ms: stats.decodeMs, steps: nextSteps, recent: recent };
      }
      if (dTokens !== 0 || dMs !== 0 || nextSteps !== baseline.steps) {
        return { tokens: stats.decodeTokens, ms: stats.decodeMs, steps: nextSteps, recent: baseline.recent };
      }
      return baseline;
    }

    function makePill(textStore) {
      function useTexts() {
        return React.useSyncExternalStore(textStore.subscribe, textStore.getSnapshot, textStore.getSnapshot);
      }

      return function RecentTpsPill(props) {
        const texts = useTexts();
        const stats = typeof props.useProjection === "function" ? props.useProjection("sessionStats") : undefined;
        const sessionId = props.sessionId;

        const baselineRef = React.useRef(null);
        const statsRef = React.useRef(null);
        statsRef.current = stats;
        const state = React.useState([]);
        const recent = state[0];
        const setRecent = state[1];

        // 切会话 / 重开页面时，先从宿主拿这个会话最近几步的准确值（不用等下一步）。
        React.useEffect(function () {
          if (typeof sessionId !== "string" || sessionId === "") return undefined;
          if (typeof fetch !== "function") return undefined;
          let cancelled = false;
          fetch(RECENT_URL + encodeURIComponent(sessionId), { headers: { accept: "application/json" }, cache: "no-store" })
            .then(function (response) { return response.ok ? response.json() : null; })
            .then(function (data) {
              if (cancelled || !data || data.ok !== true || !Array.isArray(data.steps)) return;
              const list = sanitizeRecent(data.steps);
              const current = statsRef.current;
              const next = {
                sessionId: sessionId,
                tokens: current && typeof current.decodeTokens === "number" ? current.decodeTokens : 0,
                ms: current && typeof current.decodeMs === "number" ? current.decodeMs : 0,
                steps: current && typeof current.steps === "number" ? current.steps : 0,
                recent: list,
              };
              baselineRef.current = next;
              const map = loadMap();
              map[sessionId] = { tokens: next.tokens, ms: next.ms, steps: next.steps, recent: list };
              saveMap(map);
              setRecent(list);
            })
            .catch(function () { /* 接口不可用时退回本地缓存 */ });
          return function () { cancelled = true; };
        }, [sessionId]);

        React.useEffect(function () {
          if (typeof sessionId !== "string" || sessionId === "") return;

          let baseline = baselineRef.current;
          if (baseline === null || baseline.sessionId !== sessionId) {
            const stored = sanitizeEntry(loadMap()[sessionId]);
            if (stored === null) {
              // 这个会话从来没有缓存过：以当前累计值为基线，等下一步完成才开始显示。
              baseline = Object.assign({ sessionId: sessionId }, emptyEntry(), {
                tokens: stats && typeof stats.decodeTokens === "number" ? stats.decodeTokens : 0,
                ms: stats && typeof stats.decodeMs === "number" ? stats.decodeMs : 0,
                steps: stats && typeof stats.steps === "number" ? stats.steps : 0,
              });
              baselineRef.current = baseline;
              setRecent([]);
              return;
            }
            baseline = Object.assign({ sessionId: sessionId }, stored);
            baselineRef.current = baseline;
            setRecent(baseline.recent);
          }
          if (!stats) return;

          const next = advance(baseline, stats);
          if (next === baseline) return;
          baselineRef.current = Object.assign({ sessionId: sessionId }, next);

          const map = loadMap();
          map[sessionId] = { tokens: next.tokens, ms: next.ms, steps: next.steps, recent: next.recent };
          saveMap(map);
          setRecent(next.recent);
        }, [stats, sessionId]);

        // 切会话的那一刻，state 里还留着上一个会话的数据；基线还没对齐前先不显示，
        // 避免新会话里闪一下旧会话的速度。
        const current = baselineRef.current;
        const visible = current !== null && current.sessionId === sessionId ? recent : [];
        if (visible.length === 0) return null;
        const total = sumRecent(visible);
        if (!(total.ms > 0) || !(total.tokens > 0)) return null;
        const tps = total.tokens / (total.ms / 1000);
        const steps = Math.min(totalSteps(visible), RECENT_STEPS);

        return React.createElement(
          "span",
          {
            className: "tps-accurate-pill",
            "data-tps-accurate": "recent",
            title: texts.title(steps),
            "aria-label": texts.recent(steps) + " " + formatTps(tps) + " tok/s",
          },
          React.createElement("span", { className: "tps-accurate-value" }, formatTps(tps) + " tok/s"),
          React.createElement("span", { className: "tps-accurate-label" }, " · " + texts.recent(steps)),
        );
      };
    }

    function apply(ctx) {
      try {
        ensureStyle();
        const textStore = createTextStore(textsFor(detectZh()));

        let locale = null;
        try { locale = ctx.locale; } catch (_) { locale = null; }
        if (!locale) {
          try {
            if (typeof ctx.get === "function") locale = ctx.get("locale");
          } catch (_) {
            locale = null;
          }
        }

        const applyLocale = function (snapshot) {
          const value = snapshot && typeof snapshot.active === "string" ? snapshot.active : "";
          const active = value.toLowerCase();
          if (!active) return;
          textStore.set(textsFor(active.indexOf("zh") === 0));
        };
        if (locale) {
          try {
            if (typeof locale.getSnapshot === "function") applyLocale(locale.getSnapshot());
            else if (typeof locale.getLocale === "function") applyLocale(locale.getLocale());
          } catch (_) {
            // 读不到就用兜底。
          }
        }

        let unsubscribeLocale = null;
        if (locale && typeof locale.subscribe === "function") {
          try { unsubscribeLocale = locale.subscribe(applyLocale); } catch (_) { unsubscribeLocale = null; }
        }

        const Pill = makePill(textStore);
        if (!ctx.slots || typeof ctx.slots.inject !== "function" || typeof ctx.slots.register !== "function") {
          console.warn("tps-accurate: slots 服务不可用，已跳过近几步药丸");
          return function () {};
        }

        const dispose = ctx.slots.inject(SLOT_NAME, function () {
          return ctx.slots.register(
            { name: SLOT_NAME, id: ENTRY_ID, order: 1 },
            Pill,
          );
        });

        return function () {
          if (typeof unsubscribeLocale === "function") {
            try { unsubscribeLocale(); } catch (_) { /* 忽略 */ }
          }
          if (typeof dispose === "function") {
            try { dispose(); } catch (_) { /* 忽略 */ }
          }
        };
      } catch (error) {
        console.warn("tps-accurate: 客户端初始化失败，已跳过：" + messageOf(error));
        return function () {};
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.__test = {
      advance: advance,
      emptyEntry: emptyEntry,
      sanitizeEntry: sanitizeEntry,
      trimRecent: trimRecent,
      totalSteps: totalSteps,
      sumRecent: sumRecent,
      formatTps: formatTps,
      textsFor: textsFor,
    };

    return module.exports;
  },
});
