

window.__ModuleLoader__.load({
  id: '@twinsearth/w2m-dsh-plugin',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');


    let portalRuntime;
    let portalUnavailable = false;
    function portalNode(node) {
      if (node === null || portalUnavailable) return node;
      if (typeof document === 'undefined' || document.body === null || document.body === undefined) return node;
      try {
        if (portalRuntime === undefined) portalRuntime = require('react-dom');
        if (typeof portalRuntime?.createPortal !== 'function') {
          portalUnavailable = true;
          return node;
        }
        return portalRuntime.createPortal(node, document.body);
      } catch {
        portalUnavailable = true;
        return node;
      }
    }

    // Wire: TARGET_ROUTE_PATH in src/plugin/fleet-target.mjs, `/api` prefix included -- the Connection
    // service refuses any other prefix, and the host route sits inside its authentication fence.
    const ROUTE = '/api/w2m/target';
    // v1.4.2: the UI-activated Node-code-execution switch (host: src/plugin/exec-capability-route.mjs).
    const CAPABILITY_ROUTE = '/api/w2m/capability';
    // v3.8.0: the host half of the fleet-mode preset handoff (src/plugin/default-preset-route.mjs).
    const DEFAULT_PRESET_ROUTE = '/api/w2m/default-preset';
// v1.6.8: npm update check + verified install (host: src/plugin/update-route.mjs).
const PLUGIN_UPDATE_ROUTE = '/api/w2m/plugin-update';


    const NS = 'w2m.target';
    const DICT = {
      zh: {
        all: '全部机器',
        machine: '机器',
        local: '本机',
        online: '在线',
        unknownPlatform: '未知平台',
        clientGroup: '客户端',
        webGroup: 'Web端',
        offlineGroup: '离线',
        webFold: '展开',
        webUnfold: '收起',
        noRoster: '无列表',
        empty: '机器列表里没有机器',
        costAll: '本次会话的派发会送到所有在线机器',
        costOne: '本次会话的派发会送到 {name}',
        unconfirmed: '（未确认在线）',
        mentionFailed: '目标已切换，但输入框未能同步 @ 标记；请稍后重新选择该机器',
        targetLabel: '目标机器：{name}',
        unreachable: '无法连接插件',
        routeMissing: '这个 Harness 没有提供插件目标路由',
        fleetUnreadable: '机器列表读取失败',
        relays: 'Relay 节点',
        relayPrimary: '主 relay',
        relayStandby: '备用',
        relayOffline: '离线',
        relayFold: '另有 {count} 个已折叠，点击展开',
        relayUnfold: '收起折叠的 relay',
        relayTemporary: '临时 Relay 节点（回退配置）',
        globalSummary: '全服：{fleetsOnline}/{fleets} 个编队 · {online}/{total} 台在线',
        globalSummaryWithSource: '主 relay（{source}）全服：{fleetsOnline}/{fleets} 个编队 · {online}/{total} 台在线',
        fleetSummary: '本编队：{online}/{total} 台在线',
        globalUnreachable: '主 relay 不可达（{url}）· 全服统计不可用',
        updateButton: '检查插件更新',
        updateChecking: '正在检查 npm…',
        updating: '正在更新…',
        updateCurrent: '已是最新（{version}）',
        updateInstalled: '已更新到 {version}',
        restartHint: '请重启 DSH 以载入最新插件',
        capLabel: 'Node 执行：{state}',
        capDenied: '拒绝',
        capTemporary: '临时 24 小时',
        capPermanent: '永久',
        capWarning: '开启后该机器可执行任意 Node 代码（等效远程代码执行）',
        capMenuLabel: 'Node 代码执行能力',
        capRemaining: '剩余 {hours} 小时',
        capRouteMissing: '这个 Harness 没有提供能力路由',
        capRefused: '能力切换被拒绝：{error}',
        gpwTitle: 'GPW 文件夹策略',
        gpwDisabled: 'GPW 未启用（在插件页开启 dsh-gpw 或 dsh-gpw-v2）',
        gpwWhitelist: '白名单（通过）',
        gpwBlacklist: '黑名单（拒绝）',
        gpwAddWhite: '添加白名单文件夹',
        gpwAddBlack: '添加黑名单文件夹',
        gpwRemove: '移除',
        gpwPending: '待审批（C 类：名单外）',
        gpwLauncher: 'GPW 文件夹',
        gpwManual: '手动输入路径',
        gpwManualPlaceholder: '例如 D:\\work\\data（绝对路径）',
        gpwAddManual: '添加',
        gpwRecent: '最近被拦截',
        gpwRecentEmpty: '暂无被拦截记录',
        gpwAddWhiteShort: '加入白名单',
        gpwAddBlackShort: '加入黑名单',
        gpwClose: '关闭',
        gpwBadPath: '路径无效：{error}',
        gpwInputHint: '目录需已存在；添加后立即生效。',
        gpwPendingEmpty: '当前没有待审批调用',
        gpwAllowOnce: '允许本次',
        gpwDenyOnce: '拒绝本次',
        gpwMore: '另有 {count} 个，展开',
        gpwFold: '收起',
        gpwAddWhiteAllow: '加入白名单并允许',
        gpwAddBlackDeny: '加入黑名单并拒绝',
        gpwPendingShort: 'GPW 待审批：{tool}',
        gpwPendingCount: '有 {count} 个调用等待审批',
        gpwOpenPanel: '打开面板',
        gpwTampered: '名单完整性校验失败（{reason}），名单外路径已锁定。',
        gpwReset: '重置名单（清空并重新签名）',
        gpwResetConfirm: '确认重置？将清空白名单和黑名单的全部条目。',
        'panel.fleet.version.title': '编队版本',
        'panel.fleet.version.supportedMin': '最低支持版本',
        'panel.fleet.version.distribution': '版本分布',
        'panel.fleet.version.outdated': '落后机器',
        'panel.fleet.version.unknown': '版本未知',
        'panel.fleet.version.allCurrent': '全部已达标',
        'panel.fleet.version.refresh': '刷新',
        'panel.fleet.version.copyGuidance': '一键复制升级指引',
        'panel.fleet.version.copied': '已复制',
        'panel.fleet.version.unavailable': '版本信息未知：宿主未提供版本块，或名册读取失败',
        'panel.fleet.version.noOutdated': '没有落后机器',
        'panel.fleet.version.guidanceTitle': '升级到 @twinsearth/w2m-dsh-plugin@{version}',
      },
      en: {
        all: 'All machines',
        machine: 'Machine',
        local: 'This machine',
        online: 'online',
        unknownPlatform: 'unknown platform',
        clientGroup: 'Client',
        webGroup: 'Web',
        offlineGroup: 'Offline',
        webFold: 'show',
        webUnfold: 'hide',
        noRoster: 'no roster',
        empty: 'the fleet lists no machines',
        costAll: 'Work from this session goes to every online machine',
        costOne: 'Work from this session goes to {name}',
        unconfirmed: ' (not confirmed online)',
        mentionFailed: 'the target changed, but the composer could not add the @ handle; pick the machine again in a moment',
        targetLabel: 'target machine: {name}',
        unreachable: 'the plugin could not be reached',
        routeMissing: 'this host does not serve the W2M target route',
        fleetUnreadable: 'the fleet could not be read',
        relays: 'Relay nodes',
        relayPrimary: 'primary',
        relayStandby: 'standby',
        relayOffline: 'offline',
        relayFold: '{count} more folded — expand',
        relayUnfold: 'collapse the folded relays',
        relayTemporary: 'temporary relay nodes (fallback config)',
        globalSummary: 'fleets {fleetsOnline}/{fleets} · machines {online}/{total} online',
        globalSummaryWithSource: 'primary relay ({source}) · fleets {fleetsOnline}/{fleets} · machines {online}/{total}',
        fleetSummary: 'this fleet: {online}/{total} online',
        globalUnreachable: 'primary relay unreachable ({url}) · server totals unavailable',
        updateButton: 'check for plugin update',
        updateChecking: 'checking npm…',
        updating: 'updating…',
        updateCurrent: 'up to date ({version})',
        updateInstalled: 'updated to {version}',
        restartHint: 'restart DSH to load the new plugin',
        capLabel: 'Node exec: {state}',
        capDenied: 'denied',
        capTemporary: 'temporary 24 h',
        capPermanent: 'permanent',
        capWarning: 'once on, this machine runs arbitrary Node code (equivalent to remote code execution)',
        capMenuLabel: 'Node code execution capability',
        capRemaining: '{hours} h left',
        capRouteMissing: 'this host does not serve the capability route',
        capRefused: 'the capability switch was refused: {error}',
        gpwTitle: 'GPW folder policy',
        gpwDisabled: 'GPW is not enabled (turn on dsh-gpw or dsh-gpw-v2 in the Plugins page)',
        gpwWhitelist: 'Whitelist (pass)',
        gpwBlacklist: 'Blacklist (deny)',
        gpwAddWhite: 'Add whitelist folder',
        gpwAddBlack: 'Add blacklist folder',
        gpwRemove: 'Remove',
        gpwPending: 'Pending approval (class C: on neither list)',
        gpwPendingEmpty: 'No calls are waiting for approval',
        gpwAllowOnce: 'Allow this call',
        gpwDenyOnce: 'Deny this call',
        gpwMore: 'Show {count} more',
        gpwFold: 'Show less',
        gpwAddWhiteAllow: 'Always allow (add to whitelist)',
        gpwAddBlackDeny: 'Always deny (add to blacklist)',
        gpwPendingShort: 'GPW pending: {tool}',
        gpwPendingCount: '{count} call(s) waiting for approval',
        gpwOpenPanel: 'Open panel',
        gpwTampered: 'Folder lists failed integrity check ({reason}); non-listed paths are locked.',
        gpwReset: 'Reset lists (clear + re-sign)',
        gpwResetConfirm: 'Reset the lists? Every whitelist and blacklist entry will be cleared.',
        // v3.5.0 fleet version card (operation panel → actions tab): reads the host's read-only
        // `versions` block, displays the drift and dispatches nothing.
        'panel.fleet.version.title': 'Fleet versions',
        'panel.fleet.version.supportedMin': 'Supported minimum',
        'panel.fleet.version.distribution': 'Distribution',
        'panel.fleet.version.outdated': 'Outdated machines',
        'panel.fleet.version.unknown': 'Unknown versions',
        'panel.fleet.version.allCurrent': 'All current',
        'panel.fleet.version.refresh': 'Refresh',
        'panel.fleet.version.copyGuidance': 'Copy upgrade guidance',
        'panel.fleet.version.copied': 'Copied',
        'panel.fleet.version.unavailable': 'Version information unavailable: the host sent no version block, or the roster could not be read',
        'panel.fleet.version.noOutdated': 'No outdated machines',
        'panel.fleet.version.guidanceTitle': 'Upgrade to @twinsearth/w2m-dsh-plugin@{version}',
      },
    };


    function makeTranslator(localeOf) {
      const resolveLocale = () => (typeof localeOf === 'function' ? localeOf() : localeOf);
      return (key, values) => {
        const locale = resolveLocale();
        const bound = typeof locale?.bind === 'function' ? locale.bind(NS) : null;
        const template = bound === null
          ? (DICT.zh[key] ?? DICT.en[key] ?? key)
          : bound(key, values);
        const text = typeof template === 'string' && template !== '' ? template : (DICT.en[key] ?? key);
        if (values === undefined) return text;
        return text.replace(/\{(\w+)\}/g, (match, name) => (values[name] === undefined ? match : String(values[name])));
      };
    }


    function readOptionalService(ctx, name) {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
    }


    function registerDictionaries(ctx, locale) {
      if (typeof locale?.register === 'function') {
        ctx.effect(() => locale.register(NS, DICT), 'w2m: composer target control dictionaries');
        return;
      }
      if (typeof ctx?.inject !== 'function') return;
      ctx.inject(['locale'], (localeCtx) => {
        localeCtx.effect(() => localeCtx.locale.register(NS, DICT), 'w2m: composer target control dictionaries');
      });
    }

    /** One JSON call to the host half, folded into a value: a refusal is never an exception here. */
    async function callHost(options) {
      let response;
      try {
        response = await fetch(options.url, options.init);
      } catch (error) {
        return { ok: false, error: `the plugin could not be reached: ${error instanceof Error ? error.message : String(error)}`, status: 0 };
      }
      if (response.status === 404) {
        return { ok: false, status: 404, error: 'this host does not serve the W2M target route' };
      }
      let body = null;
      try {
        body = await response.json();
      } catch {
        return { ok: false, status: response.status, error: `the plugin answered HTTP ${response.status} with a body that is not JSON` };
      }
      if (response.ok !== true) {
        return { ok: false, status: response.status, error: typeof body?.error === 'string' ? body.error : `HTTP ${response.status}` };
      }
      return { ok: true, status: response.status, state: body };
    }

    const readState = (sessionId, signal) => callHost({
      url: `${ROUTE}?session_id=${encodeURIComponent(sessionId)}`,
      init: { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal },
    });

    const writeSelection = (sessionId, machineId, machineName) => callHost({
      url: ROUTE,
      init: {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ session_id: sessionId, machine_id: machineId, machine_name: machineName }),
      },
    });

    /**
     * Set the default preset for sessions created after this call. `null` removes the override,
     * so the deployment default applies again. The current session is deliberately not touched.
     */
    const writeDefaultPreset = (preset) => callHost({
      url: DEFAULT_PRESET_ROUTE,
      init: {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ preset }),
      },
    });
    const DEFAULT_PRESET_TAG = 'w2m.joint.ptcDefault';

    /** One JSON call to the capability route: refusals are values, exactly like the target route. */
    async function callCapability(options) {
      let response;
      try {
        response = await fetch(options.url, options.init);
      } catch (error) {
        return { ok: false, error: 'the plugin could not be reached: ' + (error instanceof Error ? error.message : String(error)) };
      }
      if (response.status === 404) return { ok: false, status: 404, routeMissing: true, error: 'capability route missing' };
      let body = null;
      try { body = await response.json(); } catch { return { ok: false, error: 'the capability route answered HTTP ' + response.status } }
      if (response.ok !== true) return { ok: false, status: response.status, error: typeof body?.error === 'string' ? body.error : 'HTTP ' + response.status };
      return { ok: true, capacity: body?.capability ?? null };
    }
    const readCapability = (signal) => callCapability({ url: CAPABILITY_ROUTE, init: { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal } });
    const writeCapability = (state, ttlMs) => callCapability({ url: CAPABILITY_ROUTE, init: { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(ttlMs === undefined ? { state } : { state, ttl_ms: ttlMs }) } });

    const labelOf = (state, t) => state?.selected?.machine_id != null
      ? (state.selected.name ?? state.selected.machine_id)
      : t('all');

    /** The one-line reason the list cannot be trusted, or null when it can. */
    function fleetProblem(state, t) {
      if (state === null || state === undefined) return null;
      if (state.host?.detail_unavailable === true) return t('routeMissing');
      if (state.fleet?.ok === true) return null;
      return state.fleet?.error ?? t('fleetUnreadable');
    }

    // Styles: token colours only (`--dsw-*`), geometry copied from the shipped permission trigger in the same row.
    const TAG_ID = '@twinsearth/w2m-dsh-plugin/TargetSelect.css';
    const CSS = [
      '.w2mTarget_trigger{display:inline-flex;align-items:center;gap:4px;height:28px;max-width:220px;min-width:0;',
      'padding:0 4px 0 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;',
      'color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:500;line-height:20px;cursor:pointer;outline:none}',
      '.w2mTarget_trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.w2mTarget_trigger:focus-visible{box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
      '.w2mTarget_trigger:disabled{color:var(--dsw-alias-label-dimmed);cursor:default}',
      '.w2mTarget_dot{flex:none;width:8px;height:8px;border-radius:999px;background:var(--dsw-alias-state-idle-primary);',
      'box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2)}',
      '.w2mTarget_dot[data-state="local"]{background:var(--dsw-alias-state-business-primary)}',
      '.w2mTarget_dot[data-state="online"]{background:var(--dsw-alias-state-success-primary)}',
      '.w2mTarget_dot[data-state="stale"]{background:transparent;border:1px solid var(--dsw-alias-state-warn-primary)}',
      '.w2mTarget_dot[data-state="none"]{background:transparent;border:1px solid var(--dsw-alias-label-caption)}',
      '.w2mTarget_label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.w2mTarget_chevron{flex:none;display:inline-flex;color:var(--dsw-alias-label-caption);transition:transform .12s}',
      '.w2mTarget_chevron[data-open="true"]{transform:rotate(180deg)}',
      '.w2mTarget_menu{position:fixed;z-index:60;box-sizing:border-box;min-width:200px;max-width:300px;',
      'padding:4px;border-radius:var(--dsw-radius-lg);border:.5px solid var(--dsw-alias-border-l2);',
      'background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);',
      'font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}',
      '.w2mTarget_note{padding:6px 8px;color:var(--dsw-alias-label-tertiary);font-weight:400}',
      '.w2mTarget_relayFold{margin-top:2px;padding:4px 0;border-top:.5px solid var(--dsw-alias-border-l2)}',
      '.w2mTarget_relayToggle{display:block;width:100%;box-sizing:border-box;padding:4px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;text-align:left;cursor:pointer}',
      '.w2mTarget_relayToggle[data-temporary="true"]{color:var(--dsw-alias-state-error-primary);font-weight:600}',
      '.w2mTarget_relayFold[data-temporary="true"]{border-top-color:var(--dsw-alias-state-error-primary)}',
      '.w2mTarget_relayRow{display:flex;align-items:center;gap:6px;padding:2px 8px;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.w2mTarget_relayRole{flex:none;min-width:44px;color:var(--dsw-alias-label-tertiary)}',
      '.w2mTarget_relayUrl{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.w2mTarget_relayRtt{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
      '.w2mTarget_relayHint{padding:2px 8px;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.w2mTarget_groupHead{padding:6px 8px 2px;font-size:11px;color:var(--dsw-alias-label-tertiary);font-weight:600;letter-spacing:.02em}',
      '.w2mTarget_groupToggle{display:block;width:100%;box-sizing:border-box;margin-top:2px;padding:5px 8px;border:none;border-radius:var(--dsw-radius-sm);border-top:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;text-align:left;cursor:pointer}',
      '.w2mTarget_groupToggle:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.w2mTarget_groupToggle[data-open="true"]{color:var(--dsw-alias-label-primary)}',
      '.w2mTarget_option{display:block;width:100%;box-sizing:border-box;padding:6px 8px;border:none;border-radius:var(--dsw-radius-sm);',
      'background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
      '.w2mTarget_option:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.w2mTarget_option:disabled{cursor:default;color:var(--dsw-alias-label-dimmed)}',
      '.w2mTarget_option[data-active="true"]{color:var(--dsw-alias-state-business-primary)}',
      '.w2mTarget_row{display:flex;align-items:center;gap:8px}',
      '.w2mTarget_name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.w2mTarget_detail{margin-left:auto;flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:400}',
      '.w2mTarget_option:disabled .w2mTarget_detail{color:var(--dsw-alias-label-caption)}',
      '.w2mCap{position:relative;display:inline-flex;align-items:center}',
      '.w2mCap_trigger{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:500;line-height:20px;cursor:pointer;outline:none}',
      '.w2mCap_trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.w2mCap_trigger:disabled{color:var(--dsw-alias-label-dimmed);cursor:default}',
      '.w2mCap_trigger[data-on="true"]{color:var(--dsw-alias-state-warn-primary)}',
      '.w2mCap_dot{flex:none;width:8px;height:8px;border-radius:999px;background:var(--dsw-alias-state-idle-primary);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2)}',
      '.w2mCap_dot[data-on="true"]{background:var(--dsw-alias-state-warn-primary)}',
        '.w2mGpw_launcher{position:fixed;right:16px;bottom:96px;z-index:55;padding:6px 10px;border-radius:var(--dsw-radius-lg);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);cursor:pointer}',
        '.w2mGpw_launcher:hover{background:var(--dsw-alias-bg-layer-2)}',
        // v3.3.0: 聊天框只保留「历史对话」按钮；旧控件仍在（路由/探针不变），但不再占用界面。
        '.w2mJqDockChip{display:none!important}',
        '.w2mHistWrap{position:relative;display:inline-flex;align-items:center}',
        '.w2mHistBtn{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 10px;border-radius:var(--dsw-radius-lg);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);cursor:pointer}',
        '.w2mHistBtn:hover{background:var(--dsw-alias-bg-layer-2)}',
        '.w2mHistWindow{position:absolute;left:0;bottom:calc(100% + 8px);z-index:80;display:flex;flex-direction:column;width:min(460px,calc(100vw - 32px));max-height:min(52vh,460px);border:.5px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);overflow:hidden}',
        '.w2mHistHead{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:.5px solid var(--dsw-alias-border-default)}',
        '.w2mHistTitle{flex:1;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
        '.w2mHistHint{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mHistClose{height:24px;padding:0 8px;border-radius:7px;border:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px}',
        '.w2mHistList{display:flex;flex-direction:column;gap:4px;padding:8px;overflow:auto;min-height:0}',
        '.w2mHistItem{display:flex;align-items:flex-start;gap:6px;text-align:left;padding:6px 8px;border-radius:8px;border:.5px solid transparent;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;cursor:pointer}',
        '.w2mHistItem:hover{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2))}',
        '.w2mHistTag{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary);padding-top:1px}',
        '.w2mHistItemText{flex:1;min-width:0;white-space:pre-wrap;word-break:break-word}',
        '.w2mHistMeta{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary);padding-top:2px}',
        '.w2mHistEmpty{padding:14px 12px;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:18px}',
        '.w2mHistStatus{padding:6px 10px;font-size:11px;color:var(--dsw-alias-label-secondary);border-top:.5px solid var(--dsw-alias-border-default)}',
        '.w2mOpsPanel{display:flex;flex-direction:column;gap:8px;padding:4px 0}',
        '.w2mOpsNav{display:flex;flex-wrap:wrap;gap:6px;padding:2px 0 6px}',
        '.w2mOpsTab{height:28px;padding:0 10px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer}',
        '.w2mOpsTab[data-active="true"]{border-color:var(--dsw-alias-state-info-primary,var(--dsw-alias-border-l2));color:var(--dsw-alias-label-primary);font-weight:600}',
        '.w2mOpsBody{display:flex;flex-direction:column;gap:8px;min-height:0}',
        '.w2mOpsSection{display:flex;flex-direction:column;gap:8px}',
        '.w2mOpsRow{display:flex;flex-wrap:wrap;align-items:center;gap:6px}',
        '.w2mOpsStat{font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.w2mOpsCard{display:flex;flex-direction:column;gap:4px;padding:8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}',
        '.w2mOpsCardTitle{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}',
        '.w2mOpsMeta{font-size:11px;color:var(--dsw-alias-label-secondary);word-break:break-word}',
        '.w2mOpsEmpty{font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.w2mOpsBtn{height:26px;padding:0 8px;border-radius:7px;border:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer}',
        '.w2mOpsBtnPrimary{border-color:var(--dsw-alias-state-info-primary,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-info-primary,var(--dsw-alias-label-primary));font-weight:600}',
        // v3.5.0: 编队版本卡片。只用宿主主题变量（--dsw-alias-*），窄宽度下整块换行。
        '.w2mVerCard{display:flex;flex-direction:column;gap:4px;min-width:0}',
        '.w2mVerHead{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}',
        '.w2mVerTitle{flex:1 1 auto;min-width:0;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}',
        '.w2mVerBadge{flex:none;font-size:11px;line-height:16px;padding:0 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap}',
        '.w2mVerBadge[data-tone="ok"]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}',
        '.w2mVerGroup{display:flex;flex-direction:column;gap:2px;min-width:0}',
        '.w2mVerMeta{font-size:11px;color:var(--dsw-alias-label-secondary);word-break:break-word}',
        '.w2mVerRows{display:flex;flex-wrap:wrap;gap:2px 10px;min-width:0}',
        '.w2mVerRow{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
        '.w2mVerList{display:flex;flex-direction:column;gap:2px;min-width:0}',
        '.w2mVerItem{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);word-break:break-all}',
        '.w2mVerItem[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary)}',
        '.w2mVerItem[data-tone="unknown"]{color:var(--dsw-alias-label-tertiary)}',
        '.w2mVerNote{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mOpsAdmin{margin-top:10px}',
        '.w2mOpsAdminSummary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.w2mAiPanel{display:flex;flex-direction:column;gap:8px;padding:10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}',
        '.w2mAiSummary{display:flex;align-items:center;gap:8px;cursor:pointer;list-style:none}',
        '.w2mAiTitle{flex:1;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
        '.w2mAiChip{font-size:11px;padding:1px 8px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2)}',
        '.w2mAiChip[data-tone="ok"]{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}',
        '.w2mAiChip[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
        '.w2mAiHint{font-size:11px;line-height:17px;color:var(--dsw-alias-label-secondary)}',
        '.w2mAiGrid{display:grid;grid-template-columns:1fr 1fr;gap:6px}',
        '.w2mAiField{display:flex;flex-direction:column;gap:2px;min-width:0}',
        '.w2mAiFieldWide{grid-column:1 / -1}',
        '.w2mAiLabel{font-size:10px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mAiInput{height:28px;padding:0 8px;border-radius:7px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;min-width:0}',
        '.w2mAiActions{display:flex;flex-wrap:wrap;gap:6px}',
        '.w2mAiBtn{height:28px;padding:0 10px;border-radius:7px;border:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer}',
        '.w2mAiBtnPrimary{border-color:var(--dsw-alias-state-info-primary,var(--dsw-alias-border-l2));font-weight:600}',
        '.w2mAiFeedback{display:flex;align-items:flex-start;gap:6px;font-size:11px;line-height:17px;padding:6px 8px;border-radius:8px;border:.5px solid transparent}',
        '.w2mAiFeedback[data-tone="ok"]{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,transparent)}',
        '.w2mAiFeedback[data-tone="err"]{color:var(--dsw-alias-state-danger-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-danger-primary) 40%,transparent)}',
        '.w2mAiFeedback[data-tone="info"]{color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l2)}',
        '.w2mOpsPanel .w2mTarget_trigger{display:inline-flex!important}',
        '.w2mOpsPanel .w2mCap_trigger{display:inline-flex!important}',
        '.w2mGpw_prompt{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:2px 4px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}',
        '.w2mGpw_promptLabel{font-size:12px;color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-primary))}',
        '.w2mGpw_badge{display:inline-block;min-width:16px;padding:0 5px;margin-left:4px;border-radius:999px;border:.5px solid var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-1);font-size:11px;line-height:14px;text-align:center}',
        '.w2mGpw_overlay{position:fixed;inset:0;z-index:70;background:color-mix(in srgb, var(--dsw-alias-label-primary) 24%, transparent);display:flex;align-items:flex-end;justify-content:flex-end;padding:16px}',
        '.w2mGpw_card{width:420px;max-width:calc(100vw - 32px);max-height:min(80vh,640px);overflow:auto;box-sizing:border-box;padding:10px 12px;border-radius:var(--dsw-radius-xl);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:6px}',
        '.w2mGpw_head{display:flex;align-items:center;justify-content:space-between}',
        '.w2mGpw_close{width:24px;height:24px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:16px;line-height:16px}',
        '.w2mGpw_title{font-size:12px;font-weight:600}',
        '.w2mGpw_block{display:flex;flex-direction:column;gap:4px;margin-top:2px;padding-top:6px;border-top:.5px solid var(--dsw-alias-border-default)}',
        '.w2mGpw_row{display:flex;align-items:center;gap:6px;min-width:0}',
        '.w2mGpw_path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.w2mGpw_input{box-sizing:border-box;width:100%;padding:5px 8px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;outline:none}',
        '.w2mGpw_dot{flex:none;display:inline-block;width:8px;height:8px;border-radius:999px;margin-right:4px}',
        '.w2mGpw_dot[data-c="green"]{background:var(--dsw-alias-state-success-primary)}',
        '.w2mGpw_dot[data-c="blue"]{background:var(--dsw-alias-state-business-primary)}',
        '.w2mGpw_dot[data-c="yellow"]{background:var(--dsw-alias-state-warn-primary)}',
        '.w2mGpw_dot[data-c="red"]{background:var(--dsw-alias-state-danger-primary)}',
        '.w2mGpw_dot[data-c="gray"]{background:var(--dsw-alias-state-neutral-primary)}',
        '.w2mGpw_legend{display:flex;gap:10px;align-items:center;font-size:12px}',
        '.w2mGpw_legendItem{display:inline-flex;align-items:center;gap:2px}',
        '.w2mGpw_actions{display:flex;flex-wrap:wrap;gap:6px}',
        '.w2mGpw_btn{padding:3px 8px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;cursor:pointer}',
        '.w2mGpw_btn:disabled{opacity:.5;cursor:default}',
        '.w2mGpw_small{width:22px;padding:0;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
        '.w2mGpw_recent{border:.5px solid var(--dsw-alias-border-default);border-radius:var(--dsw-radius-md);padding:4px 6px;display:flex;flex-direction:column;gap:3px}',
        '.w2mGpw_tag{flex:none;font-size:11px;padding:0 5px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2)}',
        '.w2mGpw_tag[data-d="deny"]{border-color:var(--dsw-alias-state-danger-primary);color:var(--dsw-alias-state-danger-primary)}',
        '.w2mGpw_note{font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.w2mGpw_hint{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mDc_level{display:flex;flex-direction:column;gap:4px}',
        '.w2mDc_ticket{display:flex;flex-direction:column;gap:4px;padding:5px 7px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-default);background:var(--dsw-alias-bg-layer-2)}',
        '.w2mDc_head{display:flex;align-items:center;gap:6px;min-width:0}',
        '.w2mDc_title{flex:1;min-width:0;font-size:12px;line-height:18px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.w2mDc_meta{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mDc_context{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word;max-height:88px;overflow:auto}',
        '.w2mDc_actions{display:flex;flex-wrap:wrap;gap:6px}',
        '.w2mDc_advice{font-size:12px;color:var(--dsw-alias-label-secondary);padding:4px 6px;border-left:2px solid var(--dsw-alias-state-business-primary);white-space:pre-wrap}',
        '.w2mDcBadge{position:fixed;right:14px;top:50%;transform:translateY(-50%);z-index:58;display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;padding:6px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);color:var(--dsw-alias-label-primary);font-size:13px;line-height:18px;cursor:pointer}',
        '.w2mGpwAi{display:flex;flex-direction:column;gap:4px;padding:6px 0;border-top:.5px solid var(--dsw-alias-border-default)}',
        '.w2mGpwAiSummary{cursor:pointer;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}',
        '.w2mGpwAiStatus{font-size:11px;color:var(--dsw-alias-label-secondary)}',
        '.w2mGpwCountdown{font-size:11px;color:var(--dsw-alias-state-warn-primary)}',
        '.w2mGpwAiReason{font-size:11px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap}',
        '.w2mGpwRedOverlay{position:fixed;inset:0;z-index:95;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb, var(--dsw-alias-label-primary) 35%, transparent)}',
        '.w2mGpwRedCard{display:flex;flex-direction:column;gap:6px;width:min(420px,calc(100vw - 32px));box-sizing:border-box;padding:14px;border-radius:14px;border:.5px solid var(--dsw-alias-state-danger-primary);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);font-size:13px;line-height:20px}',
        '.w2mGpwRedTitle{font-size:14px;font-weight:600;color:var(--dsw-alias-state-danger-primary)}',
        '.w2mGpwYellowTitle{font-size:14px;font-weight:600;color:var(--dsw-alias-state-warn-primary)}',
        '.w2mDcBadge[data-tone="idle"]{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}',
        '.w2mDcBadge[data-tone="red"]{border-color:var(--dsw-alias-state-danger-primary);color:var(--dsw-alias-state-danger-primary)}',
        '.w2mDcBadge[data-tone="yellow"]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}',
        '.w2mDcBadge[data-tone="blue"]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
        '.w2mDcBadge[data-tone="green"]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}',
        '.w2mDcBadge:hover{background:var(--dsw-alias-bg-layer-2)}',
        '.w2mDcBadgeIcon{font-size:14px;line-height:16px}',
        '.w2mDcBadgeText{letter-spacing:0}',
        '.w2mDcBadgeCount{min-width:18px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1);font-size:11px;line-height:16px;text-align:center}',
        '.w2mDcBadge[data-tone="red"] .w2mDcBadgeCount{background:var(--dsw-alias-state-danger-primary)}',
        '.w2mDcBadge[data-tone="yellow"] .w2mDcBadgeCount{background:var(--dsw-alias-state-warn-primary)}',
        '.w2mDcBadge[data-tone="blue"] .w2mDcBadgeCount{background:var(--dsw-alias-state-business-primary)}',
        '.w2mDcBadge[data-tone="green"] .w2mDcBadgeCount{background:var(--dsw-alias-state-success-primary)}',
        '.w2mDcOverlay{position:fixed;inset:0;z-index:74;background:color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent);display:flex;align-items:center;justify-content:flex-end}',
        '[hidden]{display:none!important}',
        '.w2mDcBadge[hidden],.w2mDcBadgeCount[hidden],.w2mDcUnread[hidden],.w2mDcError[hidden]{display:none!important}',
        '.w2mDcDrawer{position:relative;display:flex;flex-direction:column;align-self:center;margin-right:14px;width:min(470px,calc(100vw - 28px));height:min(70vh,620px);max-height:70vh;box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;overflow:hidden}',
        '.w2mDcDrawerHead{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:.5px solid var(--dsw-alias-border-default)}',
        '.w2mDcDrawerTitle{flex:1;min-width:0;font-size:13px;font-weight:600}',
        '.w2mDcUnread{min-width:18px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-state-danger-primary);color:var(--dsw-alias-bg-layer-1);font-size:11px;line-height:17px;text-align:center}',
        '.w2mDcFilters,.w2mDcLevels{display:flex;flex-wrap:wrap;gap:6px;padding:6px 12px}',
        '.w2mDcLevels{border-bottom:.5px solid var(--dsw-alias-border-default)}',
        '.w2mDcBody{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-width:thin;display:flex;flex-direction:column;gap:8px;padding:8px 12px}',
        '.w2mDcBody::-webkit-scrollbar,.w2mJqQueueList::-webkit-scrollbar,.w2mDcContextBody::-webkit-scrollbar{width:8px}',
        '.w2mDcBody::-webkit-scrollbar-thumb,.w2mJqQueueList::-webkit-scrollbar-thumb,.w2mDcContextBody::-webkit-scrollbar-thumb{border-radius:999px;background:color-mix(in srgb, var(--dsw-alias-label-tertiary) 45%, transparent)}',
        '.w2mDcBody::-webkit-scrollbar-track,.w2mJqQueueList::-webkit-scrollbar-track,.w2mDcContextBody::-webkit-scrollbar-track{background:transparent}',
        '.w2mDcGroup{display:flex;flex-direction:column;gap:6px}',
        '.w2mDcGroupTitle{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
        '.w2mDcTicket{display:flex;flex-direction:column;gap:6px;padding:8px;border:.5px solid var(--dsw-alias-border-default);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}',
        '.w2mDcTicket[data-level="red"]{border-color:var(--dsw-alias-state-danger-primary)}',
        '.w2mDcTicketHead{display:flex;align-items:center;gap:6px;min-width:0}',
        '.w2mDcDot{flex:none;width:8px;height:8px;border-radius:999px;background:var(--dsw-alias-state-business-primary)}',
        '.w2mDcDot[data-level="red"]{background:var(--dsw-alias-state-danger-primary)}',
        '.w2mDcDot[data-level="yellow"]{background:var(--dsw-alias-state-warn-primary)}',
        '.w2mDcDot[data-level="green"]{background:var(--dsw-alias-state-success-primary)}',
        '.w2mDcDot[data-level="gray"]{background:var(--dsw-alias-label-tertiary)}',
        '.w2mDcTicketTitle{flex:1;min-width:0;font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.w2mDcTag{flex:none;font-size:11px;padding:0 5px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
        '.w2mDcMeta,.w2mDcContext summary{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mDcContextBody{max-height:120px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:12px;color:var(--dsw-alias-label-secondary);padding-top:2px}',
        '.w2mDcActions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}',
        '.w2mDcBtn{padding:3px 8px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;cursor:pointer}',
        '.w2mDcBtn:hover{background:var(--dsw-alias-bg-layer-2)}',
        '.w2mDcBtn:disabled{opacity:.5;cursor:default}',
        '.w2mDcBtn[data-w2m-dc-option-source="ai"]::after{content:" ✦";font-size:10px;opacity:.7}',
        '.w2mDcBtnPrimary{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-layer-1)}',
        '.w2mDcBtnDanger{color:var(--dsw-alias-state-danger-primary);border-color:color-mix(in srgb, var(--dsw-alias-state-danger-primary) 35%, transparent)}',
        '.w2mDcFilterActive{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-layer-1)}',
        '.w2mDcInput{flex:1;min-width:120px;box-sizing:border-box;padding:3px 8px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;outline:none}',
        '.w2mDcAdvice{padding:4px 6px;border-left:2px solid var(--dsw-alias-state-business-primary);font-size:12px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word}',
        '.w2mDcFooter{flex:0 0 auto;display:flex;flex-direction:column;gap:2px;padding:8px 12px;border-top:.5px solid var(--dsw-alias-border-default);font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mDcEmpty,.w2mDcError{font-size:12px;color:var(--dsw-alias-label-secondary);padding:6px 0}',
        '.w2mDcError{color:var(--dsw-alias-state-danger-primary)}',
        '.w2mDcRedToast{position:fixed;right:16px;top:16px;z-index:90;display:flex;flex-direction:column;gap:6px;max-width:320px;box-sizing:border-box;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-left:3px solid var(--dsw-alias-state-danger-primary);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);font-size:12px;line-height:18px}',
        '.w2mDcRedToastTitle{font-weight:600;color:var(--dsw-alias-state-danger-primary)}',
        '.w2mDcRedToastBody{color:var(--dsw-alias-label-secondary)}',
        '.w2mDcRedToastActions{display:flex;gap:6px}',
        '.w2mDcGpwBtn[data-tone="red"]{color:var(--dsw-alias-state-danger-primary);border-color:var(--dsw-alias-state-danger-primary)}',
        '.w2mJqChip{display:inline-flex;align-items:center;gap:5px;margin:2px 0;padding:2px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;cursor:pointer}',
        '.w2mJqChip:hover{background:var(--dsw-alias-bg-layer-1)}',
        '.w2mJqChip[data-tone="blue"]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
        '.w2mJqChip[data-tone="yellow"]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}',
        '.w2mJqChip[data-tone="red"]{border-color:var(--dsw-alias-state-danger-primary);color:var(--dsw-alias-state-danger-primary)}',
        '.w2mJqChipCount{min-width:16px;padding:0 4px;border-radius:999px;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1);font-size:10px;line-height:15px;text-align:center}',
        '.w2mJqDrawer{align-self:flex-end;margin-bottom:14px;width:min(470px,calc(100vw - 28px));height:min(60vh,520px);max-height:60vh}',
        '.w2mJqHint{padding:8px 12px;border-bottom:.5px solid var(--dsw-alias-border-default);font-size:11px;line-height:17px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mJqStatus,.w2mJqNotice{padding:4px 12px;font-size:11px;color:var(--dsw-alias-label-secondary);min-height:16px}', '.w2mJqNotice{color:var(--dsw-alias-state-warn-primary)}',
        '.w2mJqEntry{display:flex;flex-direction:column;gap:6px;padding:8px;border:.5px solid var(--dsw-alias-border-default);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}',
        '.w2mJqEntryHead{display:flex;align-items:center;gap:6px;min-width:0}',
        '.w2mJqEntryKey{flex:1;min-width:0;font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.w2mJqEntryTime{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mJqDraft{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);word-break:break-word}',
        '.w2mJqQueueSummary{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mJqQueueList{display:grid;gap:2px;max-height:140px;overflow:auto}',
        '.w2mJqQueueRow{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.w2mJqFallbackEntry{display:flex;flex-direction:column;gap:6px;padding:8px;border:.5px solid var(--dsw-alias-state-warn-primary);border-radius:8px;background:var(--dsw-alias-bg-layer-2);font-size:12px;line-height:18px}',
        '.w2mJqFallbackNotice{display:flex;flex-direction:column;gap:2px;color:var(--dsw-alias-state-warn-primary)}',
        '.w2mJqFallbackTitle{font-weight:600}',
        '.w2mJqFallbackText{font-size:11px;color:var(--dsw-alias-label-secondary)}',
        '.w2mJqGpwBtn[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
        '.w2mJqSectionHead{margin-top:4px;padding:2px 0;font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.02em}',
        '.w2mJqSectionNote{font-size:11px;color:var(--dsw-alias-label-tertiary);padding:2px 0}',
        '.w2mJqClientFold{margin-top:8px;border-top:.5px solid var(--dsw-alias-border-default);padding-top:6px}',
        '.w2mJqClientFoldSummary{cursor:pointer;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mJqClientFoldBody{display:flex;flex-direction:column;gap:8px;padding-top:6px;opacity:.85}',
        '.w2mJqOnlyClient{font-size:12px;color:var(--dsw-alias-label-secondary);padding:4px 0}',
        '.w2mJqHistoryFold{margin-top:8px;border-top:.5px solid var(--dsw-alias-border-default);padding-top:6px}',
        '.w2mJqHistorySummary{cursor:pointer;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mJqHistoryList{display:flex;flex-direction:column;gap:4px;padding-top:6px}',
        '.w2mJqHistoryRow{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:4px 6px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px}',
        '.w2mJqHistoryMeta{flex:1;min-width:0;font-size:11px;color:var(--dsw-alias-label-secondary)}',
        '.w2mJqEntryId{font-size:11px;color:var(--dsw-alias-label-tertiary);word-break:break-all}',
        '.w2mDcSessionChip{display:flex;align-items:center;gap:6px;padding:4px 12px;border-bottom:.5px solid var(--dsw-alias-border-default);font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.w2mDcSessionText{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.w2mDcGroupHead{display:flex;align-items:center;gap:6px}',
        '.w2mDcGroupHead .w2mDcGroupTitle{flex:1}',
        '.w2mDcSelected{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
        '.w2mDcSidePanels{flex:0 0 auto;border-top:.5px solid var(--dsw-alias-border-default);padding:6px 12px;font-size:12px}',
        '.w2mDcSidePanels summary{cursor:pointer;color:var(--dsw-alias-label-secondary)}',
        '.w2mDcSideBody{display:grid;gap:2px;padding-top:4px;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mDcSideRow{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.w2mDcRelayBtn{position:fixed;right:0;top:calc(50% - 76px);transform:translateY(-50%);z-index:57;display:flex;flex-direction:column;align-items:center;gap:4px;box-sizing:border-box;padding:8px 7px;border:.5px solid var(--dsw-alias-state-warn-primary);border-right:none;border-radius:10px 0 0 10px;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);color:var(--dsw-alias-state-warn-primary);font-size:12px;line-height:15px;cursor:pointer}',
        '.w2mDcRelayBtn[data-tone="red"]{border-color:var(--dsw-alias-state-danger-primary);color:var(--dsw-alias-state-danger-primary)}',
        '.w2mDcRelayText{writing-mode:vertical-rl;letter-spacing:2px}',
        '.w2mDcRelayCount{min-width:16px;padding:0 4px;border-radius:999px;background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-bg-layer-1);font-size:10px;line-height:15px;text-align:center}',
        '.w2mDcRelayBtn[data-tone="red"] .w2mDcRelayCount{background:var(--dsw-alias-state-danger-primary)}',
        '.w2mDcStatusLine{color:var(--dsw-alias-label-secondary)}',
        '.w2mDcBatchResolve,.w2mDcBatchAbandon{font-size:11px;line-height:16px;padding:2px 6px}',
        '.w2mDcPane{display:flex;flex-direction:column;gap:6px;padding:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}',
        '.w2mDcPaneHead{display:flex;align-items:center;gap:6px}',
        '.w2mDcPaneTitle{flex:1;min-width:0;font-weight:600;font-size:12px}',
        '.w2mDcPaneEmpty{font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.w2mDcPaneRow{display:flex;align-items:center;gap:6px;min-width:0}',
        '.w2mDcPaneRowTitle{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.w2mGpw{margin-top:6px;padding-top:6px;border-top:.5px solid var(--dsw-alias-border-default);display:flex;flex-direction:column;gap:4px;max-height:320px;overflow:auto}',
        '.w2mGpw_title{font-size:11px;font-weight:600;color:var(--dsw-alias-label-primary)}',
        '.w2mGpw_block{display:flex;flex-direction:column;gap:2px;margin:2px 0 6px}',
        '.w2mGpw_row{display:flex;align-items:center;gap:4px}',
        '.w2mGpw_row .w2mGpw_path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-secondary)}',
        '.w2mGpw_path{font-size:11px;color:var(--dsw-alias-label-secondary);word-break:break-all}',
        '.w2mGpw_small{width:20px;padding:0}',
        '.w2mGpw_pending{border:.5px solid var(--dsw-alias-border-default);border-radius:6px;padding:4px 6px;display:flex;flex-direction:column;gap:2px}',
        '.w2mGpw_actions{display:flex;gap:6px}',
      '.w2mCap_menu{position:fixed;z-index:60;box-sizing:border-box;width:280px;padding:4px;border-radius:var(--dsw-radius-lg);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}',
      '.w2mCap_option{display:block;width:100%;box-sizing:border-box;padding:6px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
      '.w2mCap_option:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.w2mCap_option[data-active="true"]{color:var(--dsw-alias-state-business-primary)}',
      '.w2mCap_note{padding:6px 8px;color:var(--dsw-alias-label-tertiary);font-weight:400}',
      '.w2mChat{position:relative;display:inline-flex;align-items:center}',
      '.w2mChat_trigger{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:500;line-height:20px;cursor:pointer;outline:none}',
      '.w2mChat_trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.w2mChat_trigger:disabled{color:var(--dsw-alias-label-dimmed);cursor:default}',
      '.w2mChat_panel{position:fixed;right:16px;bottom:88px;z-index:60;display:flex;flex-direction:column;width:340px;max-height:420px;border-radius:var(--dsw-radius-lg);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);overflow:hidden}',
      '.w2mChat_head{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:.5px solid var(--dsw-alias-border-l2);font-weight:600}',
      '.w2mChat_usage{margin-left:auto;font-weight:400;color:var(--dsw-alias-label-tertiary);font-size:11px}',
      '.w2mChat_close{border:none;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:16px;line-height:16px;padding:0 2px}',
      '.w2mChat_list{flex:1;overflow-y:auto;padding:8px 10px;display:flex;flex-direction:column;gap:8px;min-height:120px}',
      '.w2mChat_empty{color:var(--dsw-alias-label-tertiary)}',
      '.w2mChat_msg{display:flex;flex-direction:column;gap:2px}',
      '.w2mChat_meta{color:var(--dsw-alias-label-tertiary);font-size:11px}',
        '.w2mChat_to{font:inherit;font-size:11px;max-width:120px;border-radius:6px;border:.5px solid var(--dsw-alias-border-default);background:var(--dsw-alias-surface-default);color:var(--dsw-alias-label-primary)}',
        '.w2mChat_reply{display:flex;align-items:center;gap:6px;padding:4px 10px;font-size:11px;color:var(--dsw-alias-label-secondary);border-top:.5px solid var(--dsw-alias-border-default)}',
        '.w2mChat_replyCancel{margin-left:auto;border:none;background:none;color:var(--dsw-alias-label-secondary);cursor:pointer}',
        '.w2mChat_msg{cursor:pointer}',
        '.w2mChat_thread{margin-left:6px;opacity:.7}',
        '.w2mChat_threadHead{font-size:11px;color:var(--dsw-alias-label-tertiary);padding:4px 10px 0}',
        '.w2mChat_board{display:flex;flex-direction:column;gap:2px;padding:6px 10px;border-bottom:.5px solid var(--dsw-alias-border-default)}',
        '.w2mChat_boardTitle{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
        '.w2mChat_boardRow{font-size:11px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,monospace}',
        '.w2mChat_threadHead{font-size:11px;color:var(--dsw-alias-label-tertiary);padding:4px 10px 0}',
        '.w2mChat_unseen{margin-left:6px;min-width:16px;padding:0 5px;border-radius:8px;background:var(--dsw-alias-accent-default);color:var(--dsw-alias-label-on-accent);font-size:10px;line-height:16px;text-align:center}',
        // v1.6.10: the transcript is selectable text; screenshots get a preview and a copy affordance.
        '.w2mChatTab{padding:4px 10px;border-radius:6px;border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit;font:inherit;cursor:pointer}',
  '.w2mChat_panelFull{position:fixed;inset:5vh 8vw;width:auto;max-height:90vh;z-index:70}',
  '.w2mChat_sticker{font-size:16px;line-height:1}',
  '.w2mChat_stickerBig{font-size:28px;line-height:1.1}',
  '.w2mChat_emojiRow{display:flex;gap:4px;padding:4px 8px;flex-wrap:wrap}',
  '.w2mChat_emoji{padding:2px 4px;border:0;background:transparent;font-size:16px;line-height:1;cursor:pointer}',
  '.w2mFleetStatus{display:flex;gap:16px;align-items:center;justify-content:center;width:100%;padding:2px 12px;font-size:11px;opacity:.8;white-space:nowrap}',
  '.w2mFleetStatusOverlay{position:fixed;right:12px;bottom:24px;z-index:31;display:flex;align-items:center;max-width:calc(100vw - 24px);padding:2px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 2px 8px rgba(0,0,0,.12);font-size:11px;pointer-events:none}',
  '.w2mFleetStatusOverlay .w2mFleetStatus{width:auto;padding:0;gap:10px;justify-content:flex-end}',
  '.w2mFleetStatusItem{white-space:nowrap}',
  '.w2mRelayItem{display:inline-flex;align-items:center;gap:4px}',
  '.w2mRelayDot{width:8px;height:8px;border-radius:50%;display:inline-block;background:var(--dsw-alias-state-idle-primary)}',
  '.w2mRelayDot[data-state="green"]{background:var(--dsw-alias-state-success-primary)}',
  '.w2mRelayDot[data-state="yellow"]{background:var(--dsw-alias-state-warn-primary)}',
  '.w2mRelayDot[data-state="red"]{background:var(--dsw-alias-state-danger-primary)}',
    '.w2mSearchToggle{height:26px;width:26px;border:0;border-radius:6px;background:transparent;color:inherit;font-size:14px;cursor:pointer}',
  '.w2mSearchToggle:hover{background:rgba(127,127,127,.14)}',
  '.w2mSearchBox{display:flex;align-items:center;gap:4px;padding:2px 4px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-background-secondary)}',
  '.w2mSearchInput{height:24px;min-width:220px;border:0;background:transparent;color:inherit;font:inherit;outline:none}',
  '.w2mSearchCount{font-size:11px;opacity:.75;min-width:34px;text-align:center}',
  '.w2mSearchControls{display:inline-flex;align-items:center;gap:4px}',
  '.w2mScrollFloatWrap{position:fixed;top:120px;right:16px;bottom:auto;left:auto;z-index:20;display:flex;align-items:center;justify-content:center;pointer-events:none}',
  '.w2mScrollFloatBtn{box-sizing:border-box;width:34px;height:34px;padding:0;border:0;border-radius:100px;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-button-floating-fill);box-shadow:0 0 0 .5px var(--dsw-alias-border-l3,rgba(0,0,0,.12)),0 3px 8px 0 rgba(0,0,0,.031),0 0 16px 0 rgba(0,0,0,.02);opacity:1;line-height:1;cursor:pointer;pointer-events:auto;transition:background-color 150ms ease,transform 150ms ease}',
  '.w2mScrollFloatBtn:hover{background:var(--dsw-alias-button-floating-hover)}',
  '.w2mScrollFloatBtn:active{background:var(--dsw-alias-button-ghost-active-fill);transform:scale(.96)}',
  '.w2mScrollFloatBtn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}',
  '.w2mScrollFloatBtn svg{display:block;width:16px;height:16px;stroke-width:1.5}',
  '::highlight(w2m-conversation-search){background-color:rgba(255,235,59,.85);color:rgba(11,122,51,1)}',
  '.w2mSearchMark{background-color:rgba(255,235,59,.85);color:rgba(11,122,51,1);border-radius:2px}',
  '.w2mSearchMark[data-active="true"]{background-color:rgba(255,166,0,.95);color:rgba(45,20,0,1);outline:2px solid rgba(255,122,0,.95);outline-offset:1px}',
  '.w2mSearchBtn{height:24px;min-width:24px;border:0;border-radius:4px;background:transparent;color:inherit;cursor:pointer}',
  '.w2mSearchBtn:hover{background:rgba(127,127,127,.14)}',
    '.w2mGpw_admin{padding:24px 32px 48px;box-sizing:border-box;max-width:1400px;margin:0 auto;color:var(--dsw-alias-label-primary);font-size:13px}',
  '.w2mGpw_adminHead{margin-bottom:16px}',
  '.w2mGpw_adminTitle{margin:0 0 6px;font-size:22px;line-height:30px;font-weight:600}',
  '.w2mGpw_adminSub{margin:0;font-size:13px;color:var(--dsw-alias-label-tertiary)}',
  '.w2mGpw_adminNote{margin:0 0 12px;padding:8px 12px;border-radius:6px;border:1px solid rgba(220,120,80,.5);background:rgba(220,120,80,.12);font-size:12px}',
  '.w2mGpw_adminCard{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:14px 16px;margin-bottom:14px;background:var(--dsw-alias-background-secondary)}',
  '.w2mGpw_adminToolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
  '.w2mGpw_adminInput{height:30px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;background:transparent;color:inherit;font:inherit;min-width:220px}',
  '.w2mGpw_adminBtn{height:28px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;background:transparent;color:inherit;font:inherit;cursor:pointer}',
  '.w2mGpw_adminBtn:hover{background:rgba(127,127,127,.12)}',
  '.w2mGpw_adminBtn:disabled{opacity:.5;cursor:default}',
  '.w2mGpw_adminTabs{display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap}',
  '.w2mGpw_adminTab{height:26px;padding:0 10px;border:0;border-radius:4px;background:transparent;color:inherit;font:inherit;cursor:pointer;opacity:.75}',
  '.w2mGpw_adminTab.is-active{background:rgba(64,132,255,.18);opacity:1;font-weight:600}',
  '.w2mGpw_adminTable{width:100%;border-collapse:collapse;font-size:13px}',
  '.w2mGpw_adminTable th{text-align:left;font-weight:600;padding:10px 12px;border-bottom:1px solid rgba(127,127,127,.25);white-space:nowrap}',
  '.w2mGpw_adminTable td{padding:10px 12px;border-bottom:1px solid rgba(127,127,127,.12);vertical-align:middle}',
  '.w2mGpw_adminEmpty{opacity:.7;text-align:center !important;padding:22px 12px !important}',
  '.w2mGpw_adminPath{max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.w2mGpw_adminBadge{display:inline-block;padding:1px 8px;border-radius:10px;border:1px solid rgba(127,127,127,.35);font-size:12px}',
  '.w2mGpw_adminBadge[data-kind="whitelist"]{border-color:rgba(80,180,120,.55);background:rgba(80,180,120,.12)}',
  '.w2mGpw_adminBadge[data-kind="blacklist"]{border-color:rgba(220,120,80,.55);background:rgba(220,120,80,.12)}',
  '.w2mGpw_sideEntry{justify-content:flex-start;text-align:left;font:inherit}',
    '.w2mGpw_mainWrap{height:100%;min-height:0;overflow-y:auto;padding:24px 16px 48px;box-sizing:border-box}',
  '.w2mGpw_mainWrap .w2mGpw_inline{max-width:960px;margin:0 auto}',
  '.w2mGpw_mainWrap .w2mGpw_card{width:100%;max-width:none;max-height:none;position:static;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-background-secondary)}',
  '.w2mGpw_settingsBody .w2mGpw_inline{max-width:960px;margin:0 auto}',
  '.w2mChat_view{position:static;inset:auto;width:100%;max-height:none;height:100%;border-radius:0}',
  '.w2mChat_view .w2mChat_list{max-height:none;flex:1;min-height:0}',
    '.w2mGpw_fullPage{position:fixed;inset:0;z-index:80;display:flex;flex-direction:column;background:var(--dsw-alias-background-primary)}',
  '.w2mGpw_fullHead{display:flex;align-items:center;justify-content:space-between;padding:10px 16px;border-bottom:1px solid rgba(127,127,127,.25)}',
  '.w2mGpw_fullTitle{font-size:14px;font-weight:600}',
  '.w2mGpw_fullBody{flex:1;min-height:0;overflow:auto;padding:16px}',
  '.w2mGpw_inline{display:flex;flex-direction:column;width:100%;max-width:960px;margin:0 auto}',
  '.w2mGpw_settingsBody{width:100%;max-width:960px}',
    '.w2mGpw_sideEntry{display:flex;align-items:center;gap:6px;width:100%;padding:6px 10px;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;border-radius:6px}',
  '.w2mGpw_sideEntry:hover{background:rgba(127,127,127,.14)}',
  '.w2mGpw_sideIcon{font-size:15px;line-height:1}',
  '.w2mGpw_sideLabel{font-size:12px;font-weight:600;letter-spacing:.02em}',
  '.w2mUpdateSection{display:flex;flex-direction:column;gap:8px;max-width:640px}',
  '.w2mUpdateStatus{font-size:12px;opacity:.8}',
  '.w2mUpdateRow{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
  '.w2mUpdateBtn{padding:4px 10px;border-radius:6px;border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;font:inherit;cursor:pointer}',
  '.w2mUpdateAuto{display:inline-flex;align-items:center;gap:6px;font-size:12px;opacity:.9}',

  '.w2mChat_panel,.w2mChat_panel *{user-select:text!important;-webkit-user-select:text!important;cursor:text}',
        '.w2mChat_copy{cursor:pointer!important}',
        '.w2mChat_copy{margin-left:6px;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;font-size:11px;line-height:14px;padding:0 2px;vertical-align:middle}',
        '.w2mChat_copy:hover{color:var(--dsw-alias-label-primary)}',
        '.w2mChat_shotButton{flex:none;height:28px;padding:0 8px;border:.5px solid var(--dsw-alias-border-default);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-surface-default);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer}',
        '.w2mChat_toast{position:absolute;left:10px;right:10px;top:46px;z-index:6;display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:8px;border:.5px solid var(--dsw-alias-border-default);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-soft);font-size:11px;color:var(--dsw-alias-label-secondary)}',
        '.w2mChat_toastClose{margin-left:auto;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;font-size:12px;line-height:12px;padding:0 2px}',
      '.w2mChat_text{white-space:pre-wrap;word-break:break-word}',
        '.w2mChat_msg.is-session .w2mChat_text{color:var(--dsw-danger)}',         '.w2mChat_msg.is-chat .w2mChat_text{color:var(--dsw-success)}',         '.w2mChat_msg.is-remote .w2mChat_text{color:var(--dsw-text)}',         '.w2mChat_avatar{display:inline-flex;width:16px;height:16px;margin-right:5px;vertical-align:-3px}',
      '.w2mChat_compose{display:flex;gap:8px;padding:8px 10px;border-top:.5px solid var(--dsw-alias-border-l2);align-items:flex-end}',
      '.w2mChat_input{flex:1;resize:none;box-sizing:border-box;font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);padding:6px 8px;outline:none;min-height:38px;max-height:96px}',
      '.w2mChat_send{flex:none;height:28px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-text-on-business);font:inherit;font-weight:500;cursor:pointer}',
      '.w2mChat_send:disabled{opacity:.5;cursor:default}',
      '.w2mChat_error{padding:0 10px 8px;color:var(--dsw-alias-state-error-primary);font-size:11px}',
      // 宿主切换，不需要另写 prefers-color-scheme 覆盖块（本文件既有的 CSS 也没有媒体查询）。
      // 窄宽度下靠 auto-fit 网格与可换行操作行自适应，不设置固定宽度。
    ].join('');

    /**
     * Install the stylesheet once per document, and hand back a disposer for the plugin's lifetime.
     *
     * Idempotent by the tag id, not by a module flag: two plugin instances in one page (a reload
     * that did not evict the old one, two compositions) must not produce two stylesheets, and an
     * unload must take exactly the one this call created. When a tag is already present this is a
     * no-op that returns nothing, because removing a tag this call did not add would be a
     * disposer that breaks whichever instance owns it.
     *
     * @returns {(() => void)|null} Disposer, or null when the stylesheet was already installed.
     */
    function injectStyle(hostDocument) {
      if (hostDocument === undefined || hostDocument === null) return null;
      if (hostDocument.querySelector(`style[data-plugin-css="${TAG_ID}"]`) !== null) return null;
      const tag = hostDocument.createElement('style');
      tag.dataset.plugin = '@twinsearth/w2m-dsh-plugin';
      tag.dataset.pluginCss = TAG_ID;
      tag.textContent = CSS;
      hostDocument.head.appendChild(tag);
      return () => {
        tag.remove();
      };
    }

    const cls = (name) => `w2mTarget_${name}`;
    const h = React.createElement;

    /* v3.5.6/B1：每个 UI 行一个便宜的 GET /health；只有 2xx 算已挂载。401/403 与其它状态都是宿主给出的确定
       答案（这一行没挂载，或页面会话被挡在路由之前），只有超时/网络错误不可判定；全部不可判定才退回 v3.5.5 的
       常驻行为——旧宿主不会因为探测失败而丢掉还能用的按钮。 */
    const TEAM_AGENT_PREFIX = '/api/w2m/team-agent';
    const W2M_HEALTH_PATHS = Object.freeze({ gpw: '/api/w2m/gpw/health', desktop: '/api/w2m/desktop/health', journal: '/api/w2m/composer/journal/health', decisions: '/api/w2m/decisions/health', teamAgent: TEAM_AGENT_PREFIX + '/health' });
    const W2M_SURFACE_KEYS = Object.keys(W2M_HEALTH_PATHS);
    /** One budget for all four (they run concurrently); re-probe every 30 s while visible, plus on visibilitychange. */
    const W2M_PROBE_TIMEOUT_MS = 800;
    /** A first round that answered nothing is retried once with a slower budget before `fallback` is published:
        800 ms of cold-start contention (the mount instant, an install unpacking, a busy host) was measured to time
        out all four at once, and that snapshot then stayed wrong for the 30 s poll. 800 + 2000 still fits the page
        driver's 6 s wait for `__W2M_SURFACES__`. */
    const W2M_PROBE_RETRY_TIMEOUT_MS = 2_000;
    const W2M_SURFACE_POLL_MS = 30_000;

    /** The published surface state: `window.__W2M_SURFACES__` for triage, and the panel's tab switch.
        `definite` is true when at least one row answered (so `fallback` is its inverse); `probeBlocked` is true when every answer was 401/403. */
    function publishW2mSurfaces(next) {
      try { window.__W2M_SURFACES__ = next; } catch { /* headless */ }
    }

    /** Probe one row; never throws. Available only on a 2xx answer: 401/403 is a definitive "no", and so is any
        other HTTP answer; only an abort or a transport error leaves the question open (`definite: false`). */
    function probeW2mSurface(key, fetchImpl, timeoutMs = W2M_PROBE_TIMEOUT_MS) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = typeof setTimeout === 'function' ? setTimeout(() => { try { controller?.abort(); } catch { /* settled */ } }, timeoutMs) : null;
      const settle = (result) => { if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer); return result; };
      return Promise.resolve()
        .then(() => fetchImpl(W2M_HEALTH_PATHS[key], { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal: controller?.signal }))
        .then((response) => {
          const status = Number(response?.status ?? 0);
          if (status >= 200 && status < 300) return { available: true, reason: 'ok', definite: true };
          if (status === 401 || status === 403) return { available: false, reason: 'unauthorized', definite: true };
          return { available: false, reason: 'http-' + status, definite: true };
        }, (error) => ({ available: false, reason: error?.name === 'AbortError' ? 'timeout' : 'network-error', definite: false }))
        .then(settle);
    }

    /** Probe all four rows concurrently; `fallback` is the legacy always-register, and it happens only when no
        probe got an answer in either round (every row a timeout or a transport error both times). */
    async function probeW2mSurfaces(fetchImpl) {
      let results = await Promise.all(W2M_SURFACE_KEYS.map((key) => probeW2mSurface(key, fetchImpl)));
      if (!results.some((result) => result.definite === true)) {
        results = await Promise.all(W2M_SURFACE_KEYS.map((key) => probeW2mSurface(key, fetchImpl, W2M_PROBE_RETRY_TIMEOUT_MS)));
      }
      const available = {};
      const reasons = {};
      W2M_SURFACE_KEYS.forEach((key, index) => { available[key] = results[index].available === true; reasons[key] = results[index].reason; });
      const answered = results.some((result) => result.definite === true);
      return {
        ok: W2M_SURFACE_KEYS.some((key) => available[key]),
        available,
        reasons,
        definite: answered,
        probeBlocked: W2M_SURFACE_KEYS.every((key) => reasons[key] === 'unauthorized'),
        probedAt: new Date().toISOString(),
        fallback: !answered,
      };
    }

    /** Diff a probe result into the surface book. A surface's `spec` is either its slot entries or a mount
        function returning a disposer; removal uses the disposer the slot API or that mount returned, and a live
        surface stays live, so the 30 s poll never re-mounts an entry (no flicker loop, no duplicate ids). */
    function syncW2mSurfaceEntries(slots, spec, surfaces, live) {
      let changed = 0;
      for (const key of Object.keys(spec)) {
        const wanted = surfaces[key] === true;
        if (wanted === live.has(key)) continue;
        if (wanted) {
          const disposers = [];
          try {
            if (typeof spec[key] === 'function') {
              const dispose = spec[key]();
              if (typeof dispose === 'function') disposers.push(dispose);
            } else {
              for (const entry of spec[key]) {
                try {
                  const disposeInject = slots.inject(entry.name, () => {
                    const disposeRegister = slots.register({ ...entry.options, name: entry.name }, entry.component);
                    if (typeof disposeRegister === 'function') disposers.push(disposeRegister);
                    return disposeRegister;
                  });
                  if (typeof disposeInject === 'function') disposers.unshift(disposeInject);
                } catch (error) {
                  console.error('@twinsearth/w2m-dsh-plugin: the ' + entry.name + ' entry for ' + key + ' could not be registered; the rest of the page is unaffected', error);
                }
              }
            }
          } catch (error) {
            console.error('@twinsearth/w2m-dsh-plugin: the ' + key + ' surface could not be mounted; the rest of the page is unaffected', error);
          }
          live.set(key, disposers);
        } else {
          for (const dispose of (live.get(key) ?? []).slice().reverse()) {
            try { dispose(); } catch { /* already gone */ }
          }
          live.delete(key);
        }
        changed += 1;
      }
      return changed;
    }

    /**
     * Register one slot entry, reporting a missing seat instead of failing the whole mount.
     *
     * `slots.inject` announces the seat (a package that does not own it may only register into a key it
     * declared) and owns the entry's lifetime through the slot service; `slots.register` returns the
     * disposer that inject's effect keeps. The try/catch is per entry on purpose: one missing slot must
     * cost that entry, never the page (a failed entry makes the shell refuse to boot).
     */
    function mountSlotEntry(slots, seat, options, component, what) {
      try {
        slots.inject(seat, () => slots.register({ ...options, name: seat }, component));
        return true;
      } catch (error) {
        // A single slot can legitimately be owned before this plugin mounts. That is a seat
        // collision, not a page failure: report it as a warning and let the caller fall back.
        const message = String(error?.message ?? error);
        if (message.includes('single slot') || message.includes('already has a registered')) {
          console.warn('@twinsearth/w2m-dsh-plugin: ' + what + ' skipped; the seat is already occupied', error);
        } else {
          console.error('@twinsearth/w2m-dsh-plugin: ' + what + ' was not mounted; the rest of the page is unaffected', error);
        }
        return false;
      }
    }

    /** Count entries already registered in a seat. `null` means the host has no query API. */
    function slotEntryCount(slots, seat) {
      if (typeof slots?.entries !== 'function') return null;
      try {
        const entries = slots.entries(seat);
        return Array.isArray(entries) ? entries.length : null;
      } catch {
        return null;
      }
    }

    const TEAM_AGENT_COMMAND_PRESETS = ['backend', 'frontend', 'bugfix', 'product'];
    function insertTeamAgentDraft(ctx, sessionId, text) {
      try {
        if (typeof sessionId !== 'string' || sessionId === '') return false;
        const sessions = readOptionalService(ctx, 'sessions'), conversation = readOptionalService(ctx, 'conversation');
        const actx = (typeof sessions?.binding === 'function' ? sessions.binding(sessionId) : null)?.ctx;
        const input = actx && typeof conversation?.input?.for === 'function' ? conversation.input.for(actx) : null;
        if (typeof input?.setDraft !== 'function') return false;
        input.setDraft(text); if (typeof input.focus === 'function') input.focus(); return true;
      } catch { return false; }
    }
    function mountTeamAgentCommandEntries(ctx) {
      if (typeof ctx?.inject !== 'function') return () => {};
      let disposed = false, injectDispose = null; const disposers = [];
      try {
        injectDispose = ctx.inject(['commandUi'], (child) => {
          if (disposed) return;
          try {
            const commandUi = child?.commandUi ?? readOptionalService(child, 'commandUi');
            if (typeof commandUi?.register !== 'function') return;
            for (const sopId of TEAM_AGENT_COMMAND_PRESETS) try {
              const dispose = commandUi.register({ name: 'sop ' + sopId, available: () => true, description: () => 'TeamAgent SOP：/sop ' + sopId + ' <需求>（选中后补全需求再发送）',
                ui: { kind: 'action', run: (session) => insertTeamAgentDraft(ctx, session?.sessionId, '/sop ' + sopId + ' ') } });
              if (typeof dispose === 'function') disposers.push(dispose);
            } catch (e) { console.error('@twinsearth/w2m-dsh-plugin: TeamAgent command entry failed', e); }
          } catch (e) { console.error('@twinsearth/w2m-dsh-plugin: TeamAgent command entries failed', e); }
        });
      } catch (e) { console.error('@twinsearth/w2m-dsh-plugin: TeamAgent commandUi wiring failed', e); }
      return () => { disposed = true; for (const dispose of disposers.splice(0)) try { dispose(); } catch { /* gone */ } if (typeof injectDispose === 'function') try { injectDispose(); } catch { /* gone */ } };
    }

    /** v3.11.3 小白模式操作浮窗：dsh-team-agent 行挂载且 mode=novice 时出现。 */
    function mountTeamAgentFloatingWindow(ctx) {
      const disposeCommands = mountTeamAgentCommandEntries(ctx);
      if (typeof document === 'undefined' || document.body === undefined || typeof dcEl !== 'function') return disposeCommands;
      const healthRoute = TEAM_AGENT_PREFIX + '/health';
      const guideRoute = TEAM_AGENT_PREFIX + '/guide';
      const quickstartRoute = TEAM_AGENT_PREFIX + '/quickstart';
      const STEP_DEFS = [['1', '建会话', '开启引导'], ['2', '发指令', '发送 SOP'], ['3', '人工门', '拍板继续']];
      const STEP_IDLE = { background: 'rgba(255,255,255,0.035)', border: '1px solid rgba(255,255,255,0.06)' };
      const STEP_ACTIVE = { background: 'rgba(198,255,77,0.14)', border: '1px solid rgba(198,255,77,0.38)' };

      const root = dcEl('div', {
        className: 'w2mTaFloat',
        'data-w2m-team-agent': 'float',
        role: 'complementary',
        'aria-label': 'TeamAgent 小白模式操作浮窗',
      });
      Object.assign(root.style, {
        position: 'fixed', right: '20px', bottom: '20px', zIndex: '2140', width: '304px',
        maxWidth: 'calc(100vw - 32px)', padding: '18px', borderRadius: '18px',
        background: 'linear-gradient(160deg, #111a18 0%, #0b1110 100%)',
        border: '1px solid rgba(198,255,77,0.24)', boxShadow: '0 18px 48px rgba(0,0,0,0.46)',
        color: '#ecf5ee', fontFamily: '"PingFang SC","Microsoft YaHei",system-ui,sans-serif',
        fontSize: '13px', lineHeight: '1.45', boxSizing: 'border-box', display: 'none',
      });
      const pill = dcEl('span', {
        text: '先问我 · confirm',
        style: {
          padding: '4px 8px', borderRadius: '999px', background: 'rgba(198,255,77,0.12)',
          color: '#c6ff4d', fontSize: '11px', border: '1px solid rgba(198,255,77,0.18)', whiteSpace: 'nowrap',
        },
      });
      const close = dcEl('button', { type: 'button', text: '×', className: 'w2mTaFloatClose', 'data-w2m-team-agent-close': '1', 'aria-label': '关闭 TeamAgent 引导', title: '关闭（本次隐藏，重启后再显示）',
        style: { width: '24px', height: '24px', padding: '0', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.14)', background: 'rgba(255,255,255,0.05)', color: '#a9beb1', fontSize: '16px', lineHeight: '20px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: '0' } });
      const headRight = dcEl('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } }, [pill, close]);
      const head = dcEl('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } }, [
        dcEl('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', fontWeight: '700' } }, [
          dcEl('span', { text: 'team-agent' }),
          dcEl('span', { style: { width: '7px', height: '7px', borderRadius: '999px', background: '#c6ff4d', boxShadow: '0 0 10px rgba(198,255,77,0.8)' } }),
          dcEl('span', { text: '运行中', style: { color: '#c6ff4d', fontSize: '11px', fontWeight: '600' } }),
        ]),
        headRight,
      ]);
      const title = dcEl('div', { text: '先建一个团队会话', style: { margin: '15px 0 12px', fontSize: '19px', fontWeight: '700' } });
      const steps = dcEl('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px', marginBottom: '13px' } });
      const stepNodes = STEP_DEFS.map(([num, label, sub]) => {
        const node = dcEl('div', { style: { padding: '8px 7px', borderRadius: '10px', ...STEP_IDLE } }, [
          dcEl('div', { text: num, style: { fontSize: '10px', color: '#7d9187', fontWeight: '700' } }),
          dcEl('div', { text: label, style: { fontSize: '12px', fontWeight: '700', marginTop: '2px' } }),
          dcEl('div', { text: sub, style: { fontSize: '10px', color: '#8fa398', marginTop: '1px' } }),
        ]);
        steps.append(node);
        return node;
      });
      const modeValue = dcEl('div', { text: 'confirm · 先问我', style: { fontWeight: '700', fontSize: '12px' } });
      const sandboxValue = dcEl('div', { text: '本机沙箱', style: { fontWeight: '700', fontSize: '12px' } });
      const info = dcEl('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '13px' } }, [
        dcEl('div', { style: { padding: '9px 10px', borderRadius: '10px', background: 'rgba(255,255,255,0.04)' } }, [
          dcEl('div', { text: '权限模式', style: { fontSize: '10px', color: '#869b90' } }), modeValue,
        ]),
        dcEl('div', { style: { padding: '9px 10px', borderRadius: '10px', background: 'rgba(255,255,255,0.04)' } }, [
          dcEl('div', { text: '执行位置', style: { fontSize: '10px', color: '#869b90' } }), sandboxValue,
        ]),
      ]);
      const primary = dcEl('button', {
        type: 'button', text: '开始第 1 步 →',
        style: {
          width: '100%', padding: '11px 12px', borderRadius: '11px', border: '0',
          background: '#c6ff4d', color: '#0c160f', fontWeight: '800', fontSize: '14px', cursor: 'pointer',
        },
      });
      const status = dcEl('div', { text: '', style: { marginTop: '8px', fontSize: '11px', color: '#a9beb1', minHeight: '16px', whiteSpace: 'pre-wrap' } });
      const footNote = dcEl('span', { text: '第 1 步 · 预计 2 分钟' });
      const footRight = dcEl('span', { text: 'local · confirm' });
      const foot = dcEl('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', marginTop: '11px', color: '#6f8779', fontSize: '10px' } }, [footNote, footRight]);
      root.append(head, title, steps, info, primary, status, foot);

      let alive = true;
      let visible = false;
      let dismissed = false;
      let busy = false;
      let step = 1;
      let sessionId = '';
      let sopId = 'backend';
      let primaryLabel = '开始第 1 步 →';
      let pollTimer = null;

      const setStep = (next) => {
        step = next;
        stepNodes.forEach((node, index) => Object.assign(node.style, index + 1 === step ? STEP_ACTIVE : STEP_IDLE));
        footNote.textContent = `第 ${step} 步 · 预计 2 分钟`;
      };
      const setSandbox = (mode) => {
        const docker = mode === 'docker';
        sandboxValue.textContent = docker ? '容器沙箱' : '本机沙箱';
        footRight.textContent = (docker ? 'docker' : 'local') + ' · confirm';
      };
      const setHidden = () => {
        visible = false;
        root.style.display = 'none';
      };
      const applyGuide = (value) => {
        if (value === null || typeof value !== 'object' || value.ok !== true) return;
        if (value.mode === 'advanced') { setHidden(); return; }
        if (typeof value.sopId === 'string' && value.sopId !== '') sopId = value.sopId;
        const next = value.next && typeof value.next === 'object' ? value.next : {};
        if (next.kind === 'gate') {
          setStep(3);
          primaryLabel = '刷新人工门';
          status.textContent = '流程停在人工门，等你拍板后继续。';
        } else if (next.kind === 'send' || next.kind === 'install-executor') {
          if (typeof next.sessionId === 'string' && next.sessionId !== '') sessionId = next.sessionId;
          setStep(2);
          primaryLabel = next.kind === 'install-executor' ? '检查本机编程 CLI' : '复制发指令';
          if (next.kind === 'install-executor') {
            status.textContent = '还没有检测到本机编程 CLI，请先安装 CodeBuddy / Codex / Claude Code 任一执行器。';
          } else {
            status.textContent = (value.executor ? `会话已就绪（${value.executor}），` : '会话已就绪，') + `下一步发送：/sop ${sopId} 你的需求`;
          }
        } else {
          setStep(1);
          primaryLabel = '开始第 1 步 →';
          status.textContent = '';
        }
        if (!busy) primary.textContent = primaryLabel;
      };
      const loadGuide = async () => {
        try {
          const response = await fetch(guideRoute, { credentials: 'same-origin', headers: { accept: 'application/json' } });
          if (!response.ok) return null;
          const body = await response.json();
          if (body && body.ok === true) { applyGuide(body); return body; }
        } catch { /* guide is optional; static step 1 still works */ }
        return null;
      };
      const refreshHealth = async () => {
        try {
          const response = await fetch(healthRoute, { credentials: 'same-origin', headers: { accept: 'application/json' } });
          if (!response.ok) { setHidden(); return; }
          const body = await response.json().catch(() => null);
          const mode = typeof body?.mode === 'string' ? body.mode : 'novice';
          if (mode !== 'novice') { setHidden(); return; }
          if (alive !== true || dismissed) return;
          if (typeof body?.sandbox_mode === 'string') setSandbox(body.sandbox_mode);
          if (typeof body?.permission_mode === 'string' && body.permission_mode !== 'confirm') {
            modeValue.textContent = body.permission_mode + ' · 权限模式';
          }
          const wasVisible = visible;
          visible = true;
          root.style.display = 'block';
          if (!wasVisible) void loadGuide();
        } catch { setHidden(); }
      };

      close.addEventListener('click', () => {
        dismissed = true;
        setHidden();
        if (pollTimer !== null && typeof clearInterval === 'function') clearInterval(pollTimer);
        pollTimer = null;
      });

      primary.addEventListener('click', async () => {
        if (busy || visible !== true) return;
        if (step === 2 && !primaryLabel.includes('检查') && sessionId !== '') {
          const text = `/sop ${sopId} 你的需求`;
          try {
            if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
            status.textContent = '已复制指令，请粘贴到对话输入框发送。';
          } catch { status.textContent = '请手动发送：' + text; }
          return;
        }
        if (step !== 1) {
          busy = true;
          primary.disabled = true;
          const refreshed = await loadGuide();
          if (refreshed === null) status.textContent = '暂时无法读取 TeamAgent 状态，请稍后重试。';
          busy = false;
          primary.disabled = false;
          return;
        }
        busy = true;
        primary.disabled = true;
        const previous = primaryLabel;
        primary.textContent = '正在建会话…';
        try {
          const response = await fetch(quickstartRoute, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ sop_id: sopId, actor: 'w2m-ui' }),
          });
          const body = await response.json().catch(() => null);
          if (response.ok && body?.ok === true) {
            if (typeof body.session?.id === 'string') sessionId = body.session.id;
            applyGuide(body);
            status.textContent = body.executorAvailable === false
              ? '会话已创建，但本机还没有可用的编程 CLI，请先安装一个执行器。'
              : (typeof body.welcome === 'string' && body.welcome !== '' ? body.welcome : `已创建新手会话。直接发送：/sop ${sopId} 你的需求`);
          } else {
            status.textContent = '创建失败：' + (body?.detail || body?.code || ('HTTP ' + response.status));
          }
        } catch (error) {
          status.textContent = '创建失败：' + (error instanceof Error ? error.message : String(error));
        } finally {
          busy = false;
          primary.disabled = false;
          primary.textContent = primaryLabel || previous;
        }
      });

      document.body.appendChild(root);
      void refreshHealth();
      if (typeof setInterval === 'function') {
        pollTimer = setInterval(() => { if (alive) void refreshHealth(); }, 4_000);
      }
      return () => {
        alive = false;
        visible = false;
        if (pollTimer !== null && typeof clearInterval === 'function') clearInterval(pollTimer);
        pollTimer = null;
        if (typeof disposeCommands === 'function') disposeCommands();
        try { root.remove(); } catch { /* already gone */ }
      };
    }

    /** What each surface owns: an array of slot entries, or a mount function returning its own disposer.
        `data-w2m-surface` marks the rendered slot entry inside a `display:contents` box. */
    function w2mSurfaceSpec(t, ctx) {
      const marked = (key, component) => (properties) => h('div', { 'data-w2m-surface': key, style: { display: 'contents' } }, h(component, properties));
      return {
        gpw: [
          { name: 'conversation.input.left', options: { id: 'w2m-gpw', order: 43, label: 'GPW', inject: (sessionId) => ({ t, sessionId }) }, component: marked('gpw', GpwLauncher) },
          { name: 'main', options: { key: 'w2m-gpw', label: () => 'GPW', inject: () => ({ t }) }, component: marked('gpw', GpwMainPage) },
        ],
        desktop: [
          { name: 'sidebar.panellist', options: { id: 'w2m-remote-view', order: 5, label: () => '远程桌面', inject: () => ({}) }, component: marked('desktop', RemoteViewSidebarIcon) },
          { name: 'main', options: { key: 'w2m-remote-view', label: () => '远程桌面', inject: () => ({ t }) }, component: marked('desktop', RemoteViewMainPage) },
        ],
        // v3.5.7: the queue journal's chip + overlay (+ its sidebar fallback) mount as one module, and the
        // decision inbox mounts its own DOM. Neither row had a health route before, so their rows' `disabled`
        // state was ignored; now the book owns them exactly like the slot entries above.
        journal: () => {
          const module = createQueueJournalModule();
          w2mQueueJournalHelpers = module.__w2mHelpers;
          const dispose = module.apply(ctx);
          return () => {
            w2mQueueJournalHelpers = null;
            if (typeof dispose === 'function') dispose();
          };
        },
        decisions: () => mountW2mDecisionCenterUI(),
        teamAgent: () => mountTeamAgentFloatingWindow(ctx),
      };
    }

    /** The status dot: the colour is the machine's state, and the title says it in words. */
    function StatusDot({ kind, title }) {
      return h('span', { className: cls('dot'), 'data-state': kind, title, 'aria-hidden': 'true' });
    }

    /**
     * This machine is `local` — the one whose composer this is — and the blue dot marks it; a
     * reachable peer is green; anything else is drawn as an outline in the state's own colour so an
     * offline row can never be mistaken for a live one.
     */
    function dotKind(machine) {
      if (machine.online !== true) return machine.state === 'expired' ? 'none' : 'stale';
      return machine.local === true ? 'local' : 'online';
    }

    /** The label the trigger shows before the host has answered: the configured fleet name. */
    const provisionalLabel = (state) => state?.host?.local_machine_name ?? null;

    /**
     * `locked` is accepted for parity with the seat's other occupants and deliberately unused: the
     * target is a choice about the *next* dispatch, which is legitimate to change while a turn runs.
     * `t` arrives through the entry's inject face (see {@link apply}).
     */

    /**
     * GPW v2 operator panel + launcher: a floating button (pinned by CSS; a slot entry cannot choose its own
     * screen position) and the whitelist/blacklist/recent/pending panel.
     */
    // ─── 决策收件箱 UI（v3.2.1）────────────────────────────────────────────────────────────────
    // 两个入口：右侧悬浮「收件箱」浮标 + 抽屉（DOM 直写，独立于任何页面存活），以及 GPW 面板头部的
    // 「收件箱 N」按钮（React，只订阅同一个 store）。数据来自 /api/w2m/decisions*（list + SSE，失败回退 4s 轮询）。
    const DC_PREFIX = '/api/w2m/decisions';
    const DC_LEVELS = Object.freeze([
      ['red', '红色 · 需要决策', '#C8102E'],
      ['yellow', '黄色 · 建议决策', '#B45309'],
      ['blue', '蓝色 · 日常建议', '#0A6BE0'],
      ['green', '绿色 · 通知汇报', '#17803D'],
      ['gray', '灰色 · 已归档/过期', '#6B7280'],
    ]);
    /** 每个进入 UI 的 ticket 都可能有本地的 AI 建议/忙碌状态，按 id 挂在 store 上。 */
    const dcEmptyCounts = () => ({ red: 0, yellow: 0, blue: 0, green: 0, gray: 0 });

    async function dcRequest(path, init = {}) {
      const response = await fetch(path, {
        credentials: 'same-origin',
        ...init,
        headers: { accept: 'application/json', ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...(init.headers ?? {}) },
      });
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      if (!response.ok) {
        const error = new Error(body?.error ?? body?.reason ?? 'HTTP ' + response.status);
        error.status = response.status;
        throw error;
      }
      return body ?? {};
    }

    /**
     * 收件箱唯一数据源：浮标未读数、抽屉列表、GPW 按钮共用同一份状态。
     *
     * 监听者只有两类：DOM 抽屉（每次 emit 重绘）和 GPW 里的 React 按钮（setState）。SSE 连不上
     * 就退回轮询——两种方式都只读，写操作永远由用户点击触发。
     */
    function createW2mDecisionStore() {
      const state = {
        items: [],
        counts: dcEmptyCounts(),
        loading: false,
        error: '',
        loadedOnce: false,
        ai: null,
        quota: null,
        advice: {},
        busy: '',
        filter: 'pending',
        levelFilter: 'all',
        open: false,
        lastRedPending: 0,
        mode: 'poll',
        // v3.2.3 parity: per-session filter, keyboard selection, batch status, side panels.
        sessionId: '',
        selected: 0,
        status: '',
        forks: null,
        producers: null,
        producersError: '',
      };
      const listeners = new Set();
      let timer = null;
      let stream = null;
      let started = false;
      let disposed = false;
      const emit = () => { for (const listener of [...listeners]) { try { listener(); } catch { /* ignore */ } } };
      const set = (patch) => { Object.assign(state, patch); emit(); };

      const refresh = async () => {
        if (disposed) return;
        if (state.loading !== true) set({ loading: true });
        try {
          const list = await dcRequest(DC_PREFIX + '?includeArchived=1');
          const items = Array.isArray(list?.items) ? list.items : [];
          const counts = dcEmptyCounts();
          for (const item of items) {
            const key = typeof item?.level === 'string' && counts[item.level] !== undefined ? item.level : 'blue';
            if (item?.status === 'pending' || item?.status === undefined) counts[key] += 1;
          }
          const pending = counts.red + counts.yellow + counts.blue + counts.green;
          const previousRed = state.lastRedPending;
          set({ items, counts, loading: false, error: '', loadedOnce: true, lastRedPending: pending === 0 ? 0 : previousRed });
          if (counts.red > (state.alertedRed ?? 0)) {
            state.alertedRed = counts.red;
            if (state.open !== true) showRedToast(counts.red);
          }
          if (counts.red === 0) state.alertedRed = 0;
        } catch (error) {
          set({ loading: false, error: String(error?.message ?? error), loadedOnce: true });
        }
      };

      const loadSideInfo = async () => {
        const [ai, quota, forks, producers] = await Promise.allSettled([
          dcRequest(DC_PREFIX + '/ai'),
          dcRequest(DC_PREFIX + '/quota'),
          dcRequest(DC_PREFIX + '/forks'),
          dcRequest(DC_PREFIX + '/producers'),
        ]);
        if (ai.status === 'fulfilled') set({ ai: ai.value });
        if (quota.status === 'fulfilled') set({ quota: quota.value });
        if (forks.status === 'fulfilled') set({ forks: forks.value });
        if (producers.status === 'fulfilled') set({ producers: producers.value, producersError: '' });
        else set({ producers: null, producersError: String(producers.reason?.message ?? producers.reason ?? 'unavailable') });
      };

      const start = () => {
        if (started || disposed) return;
        started = true;
        void refresh();
        void loadSideInfo();
        // SSE 优先：/events 推 created/updated 时直接刷新；断线自动回退轮询。
        try {
          if (typeof EventSource === 'function') {
            stream = new EventSource(DC_PREFIX + '/events');
            stream.addEventListener('open', () => set({ mode: 'sse' }));
            const onEvent = () => { void refresh(); };
            stream.addEventListener('created', onEvent);
            stream.addEventListener('updated', onEvent);
            stream.addEventListener('message', onEvent);
            stream.addEventListener('error', () => {
              try { stream.close(); } catch { /* ignore */ }
              stream = null;
              set({ mode: 'poll' });
            });
          }
        } catch { stream = null; }
        timer = setInterval(() => {
          void refresh();
          if (stream === null) void loadSideInfo();
        }, 4000);
      };

      const stop = () => {
        disposed = true;
        if (timer !== null) clearInterval(timer);
        timer = null;
        try { stream?.close?.(); } catch { /* ignore */ }
        stream = null;
      };

      const act = async (label, work) => {
        set({ busy: label, error: '' });
        try {
          const out = await work();
          await refresh();
          return out;
        } catch (error) {
          set({ error: String(error?.message ?? error) });
          return null;
        } finally {
          set({ busy: '' });
        }
      };

      const api = {
        state,
        refresh,
        loadSideInfo,
        start,
        stop,
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        snapshot() {
          const pending = state.counts.red + state.counts.yellow + state.counts.blue + state.counts.green;
          const archived = state.items.filter((item) => item?.status !== 'pending' && item?.status !== undefined).length;
          return {
            pending,
            red: state.counts.red,
            yellow: state.counts.yellow ?? 0,
            blue: state.counts.blue ?? 0,
            green: state.counts.green ?? 0,
            total: state.items.length,
            archived,
            mode: state.mode,
            open: state.open,
            error: state.error,
            loading: state.loading,
            aiConfigured: state.ai?.configured === true,
            sessionId: state.sessionId ?? '',
            selected: state.selected ?? 0,
            status: state.status ?? '',
          };
        },
        openDrawer() {
          start();
          set({ open: true });
          return refresh();
        },
        closeDrawer() {
          set({ open: false });
        },
        toggleDrawer() {
          if (state.open) api.closeDrawer();
          else api.openDrawer();
        },
        /** 当前会话（由 conversation.input.left 席位发布）的待处理数量。 */
        pendingForSession(sessionId) {
          const id = String(sessionId ?? '');
          if (id === '') return 0;
          return state.items.filter((item) => (item?.status === undefined || item?.status === 'pending') && String(item?.source?.sessionId ?? '') === id).length;
        },
        setSession(sessionId) {
          set({ sessionId: String(sessionId ?? ''), selected: 0 });
        },
        clearSession() {
          set({ sessionId: '', selected: 0 });
        },
        /** v3.6.1: 任何用户可见的会话位置都用名字；解析不到就是友好兜底，绝不显示裸 ID。 */
        sessionNameFor(sessionId) {
          const id = String(sessionId ?? '').trim();
          if (id === '') return '';
          const item = state.items.find((entry) => String(entry?.source?.sessionId ?? '') === id);
          return dcSessionView({ sessionId: id, sessionTitle: item?.source?.sessionTitle ?? '' }).name;
        },
        /** v3.6.1: 手动触发选项智能改写；请求体带 id（宿主 Fetch 路由是精确路径）。 */
        async humanizeOptions(ticket) {
          set({ busy: 'humanize:' + ticket.id, status: '正在调用智能优化…' });
          try {
            const out = await dcRequest(DC_PREFIX + '/humanize-options', { method: 'POST', body: JSON.stringify({ id: ticket.id, by: 'w2m-ui' }) });
            await refresh();
            set({ status: out?.mode === 'ai' ? '选项已智能优化' : '选项已按规则优化' });
            return out;
          } catch (error) {
            try { await refresh(); } catch { /* the failure sentence still applies */ }
            set({ status: '智能优化失败，可稍后重试：' + String(error?.message ?? error) });
            return null;
          } finally { set({ busy: '' }); }
        },
        /** 抽屉当前可见的 ticket（过滤/等级/会话三层），键盘与批量都按这个顺序。 */
        visibleTickets() {
          let items = Array.isArray(state.items) ? state.items : [];
          if (state.filter === 'pending') items = items.filter((item) => item?.status === 'pending' || item?.status === undefined);
          else if (state.filter === 'archived') items = items.filter((item) => item?.status !== 'pending' && item?.status !== undefined);
          if ((state.levelFilter ?? 'all') !== 'all') items = items.filter((item) => (item?.level ?? 'blue') === state.levelFilter);
          if (String(state.sessionId ?? '') !== '') items = items.filter((item) => String(item?.source?.sessionId ?? '') === state.sessionId);
          return items;
        },
        moveSelection(delta) {
          const items = api.visibleTickets();
          if (items.length === 0) return;
          const next = (Number(state.selected) + delta + items.length) % items.length;
          set({ selected: next });
        },
        setSelected(index) {
          set({ selected: Number(index) || 0 });
        },
        async resolveFocusedWithOption(optionIndex) {
          const items = api.visibleTickets();
          const ticket = items[Number(state.selected) || 0];
          if (ticket === undefined) return null;
          const options = Array.isArray(ticket.options) ? ticket.options : [];
          const option = options[optionIndex];
          if (option === undefined) return null;
          return api.resolve(ticket, option.value);
        },
        async resolveBatchLevel(level) {
          return act('batch-resolve:' + level, async () => {
            const ids = state.items.filter((item) => (item?.status === 'pending' || item?.status === undefined) && (item?.level ?? 'blue') === level).map((item) => String(item.id));
            if (ids.length === 0) { set({ status: '该等级没有待处理项' }); return; }
            const out = await dcRequest(DC_PREFIX + '/resolve', { method: 'POST', body: JSON.stringify({ ids, by: 'w2m-ui' }) });
            const results = Array.isArray(out?.results) ? out.results : [];
            const okCount = results.filter((entry) => entry.ok === true).length;
            const refused = results.filter((entry) => entry.ok !== true).map((entry) => String(entry.reason ?? 'refused'));
            set({ status: `批量解决 ${okCount}/${ids.length}` + (refused.length ? `，未处理：${refused.join('、')}` : '') });
            await refresh();
          });
        },
        async abandonBatchLevel(level) {
          return act('batch-abandon:' + level, async () => {
            const ids = state.items.filter((item) => (item?.status === 'pending' || item?.status === undefined) && (item?.level ?? 'blue') === level).map((item) => String(item.id));
            if (ids.length === 0) { set({ status: '该等级没有待处理项' }); return; }
            const out = await dcRequest(DC_PREFIX + '/abandon', { method: 'POST', body: JSON.stringify({ ids, by: 'w2m-ui' }) });
            const results = Array.isArray(out?.results) ? out.results : [];
            const okCount = results.filter((entry) => entry.ok === true).length;
            set({ status: `批量放弃 ${okCount}/${ids.length}` });
            await refresh();
          });
        },
        /** 会话席位发布当前会话时触发一次重绘。 */
        touch() {
          emit();
        },
        setFilter(filter) {
          set({ filter });
        },
        setLevel(level) {
          set({ levelFilter: level });
        },
        async resolve(ticket, option) {
          return act('resolve:' + ticket.id, () => dcRequest(DC_PREFIX + '/resolve', {
            method: 'POST',
            body: JSON.stringify({ id: ticket.id, option: option ?? null, by: 'w2m-ui' }),
          }));
        },
        async resolveCustom(ticket, text) {
          return act('resolve:' + ticket.id, () => dcRequest(DC_PREFIX + '/resolve', {
            method: 'POST',
            body: JSON.stringify({ id: ticket.id, option: null, custom: String(text ?? ''), by: 'w2m-ui' }),
          }));
        },
        async abandon(ticket) {
          return act('abandon:' + ticket.id, () => dcRequest(DC_PREFIX + '/abandon', {
            method: 'POST',
            body: JSON.stringify({ id: ticket.id, by: 'w2m-ui' }),
          }));
        },
        async advise(ticket) {
          return act('advise:' + ticket.id, async () => {
            const out = await dcRequest(DC_PREFIX + '/ai/advise', { method: 'POST', body: JSON.stringify({ id: ticket.id }) });
            const advice = out?.advice ?? out?.result?.advice ?? null;
            const text = typeof advice === 'string' ? advice : (advice?.text ?? advice?.summary ?? out?.text ?? '');
            set({ advice: { ...state.advice, [ticket.id]: text === '' ? '（AI 未返回建议文本）' : String(text) } });
            return out;
          });
        },
      };
      return api;
    }

    let w2mDcStoreInstance = null;
    function w2mDcStore() {
      if (w2mDcStoreInstance === null) w2mDcStoreInstance = createW2mDecisionStore();
      return w2mDcStoreInstance;
    }

    /** 红色 ticket 的顶部提醒：和瓮城一样“红票必须被看见”，但不抢焦点、不自动处理。 */
    let dcRedToast = null;
    function showRedToast(count) {
      if (typeof document === 'undefined' || document.body === undefined) return;
      try { dcRedToast?.remove?.(); } catch { /* ignore */ }
      const toast = document.createElement('div');
      toast.className = 'w2mDcRedToast';
      const title = document.createElement('div');
      title.className = 'w2mDcRedToastTitle';
      title.textContent = '红色决策待处理 · ' + count;
      const body = document.createElement('div');
      body.className = 'w2mDcRedToastBody';
      body.textContent = '打开收件箱处理，或稍后继续手头的事。';
      const actions = document.createElement('div');
      actions.className = 'w2mDcRedToastActions';
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'w2mDcBtn';
      open.textContent = '打开收件箱';
      open.addEventListener('click', () => { toast.remove(); w2mDcStore().openDrawer(); });
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'w2mDcBtn';
      close.textContent = '稍后';
      close.addEventListener('click', () => toast.remove());
      actions.append(open, close);
      toast.append(title, body, actions);
      document.body.append(toast);
      dcRedToast = toast;
      setTimeout(() => { try { toast.remove(); } catch { /* ignore */ } }, 12000).unref?.();
    }

    /** 极简 DOM 构造器：这不是 React 的 h，props 按 attribute/事件分开处理。 */
    function dcEl(tag, props = null, children = []) {
      const node = document.createElement(tag);
      if (props !== null) {
        for (const [key, value] of Object.entries(props)) {
          if (value === undefined || value === null || value === false) continue;
          if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
          else if (key === 'className') node.className = value;
          else if (key === 'text') node.textContent = value;
          else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
          else node.setAttribute(key, value === true ? '' : String(value));
        }
      }
      for (const child of [].concat(children)) {
        if (child === null || child === undefined) continue;
        node.append(typeof child === 'string' ? document.createTextNode(child) : child);
      }
      return node;
    }

    function dcTime(at) {
      const value = Number(at);
      if (!Number.isFinite(value) || value <= 0) return '';
      try { return new Date(value).toLocaleString(); } catch { return ''; }
    }

    function dcStatusLabel(ticket) {
      const status = ticket?.status ?? 'pending';
      if (status === 'pending') return '待处理';
      if (status === 'resolved') return ticket?.resolvedOption ? '已解决 · ' + String(ticket.resolvedOption) : '已解决';
      if (status === 'abandoned') return '已放弃';
      if (status === 'expired') return '已过期';
      return status;
    }

    /** v3.6.1: 会话名优先。本地 sessions 服务兜底；都没有时给“未命名会话 · 尾 6 位”，绝不把裸 ID 当主文本。 */
    function dcSessionView(source) {
      const raw = String(source?.sessionId ?? '').trim();
      const known = raw !== '' && raw !== 'unknown' && raw !== 'external';
      const local = known ? clientSessionTitles() : {};
      const bare = raw.replace(/^session-/, '');
      const title = String(source?.sessionTitle ?? source?.sessionName ?? '').trim()
        || String(local[bare] ?? local[raw] ?? local['session-' + bare] ?? '').trim();
      const name = title !== '' ? title : (known ? '未命名会话 · 尾 ' + raw.slice(-6) : '未命名会话');
      return { name, raw: known ? raw : '', titleAttr: known ? raw : '', fallback: title === '' };
    }
    /** v3.6.1: 人化标签优先；rawLabel 只进 tooltip；来源写进 data-w2m-dc-option-source。 */
    function dcOptionView(option, ticket) {
      const label = String(option?.label ?? option?.value ?? '选项').trim() || '选项';
      const original = String(option?.rawLabel ?? '').trim();
      const changed = original !== '' && original !== label;
      const mode = String(ticket?.optionsHumanized?.mode ?? 'raw');
      return { label, rawLabel: changed ? original : '', source: changed && (mode === 'ai' || mode === 'rules') ? mode : 'raw' };
    }

    /** 抽屉里的单张 ticket 卡片：选项、自定义答复、AI 建议、放弃。 */
    function dcTicketCard(store, ticket) {
      const state = store.state;
      const busy = state.busy !== '';
      const pending = ticket?.status === 'pending' || ticket?.status === undefined;
      const card = dcEl('div', { className: 'w2mDcTicket', 'data-level': ticket?.level ?? 'blue' });
      const head = dcEl('div', { className: 'w2mDcTicketHead' });
      head.append(
        dcEl('span', { className: 'w2mDcDot', 'data-level': ticket?.level ?? 'blue' }),
        dcEl('span', { className: 'w2mDcTicketTitle', title: ticket?.title ?? '' }, [ticket?.title ?? '(未命名)']),
        dcEl('span', { className: 'w2mDcTag' }, [dcStatusLabel(ticket)]),
      );
      card.append(head);
      const metaBits = [];
      const session = dcSessionView(ticket?.source);
      if (ticket?.source?.agentRole) metaBits.push(String(ticket.source.agentRole));
      if (ticket?.source?.sessionId) metaBits.push('会话 ' + session.name);
      if (ticket?.createdAt) metaBits.push(dcTime(ticket.createdAt));
      if (ticket?.expiresAt) metaBits.push('截止 ' + dcTime(ticket.expiresAt));
      if (session.raw !== '') card.setAttribute('data-w2m-dc-session-id', session.raw);
      if (metaBits.length > 0) card.append(dcEl('div', { className: 'w2mDcMeta', title: session.titleAttr }, [metaBits.join(' · ')]));
      const contextText = String(ticket?.context ?? '').trim();
      if (contextText !== '') {
        const details = dcEl('details', { className: 'w2mDcContext' });
        details.append(dcEl('summary', null, ['上下文']), dcEl('div', { className: 'w2mDcContextBody' }, [contextText]));
        card.append(details);
      }
      const options = Array.isArray(ticket?.options) ? ticket.options : [];
      if (pending) {
        if (options.length > 0) {
          const optionsRow = dcEl('div', { className: 'w2mDcActions' });
          for (const option of options) {
            const view = dcOptionView(option, ticket);
            const button = dcEl('button', {
              type: 'button',
              className: 'w2mDcBtn ' + (option?.isRecommended === true ? 'w2mDcBtnPrimary' : ''),
              disabled: busy,
              title: view.rawLabel === '' ? view.label : '原选项：' + view.rawLabel,
              'data-w2m-dc-option-source': view.source,
            }, [view.label]);
            button.addEventListener('click', () => {
              void (async () => {
                const out = await store.resolve(ticket, option?.value);
                const helper = w2mQueueJournalHelpers;
                if (out?.ok !== false && typeof helper?.writeComposer === 'function') {
                  helper.writeComposer(String(view.label));
                }
              })();
            });
            optionsRow.append(button);
          }
          card.append(optionsRow);
        }
        const customRow = dcEl('div', { className: 'w2mDcActions' });
        const input = dcEl('input', { className: 'w2mDcInput', type: 'text', placeholder: '自定义答复（回车提交）', disabled: busy });
        const submit = dcEl('button', { type: 'button', className: 'w2mDcBtn', disabled: busy }, ['提交答复']);
        const send = () => {
          const text = String(input.value ?? '').trim();
          if (text === '') return;
          input.value = '';
          void store.resolveCustom(ticket, text);
        };
        submit.addEventListener('click', send);
        input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); send(); } });
        customRow.append(input, submit);
        card.append(customRow);
        const actions = dcEl('div', { className: 'w2mDcActions' });
        const aiBtn = dcEl('button', { type: 'button', className: 'w2mDcBtn', disabled: busy }, ['AI 建议']);
        const humanizeBtn = dcEl('button', { type: 'button', className: 'w2mDcBtn', disabled: busy, title: '让模型把选项改写成更短、更口语化的按钮（只改文字，不改取值）' }, ['调用智能优化']);
        const abandonBtn = dcEl('button', { type: 'button', className: 'w2mDcBtn w2mDcBtnDanger', disabled: busy }, ['放弃']);
        aiBtn.addEventListener('click', () => { void store.advise(ticket); });
        humanizeBtn.addEventListener('click', () => { void store.humanizeOptions(ticket); });
        abandonBtn.addEventListener('click', () => { void store.abandon(ticket); });
        actions.append(aiBtn, humanizeBtn, abandonBtn);
        card.append(actions);
        if (state.advice[ticket.id]) card.append(dcEl('div', { className: 'w2mDcAdvice' }, [String(state.advice[ticket.id])]));
      } else {
        if (ticket?.resolvedOption !== null && ticket?.resolvedOption !== undefined) {
          card.append(dcEl('div', { className: 'w2mDcMeta' }, ['结果：' + String(ticket.resolvedOption)]));
        }
        const actions = dcEl('div', { className: 'w2mDcActions' });
        actions.append(dcEl('button', { type: 'button', className: 'w2mDcBtn', disabled: busy }, ['AI 建议']));
        actions.querySelector('button')?.addEventListener('click', () => { void store.advise(ticket); });
        card.append(actions);
        if (state.advice[ticket.id]) card.append(dcEl('div', { className: 'w2mDcAdvice' }, [String(state.advice[ticket.id])]));
      }
      return card;
    }

    /**
     * 右侧居中的浮标 + 抽屉。返回 dispose；在 `typeof document === 'undefined'` 的测试环境里
     * apply 会跳过挂载。
     */
    /** 当前会话（由 conversation.input.left 的席位发布），用于「待选」浮钮与会话筛选。 */
    let w2mDcCurrentSession = '';
    function w2mDcSetSession(sessionId) {
      w2mDcCurrentSession = String(sessionId ?? '');
      try { w2mDcStore().touch(); } catch { /* store not built yet */ }
    }

    const CHOICE_SEEN_KEY = 'w2m:choice:seen:v1';

    function choiceHash(text) {
      let hash = 5381;
      const raw = String(text ?? '');
      for (let index = 0; index < raw.length; index += 1) hash = ((hash << 5) + hash + raw.charCodeAt(index)) | 0;
      return (hash >>> 0).toString(36);
    }

    function choiceSeenSet() {
      try {
        const parsed = JSON.parse(window.localStorage.getItem(CHOICE_SEEN_KEY) ?? '[]');
        return new Set(Array.isArray(parsed) ? parsed.slice(-80) : []);
      } catch { return new Set(); }
    }

    function choiceSeenAdd(key) {
      try {
        const seen = choiceSeenSet();
        seen.add(key);
        window.localStorage.setItem(CHOICE_SEEN_KEY, JSON.stringify([...seen].slice(-80)));
      } catch { /* storage denied */ }
    }

    /** 从一条 assistant 文本里解析末尾的单选/多选选项（1/2/3/4 或 A/B/C/D，支持 [ ] 多选）。 */
    function parseChoiceOptions(rawText) {
      const text = String(rawText ?? '').replace(/\r/g, '').trim();
      if (text === '') return null;
      const lines = text.split('\n');
      const optionRe = /^\s*(?:[-*•>\s]*)(?:\[[ xX✓✔]\]|☐|☑)?\s*>?\s*(?:[（(]?(\d{1,2})[)）.、:：】\]]|[（(]?([A-Za-z])[)）.、:：】\]])\s*(.+?)\s*$/u;
      let index = lines.length - 1;
      while (index >= 0 && lines[index].trim() === '') index -= 1;
      const run = [];
      let style = null;
      let expectedNumber = null;
      let expectedLetter = null;
      const checkboxRe = /^\s*(?:[-*•]\s*)?(?:\[[ xX✓✔]\]|☐|☑)\s*(.+?)\s*$/u;
      while (index >= 0) {
        const line = lines[index];
        let label = '';
        let styleHere = null;
        let key = null;
        const match = optionRe.exec(line);
        if (match !== null) {
          styleHere = match[1] !== undefined ? 'number' : 'letter';
          if (styleHere === 'number') {
            const value = Number(match[1]);
            if (expectedNumber === null) expectedNumber = value;
            else if (value !== expectedNumber - 1) break;
            key = String(value);
            expectedNumber = value;
          } else {
            const letter = match[2].toUpperCase();
            if (expectedLetter === null) expectedLetter = letter;
            else if (letter.charCodeAt(0) !== expectedLetter.charCodeAt(0) - 1) break;
            key = letter;
            expectedLetter = letter;
          }
          label = match[3].trim();
        } else {
          const checkbox = checkboxRe.exec(line);
          if (checkbox === null) break;
          styleHere = 'checkbox';
          label = checkbox[1].trim();
        }
        if (label === '' || label.length > 300) break;
        if (style === null) style = styleHere;
        if (style !== styleHere) break;
        run.push({ key, label });
        index -= 1;
      }
      run.reverse();
      if (style === 'checkbox') run.forEach((option, position) => { option.key = String.fromCharCode(65 + position); });
      if (run.length < 2) {
        // 单行写法：请选择：1、继续 2、停止 / A. 方案一 B. 方案二
        const tail = lines.slice(-3).join(' ');
        const inlineRe = /^\s*(\d{1,2}|[A-Za-z])[、.）):：]\s*(.+)$/u;
        const found = [];
        for (const chunk of tail.split(/[\s，,；;：:]+(?=(?:\d{1,2}|[A-Za-z])[、.）):：])/u)) {
          const inline = inlineRe.exec(chunk);
          if (inline === null) continue;
          found.push({ key: String(inline[1]).toUpperCase(), label: inline[2].trim() });
        }
        if (found.length < 2) return null;
        const questionLine = lines.slice(-4, -1).map((line) => line.trim()).find((line) => line !== '') ?? '';
        return {
          question: questionLine.replace(/[：:]\s*$/, ''),
          options: found.slice(-8),
          multi: /\[[ xX✓✔]\]|☐|☑/.test(tail),
          excerpt: text.slice(-2000),
        };
      }
      const rawRunLines = lines.slice(index + 1, index + 1 + run.length);
      const multi = style === 'checkbox' || rawRunLines.some((line) => /(?:\[[ xX✓✔]\]|☐|☑)/.test(line));
      let question = '';
      for (let cursor = index; cursor >= Math.max(0, index - 3); cursor -= 1) {
        const line = lines[cursor].trim();
        if (line === '') continue;
        if (/[?？]|请选择|选择|选项|哪一个|是否/u.test(line)) { question = line; break; }
      }
      return { question, options: run, multi, excerpt: text.slice(-2000) };
    }

    /** 轮询当前会话最后一条 assistant 消息；发现选择题就灌进决策中心（黄色待选 ticket）。 */
    function installChoiceWatcher(ctx) {
      if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
      let alive = true;
      let busy = false;
      const tick = async () => {
        if (!alive || busy) return;
        const sessionId = String(w2mDcCurrentSession ?? '');
        if (sessionId === '') return;
        const sessions = w2mClientSessions;
        if (sessions === null || typeof sessions.using !== 'function') return;
        busy = true;
        try {
          let latest = '';
          try {
            const log = await sessionLogRequest(sessionId, 5);
            if (log !== null && log.found === true && typeof log.assistant === 'string') latest = log.assistant;
          } catch { /* fall back to the client sessions service */ }
          if (latest.trim() === '') await sessions.using(sessionId, { source: 'w2m-choice-watch' }, (reference) => {
            const binding = reference?.binding;
            const eventSource = binding?.eventSource ?? binding?.session?.eventSource;
            if (eventSource === null || eventSource === undefined || typeof eventSource.getSnapshot !== 'function') return;
            const entries = eventSource.getSnapshot()?.entries ?? [];
            for (const record of entries) {
              const event = record?.event;
              if (event === null || event === undefined || event.type !== 'assistant/message') continue;
              const data = event.data;
              const message = data !== null && typeof data === 'object' && data.message !== undefined ? data.message : data;
              const text = historyTextOfContent(message?.content);
              if (text !== '') latest = text;
            }
          });
          const parsed = parseChoiceOptions(latest);
          if (parsed === null || parsed.options.length < 2) return;
          const dedupeKey = 'dsh-choice:' + choiceHash(sessionId + '|' + parsed.question + '|' + parsed.options.map((option) => option.key + ':' + option.label).join('|'));
          if (choiceSeenSet().has(dedupeKey)) return;
          choiceSeenAdd(dedupeKey);
          const title = (parsed.multi ? '[多选] ' : '') + '本轮待选：' + (parsed.question === '' ? parsed.options.map((option) => option.key).join('/') : parsed.question);
          const response = await fetch('/api/w2m/decisions/ingest', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({
              producer: 'SuperAgent',
              kind: 'superagent-completion',
              level: 'yellow',
              title: title.slice(0, 500),
              context: parsed.excerpt,
              options: parsed.options.map((option) => ({ value: option.key, label: option.key + '. ' + option.label })),
              dedupeKey,
              sessionId,
              sourceRole: 'worker',
              metadata: { origin: 'dsh-choice-watch', multi: parsed.multi },
            }),
          });
          if (response.ok === true) {
            try { await w2mDcStore().refresh(); } catch { /* store may not be mounted */ }
          }
        } catch { /* session unavailable: retry on the next tick */ } finally { busy = false; }
      };
      void tick();
      const timer = setInterval(() => { void tick(); }, 5000);
      timer.unref?.();
      const dispose = () => { alive = false; clearInterval(timer); };
      if (typeof ctx?.effect === 'function') ctx.effect(() => dispose, 'w2m: choice prompt watcher');
      return dispose;
    }

    /**
     * v3.4.4: one floating badge per subplugin. A disabled subplugin row registers no HTTP route,
     * so its badge is hidden until the route answers and disappears again if it stops answering.
     * 404/405 are the missing-route signals; a network error keeps the badge hidden rather than
     * pretending the subplugin is enabled.
     */
    async function subpluginRouteAvailable(route) {
      try {
        const response = await fetch(route, { credentials: 'same-origin', headers: { accept: 'application/json' } });
        return response.status !== 404 && response.status !== 405;
      } catch { return false; }
    }

    function watchSubpluginRoute(route, onChange, intervalMs = 5000) {
      let alive = true;
      const check = async () => {
        const available = await subpluginRouteAvailable(route);
        if (alive) onChange(available);
      };
      void check();
      const timer = setInterval(() => { void check(); }, intervalMs);
      return () => { alive = false; clearInterval(timer); };
    }

    function mountW2mDecisionCenterUI() {
      if (typeof document === 'undefined' || document.body === undefined) return () => {};
      const store = w2mDcStore();
      const badge = dcEl('button', {
        type: 'button',
        hidden: true,
        className: 'w2mDcBadge',
        title: '决策中心 · 待选',
        'aria-label': '决策中心',
      });
      const badgeIcon = dcEl('span', { className: 'w2mDcBadgeIcon' }, ['◈']);
      const badgeText = dcEl('span', { className: 'w2mDcBadgeText' }, ['待选']);
      const badgeCount = dcEl('span', { className: 'w2mDcBadgeCount' }, ['0']);
      badge.append(badgeIcon, badgeText, badgeCount);
      badge.addEventListener('click', () => store.toggleDrawer());

      const overlay = dcEl('div', { className: 'w2mDcOverlay' });
      overlay.style.display = 'none';
      const drawer = dcEl('aside', {
        className: 'w2mDcDrawer',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '决策收件箱',
      });
      drawer.style.display = 'none';
      const header = dcEl('div', { className: 'w2mDcDrawerHead' });
      const title = dcEl('div', { className: 'w2mDcDrawerTitle' }, ['决策收件箱']);
      const unread = dcEl('span', { className: 'w2mDcUnread', hidden: true }, ['0']);
      const headActions = dcEl('div', { className: 'w2mDcActions' });
      const refreshButton = dcEl('button', { type: 'button', className: 'w2mDcBtn' }, ['刷新']);
      const closeButton = dcEl('button', { type: 'button', className: 'w2mDcBtn' }, ['关闭']);
      refreshButton.addEventListener('click', () => { void store.refresh(); void store.loadSideInfo(); });
      closeButton.addEventListener('click', () => store.closeDrawer());
      headActions.append(refreshButton, closeButton);
      header.append(title, unread, headActions);
      const filters = dcEl('div', { className: 'w2mDcFilters' });
      filters.append(
        dcEl('button', { type: 'button', className: 'w2mDcBtn w2mDcFilterActive' }, ['待处理']),
        dcEl('button', { type: 'button', className: 'w2mDcBtn' }, ['全部']),
        dcEl('button', { type: 'button', className: 'w2mDcBtn' }, ['已归档']),
      );
      const sessionChip = dcEl('div', { className: 'w2mDcSessionChip', hidden: true });
      const sessionChipText = dcEl('span', { className: 'w2mDcSessionText' }, ['']);
      const sessionChipClear = dcEl('button', { type: 'button', className: 'w2mDcBtn' }, ['显示全部会话']);
      sessionChipClear.addEventListener('click', () => store.clearSession());
      sessionChip.append(sessionChipText, sessionChipClear);
      const levels = dcEl('div', { className: 'w2mDcLevels' });
      const levelButtons = [['all', '全部等级'], ...DC_LEVELS.map(([level, label]) => [level, label.split(' · ')[0]])];
      for (const [level, label] of levelButtons) {
        const button = dcEl('button', { type: 'button', className: 'w2mDcBtn', 'data-level': level }, [label]);
        button.addEventListener('click', () => store.setLevel(level));
        levels.append(button);
      }
      const body = dcEl('div', { className: 'w2mDcBody' });
      const footer = dcEl('div', { className: 'w2mDcFooter' });
      const sidePanels = dcEl('details', { className: 'w2mDcSidePanels' });
      sidePanels.append(dcEl('summary', null, ['分叉聚合 / 生产者']));
      const sideBody = dcEl('div', { className: 'w2mDcSideBody' });
      sidePanels.append(sideBody);
      // AI 建议设置：瓮城的收件箱里可以配置 provider/model/endpoint；这里做同一件事的最小形态。
      const aiConfig = dcEl('details', { className: 'w2mDcAiConfig' });
      aiConfig.append(dcEl('summary', null, ['AI 建议设置']));
      const aiBody = dcEl('div', { className: 'w2mDcAiBody' });
      const aiProvider = dcEl('input', { className: 'w2mDcInput', type: 'text', placeholder: 'provider（如 deepseek）' });
      aiProvider.value = 'deepseek';
      const aiModel = dcEl('input', { className: 'w2mDcInput', type: 'text', placeholder: 'model（如 deepseek-flash）' });
      aiModel.value = 'deepseek-flash';
      const aiBaseUrl = dcEl('input', { className: 'w2mDcInput', type: 'text', placeholder: 'baseUrl（可选）' });
      aiBaseUrl.value = 'https://api.deepseek.com/v1';
      const aiKey = dcEl('input', { className: 'w2mDcInput', type: 'password', placeholder: 'apiKey（可选，只存在宿主侧）' });
      const aiSave = dcEl('button', { type: 'button', className: 'w2mDcBtn w2mDcBtnPrimary' }, ['保存']);
      const aiTest = dcEl('button', { type: 'button', className: 'w2mDcBtn' }, ['测试连接']);
      const aiStatusLine = dcEl('div', { className: 'w2mDcMeta' }, ['AI 状态未知']);
      /** 空白字段不发送：服务端会用 provider 预设补 model/baseUrl，空字符串反而会打断预设查找。 */
      const aiPayload = () => {
        const payload = {};
        const provider = String(aiProvider.value ?? '').trim();
        const model = String(aiModel.value ?? '').trim();
        const baseUrl = String(aiBaseUrl.value ?? '').trim();
        const apiKey = String(aiKey.value ?? '').trim();
        if (provider !== '') payload.provider = provider;
        if (model !== '') payload.model = model;
        if (baseUrl !== '') payload.baseUrl = baseUrl;
        if (apiKey !== '') payload.apiKey = apiKey;
        return payload;
      };
      aiSave.addEventListener('click', async () => {
        try {
          const out = await dcRequest(DC_PREFIX + '/ai/config', {
            method: 'POST',
            body: JSON.stringify(aiPayload()),
          });
          aiKey.value = '';
          aiStatusLine.textContent = '已保存：' + String(out?.provider ?? '') + (out?.model ? ' / ' + String(out.model) : '');
          await store.loadSideInfo();
        } catch (error) {
          aiStatusLine.textContent = '保存失败：' + String(error?.message ?? error);
        }
      });
      aiTest.addEventListener('click', async () => {
        try {
          const out = await dcRequest(DC_PREFIX + '/ai/test', {
            method: 'POST',
            body: JSON.stringify(aiPayload()),
          });
          aiStatusLine.textContent = out?.ok === true ? '连接正常' : '测试失败：' + String(out?.reason ?? out?.error ?? 'unknown');
        } catch (error) {
          aiStatusLine.textContent = '测试失败：' + String(error?.message ?? error);
        }
      });
      aiBody.append(aiProvider, aiModel, aiBaseUrl, aiKey, dcEl('div', { className: 'w2mDcActions' }, []));
      aiBody.lastChild.append(aiSave, aiTest);
      aiBody.append(aiStatusLine);
      aiConfig.append(aiBody);
      const empty = dcEl('div', { className: 'w2mDcEmpty' }, ['收件箱是空的。Agent 创建的决策 ticket 会出现在这里。']);
      const errorLine = dcEl('div', { className: 'w2mDcError', role: 'alert', hidden: true });
      drawer.append(header, sessionChip, filters, levels, errorLine, body, sidePanels, aiConfig, footer);
      overlay.append(drawer);
      document.body.append(badge, overlay);
      let decisionStarted = false;
      const stopDecisionGate = watchSubpluginRoute('/api/w2m/decisions', (enabled) => {
        badge.hidden = !enabled;
        if (enabled && !decisionStarted) { decisionStarted = true; store.start(); }
        if (!enabled) store.closeDrawer();
      });
      const relay = dcEl('button', { type: 'button', className: 'w2mDcRelayBtn', title: '当前会话的待选决策', 'aria-label': '当前会话的待选决策' });
      relay.style.display = 'none';
      const relayText = dcEl('span', { className: 'w2mDcRelayText' }, ['待选']);
      const relayCount = dcEl('span', { className: 'w2mDcRelayCount' }, ['0']);
      relay.append(relayText, relayCount);
      relay.addEventListener('click', () => { store.setSession(w2mDcCurrentSession); store.openDrawer(); });
      document.body.append(relay);

      overlay.addEventListener('click', (event) => { if (event.target === overlay) store.closeDrawer(); });
      const onKey = (event) => {
        if (event.key === 'Escape' && store.state.open) { store.closeDrawer(); return; }
        if (store.state.open !== true) return;
        if (event.key === 'ArrowDown') { event.preventDefault(); store.moveSelection(1); }
        else if (event.key === 'ArrowUp') { event.preventDefault(); store.moveSelection(-1); }
        else if (event.key === 'r' || event.key === 'R') { void store.refresh(); }
        else if (/^[1-9]$/.test(event.key)) { void store.resolveFocusedWithOption(Number(event.key) - 1); }
      };
      document.addEventListener('keydown', onKey);

      const snapshotOf = () => store.snapshot();
      const render = () => {
        const state = store.state;
        const snap = snapshotOf();
        badgeCount.textContent = String(snap.pending);
        const pendingTone = snap.pending === 0
          ? 'idle'
          : snap.red > 0
            ? 'red'
            : snap.yellow > 0
              ? 'yellow'
              : snap.blue > 0
                ? 'blue'
                : 'green';
        badge.setAttribute('data-tone', pendingTone);
        unread.hidden = snap.pending === 0;
        unread.textContent = String(snap.pending);
        title.textContent = '决策收件箱' + (snap.pending > 0 ? ' · ' + snap.pending + ' 待处理' : '');
        // 每会话「待选」浮钮：只有当前会话有待处理项时出现。
        const sessionId = String(w2mDcCurrentSession ?? '');
        const sessionPending = store.pendingForSession(sessionId);
        // v3.2.4：右侧待选改由决策中心药丸承担，会话浮钮不再单独显示（会话筛选仍在抽屉里）。
        relay.style.display = 'none';
        relayCount.textContent = String(sessionPending);
        const sessionRed = state.items.some((item) => (item?.status === undefined || item?.status === 'pending') && String(item?.source?.sessionId ?? '') === sessionId && item?.level === 'red');
        relay.setAttribute('data-tone', sessionRed ? 'red' : 'warn');
        overlay.style.display = state.open === true ? 'flex' : 'none';
        drawer.style.display = state.open === true ? 'flex' : 'none';
        overlay.setAttribute('aria-hidden', state.open === true ? 'false' : 'true');
        if (state.open !== true) return;
        const chipName = store.sessionNameFor(state.sessionId);
        sessionChip.hidden = String(state.sessionId ?? '') === '';
        sessionChipText.textContent = '只看会话：' + chipName;
        sessionChip.title = String(state.sessionId ?? '');
        const filterButtons = filters.querySelectorAll('button');
        const filterMode = state.filter ?? 'pending';
        ['pending', 'all', 'archived'].forEach((mode, index) => {
          filterButtons[index]?.classList.toggle('w2mDcFilterActive', filterMode === mode);
          if (filterButtons[index] !== undefined && filterButtons[index].dataset.bound !== '1') {
            filterButtons[index].dataset.bound = '1';
            filterButtons[index].addEventListener('click', () => store.setFilter(mode));
          }
        });
        const levelButtonsAll = levels.querySelectorAll('button');
        levelButtonsAll.forEach((button) => button.classList.toggle('w2mDcFilterActive', (state.levelFilter ?? 'all') === button.dataset.level));
        errorLine.hidden = state.error === '';
        errorLine.textContent = state.error === '' ? '' : '决策中心不可用：' + state.error;
        const items = store.visibleTickets();
        body.replaceChildren();
        if (items.length === 0) {
          body.append(state.loading === false && state.loadedOnce ? empty : dcEl('div', { className: 'w2mDcEmpty' }, ['正在读取收件箱…']));
        } else {
          let index = 0;
          for (const [level, label] of DC_LEVELS) {
            const group = items.filter((item) => (item?.level ?? 'blue') === level);
            if (group.length === 0) continue;
            const groupBox = dcEl('div', { className: 'w2mDcGroup', 'data-level': level });
            const groupHead = dcEl('div', { className: 'w2mDcGroupHead' });
            groupHead.append(dcEl('span', { className: 'w2mDcGroupTitle' }, [label + ' · ' + group.length]));
            const pendingGroup = group.filter((item) => item?.status === undefined || item?.status === 'pending');
            if (pendingGroup.length > 1) {
              const batchResolve = dcEl('button', { type: 'button', className: 'w2mDcBtn w2mDcBatchResolve', disabled: state.busy !== '' || level === 'red' }, ['批量解决']);
              const batchAbandon = dcEl('button', { type: 'button', className: 'w2mDcBtn w2mDcBatchAbandon', disabled: state.busy !== '' || level === 'red' }, ['批量放弃']);
              if (level === 'red') { batchResolve.title = '红色必须逐条处理'; batchAbandon.title = '红色必须逐条处理'; }
              batchResolve.addEventListener('click', () => { void store.resolveBatchLevel(level); });
              batchAbandon.addEventListener('click', () => { void store.abandonBatchLevel(level); });
              groupHead.append(batchResolve, batchAbandon);
            }
            groupBox.append(groupHead);
            for (const ticket of group) {
              const card = dcTicketCard(store, ticket);
              card.setAttribute('data-index', String(index));
              if (Number(state.selected) === index) card.classList.add('w2mDcSelected');
              index += 1;
              groupBox.append(card);
            }
            body.append(groupBox);
          }
        }
        // 分叉聚合 + 生产者面板（宿主不提供时如实说明）。
        sideBody.replaceChildren();
        const forks = state.forks;
        const forkGroups = Array.isArray(forks?.groups) ? forks.groups : Array.isArray(forks?.forks) ? forks.forks : null;
        if (forkGroups === null) sideBody.append(dcEl('div', { className: 'w2mDcMeta' }, ['分叉聚合不可用']));
        else if (forkGroups.length === 0) sideBody.append(dcEl('div', { className: 'w2mDcMeta' }, ['暂无分叉数据']));
        else {
          for (const group of forkGroups.slice(0, 5)) {
            sideBody.append(dcEl('div', { className: 'w2mDcSideRow' }, [String(group?.forkId ?? '?') + ' · 总 ' + (Number(group?.total) || 0) + ' · 待 ' + (Number(group?.pending) || 0) + ' · 红 ' + (Number(group?.red) || 0)]));
          }
        }
        const producers = state.producers;
        const producerList = Array.isArray(producers?.producers) ? producers.producers : Array.isArray(producers?.items) ? producers.items : null;
        if (producerList === null) sideBody.append(dcEl('div', { className: 'w2mDcMeta' }, ['生产者目录不可用：' + String(state.producersError || '宿主未提供 /producers')]));
        else if (producerList.length === 0) sideBody.append(dcEl('div', { className: 'w2mDcMeta' }, ['暂无外部生产者']));
        else {
          for (const producer of producerList.slice(0, 5)) {
            sideBody.append(dcEl('div', { className: 'w2mDcSideRow' }, [String(producer?.name ?? producer?.producer ?? producer?.id ?? '?')]));
          }
        }
        const aiConfigured = state.ai?.configured === true;
        if (document.activeElement !== aiProvider) aiProvider.value = String(state.ai?.provider ?? '');
        if (document.activeElement !== aiModel) aiModel.value = String(state.ai?.model ?? '');
        if (document.activeElement !== aiBaseUrl) aiBaseUrl.value = String(state.ai?.baseUrl ?? '');
        aiStatusLine.textContent = aiConfigured
          ? '当前：' + String(state.ai?.provider ?? '') + (state.ai?.model ? ' / ' + String(state.ai.model) : '') + '（已配置）'
          : 'AI 未配置：填入 provider/model/apiKey 后保存，AI 建议按钮才可用。';
        footer.replaceChildren();
        if (String(state.status ?? '') !== '') footer.append(dcEl('div', { className: 'w2mDcStatusLine' }, ['状态：' + state.status]));
        const quota = state.quota;
        const ai = state.ai;
        const bits = [];
        bits.push('连接：' + (snap.mode === 'sse' ? '实时推送' : '轮询'));
        bits.push('键盘：↑↓ 选择，1-9 按选项处理，r 刷新，Esc 关闭');
        if (quota !== null && typeof quota === 'object') {
          const limit = quota?.limits?.maxTicketsPerSessionPerDay;
          bits.push('今日决策 ' + (Number(quota.total) || 0) + (limit ? ' / 每会话上限 ' + limit : ''));
          if (Array.isArray(quota.sessions) && quota.sessions.length > 0) {
            bits.push('会话：' + quota.sessions.slice(0, 3).map((entry) => store.sessionNameFor(entry.sessionId) + '×' + entry.count).join('，'));
          }
        }
        bits.push('AI 建议：' + (ai?.configured === true ? String(ai.provider ?? '') + '/' + String(ai.model ?? '') : '未配置'));
        for (const bit of bits) footer.append(dcEl('div', { className: 'w2mDcFooterLine' }, [bit]));
      };

      const unsubscribe = store.subscribe(render);
      render();
      return () => {
        stopDecisionGate();
        unsubscribe();
        try { badge.remove(); } catch { /* ignore */ }
        try { overlay.remove(); } catch { /* ignore */ }
        document.removeEventListener('keydown', onKey);
      };
    }

    /**
     * 会话席位：从 conversation.input.left 拿到当前 sessionId，发布给「待选」浮钮与会话筛选。
     * 组件本身不渲染任何东西；会话切换时更新模块变量并触发一次抽屉/浮钮重绘。
     */
    /**
     * 右侧栏「决策收件箱」页签的主体：紧凑列表 + 打开完整抽屉。
     * 由 apply() 在宿主提供 `sidebarRightTabs` 时挂上（见下方 inject 注册）。
     */
    function DecisionRightPaneTab() {
      const store = w2mDcStore();
      const [snap, setSnap] = React.useState(() => store.snapshot());
      React.useEffect(() => {
        store.start();
        const unsubscribe = store.subscribe(() => setSnap(store.snapshot()));
        return unsubscribe;
      }, [store]);
      const pending = store.state.items.filter((item) => item?.status === undefined || item?.status === 'pending');
      return h('div', { className: 'w2mDcPane' }, [
        h('div', { key: 'head', className: 'w2mDcPaneHead' }, [
          h('span', { key: 'title', className: 'w2mDcPaneTitle' }, '决策收件箱' + (snap.pending > 0 ? ' · ' + snap.pending : '')),
          h('button', { key: 'open', type: 'button', className: 'w2mDcBtn', onClick: () => store.openDrawer() }, '打开抽屉'),
        ]),
        pending.length === 0 ? h('div', { key: 'empty', className: 'w2mDcPaneEmpty' }, '暂无待处理决策') : null,
        ...pending.slice(0, 8).map((ticket) => h('div', { key: ticket.id, className: 'w2mDcPaneRow' }, [
          h('span', { key: 'dot', className: 'w2mDcDot', 'data-level': ticket?.level ?? 'blue' }),
          h('span', { key: 'title', className: 'w2mDcPaneRowTitle', title: [ticket?.title ?? '', dcSessionView(ticket?.source).name].filter(Boolean).join(' · ') }, ticket?.title ?? '(未命名)'),
          h('span', { key: 'level', className: 'w2mDcTag' }, String(ticket?.level ?? 'blue')),
        ])),
      ]);
    }

    function DecisionSessionSeat({ sessionId }) {
      React.useEffect(() => {
        w2mDcSetSession(sessionId);
        return () => { w2mDcSetSession(''); };
      }, [sessionId]);
      return null;
    }

    /**
     * 红色 GPW 待审批的全局确认弹窗（v3.2.7 收尾）：不依赖 GPW 面板是否打开。
     * 每 2 秒读一次 /api/w2m/gpw/state；出现红色 pending 就浮出「确认允许 / 确认拒绝」，
     * 条目不在了自动收起；只做用户点击后的决定，不自动执行。
     */
    function mountGpwRedAlert() {
      if (typeof document === 'undefined' || document.body === undefined) return () => {};
      const overlay = dcEl('div', { className: 'w2mGpwRedOverlay', style: { display: 'none' } });
      document.body.append(overlay);
      let alive = true;
      let busy = false;
      let armed = '';
      const hide = () => {
        overlay.style.display = 'none';
        overlay.replaceChildren();
        armed = '';
      };
      const decide = async (id, decision) => {
        if (busy) return;
        busy = true;
        try {
          await fetch('/api/w2m/gpw/decide', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ id, decision }),
          });
        } catch { /* 下一轮轮询会重新读取状态 */ }
        busy = false;
        hide();
      };
      const render = (item, state) => {
        const yellow = state?.engine === 'gpw-v2' && String(item?.g_level ?? '') === 'G2';
        const rows = [
          dcEl('div', { className: yellow ? 'w2mGpwYellowTitle' : 'w2mGpwRedTitle' }, [
            yellow ? '黄色风险：请二次确认' : '红色风险：已暂停，请确认',
          ]),
          dcEl('div', { className: 'w2mGpw_note' }, [String(item.tool ?? 'tool') + ' · ' + String(item.reason ?? '')]),
        ];
        if (Array.isArray(item.paths)) {
          for (const path of item.paths.slice(0, 5)) rows.push(dcEl('div', { className: 'w2mGpw_path' }, [String(path)]));
        }
        if (item.ai && item.ai.reason) {
          rows.push(dcEl('div', { className: 'w2mGpwAiReason' }, [
            'AI：' + (item.ai.action === 'deny' ? '建议拒绝' : '建议允许') + ' · ' + String(item.ai.reason),
          ]));
        }
        if (yellow && armed !== item.id) {
          rows.push(dcEl('div', { className: 'w2mGpw_note' }, ['G2 动作不会自动放行：先确认风险，再选择是否允许本次。']));
          rows.push(dcEl('div', { className: 'w2mGpw_actions' }, [
            dcEl('button', { type: 'button', className: 'w2mGpw_btn', onClick: () => { armed = item.id; render(item, state); } }, ['我已了解风险，继续']),
            dcEl('button', { type: 'button', className: 'w2mGpw_btn', onClick: () => { void decide(item.id, 'deny'); } }, ['拒绝本次']),
          ]));
        } else {
          rows.push(dcEl('div', { className: 'w2mGpw_actions' }, [
            dcEl('button', { type: 'button', className: 'w2mGpw_btn', onClick: () => { void decide(item.id, 'allow'); } }, [yellow ? '允许本次' : '确认允许']),
            dcEl('button', { type: 'button', className: 'w2mGpw_btn', onClick: () => { void decide(item.id, 'deny'); } }, [yellow ? '拒绝本次' : '确认拒绝']),
          ]));
        }
        overlay.replaceChildren(dcEl('div', { className: 'w2mGpwRedCard' }, rows));
        overlay.style.display = 'flex';
      };
      const poll = async () => {
        if (!alive) return;
        try {
          const response = await fetch('/api/w2m/gpw/state', { credentials: 'same-origin', headers: { accept: 'application/json' } });
          const state = response.ok ? await response.json() : null;
          const pending = Array.isArray(state?.pending) ? state.pending : [];
          const red = pending.find((item) => String(item?.level ?? item?.color ?? '') === 'red');
          const yellow = state?.engine === 'gpw-v2'
            ? pending.find((item) => String(item?.g_level ?? '') === 'G2' && String(item?.level ?? '') !== 'red')
            : undefined;
          const item = red ?? yellow;
          if (item === undefined) { hide(); return; }
          if (red === undefined && armed !== item.id) armed = '';
          render(item, state);
        } catch { /* 保持上一次状态 */ }
      };
      void poll();
      const timer = setInterval(() => { void poll(); }, 2000);
      timer.unref?.();
      return () => {
        alive = false;
        clearInterval(timer);
        try { overlay.remove(); } catch { /* ignore */ }
      };
    }

/** GPW 面板头部的收件箱按钮：React 组件，只订阅 store 的未读数。 */
    function DecisionInboxButton({ t: _t }) {
      const store = w2mDcStore();
      const [snap, setSnap] = React.useState(() => store.snapshot());
      React.useEffect(() => {
        store.start();
        const unsubscribe = store.subscribe(() => setSnap(store.snapshot()));
        const timer = setInterval(() => setSnap(store.snapshot()), 4000);
        return () => { unsubscribe(); clearInterval(timer); };
      }, [store]);
      const label = snap.pending > 0 ? '收件箱 ' + snap.pending : '收件箱';
      const title = snap.pending > 0
        ? '决策收件箱：' + snap.pending + ' 条待处理' + (snap.red > 0 ? '，其中 ' + snap.red + ' 条红色' : '')
        : '决策收件箱';
      return h('button', {
        key: 'decision-inbox',
        type: 'button',
        className: 'w2mGpw_btn w2mDcGpwBtn',
        title,
        'data-tone': snap.red > 0 ? 'red' : snap.pending > 0 ? 'warn' : 'idle',
        onClick: () => store.openDrawer(),
      }, h('span', { key: 'dot', className: 'w2mGpw_dot', 'data-c': snap.red > 0 ? 'red' : snap.pending > 0 ? 'yellow' : 'green' }), label);
    }

    // ─── 队列日志 UI（v3.2.2）：常驻 composer chip + 右侧浮标 + 抽屉 + GPW 按钮 ────────────
    //
    // 瓮城的 queue-journal 只在「有草稿/队列快照」时才在 composer 下方渲染一排按钮；没数据时整块
    // 消失，看起来就像“未生效”。W2M 这一版把入口做成常驻的：
    //   * composer dock 永远有一枚「队列日志」chip（点开抽屉）；
    //   * 右侧中部第二枚浮标「队列」（固定可见）；
    //   * GPW 面板头部「队列 N」按钮；
    //   * 抽屉里按时间列出所有会话的草稿/队列快照，可恢复草稿、恢复队列、清除，均需用户点击。
    const JQ_PREFIX = '/api/w2m/composer/journal';

    /** createQueueJournalModule().apply() 时由模块注入；为空说明模块没挂上。 */
    let w2mQueueJournalHelpers = null;

    /** v3.2.10：客户端 sessions 服务——会话标题的唯一来源；拿不到就显示“未知会话”，绝不回退显示 ID。 */
    let w2mClientSessions = null;

    function clientSessionTitles() {
      const list = w2mClientSessions?.list;
      if (list === undefined || typeof list.getSnapshot !== 'function') return {};
      try {
        const byId = list.getSnapshot()?.byId ?? {};
        const titles = {};
        for (const [id, row] of Object.entries(byId)) {
          const title = String(row?.displayTitle ?? row?.title ?? '').trim();
          if (title !== '') titles[id] = title;
        }
        return titles;
      } catch { return {}; }
    }

    /** v3.3.6：宿主直读 DSH 会话日志（人类输入 + 最后一条 assistant 消息）。 */
    async function sessionLogRequest(sessionId, limit = 60) {
      const id = String(sessionId ?? '').trim();
      if (id === '') return null;
      try {
        const response = await fetch('/api/w2m/composer/journal/session-log?sessionId=' + encodeURIComponent(id) + '&limit=' + Math.max(1, Math.min(200, Number(limit) || 60)), { credentials: 'same-origin', headers: { accept: 'application/json' } });
        if (response.ok !== true) return null;
        return await response.json();
      } catch { return null; }
    }

    /**
     * v3.3.18: which journal rows are human input. An empty `sessionKey` is not evidence of a
     * machine row: older clients saved `sessionKey: ""` beside a real `session-<uuid>` key, and
     * the nullish fallback kept the empty string, hiding every human row in the machine block.
     */
    function isHumanJournalEntry(entry) {
      return String(entry?.sessionKey || entry?.key || '').startsWith('session-');
    }

    /**
     * v3.4.0: the journal stores `title: ""` until a later save; `??` kept that empty string and
     * skipped the sessions map, so every row rendered 未知会话. Fall back on falsy and try both the
     * `session-<uuid>` and bare `<uuid>` map keys, because the sessions service and the journal differ.
     */
    function sessionTitleForEntry(entry, sessions) {
      const stored = String(entry?.title ?? '').trim();
      if (stored !== '') return stored;
      const raw = String(entry?.sessionKey || entry?.key || '').trim();
      if (raw === '') return '';
      const bare = raw.replace(/^session-/, '');
      for (const key of [bare, raw, 'session-' + bare]) {
        const title = String(sessions?.[key] ?? '').trim();
        if (title !== '') return title;
      }
      return '';
    }

    /** 一条记录只有草稿或排队消息时才值得显示。 */
    function jqHasContent(entry) {
      const draft = String(entry?.draft ?? '').trim();
      const queue = Array.isArray(entry?.queue) ? entry.queue.filter((item) => String(item?.text ?? '').trim() !== '') : [];
      return draft !== '' || queue.length > 0;
    }

    async function jqRequest(path, init = {}) {
      const response = await fetch(path, {
        credentials: 'same-origin',
        ...init,
        headers: { accept: 'application/json', ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...(init.headers ?? {}) },
      });
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      if (!response.ok) {
        const error = new Error(body?.error ?? body?.reason ?? 'HTTP ' + response.status);
        error.status = response.status;
        throw error;
      }
      return body ?? {};
    }

    /** v3.6.1：把「路由缺失」和「宿主错误」分开说明；宿主错误时顺带报告诊断路由是否可用。 */
    async function jqFailureReason(error) {
      const status = Number(error?.status) || 0;
      if (status === 404) return '路由缺失（404）：宿主未挂载队列日志路由';
      try { const probe = await jqRequest(JQ_PREFIX + '/diagnostics'); return '宿主错误（HTTP ' + status + '）；诊断路由可用：' + Number(probe?.entries ?? 0) + ' 条记录，' + (probe?.writable === false ? '目录只读' : '目录可写') + (Array.isArray(probe?.errors) && probe.errors.length > 0 ? '，' + probe.errors.join(',') : '') } catch { return '宿主错误（HTTP ' + status + '）；诊断路由也不可用' }
    }

    function createQueueJournalStore() {
      const state = {
        entries: [],
        open: false,
        loading: false,
        loadedOnce: false,
        error: '',
        busy: '',
        status: '',
        sessions: {},
        history: [],
      };
      const listeners = new Set();
      let timer = null;
      let started = false;
      let disposed = false;
      const emit = () => { for (const listener of [...listeners]) { try { listener(); } catch { /* ignore */ } } };
      const set = (patch) => { Object.assign(state, patch); emit(); };

      const refresh = async () => {
        if (disposed) return;
        if (state.loading !== true) set({ loading: true });
        try {
          const [body, sessionsBody, historyBody] = await Promise.all([
            jqRequest(JQ_PREFIX + '?list=1'),
            jqRequest(JQ_PREFIX + '/sessions').catch(() => null),
            jqRequest(JQ_PREFIX + '/history?limit=20').catch(() => null),
          ]);
          const entries = Array.isArray(body?.entries) ? body.entries : [];
          const sessions = {};
          for (const item of Array.isArray(sessionsBody?.items) ? sessionsBody.items : []) {
            const id = String(item?.id ?? '');
            if (id !== '') sessions[id] = String(item?.title ?? '');
          }
          // 客户端 sessions 服务的 displayTitle 优先（宿主路由拿不到标题时这里是真正的来源）。
          const history = Array.isArray(historyBody?.items) ? historyBody.items : [];
          set({ entries, history, sessions: { ...sessions, ...clientSessionTitles() }, loading: false, error: '', loadedOnce: true });
        } catch (error) {
          set({ loading: false, error: await jqFailureReason(error), loadedOnce: true });
        }
      };

      const start = () => {
        if (started || disposed) return;
        started = true;
        void refresh();
        // A bare `node:vm` mount (the bundle tests) has no timers; the store still reads once.
        if (typeof setInterval === 'function') timer = setInterval(() => { void refresh(); }, 8000);
      };

      const stop = () => {
        disposed = true;
        if (timer !== null && typeof clearInterval === 'function') clearInterval(timer);
        timer = null;
      };

      const act = async (label, work) => {
        set({ busy: label, status: '' });
        try {
          await work();
        } catch (error) {
          set({ error: String(error?.message ?? error) });
        } finally {
          set({ busy: '' });
        }
      };

      const helpers = () => w2mQueueJournalHelpers;

      const api = {
        state,
        refresh,
        start,
        stop,
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        snapshot() {
          const all = state.entries;
          // v3.2.6：「人类输入」= 真实会话键（session-…）；其余都是客户端/页面自身生成的记录，默认折叠。
          const isHuman = (entry) => isHumanJournalEntry(entry);
          const human = all.filter((entry) => isHuman(entry) && jqHasContent(entry));
          const clientAll = all.filter((entry) => !isHuman(entry));
          const queued = human.reduce((sum, entry) => sum + (Array.isArray(entry?.queue) ? entry.queue.length : 0), 0);
          const drafts = human.filter((entry) => String(entry?.draft ?? '').trim() !== '').length;
          return { total: human.length, clientTotal: clientAll.length, queued, drafts, busy: state.busy, error: state.error, open: state.open, loading: state.loading, sessions: state.sessions };
        },
        openDrawer() {
          start();
          set({ open: true });
          return refresh();
        },
        closeDrawer() {
          set({ open: false });
        },
        toggleDrawer() {
          if (state.open) api.closeDrawer();
          else api.openDrawer();
        },
        async restoreDraft(entry) {
          return act('draft', async () => {
            const draftText = String(entry?.draft ?? '');
            if (draftText === '') { set({ status: '这条记录没有草稿' }); return; }
            const helper = helpers();
            const ok = typeof helper?.writeComposer === 'function' ? helper.writeComposer(draftText) : false;
            set({ status: ok ? '草稿已放入输入框' : '未找到输入框，请先打开一个会话来恢复' });
          });
        },
        async restoreQueue(entry) {
          return act('queue', async () => {
            const items = Array.isArray(entry?.queue) ? entry.queue : [];
            if (items.length === 0) { set({ status: '这条记录没有排队消息' }); return; }
            const helper = helpers();
            if (helper === null || typeof helper.queueRestore !== 'function') {
              set({ status: '宿主路由不可用，无法恢复队列' });
              return;
            }
            const sessionId = String(entry?.sessionKey || entry?.key || '');
            const restored = await helper.queueRestore(sessionId, items);
            set({
              status: restored.ok
                ? `已放回 ${restored.queued} 条排队消息${restored.failed ? `（${restored.failed} 条失败）` : ''}`
                : restored.error === 'session-not-live'
                  ? '会话未运行，队列保留待重试'
                  : '队列恢复失败：' + String(restored.error ?? 'unknown'),
            });
          });
        },
        async clearAll() {
          if (typeof window !== 'undefined' && typeof window.confirm === 'function'
            && window.confirm('确定清空全部队列日志？每条记录会先归档到历史快照（可在抽屉下方「历史快照」里恢复）。') !== true) return;
          return act('clear-all', async () => {
            const entries = state.entries.slice();
            for (const entry of entries) {
              const key = String(entry?.key ?? '');
              if (key === '') continue;
              const hasContent = String(entry?.draft ?? '').trim() !== '' || (Array.isArray(entry?.queue) && entry.queue.length > 0);
              try {
                if (hasContent) {
                  await jqRequest(JQ_PREFIX, { method: 'POST', body: JSON.stringify({ key, draft: entry.draft ?? '', queue: entry.queue ?? [], title: entry.title ?? '', path: entry.path ?? '', sessionKey: entry.sessionKey || (isHumanJournalEntry(entry) ? entry.key : '') }) });
                }
                await jqRequest(JQ_PREFIX, { method: 'POST', body: JSON.stringify({ key, draft: '', queue: [] }) });
              } catch { /* keep going */ }
            }
            set({ status: '已清空 ' + entries.length + ' 条记录（已归档到历史快照）' });
            await refresh();
          });
        },
        async clear(entry) {
          return act('clear', async () => {
            await jqRequest(JQ_PREFIX, { method: 'POST', body: JSON.stringify({ key: String(entry?.key ?? ''), draft: '', queue: [] }) });
            set({ status: '已清除这条记录' });
            await refresh();
          });
        },
      };
      return api;
    }

    let w2mJqStoreInstance = null;
    function w2mJqStore() {
      if (w2mJqStoreInstance === null) w2mJqStoreInstance = createQueueJournalStore();
      return w2mJqStoreInstance;
    }

    /** GPW 面板头部的队列日志按钮。 */
    function QueueJournalGpwButton({ t: _t }) {
      const store = w2mJqStore();
      const [snap, setSnap] = React.useState(() => store.snapshot());
      React.useEffect(() => {
        store.start();
        const unsubscribe = store.subscribe(() => setSnap(store.snapshot()));
        return unsubscribe;
      }, [store]);
      const label = snap.total > 0 ? '队列 ' + snap.total : '队列日志';
      const title = snap.total > 0 ? '队列日志：' + snap.total + ' 条保存的记录' + (snap.queued > 0 ? '，' + snap.queued + ' 条排队消息' : '') : '队列日志';
      return h('button', {
        key: 'queue-journal',
        type: 'button',
        className: 'w2mGpw_btn w2mJqGpwBtn',
        title,
        'data-tone': snap.total > 0 ? 'warn' : 'idle',
        onClick: () => store.openDrawer(),
      }, h('span', { key: 'dot', className: 'w2mGpw_dot', 'data-c': snap.total > 0 ? 'yellow' : 'green' }), label);
    }

    /** v3.2.7：GPW 待审批的倒计时文案（红=已暂停等待确认）。 */
    function gpwCountdownText(item, now = Date.now()) {
      const level = String(item?.level ?? item?.color ?? 'yellow');
      if (level === 'red') return '红色 · 已暂停，等待你确认';
      const deadline = Number(item?.deadline_at) || 0;
      const left = deadline > 0 ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0;
      if (level === 'yellow') return left > 0 ? '黄色 · ' + left + ' 秒后超时自动拒绝' : '黄色 · 等待你二次确认';
      const action = item?.ai?.action === 'deny' ? '拒绝' : '放行';
      if (left > 0) return level + ' · ' + left + ' 秒后自动' + (level === 'green' ? '放行' : action);
      return level + ' · 倒计时结束';
    }

    /**
     * v3.3.1：AI Token 设置 & 测试（GPW 智能分级）。
     * 状态用颜色徽标，测试结果按成功/失败着色，并展示模型原始回复片段，便于定位
     * unparseable-classification 这类失败。
     */
    function GpwAiSettings({ call, aiState, onChanged }) {
      const [draft, setDraft] = React.useState({
        provider: 'deepseek',
        model: 'deepseek-flash',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: '',
      });
      const [busy, setBusy] = React.useState('');
      const [feedback, setFeedback] = React.useState(null);
      const configured = aiState?.configured === true;
      const payload = () => {
        const out = {};
        const provider = String(draft.provider ?? '').trim();
        const model = String(draft.model ?? '').trim();
        const baseUrl = String(draft.baseUrl ?? '').trim();
        const apiKey = String(draft.apiKey ?? '').trim();
        if (provider !== '') out.provider = provider;
        if (model !== '') out.model = model;
        if (baseUrl !== '') out.baseUrl = baseUrl;
        if (apiKey !== '') out.apiKey = apiKey;
        return out;
      };
      const save = async () => {
        setBusy('save');
        setFeedback(null);
        try {
          const body = payload();
          if (body.apiKey === undefined) body.apiKey = '';
          const result = await call('/api/w2m/gpw/ai/config', { method: 'POST', body: JSON.stringify(body) });
          if (result.ok !== true) {
            setFeedback({ tone: 'err', text: '保存失败：' + String(result.error ?? result.body?.error ?? 'error') });
            return;
          }
          const persisted = result.body?.persisted;
          setFeedback({
            tone: 'ok',
            text: '已保存：' + String(result.body?.provider ?? '') + ' / ' + String(result.body?.model ?? '')
              + (persisted?.ok === false ? '（本次运行有效，未持久化：' + String(persisted.reason ?? '') + '）' : '')
              + (result.body?.source ? ' · 来源 ' + String(result.body.source) : ''),
          });
          setDraft((prev) => ({ ...prev, apiKey: '' }));
          if (typeof onChanged === 'function') await onChanged();
        } finally {
          setBusy('');
        }
      };
      const test = async () => {
        setBusy('test');
        setFeedback({ tone: 'info', text: '正在请求模型（可能需要几秒）…' });
        try {
          const result = await call('/api/w2m/gpw/ai/test', { method: 'POST', body: JSON.stringify(payload()) });
          if (result.ok !== true) {
            const raw = result.body?.raw;
            setFeedback({
              tone: 'err',
              text: '测试失败：' + String(result.error ?? result.body?.error ?? 'error')
                + (typeof raw === 'string' && raw !== '' ? ' · 模型原始返回：' + raw : ''),
            });
            return;
          }
          const body = result.body ?? {};
          setFeedback({
            tone: 'ok',
            level: String(body.level ?? ''),
            text: '测试通过：模型判为 ' + String(body.level ?? '?') + ' · ' + (String(body.action) === 'deny' ? '建议拒绝' : '建议允许')
              + (body.reason ? ' · ' + String(body.reason) : '')
              + (body.elapsed_ms !== undefined ? ' · ' + String(body.elapsed_ms) + 'ms' : '')
              + (body.repaired === true ? '（已自动修复格式）' : ''),
          });
          if (typeof onChanged === 'function') await onChanged();
        } finally {
          setBusy('');
        }
      };
      const input = (key, extra = {}) => h('input', {
        key,
        className: 'w2mAiInput',
        value: draft[key],
        ...extra,
        onChange: (event) => setDraft((prev) => ({ ...prev, [key]: event.target.value })),
      });
      return h('details', { className: 'w2mAiPanel', open: true }, [
        h('summary', { key: 'summary', className: 'w2mAiSummary' }, [
          h('span', { key: 't', className: 'w2mAiTitle' }, 'AI 智能分级（红/黄/蓝/绿）'),
          h('span', { key: 'chip', className: 'w2mAiChip', 'data-tone': configured ? 'ok' : 'warn' }, configured ? '已配置' : '未配置'),
        ]),
        h('div', { key: 'hint', className: 'w2mAiHint' }, configured
          ? '当前：' + String(aiState?.provider ?? '') + ' / ' + String(aiState?.model ?? '') + (aiState?.source ? ' · 来源 ' + String(aiState.source) : '') + ' · Token 只保存在本机'
          : '填入大模型 Token 后，GPW 待审批会按红/黄/蓝/绿分级并倒计时；Token 只保存在本机（DPAPI/钥匙串），默认复用决策中心 Key。'),
        h('div', { key: 'grid', className: 'w2mAiGrid' }, [
          h('label', { key: 'lp', className: 'w2mAiField' }, [h('span', { key: 'l', className: 'w2mAiLabel' }, 'provider'), input('provider', { placeholder: 'deepseek' })]),
          h('label', { key: 'lm', className: 'w2mAiField' }, [h('span', { key: 'l', className: 'w2mAiLabel' }, 'model'), input('model', { placeholder: 'deepseek-flash' })]),
          h('label', { key: 'lb', className: 'w2mAiField w2mAiFieldWide' }, [h('span', { key: 'l', className: 'w2mAiLabel' }, 'baseUrl'), input('baseUrl', { placeholder: 'https://api.deepseek.com/v1' })]),
          h('label', { key: 'lk', className: 'w2mAiField w2mAiFieldWide' }, [h('span', { key: 'l', className: 'w2mAiLabel' }, 'Token（保存后清空显示）'), input('apiKey', { type: 'password', placeholder: configured ? '已保存（重新填写可覆盖）' : '粘贴大模型 API Token' })]),
        ]),
        h('div', { key: 'actions', className: 'w2mAiActions' }, [
          h('button', { key: 'save', type: 'button', className: 'w2mAiBtn w2mAiBtnPrimary', disabled: busy !== '', onClick: () => void save() },
            busy === 'save' ? '保存中…' : '保存 Token'),
          h('button', { key: 'test', type: 'button', className: 'w2mAiBtn', disabled: busy !== '', onClick: () => void test() },
            busy === 'test' ? '测试中…' : '测试分级'),
          h('button', { key: 'refresh', type: 'button', className: 'w2mAiBtn', disabled: busy !== '', onClick: () => { if (typeof onChanged === 'function') void onChanged(); } }, '刷新状态'),
        ]),
        feedback === null ? null : h('div', { key: 'fb', className: 'w2mAiFeedback', 'data-tone': feedback.tone, role: 'status' }, [
          feedback.level ? h('span', { key: 'lv', className: 'w2mGpw_dot', 'data-c': feedback.level }) : null,
          h('span', { key: 'text' }, feedback.text),
        ]),
        h('div', { key: 'legend', className: 'w2mAiHint' }, '红：暂停并人工确认 · 黄：180 秒后执行 AI 推荐 · 蓝：30 秒后执行 AI 推荐 · 绿：3 秒默认放行'),
      ]);
    }

    function GpwPanel({ t, sessionId, onClose, inline }) {
      const [state, setState] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [manual, setManual] = React.useState('');
      const [badPath, setBadPath] = React.useState(null);
      const [expanded, setExpanded] = React.useState({});
      // v3.7.3: the sidebar row is opt-in. The host's global-panel pin state starts every
      // registered row pinned, which is exactly the default this control avoids.
      const [sidebarPinned, setSidebarPinned] = React.useState(() => w2mGpwSidebarPinned());
      const toggleSidebarPin = () => {
        const next = sidebarPinned !== true;
        setSidebarPinned(next);
        w2mSetGpwSidebarPinned(next);
      };
      // v3.2.6: Esc 关闭浮动面板（设置页内联渲染没有 onClose，不受影响）。
      React.useEffect(() => {
        if (inline === true || typeof onClose !== 'function') return undefined;
        const onKeyDown = (event) => { if (event.key === 'Escape') onClose(); };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
      }, [inline, onClose]);
      const call = React.useCallback(async (url, init) => {
        try {
          const response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json', ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }) }, ...init });
          let body = null;
          try { body = await response.json(); } catch { body = null; }
          if (response.status === 404) return { ok: false, routeMissing: true, error: 'GPW route missing' };
          if (response.ok !== true || body?.ok === false) return { ok: false, error: body?.error ?? ('HTTP ' + response.status) };
          return { ok: true, body };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }, []);
      const load = React.useCallback(async () => {
        const result = await call('/api/w2m/gpw/state', { method: 'GET' });
        if (result.ok) { setState(result.body); setError(null); } else setError(result.routeMissing ? t('gpwDisabled') : (result.error ?? 'error'));
      }, [call, t]);
      React.useEffect(() => {
        load();
        const timer = setInterval(() => { load(); }, 3000);
        return () => clearInterval(timer);
      }, [load]);
      const addFolder = async (list, path) => {
        setBusy(true);
        try {
          const result = await call('/api/w2m/gpw/folders', { method: 'POST', body: JSON.stringify({ action: 'add', list, path }) });
          if (result.ok !== true) { setBadPath(result.error ?? 'error'); return false; }
          setBadPath(null);
          await load();
          return true;
        } finally { setBusy(false); }
      };
      const addTyped = async (list) => {
        const ok = await addFolder(list, manual);
        if (ok === true) setManual('');
      };
      const removeFolder = async (list, path) => {
        setBusy(true);
        try { await call('/api/w2m/gpw/folders', { method: 'POST', body: JSON.stringify({ action: 'remove', list, path }) }); await load(); } finally { setBusy(false); }
      };
      const decide = async (id, decision) => {
        const entry = (Array.isArray(state?.pending) ? state.pending : []).find((item) => item?.id === id);
        if (decision === 'allow' && String(entry?.g_level ?? '') === 'G2'
          && typeof window !== 'undefined' && typeof window.confirm === 'function'
          && window.confirm('GPW-V2 黄色风险 G2：' + String(entry?.tool ?? 'tool') + '\n\n' + String(entry?.reason ?? '') + '\n\n确认允许本次？') !== true) return;
        setBusy(true);
        try { await call('/api/w2m/gpw/decide', { method: 'POST', body: JSON.stringify({ id, decision }) }); await load(); } finally { setBusy(false); }
      };
      const setMode = async (mode) => {
        setBusy(true);
        try { await call('/api/w2m/gpw/folders', { method: 'POST', body: JSON.stringify({ action: 'set-mode', mode }) }); await load(); } finally { setBusy(false); }
      };
      // v3.3.1: AI Token 设置与测试集中在 GpwAiSettings（带颜色状态/测试结果/原始回复提示）。

      /** v1.7.9: after a tamper report the signed lists are locked until the operator resets them. */
      const resetLists = async () => {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function' && window.confirm(t('gpwResetConfirm')) !== true) return;
        setBusy(true);
        try { await call('/api/w2m/gpw/reset', { method: 'POST', body: JSON.stringify({ confirm: 'reset' }) }); await load(); } finally { setBusy(false); }
      };
      /** v1.7.9: lists show three rows by default; the rest fold behind one toggle. */
      const foldItems = (items, key) => (expanded[key] === true ? items : items.slice(0, 3));
      const foldRow = (items, key) => (items.length <= 3 ? null : h('button', {
        key: 'fold-' + key,
        type: 'button',
        className: 'w2mGpw_btn',
        disabled: busy,
        onClick: () => setExpanded((prev) => ({ ...prev, [key]: prev[key] !== true })),
      }, expanded[key] === true ? t('gpwFold') : t('gpwMore', { count: items.length - 3 })));
      const allowWithFolder = async (item, list) => {
        if (typeof item?.folder !== 'string' || item.folder === '') return;
        const added = await addFolder(list, item.folder);
        if (added === true) await decide(item.id, list === 'whitelist' ? 'allow' : 'deny');
      };
      const folderList = (title, list) => {
        const items = Array.isArray(state?.folders?.[list]) ? state.folders[list] : [];
        return h('div', { key: list, className: 'w2mGpw_block' }, [
          h('div', { key: 'title', className: 'w2mGpw_title' }, title),
          ...foldItems(items, list).map((path) => h('div', { key: path, className: 'w2mGpw_row' }, [
            h('span', { key: 'p', className: 'w2mGpw_path', title: path }, path),
            h('button', { key: 'x', type: 'button', className: 'w2mGpw_small', disabled: busy, onClick: () => removeFolder(list, path) }, '×'),
          ])),
          foldRow(items, list),
        ]);
      };
      const recentAll = Array.isArray(state?.recent) ? state.recent : [];
      const recent = recentAll.filter((item) => item?.folder_in === null || item?.folder_in === undefined);
      const recentInLists = recentAll.filter((item) => item?.folder_in === 'whitelist' || item?.folder_in === 'blacklist');
      const [showRecentInLists, setShowRecentInLists] = React.useState(false);
      const pendingAll = Array.isArray(state?.pending) ? state.pending : [];
      // v1.8.1: an approval belongs to the conversation that raised it; another session must never show it.
      const pending = pendingAll.filter((item) => item?.session_id === null || item?.session_id === undefined || item?.session_id === sessionId);
      const isNovice = state?.mode === 'novice';
      return h('div', {
        className: inline === true ? 'w2mGpw_inline' : 'w2mGpw_overlay',
        role: 'dialog',
        'aria-label': t('gpwTitle'),
        onClick: (event) => {
          // 只有浮动面板有点击外部收起；卡片内部点击不冒泡关闭。
          if (inline !== true && event.target === event.currentTarget && typeof onClose === 'function') onClose();
        },
      }, [
        h('div', { key: 'card', className: 'w2mGpw_card' }, [
          h('div', { key: 'head', className: 'w2mGpw_head' }, [
            h('span', { key: 'title', className: 'w2mGpw_title' }, t('gpwTitle')),
            h(DecisionInboxButton, { key: 'inbox', t }),
            h(QueueJournalGpwButton, { key: 'queue-journal', t }),
            h('button', {
              key: 'pin',
              type: 'button',
              className: 'w2mGpw_btn',
              'data-w2m-gpw-sidebar-pin': sidebarPinned === true ? 'true' : 'false',
              title: sidebarPinned === true ? '从左侧边栏取消固定' : '固定到左侧边栏',
              onClick: toggleSidebarPin,
            }, sidebarPinned === true ? '已固定到左侧边栏' : '固定到左侧边栏'),
            h('button', { key: 'close', type: 'button', className: 'w2mGpw_close', onClick: onClose }, '×'),
          ]),
          error === null ? null : h('div', { key: 'err', className: 'w2mGpw_note' }, error),
          state?.tampered === true ? h('div', { key: 'tampered', className: 'w2mGpw_block' }, [
            h('div', { key: 't', className: 'w2mGpw_note' }, t('gpwTampered', { reason: state?.tampered_reason ?? '' })),
            h('div', { key: 'a', className: 'w2mGpw_actions' }, [
              h('button', { key: 'r', type: 'button', className: 'w2mGpw_btn', disabled: busy, onClick: resetLists }, t('gpwReset')),
            ]),
          ]) : null,
          h('div', { key: 'colours', className: 'w2mGpw_legend' }, (Array.isArray(state?.levels) && state.levels.length > 0 ? state.levels : ['green', 'blue', 'yellow', 'red']).map((colour) => h('span', { key: colour, className: 'w2mGpw_legendItem' }, [h('span', { key: 'd', className: 'w2mGpw_dot', 'data-c': colour }), String(state?.counters?.colors?.[colour] ?? 0)]))),
          h('div', { key: 'mode', className: 'w2mGpw_block' }, [
            h('div', { key: 't', className: 'w2mGpw_title' }, '模式'),
            h('div', { key: 'b', className: 'w2mGpw_actions' }, [
              h('button', { key: 'n', type: 'button', className: 'w2mGpw_btn', disabled: busy || isNovice === true, onClick: () => setMode('novice') }, '小白模式（默认：仅黑名单）'),
              h('button', { key: 'a', type: 'button', className: 'w2mGpw_btn', disabled: busy || state?.mode === 'advanced', onClick: () => setMode('advanced') }, '高级模式（黑白名单）'),
            ]),
            h('div', { key: 'h', className: 'w2mGpw_hint' }, isNovice === true ? '黑名单强制拒绝，其余放行；每 3 秒最多自动放行一次路径操作' : '白名单放行、黑名单拒绝、其余等待审批（10 秒无人应答自动放行）'),
          ]),
          h('div', { key: 'manual', className: 'w2mGpw_manual' }, [
            h('div', { key: 'label', className: 'w2mGpw_title' }, t('gpwManual')),
            h('input', {
              key: 'input',
              className: 'w2mGpw_input',
              value: manual,
              placeholder: t('gpwManualPlaceholder'),
              onChange: (event) => { setManual(event.target.value); setBadPath(null); },
              onKeyDown: (event) => { if (event.key === 'Enter' && manual.trim() !== '') addTyped('whitelist'); },
            }),
            h('div', { key: 'buttons', className: 'w2mGpw_actions' }, [
              isNovice === true ? null : h('button', { key: 'w', type: 'button', className: 'w2mGpw_btn', disabled: busy || manual.trim() === '', onClick: () => addTyped('whitelist') }, t('gpwAddWhiteShort')),
              h('button', { key: 'b', type: 'button', className: 'w2mGpw_btn', disabled: busy || manual.trim() === '', onClick: () => addTyped('blacklist') }, t('gpwAddBlackShort')),
            ]),
            badPath === null ? null : h('div', { key: 'bad', className: 'w2mGpw_note' }, t('gpwBadPath', { error: badPath })),
            h('div', { key: 'hint', className: 'w2mGpw_hint' }, t('gpwInputHint')),
          ]),
          isNovice === true ? null : folderList(t('gpwWhitelist'), 'whitelist'),
          isNovice === true ? h('div', { key: 'protected', className: 'w2mGpw_block' }, [
            h('div', { key: 't', className: 'w2mGpw_title' }, '默认保护文件夹（小白模式，强制拒绝）'),
            ...(Array.isArray(state?.protected_folders) ? state.protected_folders : []).map((path) => h('div', { key: path, className: 'w2mGpw_row' }, [h('span', { key: 'p', className: 'w2mGpw_path', title: path }, path)])),
          ]) : null,
          folderList(t('gpwBlacklist'), 'blacklist'),
          h('div', { key: 'recent', className: 'w2mGpw_block' }, [
            h('div', { key: 'title', className: 'w2mGpw_title' }, t('gpwRecent')),
            recent.length === 0 ? h('div', { key: 'none', className: 'w2mGpw_note' }, t('gpwRecentEmpty')) : null,
            ...recent.map((item, index) => h('div', { key: 'r' + index, className: 'w2mGpw_recent' }, [
              h('div', { key: 'r1', className: 'w2mGpw_row' }, [
                h('span', { key: 'd', className: 'w2mGpw_dot', 'data-c': item.color ?? 'green', title: item.decision }),
                h('span', { key: 't', className: 'w2mGpw_path', title: item.paths?.[0] ?? '' }, (item.folder ?? item.paths?.[0] ?? item.tool)),
              ]),
              item.folder === null || item.folder === undefined ? null : h('div', { key: 'r2', className: 'w2mGpw_actions' }, [
                isNovice === true ? null : h('button', { key: 'w', type: 'button', className: 'w2mGpw_btn', disabled: busy, onClick: () => addFolder('whitelist', item.folder) }, t('gpwAddWhiteShort')),
                h('button', { key: 'b', type: 'button', className: 'w2mGpw_btn', disabled: busy, onClick: () => addFolder('blacklist', item.folder) }, t('gpwAddBlackShort')),
              ]),
            ])),
            foldRow(recent, 'recent'),
          ]),
          recentInLists.length === 0 ? null : h('div', { key: 'recentInLists', className: 'w2mGpw_block' }, [
            h('button', { key: 'toggle', type: 'button', className: 'w2mGpw_btn', 'aria-expanded': showRecentInLists, onClick: () => setShowRecentInLists((value) => !value) }, (showRecentInLists ? '收起' : '展开') + ' · 已在名单中 ' + recentInLists.length + ' 条'),
            ...(showRecentInLists ? recentInLists.map((item, index) => h('div', { key: 'inlist' + index, className: 'w2mGpw_recent' }, [
              h('div', { key: 'r1', className: 'w2mGpw_row' }, [
                h('span', { key: 'd', className: 'w2mGpw_dot', 'data-c': item.color ?? 'green' }),
                h('span', { key: 't', className: 'w2mGpw_path' }, (item.folder ?? '') + ' · 已加入' + (item.folder_in === 'whitelist' ? '白名单' : '黑名单')),
              ]),
            ])) : []),
          ]),
          h(DecisionCenterSection, { key: 'decision-center' }),
          h(GpwAiSettings, { key: 'gpw-ai', call, aiState: state?.ai ?? null, onChanged: load }),
          pending.length === 0 ? null : h('div', { key: 'pending', className: 'w2mGpw_block' }, [
            h('div', { key: 'title', className: 'w2mGpw_title' }, t('gpwPending')),
            ...pending.map((item) => h('div', { key: item.id, className: 'w2mGpw_recent' }, [
              h('div', { key: 'p1', className: 'w2mGpw_path' }, [h('span', { key: 'c', className: 'w2mGpw_dot', 'data-c': item.level ?? item.color ?? 'yellow' }), item.tool + ' · ' + (item.reason ?? '')]),
              h('div', { key: 'pcount', className: 'w2mGpwCountdown' }, gpwCountdownText(item)),
              item.ai?.reason ? h('div', { key: 'pair', className: 'w2mGpwAiReason' }, 'AI：' + (item.ai.action === 'deny' ? '建议拒绝' : '建议允许') + ' · ' + String(item.ai.reason ?? '')) : null,
              ...(Array.isArray(item.paths) ? item.paths.slice(0, 3).map((p, i) => h('div', { key: 'p' + i, className: 'w2mGpw_path' }, p)) : []),
              h('div', { key: 'p2', className: 'w2mGpw_actions' }, [
                h('button', { key: 'a', type: 'button', className: 'w2mGpw_btn', disabled: busy, onClick: () => decide(item.id, 'allow') }, t('gpwAllowOnce')),
                h('button', { key: 'd', type: 'button', className: 'w2mGpw_btn', disabled: busy, onClick: () => decide(item.id, 'deny') }, t('gpwDenyOnce')),
                item.folder === null || item.folder === undefined ? null : h('button', { key: 'aw', type: 'button', className: 'w2mGpw_btn', disabled: busy, onClick: () => allowWithFolder(item, 'whitelist') }, t('gpwAddWhiteAllow')),
                item.folder === null || item.folder === undefined ? null : h('button', { key: 'ab', type: 'button', className: 'w2mGpw_btn', disabled: busy, onClick: () => allowWithFolder(item, 'blacklist') }, t('gpwAddBlackDeny')),
              ]),
            ])),
          ]),
        ]),
      ]);
    }

    /**
     * 决策中心（v3.0.0，移植自 dsh-Fang 的决策收件箱）：GPW 设置页与 GPW 浮标渲染同一个面板。
     *
     * 数据面就是本包自己的 `/api/w2m/decisions*`（见 src/decision-center/routes.mjs）：4 秒轮询，
     * 红票置顶、黄/蓝展开、绿/灰默认折叠；解决/放弃/批量都走服务层，UI 不猜状态。
     * AI 建议只做「推荐」，不替人做决定。
     */
    function DecisionCenterSection() {
      const LEVELS = [
        ['red', '紧急决策', '会阻塞 Agent'],
        ['yellow', '建议决策', '影响方向/进度'],
        ['blue', '日常建议', '可按推荐处理'],
        ['green', '通知与汇报', '默认折叠'],
        ['gray', '已归档 / 过期', '只读'],
      ];
      const [state, setState] = React.useState({ status: 'loading', items: [], error: '', busy: '', ai: null, advice: {}, collapsed: { green: true, gray: true }, open: true });
      const load = React.useCallback(async () => {
        try {
          const [listResponse, aiResponse] = await Promise.all([
            fetch('/api/w2m/decisions?includeArchived=1', { credentials: 'same-origin' }),
            fetch('/api/w2m/decisions/ai', { credentials: 'same-origin' }).catch(() => null),
          ]);
          if (!listResponse.ok) {
            setState((prev) => ({ ...prev, status: listResponse.status === 404 ? 'absent' : 'error', error: 'HTTP ' + listResponse.status }));
            return;
          }
          const body = await listResponse.json();
          const aiBody = aiResponse !== null && aiResponse.ok ? await aiResponse.json() : null;
          setState((prev) => ({
            ...prev,
            status: 'ready',
            items: Array.isArray(body?.items) ? body.items : [],
            error: '',
            ai: aiBody,
          }));
        } catch (error) {
          setState((prev) => ({ ...prev, status: 'error', error: String(error?.message ?? error) }));
        }
      }, []);
      React.useEffect(() => {
        let alive = true;
        void load();
        const timer = setInterval(() => { if (alive) void load(); }, 4000);
        return () => { alive = false; clearInterval(timer); };
      }, [load]);
      const post = async (path, body) => {
        const response = await fetch(path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok || payload?.ok === false) throw new Error(payload?.error ?? 'HTTP ' + response.status);
        return payload;
      };
      const act = async (kind, ticket, option) => {
        setState((prev) => ({ ...prev, busy: ticket.id, error: '' }));
        try {
          await post('/api/w2m/decisions/' + kind, kind === 'resolve'
            ? { id: ticket.id, option, by: 'w2m-gpw' }
            : { id: ticket.id, by: 'w2m-gpw' });
        } catch (error) {
          setState((prev) => ({ ...prev, error: String(error?.message ?? error) }));
        } finally {
          setState((prev) => ({ ...prev, busy: '' }));
          await load();
        }
      };
      const advise = async (ticket) => {
        setState((prev) => ({ ...prev, busy: 'ai:' + ticket.id, error: '' }));
        try {
          const payload = await post('/api/w2m/decisions/ai/advise', { id: ticket.id });
          const text = payload?.advice?.text ?? payload?.advice ?? payload?.ticket?.advice ?? '（无建议文本）';
          setState((prev) => ({ ...prev, advice: { ...prev.advice, [ticket.id]: typeof text === 'string' ? text : JSON.stringify(text) } }));
        } catch (error) {
          setState((prev) => ({ ...prev, error: String(error?.message ?? error) }));
        } finally {
          setState((prev) => ({ ...prev, busy: '' }));
        }
      };
      const toggle = (level) => setState((prev) => ({ ...prev, collapsed: { ...prev.collapsed, [level]: !prev.collapsed[level] } }));
      const pending = state.items.filter((item) => item.status === 'pending');
      const title = '决策中心' + (pending.length > 0 ? ' · ' + pending.length + ' 待处理' : '');
      const ticketRow = (ticket) => {
        const options = Array.isArray(ticket.options) ? ticket.options : [];
        return h('div', { key: ticket.id, className: 'w2mDc_ticket' }, [
          h('div', { key: 'head', className: 'w2mDc_head' }, [
            h('span', { key: 'dot', className: 'w2mGpw_dot', 'data-c': ticket.level ?? 'blue' }),
            h('span', { key: 'title', className: 'w2mDc_title', title: ticket.title ?? '' }, ticket.title ?? '(未命名)'),
            h('span', { key: 'meta', className: 'w2mDc_meta' }, (ticket.source?.agentRole ?? ticket.sourceRole ?? '') + (ticket.status !== 'pending' ? ' · ' + ticket.status : '')),
          ]),
          ticket.context ? h('div', { key: 'ctx', className: 'w2mDc_context' }, String(ticket.context)) : null,
          h('div', { key: 'actions', className: 'w2mDc_actions' }, [
            ...options.slice(0, 4).map((option) => h('button', {
              key: 'opt:' + option.value,
              type: 'button',
              className: 'w2mGpw_btn',
              disabled: state.busy !== '' || ticket.status !== 'pending',
              onClick: () => void act('resolve', ticket, option.value),
            }, option.label ?? option.value)),
            ticket.status === 'pending' ? h('button', {
              key: 'ai',
              type: 'button',
              className: 'w2mGpw_btn',
              disabled: state.busy !== '',
              onClick: () => void advise(ticket),
            }, 'AI 建议') : null,
            ticket.status === 'pending' ? h('button', {
              key: 'abandon',
              type: 'button',
              className: 'w2mGpw_btn',
              disabled: state.busy !== '' || options.length > 0,
              onClick: () => void act('abandon', ticket),
            }, '放弃') : null,
          ]),
          state.advice[ticket.id] ? h('div', { key: 'advice', className: 'w2mDc_advice' }, state.advice[ticket.id]) : null,
        ]);
      };
      if (state.status === 'absent') {
        return h('div', { className: 'w2mGpw_block' }, [
          h('div', { key: 't', className: 'w2mGpw_title' }, '决策中心'),
          h('div', { key: 'h', className: 'w2mGpw_hint' }, '决策中心插件未启用：在 profile 的 dsh.profile.bundles 或 patch 中启用 @twinsearth/w2m-dsh-plugin/decision-center'),
        ]);
      }
      return h('div', { className: 'w2mGpw_block' }, [
        h('div', { key: 'head', className: 'w2mGpw_row' }, [
          h('span', { key: 't', className: 'w2mGpw_title' }, title),
          h('button', { key: 'toggle', type: 'button', className: 'w2mGpw_btn', onClick: () => setState((prev) => ({ ...prev, open: !prev.open })) }, state.open ? '收起' : '展开'),
          h('button', { key: 'reload', type: 'button', className: 'w2mGpw_btn', onClick: () => void load() }, '刷新'),
        ]),
        state.error !== '' ? h('div', { key: 'error', className: 'w2mGpw_note' }, '决策中心不可用：' + state.error) : null,
        state.status === 'loading' ? h('div', { key: 'loading', className: 'w2mGpw_hint' }, '正在读取决策队列…') : null,
        state.open ? h('div', { key: 'levels' }, LEVELS.map(([level, label, hint]) => {
          const tickets = state.items.filter((item) => (item.level ?? 'blue') === level && (level === 'gray' ? item.status !== 'pending' : true));
          if (tickets.length === 0) return null;
          const collapsed = state.collapsed[level] === true;
          return h('div', { key: level, className: 'w2mDc_level' }, [
            h('div', { key: 'h', className: 'w2mGpw_row' }, [
              h('span', { key: 'dot', className: 'w2mGpw_dot', 'data-c': level }),
              h('span', { key: 'label', className: 'w2mGpw_title' }, label + ' · ' + tickets.length),
              h('span', { key: 'hint', className: 'w2mGpw_hint' }, hint),
              h('button', { key: 'fold', type: 'button', className: 'w2mGpw_small', onClick: () => toggle(level) }, collapsed ? '＋' : '－'),
            ]),
            collapsed ? null : h('div', { key: 'list', className: 'w2mDc_level' }, tickets.map(ticketRow)),
          ]);
        })) : null,
      ]);
    }

    /**
     * 队列日志（v3.1.0，移植自 @twinsearth/dsh-fang-queue-journal 0.1.5）。
     *
     * 草稿/队列的持久化镜像是宿主服务 `/api/w2m/composer/journal*`（见 src/queue-journal/index.mjs）；
     * 恢复必须由用户显式点击，本模块自身从不发送消息。Fang 的独立模块入口在这里展开成同一个客户端
     * bundle 内的工厂函数，React 与 h 复用外层。
     */
    function createQueueJournalModule() {

    const DEBOUNCE_MS = 250
    // v3.6.1：插槽候选链只在这里改（顺序即优先级）。全部候选都失败才降级到 sidebar.panellist。
    const JQ_CHIP_SLOT_CANDIDATES = ['conversation.input.left', 'conversation.composer.dock']
    const JQ_OVERLAY_SLOT_CANDIDATES = ['shell.overlay', 'shell.bottom']
    const JQ_FALLBACK_SLOT = 'sidebar.panellist'
    const JQ_TESTED_DSH_RANGE = '>=0.2.2-rc.1 <0.5.0'

    /**
     * v3.6.0 诊断：主插槽都接受才是 `slotted`；DSH 版本在测试范围外是 `unverified`（仍渲染，只警告）；
     * 任一主面失败是 `fallback` + `sidebar.panellist` 降级面；`slotAttempts` 记录每个候选。从不静默。
     */
    const diagnostics = { status: 'disabled', surface: null, reasons: [], slotAttempts: [], dshVersion: null, checkedAt: new Date().toISOString() }
    const diagnosticListeners = new Set()
    let activeSlots = null
    let sidebarFallbackRegistered = false
    let fallbackDisposer = null
    let activeQueueInput = null
    let domFallbackWarned = false

    function diagnostic() {
      return { ...diagnostics, reasons: diagnostics.reasons.slice(), slotAttempts: diagnostics.slotAttempts.map((attempt) => ({ ...attempt })) }
    }

    function addReason(reason) {
      const value = String(reason ?? '')
      if (value !== '' && !diagnostics.reasons.includes(value)) diagnostics.reasons.push(value)
    }

    /** 升级检查读取的唯一对象：`window.__W2M_QUEUE_JOURNAL__`。 */
    function publishDiagnostics() {
      diagnostics.checkedAt = new Date().toISOString()
      const published = diagnostic()
      try { if (typeof window !== 'undefined') window.__W2M_QUEUE_JOURNAL__ = published } catch { /* the page is the only observer */ }
      for (const listener of [...diagnosticListeners]) {
        try { listener() } catch { /* a listener cannot break the surface */ }
      }
      return published
    }

    function warnDomFallbackOnce(reason) {
      if (domFallbackWarned) return
      domFallbackWarned = true
      try { window.console?.warn?.('[w2m-queue-journal] the DSH slot props are missing; using the DOM composer fallback', reason) } catch { /* no console */ }
    }

    /** 版本来自页面启动图 `window.__DSH_BOOT__.release.version`（DSH 客户端模块系统写入的 WebBootGraph）；读不到才退回 modules 服务。 */
    function jqDshVersion(ctx) {
      const boot = String((typeof window !== 'undefined' ? window.__DSH_BOOT__?.release?.version : '') ?? '').trim()
      if (boot !== '') return boot
      try {
        const modules = typeof ctx?.get === 'function' ? ctx.get('modules') : undefined
        return String(modules?.manifest?.release?.version ?? modules?.release?.version ?? '').trim() || null
      } catch { return null }
    }

    function jqSemver(version) {
      const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(version ?? '').trim())
      if (match === null) return null
      return { nums: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? null }
    }

    function jqSemverCompare(left, right) {
      for (let index = 0; index < 3; index += 1) {
        if (left.nums[index] !== right.nums[index]) return left.nums[index] < right.nums[index] ? -1 : 1
      }
      if (left.pre === right.pre) return 0
      if (left.pre === null) return 1
      if (right.pre === null) return -1
      return left.pre < right.pre ? -1 : 1
    }

    /** 兼容范围：>=0.2.2-rc.1 <0.5.0（含 DSH 0.4.0-rc.1）；范围外只警告，不撤掉已经工作的主面。 */
    function jqDshSupported(version) {
      const parsed = jqSemver(version)
      if (parsed === null) return false
      return jqSemverCompare(parsed, jqSemver('0.2.2-rc.1')) >= 0 && jqSemverCompare(parsed, jqSemver('0.5.0')) < 0
    }

    let versionWarned = false
    /** v3.6.1：范围外只告警一次并继续渲染——`unverified` 是警告，不是卸载理由。 */
    function warnVersionOnce(version) {
      if (versionWarned) return
      versionWarned = true
      try { window.console?.warn?.('[w2m-queue-journal] DSH ' + String(version) + ' is outside the tested range ' + JQ_TESTED_DSH_RANGE + '; rendering unverified') } catch { /* no console */ }
    }

    /** 从 URL 里尝试取会话 id（兼容多种路由形态）。 */
    function sessionKeyFromUrl() {
      const hash = String(location.hash || '').replace(/^#/, '')
      const fromHash = /sessions?\/([^/?#]+)/.exec(hash)
      const fromPath = /sessions?\/([^/?#]+)/.exec(location.pathname)
      const q = new URLSearchParams(location.search).get('session') || new URLSearchParams(location.search).get('sessionId')
      return String(q || fromHash?.[1] || fromPath?.[1] || '').slice(0, 200)
    }

    /** 从 DOM 上找宿主暴露的会话 id（DSH 可能在容器上打 data 属性）。 */
    function sessionKeyFromDom() {
      const selectors = ['[data-session-id]', '[data-sessionid]', '[data-current-session]', '[data-active-session]']
      for (const selector of selectors) {
        const el = document.querySelector(selector)
        const _value = el?.getAttribute(selector.replace(/[[\]]/g, '').split('=')[0]) || ''
        const attr = selector.slice(1, -1)
        const v = el?.getAttribute(attr)
        if (v) return String(v).slice(0, 200)
      }
      return ''
    }

    /** 本页实例键：sessionStorage 里稳定存在，避免多会话挤在同一个 key。 */
    function instanceKey() {
      try {
        const cached = sessionStorage.getItem('fang-queue-journal-instance')
        if (cached) return cached
        const generated = 'page:' + Math.random().toString(36).slice(2, 10) + ':' + Date.now().toString(36)
        sessionStorage.setItem('fang-queue-journal-instance', generated)
        return generated
      } catch { return 'page:unknown' }
    }

    let activeKey = ''
    function resolveKey() {
      // 优先级：DOM > URL > 本页实例键（绝不使用 "/"）
      const fromUrl = sessionKeyFromUrl()
      const fromDom = sessionKeyFromDom()
      const key = String(fromDom || fromUrl || instanceKey())
      activeKey = key === '/' || key === '' ? instanceKey() : key
      return activeKey
    }

    /** v3.2.6：只有真实会话键才写入队列日志；page:/空/“/”这类实例键会制造垃圾记录。 */
    function validSessionKey(key) {
      const value = String(key ?? '').trim()
      if (value === '' || value === '/') return false
      if (value.startsWith('page:')) return false
      return true
    }

    async function fangToken() { return 'w2m-same-origin' }

    async function journalRequest(method, entry, keyOverride) {
      const token = await fangToken()
      if (!token) return null
      const key = keyOverride || resolveKey()
      const res = await fetch(method === 'POST' ? '/api/w2m/composer/journal' : '/api/w2m/composer/journal?key=' + encodeURIComponent(key), {
        method,
        headers: { 'content-type': 'application/json', 'x-fang-auth': token },
        body: method === 'POST'
          ? JSON.stringify({ key, sessionKey: key, path: location.hash || location.pathname, ...entry })
          : undefined,
      })
      if (!res.ok) return null
      try { return await res.json() } catch { return null }
    }

    async function journalHistory(limit = 10) {
      const token = await fangToken()
      if (!token) return []
      try {
        const res = await fetch('/api/w2m/composer/journal/history?limit=' + Number(limit) + '&sessionKey=' + encodeURIComponent(resolveKey()), {
          headers: { accept: 'application/json', 'x-fang-auth': token },
        })
        if (!res.ok) return []
        const body = await res.json()
        return Array.isArray(body?.items) ? body.items : []
      } catch { return [] }
    }

    async function queueRestore(sessionId, items) {
      const token = await fangToken()
      if (!token) return { ok: false, error: 'auth-unavailable' }
      const res = await fetch('/api/w2m/composer/queue', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-fang-auth': token },
        body: JSON.stringify({
          sessionId,
          items: items.slice(0, 100).map((item) => ({ text: String(item?.text ?? '').slice(0, 4000) })),
        }),
      })
      let body = null
      try { body = await res.json() } catch { /* non-json */ }
      if (!res.ok) return { ok: false, error: body?.error || 'http-' + res.status, detail: body?.detail || '' }
      return { ok: true, queued: Number(body?.queued) || 0, failed: Number(body?.failed) || 0 }
    }

    function findComposer() {
      const nodes = [...document.querySelectorAll('textarea, [contenteditable="true"]')]
        .filter((el) => {
          if (el.closest?.('[data-fang-entry]')) return false
          const r = el.getBoundingClientRect()
          return r.width > 80 && r.height > 16
        })
      return nodes.sort((a, b) => {
        const ra = a.getBoundingClientRect()
        const rb = b.getBoundingClientRect()
        return (rb.width * rb.height) - (ra.width * ra.height)
      })[0] || null
    }

    function readComposer(el) {
      if (!el) return ''
      return el.tagName === 'TEXTAREA' ? String(el.value || '') : String(el.innerText || '')
    }

    function writeComposer(text) {
      const el = findComposer()
      if (!el) return false
      el.focus()
      if (el.tagName === 'TEXTAREA') {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        if (setter) setter.call(el, text)
        else el.value = text
        el.dispatchEvent(new Event('input', { bubbles: true }))
      } else {
        try {
          document.execCommand('selectAll', false, null)
          document.execCommand('insertText', false, text)
        } catch { /* fall back */ }
        if (!String(el.innerText || '').includes(text.slice(0, 20))) {
          el.textContent = text
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
        }
      }
      el.focus()
      return true
    }

    /**
     * v3.6.0：恢复草稿走插槽的 `inputActions.setDraft` 桥。DOM 输入框只是兼容分支——一旦用到就写进
     * 诊断（`dom-composer-fallback:draft-write`）并打一次 `console.warn`。
     */
    function setDraft(text) {
      const value = String(text ?? '')
      const actions = activeQueueInput
      if (actions !== null && typeof actions.setDraft === 'function') {
        try { actions.setDraft(value); return true } catch { /* fall through to the DOM */ }
      }
      addReason('dom-composer-fallback:draft-write')
      warnDomFallbackOnce('draft-write')
      const written = writeComposer(value)
      if (written) publishDiagnostics()
      return written
    }

    /** `useInput` 的队列条目是 `UserMessage`（content parts），不是扁平的 `text` 字段。 */
    function queueTextOf(item) {
      if (typeof item?.text === 'string') return item.text
      if (typeof item?.content === 'string') return item.content
      if (!Array.isArray(item?.content)) return ''
      return item.content.map((part) => (typeof part === 'string' ? part : String(part?.text ?? ''))).join('\n')
    }

    function queueFromSlot(queue) {
      return (Array.isArray(queue) ? queue : [])
        .map((item) => ({ text: queueTextOf(item).slice(0, 4000), at: Number(item?.at) || Date.now() }))
        .filter((item) => item.text.trim() !== '')
        .slice(-100)
    }

    const QUEUE_COUNT_RE = /(\d+)\s*(条排队消息|queued messages|件のキュー済みメッセージ|mensagens na fila|messages en file d'attente|nachrichten in der warteschlange|сообщения в очереди|mensajes en cola|mensagens na fila)/i
    const QUEUE_ACTION_LABELS = /^(插话发送|编辑排队消息|删除排队消息|保存排队消息|取消编辑|发送中…|排队消息图片|queued message image|edit queued message|remove queued message|save queued message|cancel edit|sending…|steer)$/i

    /** 从 QueueDock 行里去掉操作按钮，只留消息正文。 */
    function queueRowText(row) {
      try {
        const clone = row.cloneNode(true)
        for (const node of clone.querySelectorAll('button, [role="button"]')) node.remove()
        const lines = String(clone.innerText || clone.textContent || '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !QUEUE_ACTION_LABELS.test(line))
        return lines.join(' ').trim()
      } catch { return '' }
    }

    /**
     * DSH QueueDock 的 CSS 是 hashed class（F07MqG_*），不能靠 class*=queue。
     * 以 header 的“N 条排队消息”文案定位，再通过 aria-controls 找到列表。
     */
    function scanQueueDock() {
      const out = []
      const seen = new Set()
      const pushText = (text) => {
        const value = String(text || '').trim()
        if (!value || value.length > 4000 || seen.has(value)) return
        seen.add(value)
        out.push({ text: value, at: Date.now() })
      }
      const docks = [...document.querySelectorAll('[data-queue-dock]')].filter((dock) => !dock.closest('[data-w2m-queue-ui]'))
      for (const dock of docks) {
        for (const row of dock.querySelectorAll('li')) {
          if (row.closest('[data-w2m-queue-ui]')) continue
          pushText(queueRowText(row))
        }
      }
      if (docks.length > 0) return out

      const headers = [...document.querySelectorAll('button[aria-controls], [role="button"][aria-controls]')]
        .filter((el) => QUEUE_COUNT_RE.test(String(el.textContent || '')))
      for (const header of headers) {
        const listId = header.getAttribute('aria-controls')
        const list = (listId ? document.getElementById(listId) : null) || header.parentElement?.querySelector('ul')
        if (!list) continue
        for (const row of list.querySelectorAll('li')) pushText(queueRowText(row))
      }
      return out
    }

    function scanQueue() {
      const found = scanQueueDock()
      if (found.length > 0) return found.slice(-100)
      // v3.2.6: 只信官方 [data-queue-dock]。以前这里会扫描任何 class/aria 里带 queue/pending 的元素，
      // 把本插件抽屉、对话正文、工具输出的 innerText 当成“排队消息”存进日志。没有官方 dock = 没有队列。
      return []
    }

    /** v3.6.1：store 快照 + 订阅，chip / drawer / 降级面共用一个 hook（React hook 调用序稳定）。 */
    function useJqStore() {
      const store = w2mJqStore()
      const [snap, setSnap] = React.useState(() => store.snapshot())
      React.useEffect(() => { store.start(); return store.subscribe(() => setSnap(store.snapshot())) }, [store])
      return [store, snap]
    }

    /**
     * v3.6.0：composer 工具行左侧的常驻 chip（`conversation.input.left`）。它从插槽标准 props 的
     * `useInput` 读草稿/队列，从 `inputActions` 恢复；不再向 `document.body` 追加任何节点。
     */
    function QueueJournalChip(props) {
      const [store, snap] = useJqStore()
      const sessionId = String(props?.sessionId ?? '')
      const input = typeof props?.useInput === 'function' ? props.useInput((state) => state) : undefined
      const [, bumpDiagnostics] = React.useState(0)

      React.useEffect(() => {
        const listener = () => bumpDiagnostics((value) => value + 1)
        diagnosticListeners.add(listener)
        return () => { diagnosticListeners.delete(listener) }
      }, [])

      React.useEffect(() => {
        const actions = props?.inputActions
        if (actions !== undefined && typeof actions.setDraft === 'function') { activeQueueInput = actions; return () => { if (activeQueueInput === actions) activeQueueInput = null } }
        enterQueueJournalFallback('input-actions-missing')
        return undefined
      }, [props?.inputActions])

      React.useEffect(() => {
        const hasSlotInput = input !== null && typeof input === 'object'
        const draft = hasSlotInput ? String(input.draft ?? '') : readComposer(findComposer())
        const queue = hasSlotInput ? queueFromSlot(input.queue) : scanQueue()
        if (!hasSlotInput) {
          addReason('dom-composer-fallback:draft-read')
          addReason('dom-composer-fallback:queue-read')
          warnDomFallbackOnce('draft-read')
          publishDiagnostics()
        }
        scheduleSave(sessionId, draft, queue)
      }, [sessionId, input?.draft, input?.queue])

      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const flush = () => { if (saveTimer !== null) { clearTimeout(saveTimer); saveTimer = null } void commitSave() }
        window.addEventListener('pagehide', flush)
        return () => window.removeEventListener('pagehide', flush)
      }, [])

      const tone = snap.total === 0 ? 'idle' : snap.total <= 30 ? 'blue' : snap.total <= 50 ? 'yellow' : 'red'
      return h('button', {
        type: 'button',
        className: 'w2mJqChip',
        'data-w2m-jq-chip': 'primary',
        'data-w2m-jq-status': diagnostics.status,
        'data-tone': tone,
        title: '队列日志：未发送的草稿与排队消息' + (diagnostics.status === 'unverified' ? '（DSH ' + String(diagnostics.dshVersion ?? '未知版本') + ' 未在测试范围）' : ''),
        'aria-label': '队列日志',
        onClick: () => store.toggleDrawer(),
      }, [
        h('span', { key: 'icon', className: 'w2mJqChipIcon', 'aria-hidden': 'true' }, '☰'),
        h('span', { key: 'label' }, snap.total > 0 ? '队列 ' + snap.total : '队列日志'),
        snap.total > 0 ? h('span', { key: 'count', className: 'w2mJqChipCount' }, String(snap.total)) : null,
      ])
    }

    /** `shell.overlay`（候选 `shell.bottom`）：抽屉只在打开时存在。 */
    function QueueJournalOverlay() {
      const [store, snap] = useJqStore()
      return h(QueueJournalDrawerBody, { store, snap, portal: true })
    }

    function jqEntryCard(store, entry) {
      const state = store.state ?? {}
      const busy = state.busy !== ''
      const draftText = String(entry?.draft ?? '').trim()
      const queue = Array.isArray(entry?.queue) ? entry.queue : []
      const title = sessionTitleForEntry(entry, store.state.sessions) || '未知会话'
      const updated = String(entry?.updatedAt ?? '').replace('T', ' ').slice(0, 16)
      return h('div', {
        key: String(entry?.key ?? title),
        className: 'w2mJqEntry',
        'data-w2m-jq-entry': String(entry?.key ?? ''),
      }, [
        h('div', { key: 'head', className: 'w2mJqEntryHead' }, [
          h('span', { key: 'name', className: 'w2mJqEntryKey', title }, title),
          h('span', { key: 'time', className: 'w2mJqEntryTime' }, updated),
        ]),
        draftText === '' ? null : h('div', { key: 'draft', className: 'w2mJqDraft', title: draftText }, '草稿：' + (draftText.length > 140 ? draftText.slice(0, 137) + '…' : draftText)),
        queue.length === 0 ? null : h('div', { key: 'summary', className: 'w2mJqQueueSummary' }, '排队消息：' + queue.length + ' 条'),
        queue.length === 0 ? null : h('div', { key: 'queue', className: 'w2mJqQueueList' }, queue.slice(0, 8).map((item, index) => {
          const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim()
          return h('div', { key: 'q' + index, className: 'w2mJqQueueRow', title: text }, String(index + 1) + '. ' + (text.length > 120 ? text.slice(0, 117) + '…' : text))
        })),
        h('div', { key: 'actions', className: 'w2mDcActions' }, [
          h('button', {
            key: 'draft', type: 'button', className: 'w2mDcBtn w2mDcBtnPrimary', disabled: busy || draftText === '',
            'data-w2m-jq-restore-draft': String(entry?.sessionKey || entry?.key || ''),
            onClick: () => { void store.restoreDraft(entry) },
          }, '恢复草稿'),
          h('button', {
            key: 'queue', type: 'button', className: 'w2mDcBtn', disabled: busy || queue.length === 0,
            onClick: () => { void store.restoreQueue(entry) },
          }, '恢复队列'),
          h('button', {
            key: 'clear', type: 'button', className: 'w2mDcBtn w2mDcBtnDanger', disabled: busy,
            onClick: () => { void store.clear(entry) },
          }, '清除'),
        ]),
      ])
    }

    /** 抽屉主体是 (store, snap) 的纯函数：测试不需要浏览器就能渲染它。 */
    function QueueJournalDrawerBody({ store, snap, portal }) {
      if (snap?.open !== true) return null
      const state = store.state ?? {}
      const isHuman = (entry) => isHumanJournalEntry(entry)
      const all = Array.isArray(state.entries) ? state.entries : []
      const humanEntries = all.filter((entry) => isHuman(entry) && jqHasContent(entry))
      const clientAll = all.filter((entry) => !isHuman(entry))
      const clientEntries = clientAll.filter((entry) => jqHasContent(entry))
      const status = diagnostics.status
      const children = []
      if (humanEntries.length === 0 && clientAll.length === 0) {
        children.push(h('div', { key: 'empty', className: 'w2mDcEmpty' }, snap?.loading === true ? '正在读取队列日志…' : '队列日志是空的：输入框里的草稿与排队消息会自动保存到这里（重启/崩溃后可恢复）。'))
      } else {
        children.push(h('div', { key: 'human-head', className: 'w2mJqSectionHead' }, '人类输入 · ' + humanEntries.length + ' 条'))
        for (const entry of humanEntries) children.push(jqEntryCard(store, entry))
        if (humanEntries.length === 0) children.push(h('div', { key: 'human-empty', className: 'w2mJqSectionNote' }, '当前没有人类输入记录。'))
        if (clientAll.length > 0) {
          const hidden = clientAll.length - clientEntries.length
          children.push(h('details', { key: 'machine', className: 'w2mJqClientFold' }, [
            h('summary', { key: 'summary', className: 'w2mJqClientFoldSummary' }, '机器生成 · ' + clientAll.length + ' 条（默认折叠' + (hidden > 0 ? '，' + hidden + ' 条空记录已隐藏' : '') + '）'),
            h('div', { key: 'body', className: 'w2mJqClientFoldBody' }, clientEntries.length === 0
              ? [h('div', { key: 'empty', className: 'w2mJqSectionNote' }, '这些记录没有草稿或排队内容。')]
              : clientEntries.map((entry) => jqEntryCard(store, entry))),
          ]))
        }
      }
      const history = Array.isArray(state.history) ? state.history.slice(0, 12) : []
      if (history.length > 0) {
        children.push(h('details', { key: 'history', className: 'w2mJqHistoryFold' }, [
          h('summary', { key: 'summary', className: 'w2mJqHistorySummary' }, '历史快照 · ' + history.length + ' 条（可恢复）'),
          h('div', { key: 'list', className: 'w2mJqHistoryList' }, history.map((item, index) => {
            const queue = Array.isArray(item?.queue) ? item.queue : []
            const draft = String(item?.draft ?? '')
            const when = String(item?.updatedAt ?? '').replace('T', ' ').slice(0, 16)
            return h('div', { key: 'h' + index, className: 'w2mJqHistoryRow' }, [
              h('span', { key: 'meta', className: 'w2mJqHistoryMeta' }, when + ' · 草稿 ' + (draft.trim() === '' ? '无' : '有') + ' · 排队 ' + queue.length),
              draft.trim() === '' ? null : h('button', { key: 'draft', type: 'button', className: 'w2mDcBtn', onClick: () => { void store.restoreDraft(item) } }, '恢复草稿'),
              queue.length === 0 ? null : h('button', { key: 'queue', type: 'button', className: 'w2mDcBtn', onClick: () => { void store.restoreQueue(item) } }, '恢复队列'),
            ])
          })),
        ]))
      }
      const drawer = h('aside', {
        className: 'w2mDcDrawer w2mJqDrawer',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '队列日志',
        'data-w2m-jq-drawer': '1',
        'data-w2m-jq-status': status,
      }, [
        h('div', { key: 'head', className: 'w2mDcDrawerHead' }, [
          h('div', { key: 'title', className: 'w2mDcDrawerTitle' }, '队列日志' + (snap?.total > 0 ? ' · ' + snap.total + ' 条人类输入' : '') + (snap?.clientTotal > 0 ? ' · ' + snap.clientTotal + ' 条机器生成记录已折叠' : '')),
          h('div', { key: 'actions', className: 'w2mDcActions' }, [
            h('button', { key: 'clear', type: 'button', className: 'w2mDcBtn w2mJqClearAll', title: '清空全部队列日志记录', onClick: () => { void store.clearAll() } }, '清空全部'),
            h('button', { key: 'refresh', type: 'button', className: 'w2mDcBtn', onClick: () => { void store.refresh() } }, '刷新'),
            h('button', { key: 'close', type: 'button', className: 'w2mDcBtn', 'data-w2m-jq-close': '1', onClick: () => store.closeDrawer() }, '关闭'),
          ]),
        ]),
        h('div', { key: 'hint', className: 'w2mJqHint' }, '只显示真的还有草稿或排队消息的人类会话；没有草稿也没有消息的会话不会出现在这里。不显示任何会话编号。'),
        state.error === undefined || state.error === '' ? null : h('div', { key: 'error', className: 'w2mDcError', role: 'alert' }, '队列日志不可用：' + String(state.error)),
        status !== 'unverified' ? null : h('div', { key: 'unverified', className: 'w2mJqNotice', role: 'status', 'data-w2m-jq-status': 'unverified' }, 'DSH ' + String(diagnostics.dshVersion ?? '未知版本') + ' 不在测试范围（' + JQ_TESTED_DSH_RANGE + '）：队列日志仍可用，但未经真机验证。'),
        h('div', { key: 'status', className: 'w2mJqStatus', role: 'status' }, String(state.status ?? '')),
        h('div', { key: 'body', className: 'w2mDcBody' }, children),
      ])
      const overlay = h('div', {
        className: 'w2mDcOverlay',
        'data-w2m-jq-status': status,
        onClick: (event) => { if (event.target === event.currentTarget) store.closeDrawer() },
      }, [drawer])
      return portal === true ? portalNode(overlay) : overlay
    }

    /**
     * 稳定的降级面（`sidebar.panellist`）：主插槽被改名/删除时同一套 UI 仍然可见，并显示
     * 「降级模式」；`data-w2m-jq-status="fallback"` 让升级检查能一眼认出这不是正常状态。
     */
    function QueueJournalFallbackEntry() {
      const [store, snap] = useJqStore()
      // 主抽屉插槽也不可用时，降级面自己渲染同一套抽屉（而不是只给一个点不动的按钮）。
      if (snap.open === true) return h(QueueJournalDrawerBody, { store, snap, portal: false })
      return h('div', { className: 'w2mJqFallbackEntry', 'data-w2m-jq-fallback': '1' }, [
        h('div', { key: 'notice', className: 'w2mJqFallbackNotice', role: 'status', 'data-w2m-jq-status': 'fallback' }, [
          h('span', { key: 'title', className: 'w2mJqFallbackTitle' }, '降级模式：队列日志'),
          h('span', { key: 'detail', className: 'w2mJqFallbackText' }, 'DSH 版本可能不兼容（' + String(diagnostics.dshVersion ?? '未知版本') + '；测试范围 ' + JQ_TESTED_DSH_RANGE + '）。主插槽不可用，仍可从右侧栏打开抽屉。'),
          snap.error === undefined || snap.error === '' ? null : h('span', { key: 'error', className: 'w2mJqFallbackText', 'data-w2m-jq-host-error': '1' }, String(snap.error)),
        ]),
        h('button', { key: 'open', type: 'button', className: 'w2mDcBtn', onClick: () => store.toggleDrawer() }, '打开队列日志' + (snap.total > 0 ? '（' + snap.total + '）' : '')),
      ])
    }

    /** 降级面只注册一次；注册失败本身也要报出来，不能假装降级已经完成。 */
    function registerQueueJournalFallback() {
      if (sidebarFallbackRegistered || activeSlots === null) return
      sidebarFallbackRegistered = true
      try {
        const dispose = activeSlots.inject(JQ_FALLBACK_SLOT, () => activeSlots.register({ name: JQ_FALLBACK_SLOT, id: 'w2m-queue-journal', order: 47, label: () => '队列日志', inject: () => ({}) }, QueueJournalFallbackEntry))
        if (typeof dispose === 'function') fallbackDisposer = dispose
        diagnostics.slotAttempts.push({ slot: JQ_FALLBACK_SLOT, ok: true, reason: 'degraded-fallback' })
      } catch (error) {
        sidebarFallbackRegistered = false
        diagnostics.slotAttempts.push({ slot: JQ_FALLBACK_SLOT, ok: false, reason: 'inject-threw:' + String(error?.message ?? error) })
        console.error('@twinsearth/w2m-dsh-plugin: the queue journal fallback surface was not mounted', error)
      }
    }

    function enterQueueJournalFallback(reason) {
      addReason(reason)
      diagnostics.status = 'fallback'
      diagnostics.surface = JQ_FALLBACK_SLOT
      registerQueueJournalFallback()
      publishDiagnostics()
    }

    let saveTimer = null
    let pendingSave = null
    const saveMarks = new Map()

    function scheduleSave(key, draft, queue) {
      pendingSave = { key: String(key ?? ''), draft: String(draft ?? ''), queue: Array.isArray(queue) ? queue : [] }
      if (typeof setTimeout !== 'function') return
      if (saveTimer !== null) clearTimeout(saveTimer)
      saveTimer = setTimeout(() => { saveTimer = null; void commitSave() }, DEBOUNCE_MS)
    }

    /**
     * 把插槽里的草稿/队列镜像到宿主 journal。读的是 slot 状态而不是 DOM：没有输入框时宁可
     * 不保存，也不能把别的会话的文字写进当前 key。
     */
    async function commitSave() {
      const pending = pendingSave
      pendingSave = null
      if (pending === null || !validSessionKey(pending.key) || typeof fetch !== 'function') return
      const signature = JSON.stringify({ key: pending.key, draft: pending.draft, queue: pending.queue.map((item) => item.text) })
      if (saveMarks.get(pending.key) === signature) return
      if (pending.draft.trim() === '' && pending.queue.length === 0 && !saveMarks.has(pending.key)) return
      const title = clientSessionTitles()[pending.key] ?? ''
      try {
        const saved = await journalRequest('POST', { draft: pending.draft, queue: pending.queue, title }, pending.key)
        if (saved !== null) saveMarks.set(pending.key, signature)
      } catch { /* 下一次编辑会重试；抽屉的错误行负责显示 */ }
    }

    function apply(ctx) {
      activeSlots = ctx?.slots ?? null
      diagnostics.reasons = []
      diagnostics.slotAttempts = []
      diagnostics.status = 'disabled'
      diagnostics.surface = null
      diagnostics.dshVersion = jqDshVersion(ctx)
      let versionState = 'unknown'
      if (diagnostics.dshVersion === null) addReason('dsh-version-unavailable')
      else if (jqDshSupported(diagnostics.dshVersion)) versionState = 'supported'
      else { versionState = 'unverified'; addReason('dsh-version-unverified:' + diagnostics.dshVersion + ' (tested ' + JQ_TESTED_DSH_RANGE + ')') }
      if (activeSlots === null || typeof activeSlots.inject !== 'function' || typeof activeSlots.register !== 'function') {
        addReason('slots-service-incomplete')
        publishDiagnostics()
        return
      }
      /** 依次尝试候选：第一个被接受的就是表面；失败写 slotAttempts 与 reasons，不是静默 catch。 */
      const seatDisposers = []
      const attemptSlot = (slot, options, component) => {
        try {
          const dispose = activeSlots.inject(slot, () => activeSlots.register({ ...options, name: slot }, component))
          if (typeof dispose === 'function') seatDisposers.push(dispose)
          diagnostics.slotAttempts.push({ slot, ok: true, reason: 'accepted' })
          return true
        } catch (error) {
          diagnostics.slotAttempts.push({ slot, ok: false, reason: 'inject-threw:' + String(error?.message ?? error) })
          addReason('slot-inject-threw:' + slot + ':' + String(error?.message ?? error))
          return false
        }
      }
      const seat = (candidates, options, component) => {
        for (const slot of candidates) if (attemptSlot(slot, options, component)) return slot
        return ''
      }
      const chipSlot = seat(JQ_CHIP_SLOT_CANDIDATES, { id: 'w2m-queue-journal', order: 46, label: () => '队列日志', inject: (sessionId) => ({ sessionId }) }, QueueJournalChip)
      if (chipSlot === '') enterQueueJournalFallback('slot-missing:' + JQ_CHIP_SLOT_CANDIDATES.join('/'))
      const drawerSlot = seat(JQ_OVERLAY_SLOT_CANDIDATES, { id: 'w2m-queue-journal', order: 91, label: () => '队列日志', inject: () => ({}) }, QueueJournalOverlay)
      if (drawerSlot === '') enterQueueJournalFallback('slot-missing:' + JQ_OVERLAY_SLOT_CANDIDATES.join('/'))
      if (chipSlot !== '' && drawerSlot !== '' && diagnostics.status !== 'fallback') {
        diagnostics.status = versionState === 'unverified' ? 'unverified' : 'slotted'
        diagnostics.surface = chipSlot + '+' + drawerSlot
        if (versionState === 'unverified') warnVersionOnce(diagnostics.dshVersion)
      }
      publishDiagnostics()
      // v3.5.7: the surface book owns this module now, so apply hands back the disposer that unregisters
      // every seat it took (including a later-registered sidebar fallback); re-probing cannot duplicate it.
      return () => {
        for (const dispose of [...seatDisposers, ...(fallbackDisposer === null ? [] : [fallbackDisposer])].reverse()) {
          try { dispose() } catch { /* already gone */ }
        }
        seatDisposers.length = 0
        fallbackDisposer = null
        sidebarFallbackRegistered = false
        activeSlots = null
        diagnostics.status = 'disabled'
        diagnostics.surface = null
        publishDiagnostics()
      }
    }

    return {
      inject: ['slots'],
      TESTED_DSH_RANGE: JQ_TESTED_DSH_RANGE,
      diagnostic,
      __w2mHelpers: {
        journalRequest,
        journalHistory,
        queueRestore,
        // v3.6.0: every restore (drawer, ops panel, history) goes through the slot's inputActions
        // first; the DOM writer survives only as the diagnosed compatibility branch inside setDraft.
        writeComposer: setDraft,
        findComposer,
        resolveKey,
        setDraft,
        jqDshSupported,
        jqFailureReason,
        QueueJournalChip,
        QueueJournalOverlay,
        QueueJournalDrawerBody,
        QueueJournalFallbackEntry,
      },
      apply,
    }
    }
    /** v1.9.4: the left sidebar entry: globe + GPW, between Plugins and Automation. */
    function GpwSidebarIcon() {
      return h('button', {
        type: 'button',
        className: 'w2mGpw_sideEntry',
        'data-w2m-gpw-sidebar': 'true',
        title: 'W2M 操作面板：智能分级&审批 / 消息与草稿 / 决策中心 / 操作入口',
        onClick: () => {
          try { window.dispatchEvent(new CustomEvent('w2m-gpw-full')); } catch { /* headless */ }
        },
      }, [
        h('span', { key: 'i', className: 'w2mGpw_sideIcon', 'aria-hidden': 'true' }, '🌐'),
        h('span', { key: 'l', className: 'w2mGpw_sideLabel' }, '操作面板'),
      ]);
    }

    // v3.7.3: the host's 「全局面板」 pin is local component state and starts with every
    // registered panellist pinned. A plugin cannot set that default through the slot API, so the
    // operations panel is not registered there until the operator asks for it: the floating GPW
    // panel carries the explicit 「固定到左侧边栏」 control. The preference is only a UI hint; it
    // never changes a permission, a route or a gate.
    const W2M_GPW_SIDEBAR_PIN_KEY = 'w2m.gpw.sidebar.pinned';
    let w2mGpwSidebarPinHandler = null;
    function w2mGpwSidebarPinned() {
      try {
        return typeof window !== 'undefined' && window.localStorage?.getItem(W2M_GPW_SIDEBAR_PIN_KEY) === '1';
      } catch { return false; }
    }
    function w2mSetGpwSidebarPinned(pinned) {
      try { window.localStorage?.setItem(W2M_GPW_SIDEBAR_PIN_KEY, pinned === true ? '1' : '0'); } catch { /* headless */ }
      if (typeof w2mGpwSidebarPinHandler === 'function') w2mGpwSidebarPinHandler(pinned === true);
    }
    /** The optional sidebar row; it exists only after the operator pins the panel. */
    function GpwSidebarPinEntry(properties) {
      return h('div', { 'data-w2m-surface': 'gpw', style: { display: 'contents' } }, h(GpwSidebarIcon, properties));
    }

    /** v3.3.1：操作面板的「消息与草稿」页：队列日志的人类记录 + 恢复/打开动作。 */
    function OpsQueueSection({ t: _t }) {
      const store = w2mJqStore();
      const [snap, setSnap] = React.useState(() => store.snapshot());
      React.useEffect(() => {
        store.start();
        return store.subscribe(() => setSnap(store.snapshot()));
      }, [store]);
      const hasContent = (entry) => {
        const draft = String(entry?.draft ?? '').trim();
        const queue = Array.isArray(entry?.queue) ? entry.queue : [];
        return draft !== '' || queue.length > 0;
      };
      const entries = (store.state.entries ?? []).filter(hasContent).slice(0, 10);
      return h('div', { className: 'w2mOpsSection' }, [
        h('div', { key: 'head', className: 'w2mOpsRow' }, [
          h('span', { key: 'stat', className: 'w2mOpsStat' }, `${snap.total} 条人类记录 · ${snap.queued} 条排队消息`),
          h('button', { key: 'open', type: 'button', className: 'w2mOpsBtn w2mOpsBtnPrimary', onClick: () => store.openDrawer() }, '打开队列日志窗口'),
          h('button', { key: 'clear', type: 'button', className: 'w2mOpsBtn', onClick: () => void store.clearAll() }, '清空全部'),
        ]),
        entries.length === 0
          ? h('div', { key: 'empty', className: 'w2mOpsEmpty' }, '当前没有草稿或排队消息。')
          : entries.map((entry) => h('div', { key: entry.key, className: 'w2mOpsCard' }, [
            h('div', { key: 'title', className: 'w2mOpsCardTitle' }, String(entry.title || entry.sessionKey || '未知会话')),
            h('div', { key: 'meta', className: 'w2mOpsMeta' }, [
              String(entry.draft ?? '').trim() !== '' ? '草稿：' + String(entry.draft).slice(0, 60) : null,
              Array.isArray(entry.queue) && entry.queue.length > 0 ? '　排队 ' + entry.queue.length + ' 条' : null,
            ].filter(Boolean).join('')),
            h('div', { key: 'actions', className: 'w2mOpsRow' }, [
              String(entry.draft ?? '').trim() !== '' ? h('button', { key: 'd', type: 'button', className: 'w2mOpsBtn', onClick: () => void store.restoreDraft(entry) }, '恢复草稿') : null,
              Array.isArray(entry.queue) && entry.queue.length > 0 ? h('button', { key: 'q', type: 'button', className: 'w2mOpsBtn', onClick: () => void store.restoreQueue(entry) }, '恢复队列') : null,
              h('button', { key: 'x', type: 'button', className: 'w2mOpsBtn', onClick: () => void store.clear(entry) }, '清除'),
            ]),
          ])),
      ]);
    }

    /** v3.3.1：操作面板的「决策中心」页。 */
    function OpsDecisionSection({ t: _t }) {
      const store = w2mDcStore();
      const [snap, setSnap] = React.useState(() => store.snapshot());
      React.useEffect(() => {
        store.start();
        return store.subscribe(() => setSnap(store.snapshot()));
      }, [store]);
      const pending = (store.state.items ?? []).filter((item) => item?.status === 'pending' || item?.status === undefined).slice(0, 8);
      return h('div', { className: 'w2mOpsSection' }, [
        h('div', { key: 'head', className: 'w2mOpsRow' }, [
          h('span', { key: 'stat', className: 'w2mOpsStat' }, `待处理 ${snap.pending ?? 0} · 红 ${snap.red ?? 0} · 黄 ${snap.yellow ?? 0} · 蓝 ${snap.blue ?? 0} · 绿 ${snap.green ?? 0}`),
          h('button', { key: 'open', type: 'button', className: 'w2mOpsBtn w2mOpsBtnPrimary', onClick: () => store.openDrawer() }, '打开决策中心'),
          h('button', { key: 'refresh', type: 'button', className: 'w2mOpsBtn', onClick: () => void store.refresh() }, '刷新'),
        ]),
        pending.length === 0
          ? h('div', { key: 'empty', className: 'w2mOpsEmpty' }, '收件箱没有待处理事项。')
          : pending.map((item) => h('div', { key: item.id, className: 'w2mOpsCard' }, [
            h('div', { key: 'title', className: 'w2mOpsCardTitle' }, [
              h('span', { key: 'dot', className: 'w2mGpw_dot', 'data-c': String(item.level ?? 'yellow') }),
              ' ' + String(item.title ?? item.kind ?? '决策'),
            ]),
            h('div', { key: 'meta', className: 'w2mOpsMeta' }, String(item.summary ?? item.description ?? '').slice(0, 120)),
          ])),
      ]);
    }

    /** v3.3.1：操作面板的「智能分级&审批」页：AI Token 设置 + GPW 待审批队列。 */
    function OpsApprovalSection({ t: _t, sessionId }) {
      const [state, setState] = React.useState(null);
      const call = async (url, init) => {
        try {
          const response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json', ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }) }, ...init });
          let body = null;
          try { body = await response.json(); } catch { body = null; }
          if (response.ok !== true || body?.ok === false) return { ok: false, error: body?.error ?? ('HTTP ' + response.status), body };
          return { ok: true, body };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      };
      const load = React.useCallback(async () => {
        const result = await call('/api/w2m/gpw/state');
        if (result.ok === true) setState(result.body);
      }, []);
      React.useEffect(() => {
        void load();
        const timer = setInterval(() => { void load(); }, 3000);
        return () => clearInterval(timer);
      }, [load]);
      const pending = (Array.isArray(state?.pending) ? state.pending : []).filter((item) => item?.session_id === null || item?.session_id === undefined || item?.session_id === sessionId);
      return h('div', { className: 'w2mOpsSection' }, [
        h('div', { key: 'head', className: 'w2mOpsRow' }, [
          h('span', { key: 'stat', className: 'w2mOpsStat' }, `GPW 待审批 ${pending.length} 条`),
          h('button', { key: 'panel', type: 'button', className: 'w2mOpsBtn', onClick: () => { try { window.dispatchEvent(new CustomEvent('w2m-gpw-open')); } catch { /* headless */ } } }, '打开 GPW 浮窗'),
          h('button', { key: 'refresh', type: 'button', className: 'w2mOpsBtn', onClick: () => void load() }, '刷新'),
        ]),
        h(GpwAiSettings, { key: 'ai', call, aiState: state?.ai ?? null, onChanged: load }),
        pending.length === 0
          ? h('div', { key: 'empty', className: 'w2mOpsEmpty' }, '没有待审批的 GPW 操作。')
          : pending.map((item) => h('div', { key: item.id, className: 'w2mOpsCard' }, [
            h('div', { key: 'title', className: 'w2mOpsCardTitle' }, [
              h('span', { key: 'dot', className: 'w2mGpw_dot', 'data-c': item.level ?? item.color ?? 'yellow' }),
              ' ' + String(item.tool ?? 'tool') + ' · ' + String(item.reason ?? ''),
            ]),
            h('div', { key: 'meta', className: 'w2mOpsMeta' }, gpwCountdownText(item)),
            item.ai?.reason ? h('div', { key: 'ai', className: 'w2mGpwAiReason' }, 'AI：' + (item.ai.action === 'deny' ? '建议拒绝' : '建议允许') + ' · ' + String(item.ai.reason ?? '')) : null,
            h('div', { key: 'actions', className: 'w2mOpsRow' }, [
              h('button', { key: 'a', type: 'button', className: 'w2mOpsBtn w2mOpsBtnPrimary', onClick: async () => { await call('/api/w2m/gpw/decide', { method: 'POST', body: JSON.stringify({ id: item.id, decision: 'allow' }) }); await load(); } }, '允许'),
              h('button', { key: 'd', type: 'button', className: 'w2mOpsBtn', onClick: async () => { await call('/api/w2m/gpw/decide', { method: 'POST', body: JSON.stringify({ id: item.id, decision: 'deny' }) }); await load(); } }, '拒绝'),
            ]),
          ])),
      ]);
    }

    /** v3.3.1：操作面板的「操作入口」页：目标机器、执行能力与常用入口。 */
    function OpsActionsSection({ t, sessionId }) {
      return h('div', { className: 'w2mOpsSection' }, [
        h('div', { key: 'tips', className: 'w2mOpsEmpty' }, '这些入口以前占满聊天框，现在集中在这里；右下角浮标与底部状态栏保持不变。'),
        h('div', { key: 'target', className: 'w2mOpsCard' }, [
          h('div', { key: 'title', className: 'w2mOpsCardTitle' }, '目标机器'),
          h(TargetSelect, { t, sessionId }),
        ]),
        h('div', { key: 'cap', className: 'w2mOpsCard' }, [
          h('div', { key: 'title', className: 'w2mOpsCardTitle' }, '执行能力'),
          h(ExecCapability, { t }),
        ]),
        // v3.5.0: the drift card reads the same `/api/w2m/target` snapshot the target control above
        // fetches (the host caches that read), so "which machine runs this" and "what version each
        // machine is" sit side by side instead of in two panels that could disagree.
        h(FleetVersionsCard, { key: 'versions', t, sessionId }),
        h('div', { key: 'links', className: 'w2mOpsRow' }, [
          h('button', { key: 'gpw', type: 'button', className: 'w2mOpsBtn', onClick: () => { try { window.dispatchEvent(new CustomEvent('w2m-gpw-open')); } catch { /* headless */ } } }, 'GPW 浮窗'),
          h('button', { key: 'queue', type: 'button', className: 'w2mOpsBtn', onClick: () => w2mJqStore().openDrawer() }, '队列日志'),
          h('button', { key: 'decision', type: 'button', className: 'w2mOpsBtn', onClick: () => w2mDcStore().openDrawer() }, '决策中心'),
        ]),
      ]);
    }

    // v3.5.0: 「编队版本」 card. Reads the host's `versions` block (GET /api/w2m/target, built by
    // summarizeVersionDashboard); absent/unreadable data is the "unknown" state, never an empty fleet.

    /** The package the upgrade command names; taken from package.json, never re-derived. */
    const PLUGIN_PACKAGE_NAME = '@twinsearth/w2m-dsh-plugin';

    /**
     * Normalize the host's `versions` block into what the card renders.
     *
     * Deliberately defensive: the payload may come from an older host (no block), from a host behind
     * a proxy that dropped a field, or from a relay roster with machines that cannot be named.
     * Anything unusable becomes `null` (the card's unavailable state) rather than an exception, and
     * each list keeps only entries that can actually be shown.
     *
     * @param {unknown} snapshot The `GET /api/w2m/target` snapshot.
     * @returns {{supported_min: string, distribution: Array<{version: string, count: number}>,
     *   outdated: Array<{machine_id: string, version: string}>, unknown: Array<{machine_id: string}>,
     *   all_current: boolean}|null}
     */
    function fleetVersionBlock(snapshot) {
      const block = snapshot !== null && typeof snapshot === 'object' ? snapshot.versions : undefined;
      if (block === null || typeof block !== 'object' || Array.isArray(block)) return null;
      const supportedMin = typeof block.supported_min === 'string' && block.supported_min.trim() !== ''
        ? block.supported_min.trim()
        : null;
      // Without the minimum there is nothing to compare a version against, and a card that guessed
      // one would be the drift it exists to surface. Treat the whole block as unavailable instead.
      if (supportedMin === null) return null;
      const distribution = [];
      if (block.distribution !== null && typeof block.distribution === 'object' && !Array.isArray(block.distribution)) {
        for (const [version, count] of Object.entries(block.distribution)) {
          const parsed = Number(count);
          if (version === '' || !Number.isFinite(parsed) || parsed < 0) continue;
          distribution.push({ version, count: Math.floor(parsed) });
        }
      }
      const namedMachines = (list) => (Array.isArray(list) ? list : []).filter((machine) => machine !== null
        && typeof machine === 'object'
        && typeof machine.machine_id === 'string'
        && machine.machine_id !== '');
      const outdated = namedMachines(block.outdated).map((machine) => ({
        machine_id: machine.machine_id,
        version: typeof machine.version === 'string' && machine.version !== '' ? machine.version : '—',
      }));
      const unknown = namedMachines(block.unknown).map((machine) => ({ machine_id: machine.machine_id }));
      return {
        supported_min: supportedMin,
        distribution,
        outdated,
        unknown,
        // The host's own verdict, kept verbatim: `false` after a failed roster read is not evidence
        // of drift, but the card renders that state as "unknown", never as "everything is fine".
        all_current: block.all_current === true,
      };
    }

    /**
     * The guidance string behind 一键复制升级指引.
     *
     * Built from the block the card renders, in the operator's own language where the dictionary has
     * a word for it, so the copied text and the visible card cannot disagree. The npm command is the
     * one line that matters; the lists say which machines need it.
     *
     * @param {object|null} versions A {@link fleetVersionBlock} result, or null.
     * @param {(key: string, values?: object) => string} [t]
     * @returns {string} The text to copy, or '' when there is nothing honest to copy.
     */
    function buildVersionGuidance(versions, t) {
      if (versions === null || typeof versions !== 'object') return '';
      const translate = typeof t === 'function' ? t : makeTranslator(() => undefined);
      const min = typeof versions.supported_min === 'string' ? versions.supported_min : '';
      if (min === '') return '';
      const lines = [
        translate('panel.fleet.version.guidanceTitle', { version: min }),
        `npm i -g ${PLUGIN_PACKAGE_NAME}@${min}`,
      ];
      const outdated = Array.isArray(versions.outdated) ? versions.outdated : [];
      const unknown = Array.isArray(versions.unknown) ? versions.unknown : [];
      if (outdated.length > 0) {
        lines.push(`${translate('panel.fleet.version.outdated')}:`);
        for (const machine of outdated) lines.push(`- ${machine.machine_id} @ ${machine.version}`);
      }
      if (unknown.length > 0) {
        lines.push(`${translate('panel.fleet.version.unknown')}:`);
        for (const machine of unknown) lines.push(`- ${machine.machine_id}`);
      }
      if (outdated.length === 0 && unknown.length === 0) lines.push(translate('panel.fleet.version.noOutdated'));
      return lines.join('\n');
    }

    /**
     * Copy one string through the browser clipboard, with the legacy escape hatch.
     *
     * `navigator.clipboard.writeText` is the modern path; the DSH desktop shell can deny it, so
     * `document.execCommand('copy')` runs as the fallback. Headless (a unit test, a caller with no
     * DOM) has neither, and that is a `false` return, never an exception: the button is a
     * convenience, and a convenience must not be able to break the panel it lives in.
     *
     * @param {unknown} value
     * @returns {Promise<boolean>} Whether the platform accepted the copy.
     */
    async function copyFleetGuidance(value) {
      const text = String(value ?? '');
      if (text === '') return false;
      try {
        if (typeof navigator !== 'undefined' && navigator !== null
          && navigator.clipboard !== undefined && navigator.clipboard !== null
          && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch { /* denied/headless: fall through to the legacy path */ }
      try {
        if (typeof document === 'undefined' || document === null) return false;
        const body = document.body;
        if (body === undefined || body === null || typeof body.appendChild !== 'function'
          || typeof document.createElement !== 'function') return false;
        const area = document.createElement('textarea');
        if (area === null || typeof area !== 'object') return false;
        area.value = text;
        if (area.style !== undefined && area.style !== null) {
          area.style.position = 'fixed';
          area.style.opacity = '0';
        }
        body.appendChild(area);
        try {
          if (typeof area.select === 'function') area.select();
          return typeof document.execCommand === 'function' && document.execCommand('copy') === true;
        } finally {
          if (typeof body.removeChild === 'function') body.removeChild(area);
        }
      } catch {
        return false;
      }
    }

    /**
     * The 「编队版本」 card: supported minimum, stock distribution, and the machines behind it.
     *
     * No polling: the card reads once when it mounts and again when the operator presses 刷新. The
     * host already caches the relay read, and a panel that polled would spend requests on a number
     * that changes when a machine updates, which is not something a page can watch in real time
     * anyway. A session-less mount (the sidebar page) reads the route's `__global__` bucket: the
     * version block is fleet-wide, not session-scoped.
     *
     * @param {{t?: Function, sessionId?: string}} properties
     */
    function FleetVersionsCard({ t, sessionId }) {
      const [status, setStatus] = React.useState('loading');
      const [versions, setVersions] = React.useState(null);
      const [reloadSeq, setReloadSeq] = React.useState(0);
      const [copied, setCopied] = React.useState(false);
      const sessionKey = typeof sessionId === 'string' && sessionId !== '' ? sessionId : '__global__';
      React.useEffect(() => {
        // AbortController is a browser global; a headless caller (unit test) may not provide it,
        // and then the read simply runs without cancellation rather than failing to mount.
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const signal = controller === null ? undefined : controller.signal;
        let live = true;
        readState(sessionKey, signal).then((result) => {
          if (!live || controller?.signal.aborted === true) return;
          if (result.ok === true) {
            // A roster the host could not read must not look like a drift-free fleet: `buildUiState`
            // still sends the (empty) versions block in that case, with `all_current:false`. The
            // snapshot's own `fleet.ok` is checked here, so a failed read renders as "unknown"
            // rather than as "no outdated machines".
            const block = result.state?.fleet?.ok === false ? null : fleetVersionBlock(result.state);
            setVersions(block);
            setStatus(block === null ? 'unavailable' : 'ready');
          } else {
            setVersions(null);
            setStatus('unavailable');
          }
          setCopied(false);
        });
        return () => {
          live = false;
          if (controller !== null) controller.abort();
        };
      }, [sessionKey, reloadSeq]);
      const translate = typeof t === 'function' ? t : makeTranslator(() => undefined);
      const card = status === 'ready' ? versions : null;
      const rows = card === null ? [] : card.distribution.map((row) => h('span', {
        key: row.version,
        className: 'w2mVerRow',
        'data-w2m-version-row': row.version,
      }, `${row.version} × ${row.count}`));
      const body = card === null
        ? [
            // A dash, not a spinner: the read is host-local and normally settles in one frame, so
            // an animated placeholder would be noise. Any non-loading state here is the neutral
            // "unknown", which is also what an older host's missing block renders as.
            h('div', {
              key: 'state',
              className: 'w2mVerNote',
              'data-w2m-version-state': status,
            }, status === 'loading' ? '…' : translate('panel.fleet.version.unavailable')),
          ]
        : [
            h('div', { key: 'min', className: 'w2mVerMeta' },
              `${translate('panel.fleet.version.supportedMin')}: ${card.supported_min}`),
            h('div', { key: 'distribution', className: 'w2mVerGroup' }, [
              h('div', { key: 'label', className: 'w2mVerMeta' }, translate('panel.fleet.version.distribution')),
              rows.length === 0
                ? h('div', { key: 'empty', className: 'w2mVerNote' }, '—')
                : h('div', { key: 'rows', className: 'w2mVerRows' }, rows),
            ]),
            card.all_current === true
              ? null
              : h('div', { key: 'outdated', className: 'w2mVerGroup' }, [
                  h('div', { key: 'label', className: 'w2mVerMeta' }, translate('panel.fleet.version.outdated')),
                  card.outdated.length === 0
                    ? h('div', { key: 'empty', className: 'w2mVerNote', 'data-w2m-version-no-outdated': 'true' }, translate('panel.fleet.version.noOutdated'))
                    : h('div', { key: 'list', className: 'w2mVerList' }, card.outdated.map((machine) => h('div', {
                        key: machine.machine_id,
                        className: 'w2mVerItem',
                        'data-tone': 'warn',
                        'data-w2m-version-outdated': 'true',
                      }, `${machine.machine_id} @ ${machine.version}`))),
                ]),
            card.unknown.length === 0
              ? null
              : h('div', { key: 'unknown', className: 'w2mVerGroup' }, [
                  h('div', { key: 'label', className: 'w2mVerMeta' }, translate('panel.fleet.version.unknown')),
                  h('div', { key: 'list', className: 'w2mVerList' }, card.unknown.map((machine) => h('div', {
                    key: machine.machine_id,
                    className: 'w2mVerItem',
                    'data-tone': 'unknown',
                    'data-w2m-version-unknown': 'true',
                  }, machine.machine_id))),
                ]),
            h('div', { key: 'actions', className: 'w2mOpsRow' }, [
              h('button', {
                key: 'copy',
                type: 'button',
                className: 'w2mOpsBtn w2mOpsBtnPrimary',
                'data-w2m-version-copy': 'true',
                'data-copied': copied ? 'true' : 'false',
                onClick: () => {
                  copyFleetGuidance(buildVersionGuidance(card, translate)).then((ok) => {
                    // A failed copy (no clipboard, headless) leaves the label alone: claiming
                    // "copied" when nothing reached the clipboard is worse than saying nothing.
                    if (ok === true) setCopied(true);
                  });
                },
              }, copied ? translate('panel.fleet.version.copied') : translate('panel.fleet.version.copyGuidance')),
            ]),
          ];
      return h('div', {
        className: 'w2mOpsCard w2mVerCard',
        'data-w2m-fleet-version-card': 'true',
        'data-w2m-version-state': status,
      }, [
        h('div', { key: 'head', className: 'w2mVerHead' }, [
          h('span', { key: 'title', className: 'w2mVerTitle' }, translate('panel.fleet.version.title')),
          card !== null && card.all_current === true
            ? h('span', {
                key: 'current',
                className: 'w2mVerBadge',
                'data-tone': 'ok',
                'data-w2m-version-all-current': 'true',
              }, translate('panel.fleet.version.allCurrent'))
            : null,
          h('button', {
            key: 'refresh',
            type: 'button',
            className: 'w2mOpsBtn',
            'data-w2m-version-refresh': 'true',
            disabled: status === 'loading',
            onClick: () => setReloadSeq((seq) => seq + 1),
          }, translate('panel.fleet.version.refresh')),
        ]),
        ...body,
      ]);
    }

    /** v3.3.1：左侧边栏按钮打开的操作面板（分级审批 / 消息草稿 / 决策中心 / 操作入口）。 */
    function W2mOpsPanel({ t, sessionId }) {
      const [tab, setTab] = React.useState('approvals');
      const tabs = [
        ['approvals', '智能分级&审批'],
        ['queue', '消息与草稿'],
        ['decisions', '决策中心'],
        ['actions', '操作入口'],
      ];
      const body = tab === 'queue' ? h(OpsQueueSection, { t })
        : tab === 'decisions' ? h(OpsDecisionSection, { t })
          : tab === 'actions' ? h(OpsActionsSection, { t, sessionId })
            : h(OpsApprovalSection, { t, sessionId });
      return h('div', { className: 'w2mOpsPanel' }, [
        h('div', { key: 'nav', className: 'w2mOpsNav' }, tabs.map(([id, label]) => h('button', {
          key: id,
          type: 'button',
          className: 'w2mOpsTab',
          'data-active': tab === id ? 'true' : 'false',
          onClick: () => setTab(id),
        }, label))),
        h('div', { key: 'body', className: 'w2mOpsBody' }, body),
      ]);
    }

    /** v1.9.4: the full workspace page opened from the sidebar entry. */
    function GpwFullPage({ t, sessionId, onClose }) {
      return h('div', { className: 'w2mGpw_fullPage', role: 'dialog', 'aria-label': t('gpwTitle') }, [
        h('div', { key: 'head', className: 'w2mGpw_fullHead' }, [
          h('span', { key: 't', className: 'w2mGpw_fullTitle' }, '🌐 ' + t('gpwTitle')),
          h('button', { key: 'x', type: 'button', className: 'w2mGpw_close', onClick: onClose }, '×'),
        ]),
        h('div', { key: 'body', className: 'w2mGpw_fullBody' }, h(W2mOpsPanel, { t, sessionId, onClose })),
      ]);
    }

    /** v1.9.6: the GPW page rendered in the main workspace (slot main, key w2m-gpw). */
    function GpwMainPage({ t, sessionId }) {
      return h('div', { className: 'w2mGpw_mainWrap' }, [
        h(W2mOpsPanel, { key: 'ops', t, sessionId }),
        h('details', { key: 'admin', className: 'w2mOpsAdmin' }, [
          h('summary', { key: 's', className: 'w2mOpsAdminSummary' }, 'GPW 管理页（白名单/黑名单/最近拦截）'),
          h(GpwAdminPage, { key: 'page', t }),
        ]),
      ]);
    }

    /**
     * v1.9.7: the GPW management page, drawn as an admin console (title, filter bar, action
     * buttons, table with row actions) rather than the floating popup card. The popup stays for
     * the floating launcher; this page is what the sidebar row and the Settings tab open.
     */
    function GpwAdminPage({ sessionId }) {
      const [state, setState] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [tab, setTab] = React.useState('all');
      const [query, setQuery] = React.useState('');
      const [manual, setManual] = React.useState('');
      const [tokenInput, setTokenInput] = React.useState('');
      const [tokenState, setTokenState] = React.useState(null);
      const call = async (url, init) => {
        try {
          const response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json', ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }) }, ...init });
          let body = null;
          try { body = await response.json(); } catch { body = null; }
          if (response.status === 404) return { ok: false, routeMissing: true, error: 'GPW route missing' };
          if (response.ok !== true || body?.ok === false) return { ok: false, error: body?.error ?? ('HTTP ' + response.status) };
          return { ok: true, body };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      };
      const load = React.useCallback(async () => {
        const result = await call('/api/w2m/gpw/state', { method: 'GET' });
        if (result.ok) { setState(result.body); setError(null); } else setError(result.routeMissing ? 'GPW 未启用（在插件页开启 dsh-gpw 或 dsh-gpw-v2）' : (result.error ?? 'error'));
      }, []);
      React.useEffect(() => {
        load();
        const timer = setInterval(load, 3000);
        return () => clearInterval(timer);
      }, [load]);
      const loadToken = React.useCallback(async () => {
        const result = await call('/api/w2m/operator-token', { method: 'GET' });
        if (result.ok) setTokenState(result.body);
      }, []);
      React.useEffect(() => { loadToken(); }, [loadToken]);
      const [sinkKind, setSinkKind] = React.useState('dir');
      const [sinkRoot, setSinkRoot] = React.useState('');
      const [sinkState, setSinkState] = React.useState(null);
      const loadSink = React.useCallback(async () => {
        const result = await call('/api/w2m/dataplane-sink', { method: 'GET' });
        if (result.ok) setSinkState(result.body);
        else if (result.routeMissing !== true) setError(result.error ?? 'sink status failed');
      }, []);
      React.useEffect(() => { loadSink(); }, [loadSink]);
      const [projectRoomId, setProjectRoomId] = React.useState('');
      const [projectEvents, setProjectEvents] = React.useState([]);
      const [projectStreaming, setProjectStreaming] = React.useState(false);
      const projectAbortRef = React.useRef(null);
      const stopProjectStream = () => { projectAbortRef.current?.abort(); projectAbortRef.current = null; setProjectStreaming(false); };
      React.useEffect(() => () => { projectAbortRef.current?.abort(); }, []);
      const startProjectStream = async () => {
        const projectId = projectRoomId.trim();
        if (projectId === '') return;
        stopProjectStream();
        const controller = new AbortController();
        projectAbortRef.current = controller;
        setProjectEvents([]);
        setProjectStreaming(true);
        try {
          const response = await fetch('/api/w2m/project-stream?project_id=' + encodeURIComponent(projectId) + '&since_seq=0', { credentials: 'same-origin', signal: controller.signal });
          if (response.ok !== true || response.body === null) { setError('项目流不可用（HTTP ' + response.status + '）'); return; }
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let split = buffer.indexOf('\n\n');
            while (split >= 0) {
              const block = buffer.slice(0, split);
              buffer = buffer.slice(split + 2);
              const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
              if (dataLine !== undefined) {
                try { setProjectEvents((prev) => [...prev.slice(-99), JSON.parse(dataLine.slice(6))]); } catch { /* ignore malformed frame */ }
              }
              split = buffer.indexOf('\n\n');
            }
          }
        } catch (error) {
          if (error?.name !== 'AbortError') setError('项目流中断');
        } finally {
          if (projectAbortRef.current === controller) { projectAbortRef.current = null; setProjectStreaming(false); }
        }
      };
      const saveSink = async () => {
        if (sinkRoot.trim() === '') return;
        setBusy(true);
        try {
          const payload = sinkKind === 'ssh'
            ? { kind: 'ssh', host: sinkRoot.split(':')[0].trim(), user: (sinkRoot.split(':')[1] ?? '').trim(), dir: (sinkRoot.split(':')[2] ?? '').trim() }
            : { kind: sinkKind, root: sinkRoot.trim() };
          const result = await call('/api/w2m/dataplane-sink', { method: 'POST', body: JSON.stringify(payload) });
          if (result.ok) { setSinkRoot(''); await loadSink(); } else setError(result.error ?? 'sink save failed');
        } finally { setBusy(false); }
      };
      const saveToken = async () => {
        if (tokenInput.trim() === '') return;
        setBusy(true);
        try {
          const result = await call('/api/w2m/operator-token', { method: 'POST', body: JSON.stringify({ token: tokenInput }) });
          if (result.ok) { setTokenInput(''); await loadToken(); } else setError(result.error ?? 'token save failed');
        } finally { setBusy(false); }
      };
      const add = async (list, value) => {
        if (value.trim() === '') return;
        setBusy(true);
        try {
          const result = await call('/api/w2m/gpw/folders', { method: 'POST', body: JSON.stringify({ action: 'add', list, path: value.trim() }) });
          if (result.ok) { setManual(''); await load(); } else setError(result.error ?? 'error');
        } finally { setBusy(false); }
      };
      const remove = async (list, value) => {
        setBusy(true);
        try { await call('/api/w2m/gpw/folders', { method: 'POST', body: JSON.stringify({ action: 'remove', list, path: value }) }); await load(); } finally { setBusy(false); }
      };
      const decide = async (id, decision) => {
        const entry = (Array.isArray(state?.pending) ? state.pending : []).find((item) => item?.id === id);
        if (decision === 'allow' && String(entry?.g_level ?? '') === 'G2'
          && typeof window !== 'undefined' && typeof window.confirm === 'function'
          && window.confirm('GPW-V2 黄色风险 G2：' + String(entry?.tool ?? 'tool') + '\n\n' + String(entry?.reason ?? '') + '\n\n确认允许本次？') !== true) return;
        setBusy(true);
        try { await call('/api/w2m/gpw/decide', { method: 'POST', body: JSON.stringify({ id, decision }) }); await load(); } finally { setBusy(false); }
      };
      const folders = state?.folders ?? { whitelist: [], blacklist: [] };
      const pendingAll = Array.isArray(state?.pending) ? state.pending : [];
      const pending = pendingAll.filter((item) => item?.session_id === null || item?.session_id === undefined || item?.session_id === sessionId);
      const rows = [
        ...(Array.isArray(folders.whitelist) ? folders.whitelist : []).map((path) => ({ path, list: 'whitelist' })),
        ...(Array.isArray(folders.blacklist) ? folders.blacklist : []).map((path) => ({ path, list: 'blacklist' })),
      ].filter((row) => (tab === 'all' || tab === row.list) && (query === '' || row.path.toLowerCase().includes(query.toLowerCase())));
      const tabBtn = (key, label) => h('button', {
        key,
        type: 'button',
        className: 'w2mGpw_adminTab' + (tab === key ? ' is-active' : ''),
        onClick: () => setTab(key),
      }, label);
      return h('div', { className: 'w2mGpw_admin' }, [
        h('div', { key: 'head', className: 'w2mGpw_adminHead' }, [
          h('h1', { key: 'h', className: 'w2mGpw_adminTitle' }, 'GPW 文件策略'),
          h('div', { key: 'sub', className: 'w2mGpw_adminSub' }, '白名单放行、黑名单拒绝，名单外的调用进入待审批队列'),
        ]),
        error === null ? null : h('div', { key: 'err', className: 'w2mGpw_adminNote' }, error),
        state?.tampered === true ? h('div', { key: 'tampered', className: 'w2mGpw_adminNote' }, '名单被篡改，已锁定：' + (state?.tampered_reason ?? '')) : null,
        h('div', { key: 'token', className: 'w2mGpw_adminCard' }, [
          h('div', { key: 'row', className: 'w2mGpw_adminToolbar' }, [
            h('input', { key: 'i', className: 'w2mGpw_adminInput', type: 'password', value: tokenInput, placeholder: 'relay operator token（保存后只显示指纹）', onChange: (event) => setTokenInput(event.target.value) }),
            h('button', { key: 's', type: 'button', className: 'w2mGpw_adminBtn w2mGpw_tokenSave', disabled: busy, onClick: saveToken }, '保存 token'),
          ]),
          h('div', { key: 'st', className: 'w2mGpw_adminSub' }, tokenState?.configured === true ? ('已配置 · ' + String(tokenState.source ?? '') + ' · ' + String(tokenState.fingerprint ?? '').slice(0, 12)) : '未配置 operator token（保存后写入 0600 文件，只显示指纹）'),
        ]),
        h('div', { key: 'sink', className: 'w2mGpw_adminCard' }, [
          h('div', { key: 'row', className: 'w2mGpw_adminToolbar' }, [
            h('select', { key: 'k', className: 'w2mGpw_adminInput', value: sinkKind, onChange: (event) => setSinkKind(event.target.value) }, [
              h('option', { key: 'd', value: 'dir' }, '本地目录'),
              h('option', { key: 'g', value: 'lan-git' }, 'git 仓库'),
              h('option', { key: 's', value: 'ssh' }, 'ssh'),
            ]),
            h('input', { key: 'p', className: 'w2mGpw_adminInput', value: sinkRoot, placeholder: sinkKind === 'ssh' ? 'host:user:绝对目录' : (sinkKind === 'lan-git' ? 'git 仓库绝对路径' : '产物目录绝对路径'), onChange: (event) => setSinkRoot(event.target.value) }),
            h('button', { key: 'a', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy, onClick: saveSink }, '授权并保存'),
          ]),
          h('div', { key: 'st', className: 'w2mGpw_adminSub' }, sinkState?.configured === true
            ? ('已授权 · ' + String(sinkState.kind ?? '') + ' · ' + String(sinkState.root ?? sinkState.host ?? '') + ' · 凭据不写入配置')
            : '未配置数据面 sink：产物只保留本地并标记 ARTIFACT_NOT_DELIVERED（工具参数不能完成授权）'),
        ]),
        h('div', { key: 'projectroom', className: 'w2mGpw_adminCard' }, [
          h('div', { key: 'row', className: 'w2mGpw_adminToolbar' }, [
            h('input', { key: 'p', className: 'w2mGpw_adminInput', value: projectRoomId, placeholder: '项目 id（只读订阅项目事件）', onChange: (event) => setProjectRoomId(event.target.value) }),
            h('button', { key: 'start', type: 'button', className: 'w2mGpw_adminBtn', disabled: projectStreaming, onClick: startProjectStream }, '订阅'),
            h('button', { key: 'stop', type: 'button', className: 'w2mGpw_adminBtn', disabled: !projectStreaming, onClick: stopProjectStream }, '停止'),
          ]),
          h('div', { key: 'ev', className: 'w2mGpw_adminSub' }, projectEvents.length === 0
            ? (projectStreaming ? '已连接，等待事件…' : '未订阅（只读；截断时 relay 会先发 PROJECT_REPLAY_TRUNCATED notice）')
            : projectEvents.slice(-8).map((event) => String(event.seq ?? '?') + ' · ' + String(event.type ?? event.code ?? 'event')).join('  |  ')),
        ]),
        h('div', { key: 'toolbar', className: 'w2mGpw_adminCard' }, [
          h('div', { key: 'row', className: 'w2mGpw_adminToolbar' }, [
            h('input', { key: 'q', className: 'w2mGpw_adminInput', value: query, placeholder: '搜索路径', onChange: (event) => setQuery(event.target.value) }),
            h('input', { key: 'm', className: 'w2mGpw_adminInput', value: manual, placeholder: '输入绝对路径', onChange: (event) => setManual(event.target.value) }),
            h('button', { key: 'w', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy, onClick: () => add('whitelist', manual) }, '添加到白名单'),
            h('button', { key: 'b', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy, onClick: () => add('blacklist', manual) }, '添加到黑名单'),
            h('button', { key: 'r', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy, onClick: () => load() }, '刷新'),
          ]),
        ]),
        h('div', { key: 'card', className: 'w2mGpw_adminCard' }, [
          h('div', { key: 'tabs', className: 'w2mGpw_adminTabs' }, [tabBtn('all', '全部'), tabBtn('whitelist', '白名单'), tabBtn('blacklist', '黑名单'), tabBtn('pending', '待审批 (' + pending.length + ')')]),
          tab === 'pending'
            ? h('table', { key: 'ptable', className: 'w2mGpw_adminTable' }, [
                h('thead', { key: 'thead' }, h('tr', null, [h('th', { key: 't' }, '工具'), h('th', { key: 'p' }, '路径'), h('th', { key: 's' }, '会话'), h('th', { key: 'a' }, '操作')])),
                h('tbody', { key: 'tbody' }, pending.length === 0
                  ? h('tr', null, h('td', { colSpan: 4, className: 'w2mGpw_adminEmpty' }, '没有待审批的调用'))
                  : pending.map((item) => h('tr', { key: item.id }, [
                      h('td', { key: 't' }, item.tool ?? 'tool'),
                      h('td', { key: 'p', className: 'w2mGpw_adminPath' }, item.path ?? item.folder ?? '-'),
                      h('td', { key: 's' }, item.session_id ?? '-'),
                      h('td', { key: 'a' }, [
                        h('button', { key: 'ok', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy, onClick: () => decide(item.id, 'allow') }, '允许'),
                        ' ',
                        h('button', { key: 'no', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy, onClick: () => decide(item.id, 'deny') }, '拒绝'),
                      ]),
                    ]))),
              ])
            : h('table', { key: 'table', className: 'w2mGpw_adminTable' }, [
                h('thead', { key: 'thead' }, h('tr', null, [h('th', { key: 'p' }, '文件夹路径'), h('th', { key: 'k' }, '类型'), h('th', { key: 's' }, '状态'), h('th', { key: 'a' }, '操作')])),
                h('tbody', { key: 'tbody' }, rows.length === 0
                  ? h('tr', null, h('td', { colSpan: 4, className: 'w2mGpw_adminEmpty' }, '暂无记录'))
                  : rows.map((row) => h('tr', { key: row.list + ':' + row.path }, [
                      h('td', { key: 'p', className: 'w2mGpw_adminPath', title: row.path }, row.path),
                      h('td', { key: 'k' }, h('span', { className: 'w2mGpw_adminBadge', 'data-kind': row.list }, row.list === 'whitelist' ? '白名单' : '黑名单')),
                      h('td', { key: 's' }, '启用'),
                      h('td', { key: 'a' }, h('button', { key: 'x', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy, onClick: () => remove(row.list, row.path) }, '移除')),
                    ]))),
              ]),
        ]),
      ]);
    }

    /**
     * v1.9.11: in-conversation full-text search with visible yellow highlights.
     *
     * The previous version only called window.find, which the desktop shell does not reliably surface. This
     * walks the rendered conversation text, registers matches through local `mark` elements (no CSS Custom
     * Highlight dependency, so a match is always visible) and scrolls to the focused one.
     * v2.2.6: the walk covers the whole rendered conversation, not just the viewport; the cap only bounds how
     * many nodes are wrapped (paint cost), never how many matches are counted.
     */
function searchRoots() {
  const roots = [];
  if (typeof document === 'undefined' || !document.body) return roots;
  const region = typeof document.querySelector === 'function'
    ? (document.querySelector('[data-conversation-region]') ?? document.querySelector('[data-conversation-session]'))
    : null;
  const start = region ?? document.body;
  const seen = new Set();
  const visit = (node) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (node.nodeType === 1 || node.nodeType === 11) {
      if (node.shadowRoot) { roots.push(node.shadowRoot); visit(node.shadowRoot); }
      const kids = node.children ?? [];
      for (let i = 0; i < kids.length; i += 1) visit(kids[i]);
    }
  };
  roots.push(start);
  visit(start);
  return roots;
}
/**
 * All rendered match elements, including ones inside shadow roots.
 *
 * `paintSearchMarks` deliberately walks shadow roots (the shell renders conversation content in
 * them). `document.querySelectorAll` does NOT pierce a shadow root, so the previous arrows found
 * zero marks and returned: the counter advanced but nothing was selected or scrolled. This is the
 * single query every mark operation must use.
 */
function searchMarkElements() {
  const marks = [];
  const seen = new Set();
  const roots = [document, ...searchRoots()];
  for (const root of roots) {
    if (root === null || root === undefined || typeof root.querySelectorAll !== 'function') continue;
    let found = [];
    try { found = root.querySelectorAll('mark.w2mSearchMark'); } catch { continue; }
    for (const mark of found) {
      if (seen.has(mark)) continue;
      seen.add(mark);
      marks.push(mark);
    }
  }
  return marks;
}
function clearSearchMarks() {
  if (typeof document === 'undefined') return;
  const marks = searchMarkElements();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (parent === null) continue;
    parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark);
    if (parent.normalize) parent.normalize();
  }
}
/**
 * Search rules (v2.0.5 UI, revised in v2.2.6): a pure number up to 100 is not a useful query in a
 * conversation full of ids/ports/timestamps, so it is refused outright (no marks, no scroll, no
 * count). Every rendered match is counted; only the first {@link SEARCH_MAX_MARKS} are wrapped, so a
 * long conversation stays responsive without making a match outside the viewport invisible.
 */
const SEARCH_MAX_MARKS = 120;
/** Hard ceiling on counted matches, so a one-letter query in a huge conversation cannot stall the UI. */
const SEARCH_MAX_COUNT = 2000;
function searchQueryAllowed(query) {
  const text = String(query ?? '').trim();
  if (text === '') return false;
  if (/^\d+$/.test(text)) return Number(text) > 100;
  return true;
}
function paintSearchMarks(query) {
  clearSearchMarks();
  if (typeof document === 'undefined' || query === '' || !searchQueryAllowed(query)) return 0;
  const needle = query.toLowerCase();
  const ranges = [];
  outer: for (const root of searchRoots()) {
    let walker;
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const parent = node.parentElement;
          if (parent === null) return NodeFilter.FILTER_REJECT;
          const tag = parent.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA' || tag === 'INPUT') return NodeFilter.FILTER_REJECT;
          if (parent.closest && parent.closest('[data-w2m-search]') !== null) return NodeFilter.FILTER_REJECT;
          if (parent.closest && parent.closest('mark.w2mSearchMark') !== null) return NodeFilter.FILTER_REJECT;
          return node.nodeValue && node.nodeValue.trim() !== '' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        },
      });
    } catch { continue; }
    let node = walker.nextNode();
    while (node !== null) {
      const text = node.nodeValue ?? '';
      const lower = text.toLowerCase();
      let index = lower.indexOf(needle);
      while (index >= 0) {
        try {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + query.length);
          ranges.push(range);
        } catch { /* an unselectable node cannot carry a match */ }
        if (ranges.length >= SEARCH_MAX_COUNT) break outer;
        index = lower.indexOf(needle, index + query.length);
      }
      node = walker.nextNode();
    }
  }
  // Wrap from the end so the offsets of the matches still ahead of us stay valid: wrapping one range
  // splits its text node, and a split above an earlier range cannot move that range.
  const wrapCount = Math.min(ranges.length, SEARCH_MAX_MARKS);
  for (let i = wrapCount - 1; i >= 0; i -= 1) {
    const range = ranges[i];
    try {
      const mark = document.createElement('mark');
      mark.className = 'w2mSearchMark';
      mark.setAttribute('style', 'background-color:rgba(255,235,59,.85);color:rgba(11,122,51,1)');
      range.surroundContents(mark);
    } catch { /* a range that crosses elements cannot be wrapped; it stays counted */ }
  }
  return ranges.length;
}
/**
 * Probe-scroll: assign a tiny scrollTop and see whether the browser keeps it.
 *
 * Overflow styles lie (a shell can scroll an overflow:hidden element), and a virtualised list may
 * report equal scrollHeight and clientHeight until it is scrolled. The original scrollTop is
 * restored immediately.
 */
function isScrollableElement(el) {
  if (el === null || el === undefined || el === document.body || el === document.documentElement) return false;
  if (typeof el.scrollTop !== 'number' || typeof el.scrollHeight !== 'number' || typeof el.clientHeight !== 'number') return false;
  if (el.scrollHeight <= el.clientHeight + 8) return false;
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (rect !== null && (rect.width < 200 || rect.height < 120)) return false;
  const before = el.scrollTop;
  try {
    el.scrollTop = before + 1;
    if (el.scrollTop !== before) { el.scrollTop = before; return true; }
    el.scrollTop = Math.max(0, before - 1);
    if (el.scrollTop !== before) { el.scrollTop = before; return true; }
    el.scrollTop = before;
    return false;
  } catch {
    return false;
  }
}
/** Every scrollable ancestor of a node, innermost first, then the shell surface as a fallback. */
function scrollableAncestors(node) {
  const surfaces = [];
  let current = node;
  while (current !== null && current !== undefined) {
    if (isScrollableElement(current)) surfaces.push(current);
    current = current.parentElement ?? (current.parentNode && current.parentNode.host ? current.parentNode.host : null);
  }
  const shell = findScrollSurface();
  if (shell !== null && !surfaces.includes(shell)) surfaces.push(shell);
  return surfaces;
}

/**
 * Center one match in every scrollable ancestor that holds it.
 *
 * `mark.scrollIntoView({block:'center'})` is not enough in the shell: the conversation is
 * virtualised and its scroller is not always the mark's nearest scroll container, so the call
 * either targets the wrong element or is undone by the next render. This sets scrollTop
 * directly (centred) and re-centres once after layout/virtualisation settles.
 */
function centerSearchMark(mark) {
  if (mark === null || mark === undefined) return;
  const surfaces = scrollableAncestors(mark);
  const center = () => {
    for (const surface of surfaces) {
      try {
        const markRect = mark.getBoundingClientRect();
        const surfaceRect = surface.getBoundingClientRect();
        if (surfaceRect.height <= 0) continue;
        const delta = (markRect.top + markRect.height / 2) - (surfaceRect.top + surfaceRect.height / 2);
        if (Math.abs(delta) > 3) surface.scrollTop = Math.max(0, surface.scrollTop + delta);
      } catch { /* a detached node cannot be centred */ }
    }
  };
  center();
  try {
    if (typeof mark.scrollIntoView === 'function') mark.scrollIntoView({ block: 'center', behavior: 'auto' });
  } catch { /* ignore */ }
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => { center(); });
    window.setTimeout(() => { center(); }, 120);
  }
}

/** Put `data-active` on exactly one match and scroll it to the middle. Returns its index or -1. */
function activateSearchMark(index) {
  const marks = searchMarkElements();
  if (marks.length === 0) return -1;
  const at = ((index % marks.length) + marks.length) % marks.length;
  for (let i = 0; i < marks.length; i += 1) {
    if (i === at) marks[i].setAttribute('data-active', 'true');
    else marks[i].removeAttribute('data-active');
  }
  centerSearchMark(marks[at]);
  return at;
}

function findScrollSurface() {
  if (typeof document === 'undefined') return null;
  const found = new Set();
  const addAncestors = (node) => {
    let current = node;
    while (current !== null && current !== undefined) {
      if (isScrollableElement(current)) { found.add(current); return; }
      current = current.parentElement ?? (current.parentNode && current.parentNode.host ? current.parentNode.host : null);
    }
  };
  if (typeof document.elementFromPoint === 'function' && typeof window !== 'undefined') {
    const points = [[window.innerWidth / 2, window.innerHeight / 2], [window.innerWidth / 2, window.innerHeight * 0.7], [window.innerWidth * 0.7, window.innerHeight * 0.4]];
    for (const point of points) {
      try { addAncestors(document.elementFromPoint(point[0], point[1])); } catch { /* ignore */ }
    }
  }
  for (const root of searchRoots()) {
    let all = [];
    try { all = root.querySelectorAll ? [...root.querySelectorAll('*')] : []; } catch { continue; }
    for (const el of all) if (isScrollableElement(el)) found.add(el);
  }
  let best = null;
  let bestArea = 0;
  for (const el of found) {
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    const area = rect === null ? 0 : rect.width * rect.height;
    if (best === null || area > bestArea) { best = el; bestArea = area; }
  }
  return best;
}
/**
 * The shell virtualises history: scrolling up stops at the loaded window and only the "load
 * earlier" row fetches more. A scroll control that ignores that row can never reach the top, which
 * is exactly why the previous version looked like a no-op. Find and press it before scrolling.
 */
function findLoadEarlierButton() {
  if (typeof document === 'undefined') return null;
  for (const root of searchRoots()) {
    let nodes = [];
    try { nodes = root.querySelectorAll ? [...root.querySelectorAll('button, [role="button"], a, span, div')] : []; } catch { continue; }
    for (const el of nodes) {
      const text = String(el.textContent ?? '').trim();
      if (text === '' || text.length > 24) continue;
      if (!/加载更早|加载更多|更早|load earlier|load more/i.test(text)) continue;
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (rect === null || rect.width < 8 || rect.height < 8) continue;
      if (typeof el.click === 'function') return el;
    }
  }
  return null;
}
function clickLoadEarlier() {
  const el = findLoadEarlierButton();
  if (el === null) return false;
  try { el.click(); return true; } catch { return false; }
}
const waitFor = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
/**
 * The history loader shows "加载中..." while a page is in flight. Clicking "加载更早" again in that
 * window is what made the top button look like it was being interrupted/blocked: every loop pressed
 * the row while the previous press was still loading, so nothing advanced.
 */
function isLoadingEarlier() {
  if (typeof document === 'undefined') return false;
  for (const root of searchRoots()) {
    let nodes = [];
    try { nodes = root.querySelectorAll ? [...root.querySelectorAll('button, [role="button"], a, span, div')] : []; } catch { continue; }
    for (const el of nodes) {
      const text = String(el.textContent ?? '').trim();
      if (text === '' || text.length > 24) continue;
      if (/^加载中|^loading|加载中\.\.\./i.test(text)) return true;
    }
  }
  return false;
}
/** Wait for an in-flight "load earlier" page to finish (or time out), then continue. */
async function waitForLoadSettled(timeoutMs = 6000) {
  let waited = 0;
  while (waited < timeoutMs) {
    if (!isLoadingEarlier()) return true;
    await waitFor(100);
    waited += 100;
  }
  return false;
}
async function scrollChatTurns() {
  const surface = findScrollSurface();
  const viewport = typeof window !== 'undefined' ? window.innerHeight : 800;
  const step = Math.round(Math.max(240, (surface !== null ? surface.clientHeight : viewport) * 1.8));
  if (surface !== null && surface.scrollTop <= 8) {
    if (isLoadingEarlier()) await waitForLoadSettled();
    else if (clickLoadEarlier()) await waitForLoadSettled();
  }
  const after = surface ?? findScrollSurface();
  if (after !== null) after.scrollTop = Math.max(0, after.scrollTop - step);
  else if (typeof window !== 'undefined') window.scrollBy({ top: -step, behavior: 'smooth' });
}
async function scrollChatTop() {
  // Load history until the "load earlier" row is gone, but never press it while a page is loading:
  // each press waits for the loader to settle and for the surface to actually grow, and two pages
  // that add nothing end the loop instead of spinning. Only then is the surface pinned to the top.
  let stagnant = 0;
  let lastHeight = -1;
  for (let i = 0; i < 40; i += 1) {
    if (isLoadingEarlier()) {
      await waitForLoadSettled();
      continue;
    }
    const surface = findScrollSurface();
    if (surface !== null) surface.scrollTop = 0;
    const before = surface !== null ? surface.scrollHeight : -1;
    if (!clickLoadEarlier()) break;
    await waitForLoadSettled();
    const after = findScrollSurface() !== null ? findScrollSurface().scrollHeight : -1;
    if (after <= before || after === lastHeight) stagnant += 1; else stagnant = 0;
    lastHeight = after;
    if (stagnant >= 2) break;
  }
  await waitForLoadSettled();
  for (let i = 0; i < 8; i += 1) {
    const surface = findScrollSurface();
    if (surface !== null) surface.scrollTop = 0;
    else if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
    await waitFor(70);
  }
}
/** One black circular button, anchored to the conversation column's top-right corner. */
function installFloatingScrollControl() {
  if (typeof document === 'undefined' || document.body === null) return null;
  const wrap = document.createElement('div');
  wrap.className = 'w2mScrollFloatWrap';
  wrap.setAttribute('data-w2m-scroll-float', 'true');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'w2mScrollFloatBtn';
  button.title = '向上滚动 3 轮（连续点击 3 次回到第一轮）';
  button.setAttribute('aria-label', '向上滚动');
  button.setAttribute('aria-description', '单次点击向上滚动三轮，连续点击三次回到第一轮');
  button.addEventListener('contextmenu', (event) => event.preventDefault());
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const shaft = document.createElementNS(ns, 'path');
  shaft.setAttribute('d', 'M12 19V5');
  const head = document.createElementNS(ns, 'path');
  head.setAttribute('d', 'M5 12l7-7 7 7');
  svg.appendChild(shaft);
  svg.appendChild(head);
  button.appendChild(svg);
  let clicks = 0;
  let resetTimer = null;
  const reset = () => { if (resetTimer !== null) { clearTimeout(resetTimer); resetTimer = null; } clicks = 0; };
  button.addEventListener('click', () => {
    clicks += 1;
    if (resetTimer !== null) clearTimeout(resetTimer);
    if (clicks >= 3) { reset(); void scrollChatTop(); return; }
    void scrollChatTurns();
    resetTimer = setTimeout(reset, 1200);
  });
  wrap.appendChild(button);
  document.body.appendChild(wrap);
  const place = () => {
    const surface = findScrollSurface();
    if (surface === null) {
      wrap.style.top = '120px';
      wrap.style.right = '16px';
      return;
    }
    const rect = surface.getBoundingClientRect();
    wrap.style.top = Math.max(8, Math.round(rect.top + 8)) + 'px';
    wrap.style.right = Math.max(12, Math.round(window.innerWidth - rect.right)) + 'px';
  };
  place();
  for (const delay of [120, 600, 1500]) setTimeout(place, delay);
  window.addEventListener('resize', place);
  let observer = null;
  let observed = null;
  const observe = () => {
    if (typeof ResizeObserver !== 'function') return;
    const surface = findScrollSurface();
    if (surface === observed) return;
    if (observer !== null) observer.disconnect();
    observed = surface;
    observer = new ResizeObserver(() => place());
    if (surface !== null) observer.observe(surface);
  };
  observe();
  const reObserve = setTimeout(observe, 800);
  const poll = setInterval(place, 1000);
  return () => {
    reset();
    clearTimeout(reObserve);
    clearInterval(poll);
    window.removeEventListener('resize', place);
    if (observer !== null) observer.disconnect();
    wrap.remove();
  };
}
function ConversationSearch() {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [count, setCount] = React.useState(0);
  const [cursor, setCursor] = React.useState(-1);
  const [pending, setPending] = React.useState(false);
  const inputRef = React.useRef(null);
  React.useEffect(() => { if (open && inputRef.current && inputRef.current.focus) inputRef.current.focus(); }, [open]);
  // v2.2.6: wait 1s after the last keystroke before walking the conversation (the v2.0.5 delay was
  // 3s, which read as "search does nothing" and was the reported complaint). One pass per settled
  // query is still what keeps typing cheap; the walk now covers the whole conversation and counts
  // every match, so a hit outside the current viewport is no longer reported as zero.
  const appliedRef = React.useRef('');
  const activeRef = React.useRef(-1);
  const paintRef = React.useRef(() => {});
  paintRef.current = (focus = false) => {
    const total = paintSearchMarks(appliedRef.current);
    setCount(total);
    setPending(false);
    if (total > 0) {
      const at = activateSearchMark(0);
      activeRef.current = at;
      setCursor(at);
      if (focus === true && at >= 0) centerSearchMark(searchMarkElements()[at]);
    } else {
      activeRef.current = -1;
      setCursor(-1);
    }
  };
  React.useEffect(() => {
    if (!open) { appliedRef.current = ''; activeRef.current = -1; clearSearchMarks(); setCount(0); setCursor(-1); setPending(false); }
  }, [open]);
  React.useEffect(() => {
    if (!open) return undefined;
    if (!searchQueryAllowed(query)) {
      // Refused query: no marks, no count, no scroll — the input itself stays usable.
      appliedRef.current = '';
      activeRef.current = -1;
      clearSearchMarks();
      setCount(0);
      setCursor(-1);
      setPending(false);
      return undefined;
    }
    setPending(true);
    const timer = setTimeout(() => { appliedRef.current = query; paintRef.current(true); }, 1000);
    return () => clearTimeout(timer);
  }, [open, query]);
  const step = (backwards) => {
    if (appliedRef.current === '') return;
    let marks = searchMarkElements();
    if (marks.length === 0) { paintRef.current(false); marks = searchMarkElements(); }
    if (marks.length === 0) return;
    const base = activeRef.current >= 0 ? activeRef.current : (backwards ? 0 : -1);
    const at = activateSearchMark(base + (backwards ? -1 : 1));
    if (at >= 0) {
      activeRef.current = at;
      setCursor(at);
    }
  };
  if (!open) {
    return h('span', { className: 'w2mSearchControls' }, [
      h('button', {
        key: 'find',
        type: 'button',
        className: 'w2mSearchToggle',
        title: '搜索本对话',
        'aria-label': '搜索本对话',
        onClick: () => setOpen(true),
      }, '🔍'),
    ]);
  }
  return h('div', { className: 'w2mSearchBox', 'data-w2m-search': 'box' }, [
    h('input', {
      key: 'q',
      ref: inputRef,
      className: 'w2mSearchInput',
      value: query,
      placeholder: '搜索本对话全部内容',
      onChange: (event) => setQuery(event.target.value),
      onKeyDown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          if (searchQueryAllowed(query)) { appliedRef.current = query; paintRef.current(true); }
        }
        if (event.key === 'Escape') { setOpen(false); setQuery(''); }
      },
    }),
    h('span', { key: 'count', className: 'w2mSearchCount' }, pending
      ? '…'
      : (count === 0 ? (searchQueryAllowed(query) ? '0' : '') : whenCount(count, cursor))),
    h('button', { key: 'prev', type: 'button', className: 'w2mSearchBtn', title: '上一个', onClick: () => step(true) }, '↑'),
    h('button', { key: 'next', type: 'button', className: 'w2mSearchBtn', title: '下一个', onClick: () => step(false) }, '↓'),
    h('button', { key: 'close', type: 'button', className: 'w2mSearchBtn', title: '关闭搜索', onClick: () => { activeRef.current = -1; setOpen(false); setQuery(''); clearSearchMarks(); } }, '×'),
  ]);
}
function whenCount(total, at) {
      return (at >= 0 ? at + 1 : 0) + '/' + total;
    }

    /** v1.9.4: the GPW tab in Settings, between Models and Plugins. */
    function GpwSettingsPage({ t }) {
      return h('div', { className: 'w2mGpw_settingsBody' }, h(GpwPanel, { t, sessionId: undefined, inline: true, onClose: () => {} }));
    }

    /** The floating launcher: a pending badge, and the panel fixed to the lower-right corner. */
    function GpwLauncher({ t, sessionId }) {
      const [available, setAvailable] = React.useState(null);
      const [open, setOpen] = React.useState(false);
      const [full, setFull] = React.useState(false);
      const [pendingCount, setPendingCount] = React.useState(0);
      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const response = await fetch('/api/w2m/gpw/state', { credentials: 'same-origin', headers: { accept: 'application/json' } });
            if (alive) setAvailable(response.status !== 404);
            const body = response.ok ? await response.json() : null;
            if (alive) setPendingCount(body?.ok === true && Array.isArray(body.pending) ? body.pending.length : 0);
          } catch {
            if (alive) setPendingCount(0);
          }
        };
        load();
        const timer = setInterval(load, 3000);
        const onOpen = () => setOpen(true);
        const onFull = () => setFull(true);
        window.addEventListener('w2m-gpw-open', onOpen);
        window.addEventListener('w2m-gpw-full', onFull);
        return () => {
          alive = false;
          clearInterval(timer);
          window.removeEventListener('w2m-gpw-open', onOpen);
          window.removeEventListener('w2m-gpw-full', onFull);
        };
      }, []);
      if (available !== true) return null;
      return h(React.Fragment, null, [
        h('button', {
          key: 'launcher',
          type: 'button',
          className: 'w2mGpw_launcher',
          title: pendingCount > 0 ? t('gpwPendingCount', { count: pendingCount }) : t('gpwLauncher'),
          'aria-expanded': open,
          onClick: () => setOpen((wasOpen) => !wasOpen),
        }, [
          t('gpwLauncher'),
          pendingCount > 0 ? h('span', { key: 'badge', className: 'w2mGpw_badge' }, String(pendingCount)) : null,
        ]),
        open ? h(GpwPanel, { key: 'panel', t, sessionId, onClose: () => setOpen(false) }) : null,
        full ? h(GpwFullPage, { key: 'full', t, sessionId, onClose: () => setFull(false) }) : null,
      ]);
    }

    /**
     * v1.7.9: the inline approval prompt -- an interception asks a question in the composer row
     * (allow once / deny once / open the panel) instead of waiting silently for the operator.
     */
    function GpwPrompt({ t, sessionId }) {
      const [state, setState] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const response = await fetch('/api/w2m/gpw/state', { credentials: 'same-origin', headers: { accept: 'application/json' } });
            const body = response.ok ? await response.json() : null;
            if (alive) setState(body);
          } catch {
            if (alive) setState(null);
          }
        };
        load();
        const timer = setInterval(load, 2000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);
      const pendingAll = Array.isArray(state?.pending) ? state.pending : [];
      // v1.8.1: an approval belongs to the conversation that raised it; another session must never show it.
      const pending = pendingAll.filter((item) => item?.session_id === null || item?.session_id === undefined || item?.session_id === sessionId);
      if (pending.length === 0) return null;
      const item = pending[0];
      const decide = async (decision) => {
        setBusy(true);
        try {
          await fetch('/api/w2m/gpw/decide', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ id: item.id, decision }),
          });
        } catch {
          /* the next poll shows the queue again */
        } finally {
          setBusy(false);
        }
      };
      const openPanel = () => {
        try {
          window.dispatchEvent(new CustomEvent('w2m-gpw-open'));
        } catch {
          /* no window in a headless render */
        }
      };
      return h('div', { className: 'w2mGpw_prompt', 'data-w2m-gpw-prompt': 'inline' }, [
        h('span', { key: 'label', className: 'w2mGpw_promptLabel' }, pending.length > 1
          ? t('gpwPendingCount', { count: pending.length })
          : t('gpwPendingShort', { tool: item.tool ?? 'tool' })),
        h('span', { key: 'level', className: 'w2mGpw_dot', 'data-c': item.level ?? item.color ?? 'yellow' }),
        h('span', { key: 'countdown', className: 'w2mGpwCountdown' }, gpwCountdownText(item)),
        item.ai?.reason ? h('span', { key: 'ai', className: 'w2mGpwAiReason' }, 'AI：' + (item.ai.action === 'deny' ? '建议拒绝' : '建议允许') + ' · ' + String(item.ai.reason ?? '')) : null,
        h('button', { key: 'a', type: 'button', className: 'w2mGpw_btn', disabled: busy, onClick: () => decide('allow') }, t('gpwAllowOnce')),
        h('button', { key: 'd', type: 'button', className: 'w2mGpw_btn', disabled: busy, onClick: () => decide('deny') }, t('gpwDenyOnce')),
        h('button', { key: 'o', type: 'button', className: 'w2mGpw_btn', disabled: busy, onClick: openPanel }, t('gpwOpenPanel')),
      ]);
    }

    /** v1.6.8: one button beside the relay rows: check npm for a newer plugin, install it, ask for a restart. */
function PluginUpdate({ t }) {
  const [state, setState] = React.useState({ status: 'idle', info: null, error: null });
  const call = async (method, body) => {
    const response = await fetch(PLUGIN_UPDATE_ROUTE, {
      method, credentials: 'same-origin',
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json = null;
    try { json = await response.json(); } catch { /* keep null */ }
    return { status: response.status, json };
  };
  const onClick = async () => {
    setState({ status: 'checking', info: null, error: null });
    try {
      const checked = await call('GET');
      const info = checked.json ?? {};
      if (info.ok !== true) { setState({ status: 'error', info, error: info.error ?? 'update check failed' }); return; }
      if (info.update_available !== true) { setState({ status: 'current', info, error: null }); return; }
      setState({ status: 'applying', info, error: null });
      const applied = await call('POST', { action: 'apply' });
      const result = applied.json ?? {};
      if (result.ok !== true) { setState({ status: 'error', info: result, error: result.error ?? result.reason ?? 'update failed' }); return; }
      setState({ status: 'installed', info: result, error: null });
    } catch (error) {
      setState({ status: 'error', info: null, error: error instanceof Error ? error.message : String(error) });
    }
  };
  const label = state.status === 'checking' ? t('updateChecking')
    : state.status === 'applying' ? t('updating')
    : state.status === 'current' ? t('updateCurrent', { version: state.info?.current ?? '?' })
    : state.status === 'installed' ? t('updateInstalled', { version: state.info?.to ?? state.info?.latest ?? '?' })
    : t('updateButton');
  const disabled = state.status === 'checking' || state.status === 'applying';
  return h('div', { className: cls('relayHint'), 'data-w2m-update': state.status }, [
    h('button', { key: 'b', type: 'button', className: cls('relayToggle'), disabled, onClick: (event) => { event.stopPropagation(); onClick(); } }, label),
    state.status === 'installed' ? h('div', { key: 'r', className: cls('relayHint') }, t('restartHint')) : null,
    state.status === 'error' ? h('div', { key: 'e', className: cls('relayHint') }, String(state.error ?? 'error')) : null,
  ]);
}
/**
 * v1.9.3: the GPW entry in the LEFT sidebar footer. It is always rendered and carries no close
 * affordance -- the operator asked for a permanent entry in addition to the composer and the
 * floating launcher. The click reuses the launcher's event so there is one panel, not two.
 */
function _GpwSidebarFooter() {
  return h('button', {
    type: 'button',
    className: 'w2mGpw_sideEntry',
    'data-w2m-gpw-sidebar': 'true',
    title: 'GPW 文件夹策略',
    onClick: () => {
      try { window.dispatchEvent(new CustomEvent('w2m-gpw-open')); } catch { /* headless render */ }
    },
  }, [
    h('span', { key: 'i', className: 'w2mGpw_sideIcon', 'aria-hidden': 'true' }, '📁'),
    h('span', { key: 'l', className: 'w2mGpw_sideLabel' }, 'GPW'),
  ]);
}

const AUTO_UPDATE_PREF = 'w2m:plugin-auto-update';

/**
 * v1.9.3: the update section on the plugin settings page.
 *
 * Two operator requests meet here: a check that still says something when the installed build is
 * old (the old button lived inside the composer dropdown and was easy to miss), and an auto-update
 * switch that actually performs the install instead of only remembering a preference.
 */
function UpdateSettingsSection() {
  const [state, setState] = React.useState({ status: 'idle', info: null, error: null });
  const [auto, setAuto] = React.useState(false);
  React.useEffect(() => {
    try { setAuto(globalThis.localStorage?.getItem(AUTO_UPDATE_PREF) === '1'); } catch { /* storage off */ }
  }, []);
  const run = React.useCallback(async ({ install }) => {
    setState({ status: 'checking', info: null, error: null });
    try {
      const checked = await fetch(PLUGIN_UPDATE_ROUTE, { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } });
      const info = await checked.json().catch(() => ({}));
      if (info.ok !== true) { setState({ status: 'error', info, error: info.error ?? 'update check failed' }); return; }
      if (install !== true || info.update_available !== true) {
        setState({ status: info.update_available === true ? 'available' : 'current', info, error: null });
        return;
      }
      setState({ status: 'applying', info, error: null });
      const applied = await fetch(PLUGIN_UPDATE_ROUTE, { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'apply' }) });
      const result = await applied.json().catch(() => ({}));
      if (result.ok !== true) { setState({ status: 'error', info: result, error: result.error ?? result.reason ?? 'update failed' }); return; }
      setState({ status: 'installed', info: { ...info, ...result }, error: null });
    } catch (error) {
      setState({ status: 'error', info: null, error: error instanceof Error ? error.message : String(error) });
    }
  }, []);
  const toggleAuto = (event) => {
    const next = event?.target?.checked === true;
    setAuto(next);
    try { globalThis.localStorage?.setItem(AUTO_UPDATE_PREF, next ? '1' : '0'); } catch { /* storage off */ }
    if (next) run({ install: true });
  };
  // v1.9.3: state the update picture as soon as the section opens, so an outdated install is
  // visible without a click; the auto path below only adds the install step.
  React.useEffect(() => { run({ install: false }); }, [run]);
  React.useEffect(() => { if (auto) run({ install: true }); }, [auto, run]);
  // v1.9.4: an installed update becomes live on reload; DSH reloads the client bundle without a reinstall.
  React.useEffect(() => {
    if (state.status !== 'installed') return undefined;
    const timer = setTimeout(() => { try { window.location.reload(); } catch { /* headless */ } }, 1500);
    return () => clearTimeout(timer);
  }, [state.status]);
  const busy = state.status === 'checking' || state.status === 'applying';
  const statusText = state.status === 'checking' ? '正在检测更新…'
    : state.status === 'applying' ? '正在安装更新…'
    : state.status === 'available' ? ('发现新版本 ' + (state.info?.latest ?? '?') + '（当前 ' + (state.info?.current ?? '?') + '）')
    : state.status === 'installed' ? ('已安装 ' + (state.info?.to ?? state.info?.latest ?? '?') + '，重启后生效')
    : state.status === 'current' ? ('已是最新版本 ' + (state.info?.current ?? state.info?.latest ?? '?'))
    : state.status === 'error' ? ('更新失败：' + String(state.error ?? 'unknown'))
    : '检测插件是否有新版本；开启自动更新后每次启动自动安装。';
  return h('div', { className: 'w2mUpdateSection', 'data-w2m-update-section': state.status }, [
    h('div', { key: 's', className: 'w2mUpdateStatus' }, statusText),
    h('div', { key: 'row', className: 'w2mUpdateRow' }, [
      h('button', { key: 'check', type: 'button', className: 'w2mUpdateBtn', disabled: busy, onClick: () => run({ install: false }) }, '检测更新'),
      state.status === 'available'
        ? h('button', { key: 'install', type: 'button', className: 'w2mUpdateBtn', disabled: busy, onClick: () => run({ install: true }) }, '立即更新')
        : null,
      h('label', { key: 'auto', className: 'w2mUpdateAuto' }, [
        h('input', { key: 'c', type: 'checkbox', checked: auto, disabled: state.status === 'applying', onChange: toggleAuto }),
        h('span', { key: 'l' }, '自动更新'),
      ]),
    ]),
  ]);
}

    /**
     * The `@machine` token the target control writes into the composer: a *visible handle*, not the dispatch
     * decision (the host-side selection store stays the source of truth and `w2m_run` reads it). A name that
     * is not one safe word is quoted, because DSH's `@` trigger runs to the next whitespace; a name with a
     * quote inside yields null — the selection still works, it simply gets no token.
     *
     * @param {string|null|undefined} name The machine's display name.
     * @returns {string|null} `@name`, `@"name with spaces"`, or null.
     */
    function targetTokenForName(name) {
      if (typeof name !== 'string') return null;
      const trimmed = name.trim();
      if (trimmed === '' || /[\r\n"]/.test(trimmed)) return null;
      return /^[A-Za-z0-9_-]+$/.test(trimmed) ? `@${trimmed}` : `@"${trimmed}"`;
    }

    /** Occurrence offsets are clipboard offsets; sort them so both maps walk one order. */
    function sortedOccurrences(occurrences) {
      return (Array.isArray(occurrences) ? occurrences : [])
        .filter((entry) => entry !== null && typeof entry === 'object'
          && Number.isInteger(entry.offset) && Number.isInteger(entry.length) && entry.length > 0)
        .slice()
        .sort((left, right) => left.offset - right.offset);
    }

    /**
     * Clipboard offset → editor (detect) offset.
     *
     * A reference chip is one U+FFFC in the editor but its whole clipboard text in the draft, so
     * the two coordinate spaces diverge after every chip. Positions inside a chip are clamped to
     * its editor position; a token boundary never lands there.
     */
    function clipboardToDetect(offset, occurrences) {
      let shift = 0;
      for (const occurrence of sortedOccurrences(occurrences)) {
        if (offset <= occurrence.offset) break;
        if (offset < occurrence.offset + occurrence.length) return occurrence.offset - shift + 1;
        shift += occurrence.length - 1;
      }
      return offset - shift;
    }

    /** Editor (detect) offset → clipboard offset; the inverse of {@link clipboardToDetect}. */
    function detectToClipboard(offset, occurrences) {
      let shift = 0;
      for (const occurrence of sortedOccurrences(occurrences)) {
        const start = occurrence.offset - shift;
        if (offset <= start) break;
        if (offset < start + 1) return occurrence.offset;
        shift += occurrence.length - 1;
      }
      return offset + shift;
    }

    /** Find a token in the draft, requiring a word boundary on both sides. */
    function targetTokenSpan(draft, token) {
      if (typeof draft !== 'string' || typeof token !== 'string' || token === '') return null;
      let from = 0;
      while (from <= draft.length) {
        const start = draft.indexOf(token, from);
        if (start < 0) return null;
        const before = start === 0 ? '' : draft.charAt(start - 1);
        const after = draft.charAt(start + token.length);
        const beforeOk = start === 0 || /\s/.test(before);
        const afterOk = after === '' || /\s/.test(after) || /[.,;:!?，。；：！？、]/.test(after);
        if (beforeOk && afterOk) return { start, end: start + token.length };
        from = start + 1;
      }
      return null;
    }

    /**
     * The editor span that removes one token without leaving a double word gap.
     *
     * Letting a token go and leaving its separating space turns "@alpha run" into " run", which is
     * visibly not the draft the operator typed. Only one ASCII space is eaten, and a newline is
     * never eaten: the plugin owns the token, not the paragraph around it.
     */
    function targetTokenRemoval(draft, span, occurrences) {
      let clipboardEnd = span.end;
      if (draft.charAt(clipboardEnd) === ' ') clipboardEnd += 1;
      return {
        start: clipboardToDetect(span.start, occurrences),
        end: clipboardToDetect(clipboardEnd, occurrences),
      };
    }

    /**
     * Plan the one editor edit that keeps the visible token in step with a target change.
     *
     * Rules (all deliberately conservative):
     *   · switching A → B replaces the old `@A` instead of leaving two targets in the draft;
     *   · the new token is only inserted when the host accepted the selection;
     *   · clearing the selection removes only the token this plugin inserted;
     *   · an existing `@B` is never duplicated;
     *   · a name that cannot be represented as a token is left alone rather than guessed.
     *
     * @returns {{kind: 'none'|'present'|'remove'|'replace'|'insert', text?: string,
     *   start?: number, end?: number, reason?: string}}
     */
    function planTargetMention(input = {}) {
      const draft = typeof input.draft === 'string' ? input.draft : '';
      const occurrences = sortedOccurrences(input.occurrences);
      const caret = input.caret !== null && typeof input.caret === 'object' ? input.caret : {};
      const nextToken = targetTokenForName(input.nextName);
      const previousToken = targetTokenForName(input.previousName);
      const previousSpan = previousToken === null ? null : targetTokenSpan(draft, previousToken);

      if (nextToken === null) {
        if (previousSpan === null) return { kind: previousToken === null ? 'none' : 'present', reason: 'no-token' };
        return {
          kind: 'remove',
          ...targetTokenRemoval(draft, previousSpan, occurrences),
          draftRev: Number.isInteger(caret.draftRev) ? caret.draftRev : 0,
        };
      }

      const nextSpan = targetTokenSpan(draft, nextToken);
      if (nextSpan !== null) {
        if (previousSpan !== null && previousToken !== nextToken) {
          return {
            kind: 'remove',
            ...targetTokenRemoval(draft, previousSpan, occurrences),
            draftRev: Number.isInteger(caret.draftRev) ? caret.draftRev : 0,
          };
        }
        return { kind: 'present' };
      }

      if (previousSpan !== null) {
        return {
          kind: 'replace',
          text: nextToken,
          start: clipboardToDetect(previousSpan.start, occurrences),
          end: clipboardToDetect(previousSpan.end, occurrences),
          draftRev: Number.isInteger(caret.draftRev) ? caret.draftRev : 0,
        };
      }

      const start = Number.isInteger(caret.start) ? caret.start : 0;
      const end = Number.isInteger(caret.end) ? caret.end : start;
      // Inserting at a non-collapsed selection must not consume what the operator selected:
      // the selection is where their caret is, not text this control owns. Anchor at its end.
      const at = end;
      const clipboardAt = detectToClipboard(at, occurrences);
      const lead = clipboardAt > 0 && !/\s/.test(draft.charAt(clipboardAt - 1)) ? ' ' : '';
      const tail = /\s/.test(draft.charAt(clipboardAt)) ? '' : ' ';
      return {
        kind: 'insert',
        text: lead + nextToken + tail,
        start: at,
        end: at,
        draftRev: Number.isInteger(caret.draftRev) ? caret.draftRev : 0,
      };
    }

    /** Put the caret back in the composer after the menu closes; best effort, never fatal. */
    function focusComposer() {
      if (typeof document === 'undefined') return;
      try {
        const node = document.querySelector('[data-composer-input]');
        if (node !== null && typeof node.focus === 'function') node.focus({ preventScroll: true });
      } catch { /* a detached or re-rendered editor is not an error */ }
    }

    /** A composition without the input seat keeps the control working, minus the token edit. */
    function useNoComposerInput() {
      return null;
    }

    /** Stable selector: the whole input snapshot, never a fresh derived object. */
    function selectComposerInput(snapshot) {
      return snapshot;
    }

    /**
     * v2.2.1: the settings-page fleet pin.
     *
     * The operator pastes an old fleet key, sees the fleet id it derives, compares that with the
     * expected id, and only then saves. The host route writes an independent `fleet-config.json`
     * with a backup; this component never edits `cordis.patch.yml` and never displays the key back.
     */
    function FleetConfigSection() {
      const [state, setState] = React.useState(null);
      const [keyInput, setKeyInput] = React.useState('');
      const [expectedId, setExpectedId] = React.useState('');
      const [preview, setPreview] = React.useState(null);
      const [confirmed, setConfirmed] = React.useState(false);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [saved, setSaved] = React.useState(null);

      const call = async (init) => {
        try {
          const response = await fetch('/api/w2m/fleet-config', {
            credentials: 'same-origin',
            headers: { accept: 'application/json', ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }) },
            ...init,
          });
          let body = null;
          try { body = await response.json(); } catch { body = null; }
          if (response.status === 404) return { ok: false, routeMissing: true, error: 'this host does not serve the fleet-config route' };
          if (response.ok !== true || body?.ok === false) {
            return { ok: false, error: body?.error ?? body?.code ?? `HTTP ${response.status}`, body };
          }
          return { ok: true, body };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      };

      const load = React.useCallback(async () => {
        const result = await call({ method: 'GET' });
        if (result.ok) setState(result.body);
        else setError(result.routeMissing ? '当前 DSH 没有编队绑定路由（插件版本过旧或未挂载）' : (result.error ?? '读取失败'));
      }, []);
      React.useEffect(() => { load(); }, [load]);

      const previewKey = async () => {
        const key = keyInput.trim();
        if (key === '') return;
        setBusy(true);
        setError(null);
        setSaved(null);
        setConfirmed(false);
        try {
          const result = await call({ method: 'POST', body: JSON.stringify({ action: 'preview', fleet_key: key, expected_fleet_id: expectedId.trim() }) });
          if (!result.ok) { setPreview(null); setError(result.error ?? '无法计算 fleet_id'); return; }
          setPreview(result.body);
        } finally { setBusy(false); }
      };

      const save = async () => {
        const key = keyInput.trim();
        if (key === '' || preview === null || confirmed !== true) return;
        setBusy(true);
        setError(null);
        try {
          const result = await call({
            method: 'POST',
            body: JSON.stringify({ action: 'save', fleet_key: key, expected_fleet_id: preview.fleet_id }),
          });
          if (!result.ok) { setError(result.error ?? '保存失败'); return; }
          setSaved(result.body);
          setKeyInput('');
          setPreview(null);
          setConfirmed(false);
          await load();
        } finally { setBusy(false); }
      };

      const expectedMismatch = preview !== null && expectedId.trim() !== ''
        && String(preview.fleet_id).toLowerCase() !== expectedId.trim().toLowerCase();
      const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', wordBreak: 'break-all' };
      return h('div', { className: 'w2mGpw_admin' }, [
        h('div', { key: 'head', className: 'w2mGpw_adminHead' }, [
          h('h1', { key: 'h', className: 'w2mGpw_adminTitle' }, '编队绑定'),
          h('div', { key: 'sub', className: 'w2mGpw_adminSub' },
            '把本机固定到指定编队。保存到独立的 fleet-config.json（0600），不改 cordis.patch.yml；保存后重启 DSH 才生效。'),
        ]),
        error === null ? null : h('div', { key: 'err', className: 'w2mGpw_adminNote' }, error),
        h('div', { key: 'current', className: 'w2mGpw_adminCard' }, [
          h('div', { key: 's', className: 'w2mGpw_adminSub' }, state === null
            ? '读取中…'
            : state.configured === true
              ? `已配置 · policy ${String(state.policy ?? '?')} · 指纹 ${String(state.fingerprint ?? '').slice(0, 12)}`
              : '未配置：当前按 fleetKeyPolicy 的默认策略绑定'),
          state?.fleet_id ? h('div', { key: 'id', style: mono }, 'fleet_id: ' + state.fleet_id) : null,
          state?.path ? h('div', { key: 'p', className: 'w2mGpw_adminSub' }, '文件：' + state.path) : null,
        ]),
        h('div', { key: 'form', className: 'w2mGpw_adminCard' }, [
          h('div', { key: 'row', className: 'w2mGpw_adminToolbar' }, [
            h('input', {
              key: 'k',
              className: 'w2mGpw_adminInput',
              type: 'password',
              value: keyInput,
              placeholder: '旧 fleet key（保存后只显示指纹，不回显）',
              onChange: (event) => { setKeyInput(event.target.value); setPreview(null); setConfirmed(false); },
            }),
            h('button', { key: 'c', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy || keyInput.trim() === '', onClick: previewKey }, '计算 fleet_id'),
          ]),
          h('div', { key: 'row2', className: 'w2mGpw_adminToolbar', style: { marginTop: '8px' } }, [
            h('input', {
              key: 'e',
              className: 'w2mGpw_adminInput',
              value: expectedId,
              placeholder: '期望的 fleet_id（可选，例如 004945ed…）',
              onChange: (event) => { setExpectedId(event.target.value); setConfirmed(false); },
            }),
          ]),
          preview === null ? null : h('div', { key: 'preview', style: { marginTop: '12px' } }, [
            h('div', { key: 'l', className: 'w2mGpw_adminSub' }, '这个 key 算出的 fleet_id：'),
            h('div', { key: 'id', style: { ...mono, margin: '4px 0 8px' } }, String(preview.fleet_id)),
            expectedMismatch
              ? h('div', { key: 'bad', className: 'w2mGpw_adminNote' }, '与期望值不一致，不能保存。请核对 key 或期望值。')
              : h('label', { key: 'ok', className: 'w2mGpw_adminSub', style: { display: 'flex', gap: '8px', alignItems: 'center' } }, [
                  h('input', {
                    key: 'c',
                    type: 'checkbox',
                    checked: confirmed,
                    disabled: expectedMismatch,
                    onChange: (event) => setConfirmed(event.target.checked),
                  }),
                  h('span', { key: 't' }, '我确认这是目标编队，保存并固定'),
                ]),
            h('button', {
              key: 'save',
              type: 'button',
              className: 'w2mGpw_adminBtn',
              style: { marginTop: '8px' },
              disabled: busy || confirmed !== true || expectedMismatch,
              onClick: save,
            }, '保存并固定到该编队'),
          ]),
          saved === null ? null : h('div', { key: 'saved', className: 'w2mGpw_adminNote' }, [
            h('div', { key: 'a' }, '已保存。重启 DSH 后生效；本页不会自动重启。'),
            h('div', { key: 'b', style: mono }, 'fleet_id: ' + String(saved.fleet_id ?? '')),
            saved.backup ? h('div', { key: 'c' }, '备份：' + saved.backup) : null,
          ]),
        ]),
      ]);
    }

    /**
     * v3.7.9: the systematic parameter centre.
     *
     * The catalogue is served by `/api/w2m/config-center` and is the page's contract: each row is
     * an actual `cordis.patch.yml` block, each field carries its bounds and a writable flag, and
     * secrets are only ever shown as "configured". Saving sends a validated change set; the host
     * writes one backup and edits only the touched lines, so comments and neighbouring rows stay.
     */
    function ConfigCenterSection() {
      const [state, setState] = React.useState(null);
      const [drafts, setDrafts] = React.useState({});
      const [initial, setInitial] = React.useState({});
      const [collapsed, setCollapsed] = React.useState({});
      const [query, setQuery] = React.useState('');
      const [error, setError] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [busy, setBusy] = React.useState(false);

      const call = async (init) => {
        try {
          const response = await fetch('/api/w2m/config-center', {
            credentials: 'same-origin',
            headers: { accept: 'application/json', ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }) },
            ...init,
          });
          let body = null;
          try { body = await response.json(); } catch { body = null; }
          if (response.status === 404) return { ok: false, error: '当前 DSH 没有参数中心路由（插件版本过旧或未挂载）' };
          if (response.ok !== true || body?.ok === false) return { ok: false, error: body?.error ?? body?.code ?? `HTTP ${response.status}` };
          return { ok: true, body };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      };

      const hydrate = (body) => {
        const nextDrafts = {};
        const nextInitial = {};
        for (const group of Array.isArray(body?.groups) ? body.groups : []) {
          for (const field of Array.isArray(group.fields) ? group.fields : []) {
            if (field.writable !== true) continue;
            const key = group.id + '.' + field.key;
            let value;
            if (field.secret === true) value = '';
            else if (field.type === 'json') value = field.value === null ? '' : JSON.stringify(field.value, null, 2);
            else if (field.type === 'stringArray') value = Array.isArray(field.value) ? field.value.join('\n') : '';
            else if (field.type === 'boolean') value = field.value === true;
            else value = field.value === null || field.value === undefined ? '' : String(field.value);
            nextDrafts[key] = value;
            nextInitial[key] = value;
          }
        }
        setDrafts(nextDrafts);
        setInitial(nextInitial);
        setCollapsed((previous) => Object.keys(previous).length > 0 ? previous : {
          w2m: false, 'dsh-desktop': false, 'dsh-p2p-webrtc': false,
          'dsh-p2p-v2': true, 'dsh-teams': true, 'dsh-fix': true,
          'dsh-gpw-v2': true, 'dsh-gpw': true,
        });
      };

      const load = React.useCallback(async () => {
        const result = await call({ method: 'GET' });
        if (result.ok !== true) { setError(result.error ?? '读取失败'); return; }
        setState(result.body);
        hydrate(result.body);
        setError(null);
      }, []);
      React.useEffect(() => { load(); }, [load]);

      const index = React.useMemo(() => {
        const out = {};
        for (const group of Array.isArray(state?.groups) ? state.groups : []) {
          for (const field of Array.isArray(group.fields) ? group.fields : []) out[group.id + '.' + field.key] = { group, field };
        }
        return out;
      }, [state]);

      const sameJson = (left, right) => {
        try { return JSON.stringify(JSON.parse(left)) === JSON.stringify(JSON.parse(right)); } catch { return String(left) === String(right); }
      };
      const isDirty = (key) => {
        const item = index[key];
        if (item === undefined) return false;
        const field = item.field;
        const draft = drafts[key];
        const before = initial[key];
        if (field.secret === true) return String(draft ?? '').trim() !== '';
        if (field.type === 'json') return sameJson(draft ?? '', before ?? '') !== true;
        if (field.type === 'stringArray') {
          const split = (text) => String(text ?? '').split(/[\n,]/).map((part) => part.trim()).filter((part) => part !== '');
          return JSON.stringify(split(draft)) !== JSON.stringify(split(before));
        }
        if (field.type === 'int' || field.type === 'number') return String(draft ?? '') !== String(before ?? '');
        if (field.type === 'boolean') return (draft === true) !== (before === true);
        return String(draft ?? '') !== String(before ?? '');
      };
      const dirtyCount = Object.keys(index).filter((key) => isDirty(key)).length;

      const setDraft = (key, value) => setDrafts((previous) => ({ ...previous, [key]: value }));

      const collect = () => {
        const changes = [];
        for (const key of Object.keys(index)) {
          if (isDirty(key) !== true) continue;
          const { group, field } = index[key];
          const draft = drafts[key];
          if (field.secret === true) {
            const value = String(draft ?? '').trim();
            if (value !== '') changes.push({ row: group.id, key: field.key, value });
            continue;
          }
          if (field.type === 'json') {
            try { changes.push({ row: group.id, key: field.key, value: JSON.parse(String(draft || 'null')) }); } catch { return { error: `${field.label} 不是合法 JSON` }; }
            continue;
          }
          if (field.type === 'stringArray') {
            changes.push({ row: group.id, key: field.key, value: String(draft ?? '').split(/[\n,]/).map((part) => part.trim()).filter((part) => part !== '') });
            continue;
          }
          if (field.type === 'int' || field.type === 'number') {
            const value = Number(draft);
            if (Number.isFinite(value) !== true) return { error: `${field.label} 必须是${field.type === 'int' ? '整数' : '数字'}` };
            changes.push({ row: group.id, key: field.key, value });
            continue;
          }
          if (field.type === 'boolean') { changes.push({ row: group.id, key: field.key, value: draft === true }); continue; }
          changes.push({ row: group.id, key: field.key, value: String(draft ?? '') });
        }
        return { changes };
      };

      const save = async () => {
        const collected = collect();
        if (collected.error !== undefined) { setError(collected.error); return; }
        if (collected.changes.length === 0) { setNotice('没有修改。'); return; }
        setBusy(true); setError(null); setNotice(null);
        try {
          const result = await call({ method: 'POST', body: JSON.stringify({ action: 'save', changes: collected.changes }) });
          if (result.ok !== true) { setError(result.error ?? '保存失败'); return; }
          setNotice(`已保存 ${collected.changes.length} 项。重启 DSH 后生效。` + (result.body?.backup ? ' 备份：' + result.body.backup : ''));
          await load();
        } finally { setBusy(false); }
      };

      const resetGroup = async (group) => {
        if (typeof window !== 'undefined' && !window.confirm(`把「${group.title}」中当前已存在的可写字段恢复为默认值？这会写入 cordis.patch.yml。`)) return;
        setBusy(true); setError(null); setNotice(null);
        try {
          const result = await call({ method: 'POST', body: JSON.stringify({ action: 'reset', rows: [group.id] }) });
          if (result.ok !== true) { setError(result.error ?? '恢复默认失败'); return; }
          setNotice(`已恢复「${group.title}」的默认值。重启 DSH 后生效。` + (result.body?.backup ? ' 备份：' + result.body.backup : ''));
          await load();
        } finally { setBusy(false); }
      };

      const toggleGroup = async (group) => {
        if (group.disabled !== true && typeof window !== 'undefined' && !window.confirm(`停用「${group.title}」会让该 row 在下次启动时不再加载。继续？`)) return;
        setBusy(true); setError(null); setNotice(null);
        try {
          const result = await call({ method: 'POST', body: JSON.stringify({ action: 'toggle', row: group.id, disabled: group.disabled !== true }) });
          if (result.ok !== true) { setError(result.error ?? '切换失败'); return; }
          setNotice(`${group.disabled === true ? '已启用' : '已停用'}「${group.title}」。重启 DSH 后生效。` + (result.body?.backup ? ' 备份：' + result.body.backup : ''));
          await load();
        } finally { setBusy(false); }
      };

      const copy = async () => {
        try {
          await navigator.clipboard.writeText(JSON.stringify(state, null, 2));
          setNotice('已复制当前参数目录 JSON。');
        } catch { setError('浏览器拒绝了剪贴板访问。'); }
      };

      const badge = (text, kind) => h('span', { className: 'w2mGpw_adminBadge', 'data-kind': kind, style: { marginRight: '4px' } }, text);

      const control = (group, field) => {
        const key = group.id + '.' + field.key;
        const draft = drafts[key];
        if (field.writable !== true) return h('div', { className: 'w2mGpw_adminSub' }, '只读：' + String(field.note ?? '无写入路径'));
        if (field.type === 'boolean') {
          return h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, [
            h('input', { type: 'checkbox', checked: draft === true, disabled: busy, onChange: (event) => setDraft(key, event.target.checked) }),
            h('span', { key: 't', className: 'w2mGpw_adminSub' }, draft === true ? '启用' : '停用'),
          ]);
        }
        if (field.type === 'enum') {
          return h('select', { className: 'w2mGpw_adminInput', value: String(draft ?? ''), disabled: busy, onChange: (event) => setDraft(key, event.target.value) },
            (Array.isArray(field.values) ? field.values : []).map((value) => h('option', { key: value, value }, value === '' ? '使用默认' : value)));
        }
        if (field.type === 'int' || field.type === 'number') {
          return h('input', {
            className: 'w2mGpw_adminInput',
            type: 'number',
            min: field.min ?? undefined,
            max: field.max ?? undefined,
            step: field.type === 'number' ? 'any' : '1',
            value: String(draft ?? ''),
            disabled: busy,
            onChange: (event) => setDraft(key, event.target.value),
          });
        }
        if (field.type === 'secret') {
          return h('input', { className: 'w2mGpw_adminInput', type: 'password', autoComplete: 'off', value: String(draft ?? ''), disabled: busy, placeholder: field.configured === true ? '已配置；留空保持不变，输入新值覆盖' : '未配置；输入值保存', onChange: (event) => setDraft(key, event.target.value) });
        }
        if (field.type === 'json' || field.type === 'stringArray') {
          return h('textarea', {
            className: 'w2mGpw_adminInput',
            style: { minHeight: '62px', padding: '8px 10px', width: '100%', boxSizing: 'border-box', resize: 'vertical' },
            value: String(draft ?? ''),
            disabled: busy,
            placeholder: field.type === 'json' ? (field.complex === true ? '当前是嵌套 YAML 块；输入 JSON 覆盖' : 'JSON') : (Array.isArray(field.values) ? '每行一项；可用：' + field.values.join(', ') : '每行一项，或用逗号分隔'),
            onChange: (event) => setDraft(key, event.target.value),
          });
        }
        return h('input', { className: 'w2mGpw_adminInput', value: String(draft ?? ''), disabled: busy, placeholder: String(field.default ?? ''), onChange: (event) => setDraft(key, event.target.value) });
      };

      const fieldRow = (group, field) => {
        const key = group.id + '.' + field.key;
        const dirty = isDirty(key);
        return h('div', { key, style: { display: 'grid', gridTemplateColumns: 'minmax(180px, 1.1fr) minmax(240px, 2fr)', gap: '12px', alignItems: 'start', padding: '10px 0', borderTop: '1px solid rgba(127,127,127,.16)' } }, [
          h('div', { key: 'meta' }, [
            h('div', { key: 'label', style: { fontWeight: dirty ? 600 : 400 } }, field.label + (dirty ? ' *' : '')),
            h('div', { key: 'key', className: 'w2mGpw_adminSub', style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' } }, key),
            h('div', { key: 'badges', style: { marginTop: '4px' } }, [
              field.secret === true ? badge('密钥', 'blacklist') : null,
              field.writable !== true ? badge('只读', 'blacklist') : null,
              field.danger === true ? badge('危险', 'blacklist') : null,
              field.complex === true ? badge('嵌套 YAML', 'whitelist') : null,
              field.expression === true ? badge('表达式', 'whitelist') : null,
              field.source === 'default' ? badge('默认') : null,
              field.row_present === false ? badge('新增覆盖') : null,
            ]),
          ]),
          h('div', { key: 'control' }, [
            control(group, field),
            field.note ? h('div', { key: 'note', className: 'w2mGpw_adminSub', style: { marginTop: '4px' } }, field.note) : null,
            h('div', { key: 'default', className: 'w2mGpw_adminSub', style: { marginTop: '2px' } },
              '默认：' + (field.type === 'json' || field.type === 'stringArray' ? JSON.stringify(field.default) : String(field.default ?? '')) +
              (field.min !== null || field.max !== null ? ` · 范围 ${field.min ?? '-∞'}–${field.max ?? '+∞'}` : '')),
          ]),
        ]);
      };

      const groups = (Array.isArray(state?.groups) ? state.groups : []).filter((group) => {
        const needle = query.trim().toLowerCase();
        if (needle === '') return true;
        return group.id.toLowerCase().includes(needle) || group.title.toLowerCase().includes(needle)
          || group.fields.some((field) => field.key.toLowerCase().includes(needle) || field.label.toLowerCase().includes(needle));
      });

      return h('div', { className: 'w2mGpw_admin' }, [
        h('div', { key: 'head', className: 'w2mGpw_adminHead' }, [
          h('h1', { key: 'h', className: 'w2mGpw_adminTitle' }, '参数中心'),
          h('div', { key: 'sub', className: 'w2mGpw_adminSub' },
            '这里是 W2M 全部可操作参数的统一入口：按 row 分组、带默认值/边界/只读标记，直接写入 profile 的 cordis.patch.yml。保存前全量校验，写前备份，重启 DSH 后生效。'),
        ]),
        error === null ? null : h('div', { key: 'err', className: 'w2mGpw_adminNote' }, error),
        notice === null ? null : h('div', { key: 'notice', className: 'w2mGpw_adminNote', style: { borderColor: 'rgba(80,180,120,.5)', background: 'rgba(80,180,120,.12)' } }, notice),
        h('div', { key: 'toolbar', className: 'w2mGpw_adminToolbar', style: { marginBottom: '12px' } }, [
          h('input', { key: 'search', className: 'w2mGpw_adminInput', value: query, placeholder: '搜索分组、字段名或标签…', onChange: (event) => setQuery(event.target.value) }),
          h('button', { key: 'save', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy || dirtyCount === 0, onClick: save }, busy ? '处理中…' : `保存修改${dirtyCount > 0 ? ` (${dirtyCount})` : ''}`),
          h('button', { key: 'refresh', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy, onClick: load }, '刷新'),
          h('button', { key: 'copy', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy || state === null, onClick: copy }, '复制 JSON'),
          h('span', { key: 'summary', className: 'w2mGpw_adminSub' }, state === null ? '读取中…' : `${state.summary?.groups ?? 0} 组 · ${state.summary?.fields ?? 0} 字段 · ${state.summary?.writable ?? 0} 可写 · ${state.summary?.read_only ?? 0} 只读`),
        ]),
        state === null ? h('div', { key: 'loading', className: 'w2mGpw_adminCard' }, '读取参数目录…') : groups.map((group) => {
          const open = query.trim() !== '' || collapsed[group.id] !== true;
          return h('div', { key: group.id, className: 'w2mGpw_adminCard' }, [
            h('div', { key: 'head', className: 'w2mGpw_adminToolbar', style: { justifyContent: 'space-between' } }, [
              h('button', {
                key: 'toggle',
                type: 'button',
                className: 'w2mGpw_adminBtn',
                style: { border: '0', background: 'transparent', fontWeight: 600, paddingLeft: 0 },
                onClick: () => setCollapsed((previous) => ({ ...previous, [group.id]: previous[group.id] !== true })),
              }, `${open ? '▾' : '▸'} ${group.title} · ${group.fields.length} 项${group.disabled === true ? ' · 已停用' : ''}`),
              h('div', { key: 'actions', className: 'w2mGpw_adminToolbar' }, [
                h('button', { key: 'reset', type: 'button', className: 'w2mGpw_adminBtn', disabled: busy || group.present !== true, onClick: () => resetGroup(group) }, '恢复本组默认'),
                h('button', {
                  key: 'power',
                  type: 'button',
                  className: 'w2mGpw_adminBtn',
                  disabled: busy || group.id === 'w2m',
                  title: group.id === 'w2m' ? '停用主插件行会让本页本身消失；请直接在 profile 中编辑' : undefined,
                  onClick: () => toggleGroup(group),
                }, group.disabled === true ? '启用 row' : '停用 row'),
              ]),
            ]),
            group.note ? h('div', { key: 'note', className: 'w2mGpw_adminSub', style: { marginTop: '4px' } }, group.note) : null,
            group.present !== true ? h('div', { key: 'missing', className: 'w2mGpw_adminSub', style: { marginTop: '8px' } }, '当前 profile 没有这个 row 的 override；保存会在文件末尾新增一行，bundle 已提供该 row，因此覆盖项能被 Loader 应用。') : null,
            open ? h('div', { key: 'fields', style: { marginTop: '10px' } }, group.fields.map((field) => fieldRow(group, field))) : null,
          ]);
        }),
        h('div', { key: 'foot', className: 'w2mGpw_adminSub', style: { marginTop: '8px' } },
          state === null ? '' : `文件：${state.path} · 更新：${state.updated_at ?? '未知'}。密钥只写不读；固定上限只读展示。`),
      ]);
    }

/** v3.3.10: group the roster the way the fleet is operated: clients first, then the web hosts. */
    function targetMachineKindOf(machine) {
      const os = typeof machine?.os === 'string' ? machine.os.trim().toLowerCase() : '';
      const name = typeof machine?.name === 'string' ? machine.name.trim() : '';
      if (name !== '' && /(^|[-_\s])(web|relay)([-_\s]|$)/i.test(name)) return 'web';
      // v3.3.12: only a known desktop platform is a client; unknown/other platforms are Web端.
      // Deliberately derived from os/name rather than trusting a stale host `kind`: the host
      // runtime can be older than this bundle after an in-place update (seen on 2026-11-15:
      // host 3.3.5 + client 3.3.10 kept unknown-platform machines in the client group).
      if (os === 'windows' || os === 'macos' || os === 'darwin' || os === 'win32') return 'client';
      return 'web';
    }

    /**
     * v3.3.15: three buckets for the target menu — online clients, online web hosts, offline machines.
     * Offline machines are not a platform kind, so they get their own group instead of being hidden
     * among the actionable ones.
     */
    function groupTargetMachines(machines) {
      const client = [];
      const web = [];
      const offline = [];
      for (const machine of Array.isArray(machines) ? machines : []) {
        if (machine?.online !== true) { offline.push(machine); continue; }
        (targetMachineKindOf(machine) === 'web' ? web : client).push(machine);
      }
      return { client, web, offline };
    }

    function TargetSelect({ sessionId, locked: _locked, t, inputActions, useInput }) {
      const [open, setOpen] = React.useState(false);
      // 联合舰队（PlanB）默认关闭；勾选后给下一条消息加一个显式标记，发起机据此开竞选窗。
      const [jointMode, setJointMode] = React.useState(() => {
        try { return window.localStorage.getItem('w2m.joint.planB') === '1'; } catch { return false; }
      });
      const JOINT_TAG = '[联合舰队]';
      // v1.5.1: relay folding. The snapshot carries the pool; when it holds more than three nodes
      // the menu shows a summary and this toggle reveals the folded ones.
      const [relayOpen, setRelayOpen] = React.useState(false);
      // v3.3.10: the Web half is folded on every open; clients are what an operator usually targets.
      const [webOpen, setWebOpen] = React.useState(false);
      // v3.3.15: offline machines are folded too; they are visible but not actionable.
      const [offlineOpen, setOfflineOpen] = React.useState(false);
      const [reloadSeq, setReloadSeq] = React.useState(0);
      const [state, setState] = React.useState(null);
      const [error, setError] = React.useState(null);
      // A write/edit refusal is not a fleet-read failure: the menu is closed when it happens, so
      // keeping it beside `error` (which a successful read clears) is what makes it survive the
      // reopen that shows it to the operator.
      const [notice, setNotice] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const anchorRef = React.useRef(null);
      const menuRef = React.useRef(null);
      const [placement, setPlacement] = React.useState(null);

      // v2.3.0: the target control also writes a visible `@machine` token. `inputActions` and
      // `useInput` are standard session props (dsh-client-ui-conversation provides them to every
      // session slot); a host that does not carry them still gets the selector, just no token.
      const useComposerInput = typeof useInput === 'function' ? useInput : useNoComposerInput;
      const input = useComposerInput(selectComposerInput);
      const inputRef = React.useRef(input);
      inputRef.current = input;
      // Session switches are per mount in the shell, but a write can still land after the prop
      // changed under a reused component. The ref reads the current value at resolve time; the
      // sequence makes the last click win when two writes are in flight.
      const sessionRef = React.useRef(sessionId);
      sessionRef.current = sessionId;
      const writeSeq = React.useRef(0);

      // The host half is the source of truth, so every read replaces the mirror rather than merging
      // into it: a stale "online" must not outlive the answer that disproved it.
      React.useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined;
        const controller = new AbortController();
        readState(sessionId, controller.signal).then((result) => {
          if (controller.signal.aborted) return;
          if (result.ok) {
            setState(result.state);
            setError(null);
          } else {
            setError(result.error);
          }
        });
        return () => controller.abort();
      }, [sessionId, reloadSeq]);

      // Opening the menu is a read: the roster and the selection are re-asked for every time, so a
      // machine that went away while the menu was closed cannot be clicked as if it were live. The
      // host caches its own relay read for a few seconds, so this is not a request storm.
      React.useEffect(() => {
        setWebOpen(false);
        setOfflineOpen(false);
        if (open) setReloadSeq((seq) => seq + 1);
      }, [open]);

      React.useEffect(() => {
        if (!open) return undefined;
        const reposition = () => {
          const anchor = anchorRef.current;
          if (anchor === null) return;
          const rect = anchor.getBoundingClientRect();
          const width = Math.min(300, Math.max(200, Math.round(rect.width) + 96));
          const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
          // Above the composer by default — it is at the bottom of the window — and below it only
          // when the space above is genuinely unusable.
          const roomAbove = rect.top;
          const maxHeight = Math.max(160, Math.min(320, roomAbove > 240 ? roomAbove - 16 : window.innerHeight - rect.bottom - 24));
          setPlacement(roomAbove > 240
            ? { left, width, maxHeight, bottom: window.innerHeight - rect.top + 6, top: 'auto' }
            : { left, width, maxHeight, top: rect.bottom + 6, bottom: 'auto' });
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            setOpen(false);
            anchorRef.current?.focus?.();
          }
        };
        const onPointerDown = (event) => {
          const target = event.target;
          if (anchorRef.current?.contains(target) === true) return;
          if (menuRef.current?.contains(target) === true) return;
          setOpen(false);
        };
        reposition();
        // `capture` matters: the composer's own editor listens on the document too, and Escape has
        // to close this menu before anything else reads it.
        document.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('resize', reposition);
        window.addEventListener('scroll', reposition, true);
        return () => {
          document.removeEventListener('keydown', onKeyDown, true);
          document.removeEventListener('pointerdown', onPointerDown, true);
          window.removeEventListener('resize', reposition);
          window.removeEventListener('scroll', reposition, true);
        };
      }, [open]);

      const chosen = state?.selected?.machine_id ?? null;
      const machines = Array.isArray(state?.machines) ? state.machines : [];
      const machineGroups = groupTargetMachines(machines);
      // v1.5.1: the relay pool the host probed, already folded. `null` means a single-relay host.
      const relayFold = state?.relays ?? null;
      const problem = notice ?? error ?? fleetProblem(state, t);
      const disabled = typeof sessionId !== 'string' || sessionId === '';
      const label = state === null ? (provisionalLabel(state) ?? t('machine')) : labelOf(state, t);
      const selectedMachine = machines.find((machine) => machine.machine_id === chosen) ?? null;
      const selectedOnline = state === null
        ? null
        : (selectedMachine !== null ? selectedMachine.online === true : (chosen === null ? null : state?.selected?.online ?? null));
      const dot = chosen === null
        ? 'none'
        : (selectedOnline === true ? (selectedMachine?.local === true ? 'local' : 'online') : 'stale');
      const title = problem ?? (chosen === null
        ? t('costAll')
        : `${t('costOne', { name: label })}${selectedOnline === true ? '' : t('unconfirmed')}`);

      /**
       * Apply the one editor edit that mirrors a target change.
       *
       * Ordering matters: the host write happens first, so a token is never left claiming a target
       * the host refused. The edit is best effort — a composer that is submitting, or a host
       * without `inputActions`, keeps the selection and simply loses the visible handle.
       */
      const applyTargetMention = (nextName, previousName) => {
        if (inputActions === null || typeof inputActions !== 'object'
          || typeof inputActions.insertText !== 'function'
          || typeof inputActions.captureInsertion !== 'function') {
          focusComposer();
          return;
        }
        const capture = inputActions.captureInsertion();
        if (capture === null || typeof capture !== 'object') {
          focusComposer();
          return;
        }
        const current = inputRef.current ?? {};
        // `captureInsertion()` is the editor's current revision; `inputRef.current` is the last
        // published snapshot. If they disagree, the draft these offsets were computed from is not
        // the draft the editor holds, and `draftRev` would let a stale offset through.
        if (Number.isInteger(current.draftRev) && current.draftRev !== capture.draftRev) {
          focusComposer();
          return;
        }
        const plan = planTargetMention({
          draft: typeof current.draft === 'string' ? current.draft : '',
          occurrences: current.occurrences,
          caret: capture,
          nextName,
          previousName,
        });
        if (plan.kind === 'insert' || plan.kind === 'replace' || plan.kind === 'remove') {
          const text = plan.kind === 'remove' ? '' : plan.text;
          const applied = inputActions.insertText(text, {
            start: plan.start,
            end: plan.end,
            draftRev: capture.draftRev,
          });
          if (applied !== true) {
            setNotice(t('mentionFailed'));
            setOpen(true);
          } else {
            setNotice(null);
          }
        } else {
          setNotice(null);
        }
        focusComposer();
      };

      const toggleJointMode = () => {
        const next = !jointMode;
        setJointMode(next);
        try { window.localStorage.setItem('w2m.joint.planB', next ? '1' : '0'); } catch { /* private mode */ }
        // v3.8.0: fleet mode defaults the next session to PTC, which organizes tool calls in code
        // and spends fewer tokens. Turning it off removes the override instead of guessing at the
        // deployment default; the user can still choose any preset inside a session.
        void writeDefaultPreset(next ? 'ptc' : null).then((result) => {
          if (result.ok !== true) {
            setNotice(`默认预设未切换：${result.error}`);
            return;
          }
          try {
            if (next) window.localStorage.setItem(DEFAULT_PRESET_TAG, '1');
            else window.localStorage.removeItem(DEFAULT_PRESET_TAG);
          } catch { /* private mode */ }
        });
        if (inputActions === null || typeof inputActions !== 'object'
          || typeof inputActions.insertText !== 'function'
          || typeof inputActions.captureInsertion !== 'function') {
          focusComposer();
          return;
        }
        const capture = inputActions.captureInsertion();
        if (capture === null || typeof capture !== 'object') { focusComposer(); return; }
        const draft = typeof inputRef.current?.draft === 'string' ? inputRef.current.draft : '';
        const atStart = new RegExp(`^\\s*${JOINT_TAG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`);
        if (next && !atStart.test(draft)) {
          inputActions.insertText(`${JOINT_TAG} `, { start: 0, end: 0, draftRev: capture.draftRev });
        } else if (!next && atStart.test(draft)) {
          inputActions.insertText('', { start: 0, end: draft.match(atStart)[0].length, draftRev: capture.draftRev });
        }
        focusComposer();
      };

      const choose = (machineId, machineName) => {
        setOpen(false);
        const previousName = selectedMachine?.name ?? state?.selected?.name ?? null;
        if (machineId === chosen) {
          // Clicking the current target restores a token the operator deleted, but never turns
          // the click into a destructive "clear" gesture: clearing is the All-machines row.
          setNotice(null);
          applyTargetMention(machineId === null ? null : previousName, null);
          return;
        }
        const seq = (writeSeq.current += 1);
        const at = sessionId;
        setBusy(true);
        writeSelection(sessionId, machineId, machineName).then((result) => {
          if (seq !== writeSeq.current) return; // a later click owns the answer
          if (at !== sessionRef.current) return; // the session changed while the write was in flight
          setBusy(false);
          if (result.ok) {
            setState(result.state);
            setError(null);
            setNotice(null);
            if (machineId === null) {
              applyTargetMention(null, previousName);
              return;
            }
            applyTargetMention(result.state?.selected?.name ?? machineName ?? null, previousName);
            return;
          }
          // The write is refused for a reason the operator can act on (the machine went away, the
          // fleet could not be read). Reopen the menu so `notice` is actually in front of them.
          setNotice(result.error);
          setOpen(true);
          setReloadSeq((reload) => reload + 1);
        });
      };

      const renderMachineOption = (machine) => h('button', {
        key: machine.machine_id ?? machine.name ?? Math.random().toString(36).slice(2),
        type: 'button',
        role: 'option',
        className: cls('option'),
        'data-active': machine.machine_id !== null && machine.machine_id === chosen ? 'true' : 'false',
        'aria-selected': machine.machine_id !== null && machine.machine_id === chosen,
        disabled: machine.online !== true,
        title: machine.online === true
          ? `${machine.name ?? machine.machine_id} — ${machine.local === true ? t('local') : t('online')}`
          : `${machine.name ?? machine.machine_id} — ${machine.state}`,
        onClick: () => choose(machine.machine_id, machine.name),
      }, h('span', { className: cls('row') }, [
        h(StatusDot, { key: 'dot', kind: dotKind(machine), title: machine.state }),
        h('span', { key: 'name', className: cls('name') }, machine.name ?? machine.machine_id ?? 'unnamed'),
        h('span', { key: 'detail', className: cls('detail') }, machine.local === true
          ? t('local')
          : (machine.online === true ? (machine.os ?? t('unknownPlatform')) : machine.state)),
      ]));

      const menu = open && placement !== null
        ? portalNode(h('div', {
            className: cls('menu'),
            role: 'listbox',
            'aria-label': t('targetLabel', { name: label }),
            ref: menuRef,
            style: {
              left: `${placement.left}px`,
              top: placement.top === 'auto' ? 'auto' : `${placement.top}px`,
              bottom: placement.bottom === undefined || placement.bottom === 'auto' ? 'auto' : `${placement.bottom}px`,
              width: `${placement.width}px`,
              maxHeight: `${placement.maxHeight}px`,
              overflowY: 'auto',
            },
          }, [
            h('button', {
              key: '__all__',
              type: 'button',
              role: 'option',
              className: cls('option'),
              'data-active': chosen === null ? 'true' : 'false',
              'aria-selected': chosen === null,
              onClick: () => choose(null, null),
              title: t('costAll'),
            }, h('span', { className: cls('row') }, [
              h(StatusDot, { key: 'dot', kind: 'none', title: t('all') }),
              h('span', { key: 'name', className: cls('name') }, t('all')),
              h('span', { key: 'detail', className: cls('detail') }, state?.fleet?.ok === true ? `${state.fleet.online} ${t('online')}` : '—'),
            ])),
            h('label', {
              key: '__jointFleet__',
              className: cls('option'),
              title: '联合舰队：四机独立出方案、P2P 评分选优；默认关闭',
            }, [
              h('input', {
                key: 'box',
                type: 'checkbox',
                checked: jointMode,
                onChange: toggleJointMode,
              }),
              h('span', { key: 'name', className: cls('name') }, '联合舰队（PlanB）'),
              h('span', { key: 'detail', className: cls('detail') }, jointMode ? '已开启 · 新会话默认 PTC' : '默认关闭'),
            ]),
            problem === null ? null : h('div', { key: '__problem__', className: cls('note'), role: 'status' }, problem),
            machines.length === 0
              ? h('div', { key: '__empty__', className: cls('note') }, problem === null ? t('empty') : t('noRoster'))
              : [
                h('div', { key: '__clientGroup__', className: cls('groupHead'), role: 'presentation' }, `${t('clientGroup')} · ${machineGroups.client.length}`),
                ...machineGroups.client.map(renderMachineOption),
                machineGroups.web.length === 0
                  ? null
                  : h('button', {
                      key: '__webToggle__',
                      type: 'button',
                      className: cls('groupToggle'),
                      'aria-expanded': webOpen,
                      'data-open': webOpen ? 'true' : 'false',
                      onClick: (event) => { event.stopPropagation(); setWebOpen((wasOpen) => !wasOpen); },
                      title: `${t('webGroup')} · ${machineGroups.web.length}`,
                    }, `${t('webGroup')} · ${machineGroups.web.length} · ${webOpen ? t('webUnfold') : t('webFold')}`),
                ...(webOpen ? machineGroups.web.map(renderMachineOption) : []),
                machineGroups.offline.length === 0
                  ? null
                  : h('button', {
                      key: '__offlineToggle__',
                      type: 'button',
                      className: cls('groupToggle'),
                      'aria-expanded': offlineOpen,
                      'data-open': offlineOpen ? 'true' : 'false',
                      onClick: (event) => { event.stopPropagation(); setOfflineOpen((wasOpen) => !wasOpen); },
                      title: `${t('offlineGroup')} · ${machineGroups.offline.length}`,
                    }, `${t('offlineGroup')} · ${machineGroups.offline.length} · ${offlineOpen ? t('webUnfold') : t('webFold')}`),
                ...(offlineOpen ? machineGroups.offline.map(renderMachineOption) : []),
              ],
            relayFold === null ? null : h('div', {
              key: '__relays__',
              className: cls('relayFold'),
              role: 'group',
              'aria-label': t('relays'),
              'data-temporary': relayFold.temporary === true ? 'true' : 'false',
            }, [
              h('button', {
                key: 'toggle',
                type: 'button',
                className: cls('relayToggle'),
                'aria-expanded': relayOpen,
                'data-temporary': relayFold.temporary === true ? 'true' : 'false',
                onClick: (event) => { event.stopPropagation(); setRelayOpen((wasOpen) => !wasOpen); },
                title: relayOpen === true ? t('relayUnfold') : t('relayFold', { count: relayFold.hidden_count }),
              }, `${t('relays')}: ${relayFold.online}/${relayFold.total} ${t('online')}${relayFold.temporary === true ? ` · ${t('relayTemporary')}` : ''}`),
              ...(relayOpen === true ? [...relayFold.shown, ...relayFold.hidden] : relayFold.shown).map((item, index) => h('div', {
                key: `relay-${index}`,
                className: cls('relayRow'),
                'data-role': item.role,
              }, [
                h('span', { key: 'role', className: cls('relayRole') }, item.role === 'primary'
                  ? t('relayPrimary')
                  : (item.role === 'standby' ? t('relayStandby') : t('relayOffline'))),
                h('span', { key: 'url', className: cls('relayUrl') }, String(item.url ?? '').replace(/^https?:\/\//, '').replace(/\/$/, '')),
                h('span', { key: 'rtt', className: cls('relayRtt') }, item.rtt_ms === null || item.rtt_ms === undefined ? '—' : `${item.rtt_ms} ms`),
              ])),
                // v1.7.3: name the relay the totals came from; "whole server" and "this fleet" are different
                // numbers, and the panel used to leave the reader to guess which one it was showing.
                relayFold.server === null || relayFold.server === undefined
                  ? (relayFold.server_reachable === false
                    ? h('div', { key: 'globalUnreachable', className: cls('relayHint') }, t('globalUnreachable', { url: String(relayFold.server_url ?? '').replace(/^https?:\/\//, '').replace(/\/$/, '') || '?' }))
                    : null)
                  : h('div', { key: 'global', className: cls('relayHint') }, t('globalSummaryWithSource', {
                      source: String(relayFold.server_url ?? '').replace(/^https?:\/\//, '').replace(/\/$/, '') || '?',
                      fleetsOnline: relayFold.server.fleets_online ?? '—',
                      fleets: relayFold.server.fleets_total ?? '—',
                      online: relayFold.server.devices_online ?? '—',
                      total: relayFold.server.devices_total ?? '—',
                    })),
                h('div', { key: 'fleet', className: cls('relayHint') }, t('fleetSummary', { online: state?.fleet?.online ?? '—', total: state?.fleet?.total ?? '—' })),
              h(PluginUpdate, { key: 'update', t }),
              relayFold.hidden_count > 0 && relayOpen === false
                ? h('div', { key: 'hint', className: cls('relayHint') }, t('relayFold', { count: relayFold.hidden_count }))
                : null,
            ]),
          ]))
        : null;

      return h(React.Fragment, null, [
        h('button', {
          key: 'trigger',
          type: 'button',
          ref: anchorRef,
          className: cls('trigger'),
          'aria-label': t('targetLabel', { name: label }),
          'aria-haspopup': 'listbox',
          'aria-expanded': open,
          'aria-busy': busy,
          title,
          disabled,
          onClick: () => setOpen((wasOpen) => !wasOpen),
        }, [
          h(StatusDot, { key: 'dot', kind: dot, title: title ?? '' }),
          h('span', { key: 'label', className: cls('label') }, label),
          h('span', { key: 'chevron', className: cls('chevron'), 'data-open': open ? 'true' : 'false', 'aria-hidden': 'true' },
            h('svg', { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none' },
              h('path', {
                d: 'M3 4.5L6 7.5L9 4.5',
                stroke: 'currentColor',
                strokeWidth: 1.5,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              }))),
        ]),
        menu,
      ]);
    }

    // Fleet chat panel (v1.1.18): the browser half of `w2m_chat`; every read/write goes through /api/w2m/chat.
    const CHAT_ROUTE = '/api/w2m/chat';
    // v1.7.1: host fallbacks for the DSH desktop shell (renderer capture/clipboard are not granted there).
    const CAPTURE_ROUTE = '/api/w2m/capture';
    const CLIPBOARD_ROUTE = '/api/w2m/clipboard';

    /** One JSON call to the host chat route; a refusal is a value, not an exception. */
    async function chatCall(options) {
      let response;
      try {
        response = await fetch(options.url, options.init);
      } catch (error) {
        return { ok: false, error: `the plugin could not be reached: ${error instanceof Error ? error.message : String(error)}` };
      }
      let body = null;
      try {
        body = await response.json();
      } catch {
        return { ok: false, error: `the plugin answered HTTP ${response.status} with a body that is not JSON` };
      }
      if (response.status === 404) return { ok: false, error: 'this host does not serve the W2M chat route' };
      if (response.ok !== true || body?.ok === false) {
        return { ok: false, error: typeof body?.error === 'string' ? body.error : `HTTP ${response.status}` };
      }
      return { ok: true, state: body };
    }

    /**
     * The fleet-chat control: opens a panel with the session's messages, a compose box and the
     * relay's current usage. The text stays on the relay; this component keeps only the last view.
     */
    const AVATAR_PALETTE = ['#4c6ef5', '#12b886', '#f59f00', '#e8590c', '#ae3ec9', '#1098ad', '#d6336c', '#5c940d'];

    /** A machine keeps its colour: the index comes from its id, not from the order of the list. */
    function avatarColor(machineId) {
      var h = 0;
      var s = String(machineId == null ? '' : machineId);
      for (var i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
      return AVATAR_PALETTE[h % AVATAR_PALETTE.length];
    }

    /** The DeepSeek whale, filled with the machine colour. */
    function WhaleAvatar({ machineId }) {
      return h('span', { className: 'w2mChat_avatar', style: { color: avatarColor(machineId) }, 'aria-hidden': 'true' },
        h('svg', { viewBox: '0 0 24 24', width: 16, height: 16 },
          h('path', { fill: 'currentColor', d: 'M2 13c2.2-3.4 5.4-5 9-5 3.1 0 5.6 1.2 7.2 3.2h2.3l-1.6-2.4 1.6.9L22 6.9l.6 3.4 1.4.8-1.4.8-.6 3.4-1.5-2.8-1.6.9 1.6-2.4h-2.2C16.6 8.9 13.9 7.6 11 7.6 6.6 7.6 3.3 9.6 1 13h1Z' })));
    }

    /** session = this machine typed it into DSH; chat = typed here; remote = another machine. */
    function messageKind(message, localMachineId) {
      if (localMachineId == null || message == null || message.machine_id !== localMachineId) return 'remote';
      return message.origin === 'session' ? 'session' : 'chat';
    }

    /** v1.9.4: the fleet-chat tab in the top bar; opens the full workspace page. */
    function _FleetChatTab() {
      return h('button', {
        type: 'button',
        className: 'w2mChatTab',
        title: '编队聊天',
        onClick: () => { try { window.dispatchEvent(new CustomEvent('w2m-chat-full')); } catch { /* headless */ } },
      }, '编队聊天');
    }

    /** v1.9.4: the bottom bar: fleet and server online/total counts, always visible. */
    function FleetStatusBar() {
      const [snapshot, setSnapshot] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        let controller = null;
        const load = async () => {
          if (!alive) return;
          controller?.abort();
          controller = typeof AbortController === 'function' ? new AbortController() : null;
          try {
            const response = await fetch('/api/w2m/target?session_id=__global__', {
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
              ...(controller === null ? {} : { signal: controller.signal }),
            });
            const body = response.ok ? await response.json() : null;
            if (!alive) return;
            // Keep only what the bar renders. The route snapshot can carry a large fleet/relay
            // body; retaining the whole object every five seconds is avoidable renderer pressure.
            const state = body?.state ?? body ?? null;
            const fleet = state?.fleet ?? null;
            const relays = state?.relays ?? null;
            const server = relays?.server ?? null;
            const shown = Array.isArray(relays?.shown)
              ? relays.shown.slice(0, 3).map((relay) => ({
                  ok: relay?.ok === true,
                  rtt_ms: Number.isFinite(relay?.rtt_ms) ? relay.rtt_ms : null,
                  url: typeof relay?.url === 'string' ? relay.url : null,
                  error: typeof relay?.error === 'string' ? relay.error : null,
                }))
              : [];
            setSnapshot({
              fleet: {
                online: Number.isFinite(fleet?.online) ? fleet.online : null,
                total: Number.isFinite(fleet?.total) ? fleet.total : null,
              },
              relays: {
                server: {
                  fleets_online: Number.isFinite(server?.fleets_online) ? server.fleets_online : null,
                  fleets_total: Number.isFinite(server?.fleets_total) ? server.fleets_total : null,
                  devices_online: Number.isFinite(server?.devices_online) ? server.devices_online : null,
                  devices_total: Number.isFinite(server?.devices_total) ? server.devices_total : null,
                },
                shown,
              },
            });
          } catch (error) {
            if (alive && error?.name !== 'AbortError') setSnapshot(null);
          }
        };
        const refreshIfVisible = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          void load();
        };
        void load();
        const timer = setInterval(refreshIfVisible, 5000);
        const onVisibility = () => { if (document.visibilityState !== 'hidden') void load(); };
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
        return () => {
          alive = false;
          controller?.abort();
          clearInterval(timer);
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
        };
      }, []);
      const fleet = snapshot?.fleet ?? null;
      const relays = snapshot?.relays ?? null;
      const server = relays?.server ?? null;
      // 底部状态栏的两条比例（v3.3.3 修复：之前把“全服机器”当成了“在线编队”，且读不到时整段变 —）：
      //   1) 本编队在线机器数 / 本编队所有机器总数
      //   2) 在线编队数量 / 全服编队总数
      const fleetOnline = Number.isFinite(fleet?.online) ? fleet.online : null;
      const fleetTotal = Number.isFinite(fleet?.total) ? fleet.total : null;
      const fleetText = fleetOnline !== null && fleetTotal !== null ? fleetOnline + '/' + fleetTotal : '—';
      const fleetsOnline = Number.isFinite(server?.fleets_online) ? server.fleets_online : null;
      const fleetsTotal = Number.isFinite(server?.fleets_total) ? server.fleets_total : null;
      const serverText = fleetsOnline !== null && fleetsTotal !== null ? fleetsOnline + '/' + fleetsTotal : '—';
      const devicesOnline = Number.isFinite(server?.devices_online) ? server.devices_online : null;
      const devicesTotal = Number.isFinite(server?.devices_total) ? server.devices_total : null;
      const devicesText = devicesOnline !== null && devicesTotal !== null ? devicesOnline + '/' + devicesTotal : '—';
      const relayItems = Array.isArray(relays?.shown) ? relays.shown.slice(0, 3) : [];
      const relayLabel = (index) => (['主', '备1', '备2'][index] ?? ('备' + index));
      const relayDot = (relay) => {
        if (relay?.ok !== true) return 'red';
        if (Number.isFinite(relay.rtt_ms) && relay.rtt_ms > 500) return 'yellow';
        return 'green';
      };
      const relayTitle = (relay) => {
        if (relay?.ok !== true) return (relay?.url ?? 'relay') + '：离线' + (relay?.error ? '（' + relay.error + '）' : '');
        return (relay?.url ?? 'relay') + '：在线，' + (Number.isFinite(relay?.rtt_ms) ? relay.rtt_ms + 'ms' : '延迟未知');
      };
      return h('div', { className: 'w2mFleetStatus', title: '编队、全服与 Relay 在线状态' }, [
        h('span', { key: 'f', className: 'w2mFleetStatusItem', title: '本编队在线机器 ' + fleetText + ' · 本编队所有机器 ' + (fleetTotal ?? '未知') }, [
          h('span', { key: 'label' }, '本编队在线机器 '),
          h('span', { key: 'value' }, fleetText),
        ]),
        h('span', { key: 's', className: 'w2mFleetStatusItem', title: '在线编队 ' + serverText + ' · 全服编队 ' + (fleetsTotal ?? '未知') + ' · 全服机器 ' + devicesText }, [
          h('span', { key: 'label' }, '在线编队 '),
          h('span', { key: 'value' }, serverText),
        ]),
        h('span', { key: 'r', className: 'w2mFleetStatusItem' }, [
          h('span', { key: 'label' }, '在线Relay '),
          ...(relayItems.length === 0
            ? [h('span', { key: 'none' }, '—')]
            : relayItems.map((relay, index) => h('span', { key: 'relay-' + index, className: 'w2mRelayItem', title: relayTitle(relay) }, [
                h('span', { key: 'dot', className: 'w2mRelayDot', 'data-state': relayDot(relay) }),
                h('span', { key: 'name' }, relayLabel(index)),
              ]))),
        ]),
      ]);
    }

    /** Fallback when the single `shell.bottom` seat is already owned by the host: a compact
        floating copy in `shell.overlay`, which is a list slot and can coexist with other overlays. */
    function FleetStatusOverlay() {
      return h('div', { className: 'w2mFleetStatusOverlay' }, h(FleetStatusBar));
    }

    /* ------------------------------------------------------------------ */
    /* v2.1.0 remote-view skeleton (view-only; media not wired yet)        */
    /* ------------------------------------------------------------------ */

    const REMOTE_VIEW_KEY = 'w2m.remoteView.enabled';
    const REMOTE_CONFIG_URL = '/api/w2m/remote/config';
    const REMOTE_FRAME_URL = '/api/w2m/remote/frame';
    const REMOTE_START_URL = '/api/w2m/remote/start';
    const REMOTE_STOP_URL = '/api/w2m/remote/stop';
    const REMOTE_DIAGNOSTICS_URL = '/api/w2m/remote/diagnostics';
    const REMOTE_REPAIR_URL = '/api/w2m/p2p-webrtc/repair';
    const P2P_PUNCH_ATTEMPTS = 3;
    const P2P_PUNCH_BACKOFF_MS = 700;
    const p2pPunchAttempts = (config) => (
      Number.isInteger(config?.punch_attempts) && config.punch_attempts >= 1 && config.punch_attempts <= 10
        ? config.punch_attempts
        : P2P_PUNCH_ATTEMPTS
    );
    const p2pPunchBackoffMs = (config) => (
      Number.isInteger(config?.punch_backoff_ms) && config.punch_backoff_ms >= 100 && config.punch_backoff_ms <= 10_000
        ? config.punch_backoff_ms
        : P2P_PUNCH_BACKOFF_MS
    );
    const P2P_PUNCH_RETRYABLE = new Set([
      'WEBRTC_POOL_UNAVAILABLE',
      'WEBRTC_POOL_START_FAILED',
      'WEBRTC_PREPARE_TIMEOUT',
      'WEBRTC_PREPARE_FAILED',
      'WEBRTC_ACK_FAILED',
      'WEBRTC_SIGNAL_PEER_TIMEOUT',
      'P2P_UNAVAILABLE',
    ]);
    const P2P_PUNCH_FATAL = new Set([
      'WEBRTC_PROVIDER_UNAVAILABLE',
      'WEBRTC_POOL_OWNER_CONFLICT',
      'WEBRTC_VIEWER_ID_UNAVAILABLE',
      'WEBRTC_ACK_UNAVAILABLE',
      'REMOTE_DISABLED',
      'REMOTE_TARGET_UNAVAILABLE',
    ]);
    const remoteFailureCode = (body, fallback) => {
      const nested = body?.detail?.code ?? body?.attempt?.code;
      const code = nested ?? body?.code ?? body?.error;
      return typeof code === 'string' && code !== '' ? code : fallback;
    };
    const remoteChannelLabel = (channel) => {
      if (channel === 'webrtc') return 'WebRTC';
      if (channel === 'relay') return '加密 relay';
      if (channel === 'p2p') return '旧 P2P';
      return '未连接';
    };
    const remoteMode = (config) => (config?.transport === 'relay' ? 'relay' : 'p2p');
    const remoteConnectionState = ({ enabled, session, frame, error }) => {
      if (!enabled) return { key: 'idle', label: '待连接', color: 'var(--dsw-alias-label-secondary)' };
      if (error !== null && error !== undefined) return { key: 'failed', label: '无法连接', color: 'var(--dsw-alias-state-error-primary, #e5484d)' };
      if (session !== null && session !== undefined && frame?.data_base64) return { key: 'connected', label: '已连接', color: 'var(--dsw-alias-state-success-primary)' };
      return { key: 'idle', label: '待连接', color: 'var(--dsw-alias-label-secondary)' };
    };
    const remoteDirectLabel = (session, diagnostics) => {
      if (session === null || session === undefined) return '—';
      if (session.channel === 'relay') return '否（加密 relay）';
      if (session.channel === 'p2p') return '是（旧 P2P）';
      const live = diagnostics?.session?.machine_id === session.machine_id ? diagnostics.session : null;
      if (live?.direct === true) return '是';
      if (live?.direct === false) return '否（TURN / 降级）';
      return '检测中';
    };
    const readLocalFlag = () => {
      try { return window.localStorage.getItem(REMOTE_VIEW_KEY) === '1'; } catch { return false; }
    };
    const cacheFlag = (value) => { try { window.localStorage.setItem(REMOTE_VIEW_KEY, value ? '1' : '0'); } catch { /* denied */ } };
    const announceFlag = () => { try { window.dispatchEvent(new Event('w2m-remote-view-changed')); } catch { /* headless */ } };

    function useRemoteViewFlag() {
      const [enabled, setEnabledState] = React.useState(readLocalFlag);
      const [ready, setReady] = React.useState(false);
      React.useEffect(() => {
        let alive = true;
        fetch(REMOTE_CONFIG_URL, { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then((response) => (response.ok ? response.json() : null))
          .then((body) => {
            if (!alive) return;
            const value = body?.enabled === true;
            cacheFlag(value);
            setEnabledState(value);
            setReady(true);
          })
          .catch(() => { if (alive) setReady(true); });
        const sync = () => setEnabledState(readLocalFlag());
        window.addEventListener('w2m-remote-view-changed', sync);
        window.addEventListener('storage', sync);
        return () => {
          alive = false;
          window.removeEventListener('w2m-remote-view-changed', sync);
          window.removeEventListener('storage', sync);
        };
      }, []);
      const setEnabled = (value) => {
        const next = value === true;
        cacheFlag(next);
        setEnabledState(next);
        announceFlag();
        fetch(REMOTE_CONFIG_URL, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: next }),
        }).catch(() => { /* local flag remains the fallback */ });
      };
      return [enabled, setEnabled, ready];
    }

    function RemoteViewSettings() {
      const [enabled, setEnabled, ready] = useRemoteViewFlag();
      return h('div', { style: { display: 'grid', gap: '10px', padding: '4px 0' } }, [
        h('div', { key: 'title', style: { fontWeight: 600 } }, '远程桌面'),
        h('label', { key: 'toggle', style: { display: 'flex', gap: '8px', alignItems: 'center', cursor: 'pointer', opacity: ready ? 1 : 0.6 } }, [
          h('input', { key: 'box', type: 'checkbox', checked: enabled, onChange: (event) => setEnabled(event.target.checked) }),
          h('span', { key: 'text' }, enabled ? '已开放' : '已关闭'),
        ]),
        h('div', { key: 'hint', style: { fontSize: '12px', opacity: 0.75, lineHeight: 1.5 } },
          '开启后可查看其他机器；本机也会允许编队内其他机器查看，仅画面，不发送鼠标/键盘输入。目标帧率为 1 帧/秒；实际帧率取决于目标机性能与网络。媒体优先 WebRTC；不可用时回落加密 relay；旧 P2P 仅兼容开关启用。'),
        h('div', { key: 'status', style: { fontSize: '12px', opacity: 0.6 } }, '要查看某台机器，那台机器也需要开启此开关。选择目标后点「连接」；远端画面每秒刷新一次。'),
      ]);
    }

    function RemoteViewSidebarIcon() {
      const [enabled, , ready] = useRemoteViewFlag();
      if (!ready || !enabled) return null;
      return h('span', { title: '远程桌面', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } }, h('svg', {
        width: 20, height: 18, viewBox: '0 0 24 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, [
        h('rect', { key: 'screen', x: 2.5, y: 2, width: 19, height: 12, rx: 1.5 }),
        h('path', { key: 'stand', d: 'M8.5 18h7M12 14.2V18' }),
      ]));
    }

    function RemoteViewMainPage() {
      const [enabled] = useRemoteViewFlag();
      const [machines, setMachines] = React.useState([]);
      const [target, setTarget] = React.useState('');
      const [session, setSession] = React.useState(null);
      const [live, setLive] = React.useState(true);
      const [frame, setFrame] = React.useState(null);
      const [stats, setStats] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [remoteConfig, setRemoteConfig] = React.useState(null);
      const [diagnostics, setDiagnostics] = React.useState(null);
      const [modeBusy, setModeBusy] = React.useState(false);
      const [repairing, setRepairing] = React.useState(false);
      const [repairNote, setRepairNote] = React.useState(null);
      React.useEffect(() => {
        if (!enabled) { setRemoteConfig(null); setDiagnostics(null); return undefined; }
        const read = (url) => fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then((response) => response.json()).catch(() => null);
        let alive = true;
        const tick = async () => {
          const [config, state] = await Promise.all([read(REMOTE_CONFIG_URL), read(REMOTE_DIAGNOSTICS_URL)]);
          if (!alive) return;
          setRemoteConfig(config?.ok === true ? config : null);
          setDiagnostics(state?.ok === true ? state : null);
        };
        tick();
        const timer = setInterval(tick, 3000);
        return () => { alive = false; clearInterval(timer); };
      }, [enabled, session]);
      React.useEffect(() => {
        if (!enabled) return undefined;
        let alive = true;
        // The roster is live state: a machine paired after this page opened must appear without a
        // reload, and a target that went offline must stop being selectable. Polling also covers a
        // relay that was still connecting on the first read (the common case after a host restart).
        const loadRoster = () => fetch('/api/w2m/target?session_id=__global__', { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then((response) => (response.ok ? response.json() : null))
          .then((body) => {
            if (!alive) return;
            const list = Array.isArray(body?.machines) ? body.machines.filter((m) => m.online === true) : [];
            setMachines(list);
            setTarget((current) => (list.some((machine) => machine.machine_id === current) ? current : (list[0]?.machine_id ?? '')));
          })
          .catch(() => { /* roster unavailable */ });
        loadRoster();
        const timer = setInterval(loadRoster, 10_000);
        return () => { alive = false; clearInterval(timer); };
      }, [enabled]);
      React.useEffect(() => {
        if (!enabled || !live || session === null) return undefined;
        let alive = true;
        const tick = async () => {
          try {
            const response = await fetch(REMOTE_FRAME_URL, { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json' } });
            const body = await response.json().catch(() => null);
            if (!alive) return;
            if (body?.ok === true) { setFrame(body); setStats({ capture_ms: body.capture_ms, bytes: body.bytes, at: body.at, encrypted: body.encrypted }); setError(null); }
            else if (body?.code === 'VIEW_WAITING_FOR_FRAME') { setError(null); }
            else { setError(body?.code ?? ('HTTP ' + response.status)); }
          } catch (failure) { if (alive) setError(failure instanceof Error ? failure.message : String(failure)); }
        };
        tick();
        const timer = setInterval(tick, 1000);
        return () => { alive = false; clearInterval(timer); };
      }, [enabled, live, session]);
      const switchMode = async (next) => {
        if (!enabled || modeBusy || repairing || next === remoteMode(remoteConfig)) return;
        setModeBusy(true);
        setError(null);
        setRepairNote(null);
        try {
          const response = await fetch(REMOTE_CONFIG_URL, {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: true, transport: next === 'relay' ? 'relay' : 'webrtc' }),
          });
          const body = await response.json().catch(() => null);
          if (!response.ok || body?.ok !== true) {
            setError(body?.code ?? body?.error ?? ('HTTP ' + response.status));
            return;
          }
          // The host stops the old channel when the transport changes; clear the local session view
          // only after the host accepted the new mode.
          setSession(null); setFrame(null); setStats(null);
          setRemoteConfig((current) => ({
            ...(current === null ? { ok: true, enabled: true } : current),
            transport: body.transport,
            transport_source: 'json',
          }));
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
          setModeBusy(false);
        }
      };
      const requestStart = async () => {
        const response = await fetch(REMOTE_START_URL, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ machine_id: target }) });
        const body = await response.json().catch(() => null);
        if (!response.ok || body?.ok !== true) {
          return { ok: false, code: remoteFailureCode(body, 'HTTP ' + response.status), body };
        }
        setFrame(null);
        setSession(body);
        return { ok: true, body };
      };
      const punchP2P = async () => {
        if (!enabled || modeBusy || repairing) return;
        if (target === '') {
          setError('P2P_TARGET_REQUIRED');
          setRepairNote({ tone: 'error', text: '打通失败：请先选择目标机器' });
          return;
        }
        setRepairing(true);
        setError(null);
        const punchAttemptsLimit = p2pPunchAttempts(remoteConfig);
        const punchBackoffMs = p2pPunchBackoffMs(remoteConfig);
        let attempts = 0;
        let lastCode = 'WEBRTC_UNAVAILABLE';
        try {
          setRepairNote({ tone: 'pending', text: '1/4 检查 WebRTC provider 与共享 pool…' });
          const response = await fetch(REMOTE_REPAIR_URL, {
            method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json' },
          });
          if (response.status === 404) {
            setError('P2P_REPAIR_UNAVAILABLE');
            setRepairNote({ tone: 'error', text: '打通失败：P2P_REPAIR_UNAVAILABLE' });
            return;
          }
          const body = await response.json().catch(() => null);
          if (!response.ok || body?.ok !== true) {
            const code = remoteFailureCode(body, 'HTTP ' + response.status);
            setError(code);
            setRepairNote({ tone: 'error', text: '打通失败：' + code });
            return;
          }
          const providerNote = body?.provider?.source === 'auto' ? '（已自动发现 provider）' : '';
          const poolNote = body?.already_ready === true ? '共享 pool 已就绪' : '共享 pool 已重建';
          setRepairNote({ tone: 'pending', text: '2/4 ' + poolNote + providerNote + '，准备 P2P 传输…' });

          // A repair builds the pool; switching from Relay (or Auto) to P2P is a separate persisted
          // decision, and the host stops the old channel when that mode changes.
          if (remoteConfig?.transport !== 'webrtc') {
            const configResponse = await fetch(REMOTE_CONFIG_URL, {
              method: 'POST', credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ enabled: true, transport: 'webrtc' }),
            });
            const configBody = await configResponse.json().catch(() => null);
            if (!configResponse.ok || configBody?.ok !== true) {
              const code = remoteFailureCode(configBody, 'HTTP ' + configResponse.status);
              setError(code);
              setRepairNote({ tone: 'error', text: '打通失败：' + code });
              return;
            }
          }
          setSession(null); setFrame(null); setStats(null);
          const fresh = await fetch(REMOTE_CONFIG_URL, { credentials: 'same-origin', headers: { accept: 'application/json' } })
            .then((configResponse) => (configResponse.ok ? configResponse.json() : null))
            .catch(() => null);
          setRemoteConfig((current) => {
            if (fresh?.ok === true) return fresh;
            const base = current === null ? { ok: true, enabled: true } : current;
            return { ...base, transport: 'webrtc', pool_available: body?.pool?.ready === true || body?.already_ready === true };
          });

          for (let attempt = 1; attempt <= punchAttemptsLimit; attempt += 1) {
            attempts = attempt;
            setRepairNote({ tone: 'pending', text: '3/4 第 ' + attempt + '/' + punchAttemptsLimit + ' 次建立 P2P 会话…' });
            const started = await requestStart();
            if (started.ok) {
              setRepairNote({ tone: 'ok', text: 'P2P 已打通：' + target + '（' + remoteChannelLabel(started.body?.channel) + '）' });
              return;
            }
            lastCode = started.code;
            if (P2P_PUNCH_FATAL.has(lastCode) || !P2P_PUNCH_RETRYABLE.has(lastCode) || attempt >= punchAttemptsLimit) break;
            const waitMs = punchBackoffMs * attempt;
            setRepairNote({ tone: 'pending', text: 'P2P 暂未建立（' + lastCode + '），' + waitMs + 'ms 后重试…' });
            await new Promise((resolve) => { setTimeout(resolve, waitMs); });
            setRepairNote({ tone: 'pending', text: '4/4 重试前再次检查共享 pool…' });
            const retryResponse = await fetch(REMOTE_REPAIR_URL, {
              method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json' },
            });
            const retryBody = await retryResponse.json().catch(() => null);
            if (!retryResponse.ok || retryBody?.ok !== true) {
              lastCode = remoteFailureCode(retryBody, 'HTTP ' + retryResponse.status);
              break;
            }
          }
          setError(lastCode);
          setRepairNote({ tone: 'error', text: '打通失败：' + lastCode + '（已尝试 ' + attempts + ' 次）' });
        } catch (failure) {
          const code = failure instanceof Error ? failure.message : String(failure);
          setError(code);
          setRepairNote({ tone: 'error', text: '打通失败：' + code });
        } finally {
          setRepairing(false);
        }
      };
      const connect = async () => {
        setError(null);
        setRepairNote(null);
        try {
          const started = await requestStart();
          if (!started.ok) setError(started.code);
        } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
      };
      const disconnect = async () => {
        try { await fetch(REMOTE_STOP_URL, { method: 'POST', credentials: 'same-origin' }); } catch { /* best effort */ }
        setSession(null); setFrame(null); setStats(null); setError(null); setRepairNote(null);
      };
      const ready = enabled && session !== null && frame?.data_base64;
      const channelLabel = session === null ? '未连接' : remoteChannelLabel(session.channel);
      const directLabel = remoteDirectLabel(session, diagnostics);
      const poolAvailable = remoteConfig?.pool_available === true;
      const transportWarning = remoteConfig?.transport_warning ?? null;
      const webRtcNotReady = enabled && remoteConfig !== null && !poolAvailable && remoteConfig.transport !== 'relay';
      const mode = remoteMode(remoteConfig);
      const modeLabel = mode === 'relay' ? 'Relay' : 'P2P';
      const status = remoteConnectionState({ enabled, session, frame, error });
      const modeButtonStyle = (active) => ({
        appearance: 'none',
        border: 'none',
        borderRadius: 0,
        padding: '3px 10px',
        background: active ? 'var(--dsw-alias-state-business-primary)' : 'transparent',
        color: active ? 'var(--dsw-alias-bg-layer-1)' : 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        lineHeight: '20px',
        cursor: (!enabled || modeBusy || repairing) ? 'default' : 'pointer',
        opacity: (!enabled || modeBusy || repairing) ? 0.55 : 1,
      });
      const stateText = !enabled
        ? '插件设置中尚未开启远程桌面。'
        : (session === null
          ? '未连接目标'
          : ('远程会话：' + (session.machine_id ?? '') + ' · ' + channelLabel + ' · 直连：' + directLabel));
      return h('div', { style: { padding: '16px', display: 'grid', gap: '12px', maxWidth: '1100px' } }, [
        h('div', { key: 'header', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } }, [
          h('div', { key: 'title', style: { fontSize: '16px', fontWeight: 600 } }, '远程桌面 · 仅查看'),
          h('div', {
            key: 'status',
            role: 'status',
            'aria-live': 'polite',
            'data-w2m-remote-status': status.key,
            title: '连接状态：' + status.label,
            style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 600, color: status.color },
          }, [
            h('span', { key: 'dot', style: { width: '8px', height: '8px', borderRadius: '50%', background: status.color, flex: '0 0 auto' } }),
            h('span', { key: 'label' }, status.label),
          ]),
        ]),
        h('div', { key: 'state', style: { fontSize: '13px', opacity: 0.8, display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } }, [
          h('span', { key: 'text' }, stateText),
          h('span', { key: 'mode', style: { fontSize: '12px', opacity: 0.65 } }, '当前传输：' + modeLabel),
        ]),
        transportWarning
          ? h('div', {
            key: 'transport-warning',
            role: 'status',
            'data-w2m-remote-transport-warning': transportWarning.code ?? 'W2M_DESKTOP_TRANSPORT_INVALID',
            style: { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-state-warning-primary, #b7791f)' },
          }, '配置警告：transport=' + (transportWarning.configured ?? '') + ' 无效，已回退到 ' + (transportWarning.fallback ?? 'webrtc'))
          : null,
        h('div', { key: 'controls', style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } }, [
          h('select', { key: 'target', value: target, disabled: !enabled, onChange: (event) => setTarget(event.target.value), style: { minWidth: '180px' } }, machines.length === 0 ? h('option', { value: '' }, '无在线机器') : machines.map((machine) => h('option', { key: machine.machine_id, value: machine.machine_id }, (machine.name ?? machine.machine_id)))),
          h('div', { key: 'mode-group', role: 'group', 'aria-label': '传输模式', style: { display: 'inline-flex', alignItems: 'center', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-md)', overflow: 'hidden', background: 'var(--dsw-alias-bg-layer-1)' } }, [
            h('button', {
              key: 'p2p', type: 'button', 'aria-pressed': mode === 'p2p', disabled: !enabled || modeBusy || repairing,
              onClick: () => switchMode('p2p'), title: 'P2P：WebRTC 直连或 TURN 中转', style: modeButtonStyle(mode === 'p2p'),
            }, 'P2P'),
            h('button', {
              key: 'relay', type: 'button', 'aria-pressed': mode === 'relay', disabled: !enabled || modeBusy || repairing,
              onClick: () => switchMode('relay'), title: 'Relay：加密中转', style: modeButtonStyle(mode === 'relay'),
            }, 'Relay'),
          ]),
          h('button', {
            key: 'punch', type: 'button', disabled: !enabled || repairing || modeBusy || target === '', onClick: punchP2P,
            title: '自动检查 provider、重建共享 WebRTC pool，并向当前目标发起 P2P 连接；失败会按阶段重试',
          }, repairing ? '打通中…' : '一键打通 P2P'),
          h('button', { key: 'connect', type: 'button', disabled: !enabled || target === '' || session !== null, onClick: connect }, '连接'),
          h('button', { key: 'stop', type: 'button', disabled: session === null, onClick: disconnect }, '停止'),
          h('button', { key: 'pause', type: 'button', disabled: !enabled, onClick: () => setLive((value) => !value) }, live ? '暂停' : '继续'),
        ]),
        repairNote
          ? h('div', {
            key: 'repair-note',
            role: 'status',
            'aria-live': 'polite',
            'data-w2m-remote-repair-note': repairNote.tone,
            style: {
              fontSize: '12px',
              lineHeight: 1.5,
              color: repairNote.tone === 'ok'
                ? 'var(--dsw-alias-state-success-primary)'
                : (repairNote.tone === 'error'
                  ? 'var(--dsw-alias-state-error-primary, #e5484d)'
                  : 'var(--dsw-alias-label-secondary)'),
            },
          }, repairNote.text)
          : null,
        webRtcNotReady
          ? h('div', { key: 'webrtc-warning', style: { padding: '8px 10px', border: '1px solid var(--dsw-alias-state-warn-primary)', borderRadius: 'var(--dsw-radius-sm)', color: 'var(--dsw-alias-state-warn-primary)', fontSize: '12px', lineHeight: 1.5 } },
            'WebRTC 未就绪：共享 pool 尚未发布。可点「一键打通 P2P」自动检查 provider、重建 pool 并尝试连接；也可切换到 Relay。')
          : null,
        h('div', { key: 'canvas', style: { minHeight: '320px', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-sm)', overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--dsw-alias-bg-layer-1)' } }, ready
          ? h('img', { src: 'data:' + (frame.mime ?? 'image/jpeg') + ';base64,' + frame.data_base64, alt: '远程桌面画面', style: { maxWidth: '100%', maxHeight: '70vh', display: 'block' } })
          : h('span', { style: { opacity: 0.6, fontSize: '13px' } }, !enabled ? '尚未开启' : (error ? ('查看失败：' + error) : (session ? '等待远端帧…' : '选择在线目标后点「一键打通 P2P」或「连接」')))),
        h('div', { key: 'statusline', style: { fontSize: '12px', opacity: 0.7, display: 'flex', gap: '14px', flexWrap: 'wrap' } }, [
          h('span', { key: 'fps' }, '1 fps 上限'),
          h('span', { key: 'channel' }, '通道：' + channelLabel),
          h('span', { key: 'direct' }, '直连：' + directLabel),
          h('span', { key: 'pool' }, 'WebRTC：' + (poolAvailable ? '就绪' : '未就绪')),
          h('span', { key: 'cap' }, '采集：' + (stats?.capture_ms ?? '—') + 'ms'),
          h('span', { key: 'bytes' }, '帧：' + (stats?.bytes ?? '—') + 'B'),
          h('span', { key: 'age' }, '最近帧：' + (stats?.at ?? '—')),
        ]),
      ]);
    }

    // v1.9.18: chat emotes are local slash commands, never image bytes. The relay only sees text.
    const CHAT_COMMANDS = ['/微笑', '/火箭', '/烟花'];
    // v1.9.18: the sticker pack is local to the plugin. Commands travel as text; rendering never requests bytes.
    const CHAT_STICKER_GLYPHS = { '/微笑': '\u{1F60A}', '/火箭': '\u{1F680}', '/烟花': '\u{1F386}' };
    const CHAT_STICKER_RE = /(\/微笑|\/火箭|\/烟花)/g;
    const CHAT_EMOJIS = CHAT_COMMANDS;

    /**
     * One chat message's text: a local sticker command becomes a glyph span, everything else stays text.
     *
     * S6 moved this out of {@link FleetChat}. It reads only the constants above, so it can be module
     * scope; and there it is measured by `test/client-budget.test.mjs` as the ten lines it is, instead
     * of being hidden inside the panel and billed to whichever declaration happened to precede it.
     */
    function renderChatText(text) {
      const raw = String(text ?? '');
      const whole = CHAT_STICKER_GLYPHS[raw.trim()];
      if (whole !== undefined) return h('span', { className: 'w2mChat_stickerBig', 'data-sticker': raw.trim(), title: raw.trim() }, whole);
      const parts = raw.split(CHAT_STICKER_RE);
      if (parts.length === 1) return raw;
      return parts.map((part, index) => (CHAT_STICKER_GLYPHS[part] !== undefined
        ? h('span', { key: 'st' + index, className: 'w2mChat_sticker', 'data-sticker': part, title: part }, CHAT_STICKER_GLYPHS[part])
        : part));
    }

    function FleetChat({ sessionId, viewMode }) {
      const [open, setOpen] = React.useState(false);
      const [messages, setMessages] = React.useState([]);
      const [usage, setUsage] = React.useState(null);
      const [localMachineName, setLocalMachineName] = React.useState(null);
      const [roster, setRoster] = React.useState(null);
      const [toRecipient, setToRecipient] = React.useState('all');
      const [replyTo, setReplyTo] = React.useState(null);
      const [tasks, setTasks] = React.useState([]);
      const [lastSeenMs, setLastSeenMs] = React.useState(() => {
        try {
          const raw = globalThis.localStorage?.getItem('w2m:chat:seen:' + sessionId);
          const parsed = Number.parseInt(raw ?? '', 10);
          return Number.isFinite(parsed) ? parsed : 0;
        } catch {
          return 0;
        }
      });
      const [text, setText] = React.useState('');
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [localMachineId, setLocalMachineId] = React.useState(null);
      // v1.7.2: screenshot state is clipboard-only (no preview); `toast` is the only visible feedback.
      const [shotBusy, setShotBusy] = React.useState(false);
      const [chatFull, setChatFull] = React.useState(false);
      React.useEffect(() => { if (viewMode === true) setOpen(true); }, [viewMode]);
      React.useEffect(() => {
        const onFull = () => { setChatFull(true); setOpen(true); };
        window.addEventListener('w2m-chat-full', onFull);
        return () => window.removeEventListener('w2m-chat-full', onFull);
      }, []);
      const [toast, setToast] = React.useState(null);
      // v1.6.10: screenshot support (button + Ctrl+P). The blob is previewed and copied to the
      // clipboard; the relay's chat payload stays text, so an image cannot be broadcast as a message.

      const load = React.useCallback(async (signal) => {
        if (typeof sessionId !== 'string' || sessionId === '') return;
        const result = await chatCall({
          url: `${CHAT_ROUTE}?session_id=${encodeURIComponent(sessionId)}&limit=50`,
          init: { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal },
        });
        if (result.ok) {
          setMessages(Array.isArray(result.state.messages) ? result.state.messages : []);
        setLocalMachineId(typeof result.state.local_machine_id === 'string' ? result.state.local_machine_id : null);
        setLocalMachineName(typeof result.state.local_machine_name === 'string' && result.state.local_machine_name !== '' ? result.state.local_machine_name : null);
          setUsage(result.state.usage ?? null);
          setError(null);
        } else {
          setError(result.error);
        }
      }, [sessionId]);

      React.useEffect(() => {
        if (!open) return undefined;
        const controller = new AbortController();
        load(controller.signal);
        const timer = setInterval(() => load(controller.signal), 3000);
        return () => {
          controller.abort();
          clearInterval(timer);
        };
      }, [open, load]);

      // The chat messages carry a machine id, not a name: the relay stores what a sender proves, and a name is
      // not one of those proofs. The roster the target control already reads is where names live, so the panel
      // borrows it once per open instead of inventing a label from the id.
      React.useEffect(() => {
        if (!open || typeof sessionId !== 'string' || sessionId === '') return undefined;
        const controller = new AbortController();
        readState(sessionId, controller.signal).then((result) => {
          if (controller.signal.aborted) return;
          setRoster(result.ok ? result.state : null);
        });
        return () => controller.abort();
      }, [open, sessionId]);

      // The task board is the relay's own list: the host proxies it so the panel never holds a device token.
      React.useEffect(() => {
        if (!open) return undefined;
        const controller = new AbortController();
        chatCall({ url: '/api/w2m/tasks?limit=20', init: { signal: controller.signal } })
          .then((result) => { if (!controller.signal.aborted) setTasks(result.ok && Array.isArray(result.data?.tasks) ? result.data.tasks : []); })
          .catch(() => { /* the board is an extra; a failed read must not break the chat */ });
        return () => controller.abort();
      }, [open]);

      // Unread is measured against a per-conversation watermark in local storage: the relay stays stateless, and
      // the count answers "is there anything I have not looked at" without claiming which messages a machine read.
      React.useEffect(() => {
        if (!open || messages.length === 0) return undefined;
        const latest = messages.reduce((max, message) => (Number.isFinite(message?.at_ms) ? Math.max(max, message.at_ms) : max), 0);
        if (latest <= 0 || latest <= lastSeenMs) return undefined;
        setLastSeenMs(latest);
        try { globalThis.localStorage?.setItem('w2m:chat:seen:' + sessionId, String(latest)); } catch { /* storage may be unavailable */ }
        return undefined;
      }, [open, messages, sessionId, lastSeenMs]);

      // Consecutive messages that share a thread are shown under one thread head. Grouping only consecutive runs keeps
      // the reading order the relay assigned -- re-sorting by thread would put an answer above the question it answers.
      const groupThreads = (list) => {
        const groups = [];
        for (const message of list ?? []) {
          const threadId = typeof message?.thread_id === 'string' && message.thread_id !== '' ? message.thread_id : null;
          const last = groups[groups.length - 1] ?? null;
          if (last !== null && last.threadId === threadId) { last.messages.push(message); continue; }
          groups.push({ threadId, messages: [message] });
        }
        return groups;
      };

      const send = React.useCallback(async () => {
        const value = text.trim();
        if (value === '' || busy) return undefined;
        setBusy(true);
        const result = await chatCall({
          url: CHAT_ROUTE,
          init: {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              session_id: sessionId,
              text: value,
              ...(toRecipient === 'all' ? {} : { to: toRecipient }),
              ...(replyTo === null ? {} : { reply_to: replyTo.id, ...(replyTo.threadId === null ? {} : { thread_id: replyTo.threadId }) }),
            }),
          },
        });
        setBusy(false);
        if (result.ok) {
          setText('');
          setReplyTo(null);
          await load();
        } else {
          setError(result.error);
        }
        return undefined;
      }, [busy, load, sessionId, text]);
        // v1.6.10: clipboard text with a fallback for hosts where navigator.clipboard is absent.
        // v1.7.1: copy through the renderer when allowed, then through the host clipboard route.
        // The DSH desktop shell rejects navigator.clipboard, which is why v1.7.0's copy button failed there.
        const copyText = React.useCallback((value) => {
          const textValue = String(value ?? '');
          if (textValue === '') return undefined;
          const hostFallback = async () => {
            try {
              const response = await fetch(CLIPBOARD_ROUTE, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ text: textValue }) });
              const body = await response.json().catch(() => null);
              if (response.ok === true && body?.ok === true) { setToast('已复制（宿主侧）'); return undefined; }
            } catch { /* fall through to the textarea path */ }
            try {
              const area = document.createElement('textarea');
              area.value = textValue; area.style.position = 'fixed'; area.style.opacity = '0';
              document.body.appendChild(area); area.select(); document.execCommand('copy'); document.body.removeChild(area);
              setToast('已复制');
            } catch { setToast('复制失败'); }
            return undefined;
          };
          try {
            if (navigator.clipboard?.writeText) {
              navigator.clipboard.writeText(textValue).then(() => setToast('已复制'), () => { hostFallback(); });
              return undefined;
            }
          } catch { /* fall through */ }
          hostFallback();
          return undefined;
        }, []);

        // v1.6.10/v1.7.x: capture one user-picked screen/window, preview it and copy the PNG. The renderer path
        // (getDisplayMedia) is tried first; the DSH desktop shell denies it, so the panel falls back to a host
        // capture returning JPEG base64, and the copy happens on the host side. No thumbnail in the panel, no
        // print-dialog shortcut; every failure is reported in the panel rather than as an unhandled rejection.
        const captureScreenshot = React.useCallback(async () => {
          if (shotBusy) return undefined;
          setShotBusy(true); setToast(null);
          const copyImage = async (blob) => {
            try {
              if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
                await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
                return true;
              }
            } catch { /* host fallback below */ }
            return false;
          };
          try {
            if (typeof navigator?.mediaDevices?.getDisplayMedia === 'function') {
              let stream = null;
              try {
                stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
                const video = document.createElement('video');
                video.srcObject = stream;
                await video.play();
                await new Promise((resolve) => { setTimeout(resolve, 180); });
                const canvas = document.createElement('canvas');
                canvas.width = video.videoWidth || 1280;
                canvas.height = video.videoHeight || 720;
                canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
                const blob = await new Promise((resolve) => { canvas.toBlob(resolve, 'image/png'); });
                if (blob !== null && await copyImage(blob) === true) {
                  setToast('截图已复制到剪贴板');
                  return undefined;
                }
              } catch { /* the host fallback below is the whole point */ }
              finally { try { stream?.getTracks?.().forEach((track) => track.stop()); } catch { /* gone */ } }
            }
            const response = await fetch(CAPTURE_ROUTE, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ copy: true }) });
            const body = await response.json().catch(() => null);
            if (response.ok !== true || body?.ok !== true) throw new Error(body?.error ?? ('HTTP ' + response.status));
            if (body.copied === true) setToast('截图已复制到剪贴板（宿主）');
            else setToast('截图已生成，但剪贴板不可用');
          } catch (error) {
            setToast('截图失败：' + (error instanceof Error ? error.message : String(error)));
          } finally {
            setShotBusy(false);
          }
          return undefined;
        }, [shotBusy]);

        // v1.7.2: Ctrl+Shift+P (Cmd+Shift+P) opens the capture while the panel is open. Plain Ctrl+P is left
        // alone: hijacking the browser/app print shortcut surprised testers and printed the page instead.
        React.useEffect(() => {
          if (!open) return undefined;
          const onKeyDown = (event) => {
            if (event.defaultPrevented) return;
            const modifier = event.ctrlKey === true || event.metaKey === true;
            if (modifier && event.shiftKey === true && event.altKey !== true && String(event.key).toLowerCase() === 'p') {
              event.preventDefault();
              captureScreenshot();
            }
          };
          document.addEventListener('keydown', onKeyDown, true);
          return () => document.removeEventListener('keydown', onKeyDown, true);
        }, [open, captureScreenshot]);

        // v1.7.3: screenshot feedback is ephemeral: it fades after 5s and can be closed. It must not
        // sit in the compose row (that squeezed the input) and must not accumulate with more captures.
        React.useEffect(() => {
          if (toast === null) return undefined;
          const timer = setTimeout(() => setToast(null), 5000);
          return () => clearTimeout(timer);
        }, [toast]);

      const unseenCount = messages.reduce((count, message) => (Number.isFinite(message?.at_ms) && message.at_ms > lastSeenMs ? count + 1 : count), 0);
      const disabled = typeof sessionId !== 'string' || sessionId === '';
      const usageText = usage === null ? null : `${Math.round((usage.used_24h_bytes ?? 0) / 1024)} KiB/24h · ${usage.messages ?? 0} 条`;
      const machineLabel = (message) => {
        const id = typeof message?.machine_id === 'string' ? message.machine_id : null;
        if (id === null) return '?';
        const known = Array.isArray(roster?.machines)
          ? roster.machines.find((machine) => machine.machine_id === id) ?? null
          : null;
        const mine = id === localMachineId;
        const name = known?.name ?? message?.machine_name ?? (mine ? localMachineName : null);
        const detail = mine ? '\u672c\u673a' : (known?.os ?? null);
        // A machine with no name yet is shown by a short id, never by a full UUID, and the detail says which of the
        // two it is -- "unknown" next to a UUID is what made the panel look like it was leaking identifiers.
        const shown = name ?? (id.length > 12 ? `${id.slice(0, 8)}…` : id);
        return detail === null ? shown : `${shown} · ${detail}`;
      };
      const timeLabel = (message) => (Number.isFinite(message?.at_ms) ? new Date(message.at_ms).toLocaleTimeString() : '');

      return h('span', { className: 'w2mChat' },
        h('button', {
          type: 'button',
          className: 'w2mChat_trigger',
          title: '编队聊天（本会话广播）',
          'aria-expanded': open,
          disabled,
          onClick: () => setOpen((value) => !value),
        }, '💬', h('span', { className: 'w2mChat_label' }, '编队聊天'), unseenCount > 0 && !open ? h('span', { className: 'w2mChat_unseen' }, String(unseenCount)) : null),
        open
          ? h('div', { className: 'w2mChat_panel' + (chatFull || viewMode === true ? ' w2mChat_panelFull' : '') + (viewMode === true ? ' w2mChat_view' : ''), role: 'dialog', 'aria-label': '编队聊天' },
              h('div', { className: 'w2mChat_head' },
                h('select', {
                  className: 'w2mChat_to',
                  value: toRecipient,
                  title: '收件人',
                  onChange: (event) => setToRecipient(event.target.value),
                }, [
                  h('option', { key: '__all__', value: 'all' }, '全部'),
                  ...(Array.isArray(roster?.machines) ? roster.machines.filter((machine) => machine.online === true && typeof machine.machine_id === 'string').map((machine) => h('option', { key: machine.machine_id, value: machine.machine_id }, machine.name ?? machine.machine_id)) : []),
                ]),
                h('span', null, '编队聊天'),
                usageText === null ? null : h('span', { className: 'w2mChat_usage' }, usageText),
                h('button', { type: 'button', className: 'w2mChat_close', title: '关闭', onClick: () => setOpen(false) }, '×')),
              tasks.length === 0 ? null : h('div', { className: 'w2mChat_board' }, [
                h('div', { key: 'title', className: 'w2mChat_boardTitle' }, '任务看板'),
                h('div', { key: 'counts', className: 'w2mChat_boardCounts' }, (() => { const b = { ready: 0, active: 0, waiting: 0, blocked: 0 }; for (const task of tasks) { const status = String(task?.status ?? ''); if (status === 'done' || status === 'completed') continue; if (status === 'failed' || status === 'cancelled' || status === 'refused') b.blocked += 1; else if (status === 'waiting' || (Array.isArray(task?.waiting_on) && task.waiting_on.length > 0)) b.waiting += 1; else if (status === 'active' || status === 'queued' || status === 'offered' || status === 'running') b.active += 1; else b.ready += 1; } return '准备 ' + b.ready + ' · 进行 ' + b.active + ' · 等待 ' + b.waiting + ' · 阻塞 ' + b.blocked; })()),
                ...tasks.slice(0, 6).map((task) => h('div', { key: String(task?.task_id ?? Math.random()), className: 'w2mChat_boardRow' },
                  `${String(task?.task_id ?? '').slice(0, 8)}  ${task?.mode ?? '?'}  ${task?.status ?? '?'}`)),
              ]),
              h('div', { className: 'w2mChat_list', onMouseDownCapture: (event) => { if (event.button === 0) event.stopPropagation(); }, onCopy: (event) => event.stopPropagation() },
                error !== null ? h('div', { className: 'w2mChat_error' }, error) : null,
                messages.length === 0
                  ? (error === null ? h('div', { className: 'w2mChat_empty' }, '本会话还没有消息') : null)
                  : groupThreads(messages).flatMap((group, groupIndex) => [
                      group.threadId === null ? null : h('div', { key: 'thread:' + group.threadId + ':' + groupIndex, className: 'w2mChat_threadHead' }, '#' + group.threadId),
                      ...group.messages.map((message) => {
                      var kind = messageKind(message, localMachineId);
                      return h('div', { key: message?.message_id ?? `${message?.machine_id}:${message?.at_ms}`, className: 'w2mChat_msg is-' + kind, onClick: () => { const selection = typeof window.getSelection === 'function' ? String(window.getSelection() ?? '') : ''; if (selection !== '') return; setReplyTo({ id: message?.message_id ?? null, threadId: message?.thread_id ?? null, text: typeof message?.text === 'string' ? message.text : '' }); } },
                        h('div', { className: 'w2mChat_meta' }, h(WhaleAvatar, { machineId: message?.machine_id }), `${machineLabel(message)} · ${timeLabel(message)}`, kind === 'session' ? ' · 来自会话' : '', h('button', { key: 'copy', type: 'button', className: 'w2mChat_copy', title: '复制这条消息', onClick: (event) => { event.stopPropagation(); copyText(String(message?.text ?? '')); } }, '⧉'), message?.thread_id ? h('span', { className: 'w2mChat_thread' }, '#' + message.thread_id) : null),
                        h('div', { className: 'w2mChat_text' }, renderChatText(message?.text ?? '')));
                      }),
                    ].filter((node) => node !== null))),


              (chatFull || viewMode === true) ? h('div', { className: 'w2mChat_emojiRow' }, CHAT_EMOJIS.map((emoji) => h('button', { key: emoji, type: 'button', className: 'w2mChat_emoji', onClick: () => setText((prev) => prev + emoji) }, emoji))) : null,
              h('div', { className: 'w2mChat_compose' },
                replyTo === null ? null : h('div', { className: 'w2mChat_reply' }, [
                  h('span', { key: 'label' }, '回复：' + (replyTo.text.length > 40 ? replyTo.text.slice(0, 40) + '…' : replyTo.text)),
                  h('button', { key: 'cancel', type: 'button', className: 'w2mChat_replyCancel', title: '取消回复', onClick: () => setReplyTo(null) }, '×'),
                ]),
                h('textarea', {
                  className: 'w2mChat_input',
                  value: text,
                  rows: 2,
                  placeholder: '说点什么，发给本会话的机器…',
                  disabled: busy,
                  onChange: (event) => setText(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter' && event.shiftKey !== true) {
                      event.preventDefault();
                      send();
                    }
                  },
                }),
                h('button', { type: 'button', className: 'w2mChat_shotButton', title: '截图并复制（Ctrl+Shift+P）', disabled: shotBusy, onClick: captureScreenshot }, shotBusy ? '截图…' : '📷'),
                  h('button', { type: 'button', className: 'w2mChat_send', disabled: busy || text.trim() === '', onClick: send }, busy ? '发送中…' : '发送')))
          : null);
    }


    /**
     * v1.4.2: the Node-code-execution capability switch.
     *
     * Three explicit decisions, no fourth: deny, temporary (24 h, expiring), permanent. The host owns the file
     * and the agent reads it before every task, so a choice here takes effect on the next dispatch; the control
     * never claims the choice succeeded until the host's own answer says so.
     */
    function ExecCapability({ t }) {
      const [open, setOpen] = React.useState(false);
      const [capability, setCapability] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const anchorRef = React.useRef(null);
      const menuRef = React.useRef(null);
      const [placement, setPlacement] = React.useState(null);

      React.useEffect(() => {
        const controller = new AbortController();
        readCapability(controller.signal).then((result) => {
          if (controller.signal.aborted) return;
          if (result.ok) { setCapability(result.capacity); setError(null); }
          else setError(result.routeMissing ? t('capRouteMissing') : result.error);
        });
        return () => controller.abort();
      }, []);

      React.useEffect(() => {
        if (!open) return undefined;
        const reposition = () => {
          const anchor = anchorRef.current;
          if (anchor === null) return;
          const rect = anchor.getBoundingClientRect();
          const width = Math.min(280, Math.max(240, Math.round(rect.width) + 120));
          const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
          const top = Math.max(8, rect.top - 220);
          setPlacement({ left, width, top });
        };
        const onKeyDown = (event) => { if (event.key === 'Escape') { setOpen(false); anchorRef.current?.focus?.(); } };
        const onPointerDown = (event) => {
          if (anchorRef.current?.contains(event.target) === true) return;
          if (menuRef.current?.contains(event.target) === true) return;
          setOpen(false);
        };
        reposition();
        document.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('pointerdown', onPointerDown, true);
        return () => {
          document.removeEventListener('keydown', onKeyDown, true);
          document.removeEventListener('pointerdown', onPointerDown, true);
        };
      }, [open]);

      const active = capability?.effective === true;
      const stateName = active ? (capability.state === 'temporary' ? t('capTemporary') : t('capPermanent')) : t('capDenied');
      const hours = capability?.remaining_ms === null || capability?.remaining_ms === undefined
        ? null
        : Math.max(0, Math.round(capability.remaining_ms / 3_600_000));
      const title = capability === null
        ? t('capMenuLabel')
        : active ? t('capWarning') : t('capDenied');

      const choose = (state, ttlMs) => {
        setBusy(true);
        writeCapability(state, ttlMs).then((result) => {
          setBusy(false);
          if (result.ok) { setCapability(result.capacity); setError(null); setOpen(false); return; }
          setError(result.routeMissing ? t('capRouteMissing') : result.error);
        });
      };

      const menu = open && placement !== null
        ? portalNode(h('div', {
            className: 'w2mCap_menu',
            role: 'menu',
            'aria-label': t('capMenuLabel'),
            ref: menuRef,
            style: { left: placement.left + 'px', top: placement.top + 'px', width: placement.width + 'px' },
          }, [
            h('div', { key: 'warn', className: 'w2mCap_note', role: 'note' }, t('capWarning')),
            h('button', { key: 'deny', type: 'button', className: 'w2mCap_option', 'data-active': active ? 'false' : 'true', onClick: () => choose('denied') }, t('capDenied')),
            h('button', { key: 'temp', type: 'button', className: 'w2mCap_option', 'data-active': capability?.state === 'temporary' ? 'true' : 'false', onClick: () => choose('temporary', 24 * 60 * 60 * 1000) }, t('capTemporary')),
            h('button', { key: 'perm', type: 'button', className: 'w2mCap_option', 'data-active': capability?.state === 'permanent' ? 'true' : 'false', onClick: () => choose('permanent') }, t('capPermanent')),
            error === null ? null : h('div', { key: 'err', className: 'w2mCap_note', role: 'status' }, error),
          ]))
        : null;

      return h(React.Fragment, null, [
        h('button', {
          key: 'trigger',
          type: 'button',
          ref: anchorRef,
          className: 'w2mCap_trigger',
          'data-on': active ? 'true' : 'false',
          'aria-label': t('capMenuLabel'),
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          'aria-busy': busy,
          title,
          onClick: () => setOpen((wasOpen) => !wasOpen),
        }, [
          h('span', { key: 'dot', className: 'w2mCap_dot', 'data-on': active ? 'true' : 'false', 'aria-hidden': 'true' }),
          h('span', { key: 'label' }, t('capLabel', { state: stateName }) + (hours === null ? '' : ' · ' + t('capRemaining', { hours }))),
        ]),
        menu,
      ]);
    }

    /** Client plugin body: install the stylesheet, register the dictionaries, take the seats (see `mount`). */
    function apply(ctx) {
      try {
        mount(ctx);
      } catch (error) {
        // The boot audit prints the entry's name and "failed" and nothing else, so the cause is said here:
        // the error-level renderer console is the channel the desktop crash log carries.
        console.error(
          '@twinsearth/w2m-dsh-plugin: the client entry failed to activate, so this page will not boot: ' +
            `${error instanceof Error ? error.message : String(error)}`,
          error,
        );
        // Deliberately rethrown: a swallowed failure boots a healthy-looking page with no controls.
        throw error;
      }
    }

    /** 从消息 content（字符串或 parts 数组）里取纯文本。 */
    function historyTextOfContent(content) {
      if (typeof content === 'string') return content.trim();
      if (!Array.isArray(content)) return '';
      const parts = [];
      for (const part of content) {
        if (typeof part === 'string') parts.push(part);
        else if (part !== null && typeof part === 'object' && (part.type === 'text' || typeof part.text === 'string')) {
          parts.push(String(part.text ?? ''));
        }
      }
      return parts.join('\n').trim();
    }

    function historyTimeText(at) {
      const value = Number(at);
      if (!Number.isFinite(value) || value <= 0) return '';
      try {
        return new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
      } catch { return ''; }
    }

    /** 从当前会话事件里取"我发过的消息"（只要 user/message，且排除系统/机器注入的 user 消息）。 */
    function historySentMessages(reference) {
      const binding = reference?.binding;
      const eventSource = binding?.eventSource ?? binding?.session?.eventSource;
      if (eventSource === null || eventSource === undefined || typeof eventSource.getSnapshot !== 'function') return [];
      let entries = [];
      try { entries = eventSource.getSnapshot()?.entries ?? []; } catch { return []; }
      const sent = [];
      for (const record of entries) {
        const event = record?.event;
        if (event === null || event === undefined || event.type !== 'user/message') continue;
        const data = event.data;
        const message = data !== null && typeof data === 'object' && data.message !== undefined ? data.message : data;
        if (message === null || typeof message !== 'object') continue;
        if (typeof message.role === 'string' && message.role !== 'user') continue;
        const source = message.source;
        if (source !== null && typeof source === 'object' && typeof source.kind === 'string' && source.kind !== 'user') continue;
        const text = historyTextOfContent(message.content);
        if (text !== '') sent.push({ text, at: Number(event.time) || null });
      }
      sent.reverse();
      return sent;
    }

    /** 读取当前会话的待发送提交（也是人类输入）。 */
    function historyPendingMessages(reference) {
      try {
        const snapshot = reference?.binding?.session?.getSnapshot?.();
        const pending = Array.isArray(snapshot?.pendingSubmissions) ? snapshot.pendingSubmissions : [];
        const out = [];
        for (const item of pending) {
          const text = historyTextOfContent(item?.content) || String(item?.text ?? '').trim();
          if (text !== '') out.push({ text, at: Number(item?.time) || null });
        }
        return out;
      } catch { return []; }
    }

    /**
     * v3.3.0「历史对话」：聊天框唯一的按钮。
     * 展开的窗口只列人类输入（我发过的消息、待发送提交、当前草稿、当前排队消息），
     * 点任意一条会把它填回输入框；机器生成的助手/工具内容不会出现。
     */
    /**
     * v3.3.17: newest first, with the current draft pinned above the time-ordered history.
     * Drafts have no timestamp; a draft shown between two old messages would read as if it
     * belonged to that point in the conversation.
     */
    function sortHistoryItems(items) {
      const list = Array.isArray(items) ? items.slice() : [];
      const draft = list.filter((item) => item?.key === 'draft');
      const timed = list.filter((item) => item?.key !== 'draft' && Number.isFinite(Number(item?.at)) && Number(item.at) > 0);
      const undated = list.filter((item) => item?.key !== 'draft' && !(Number.isFinite(Number(item?.at)) && Number(item.at) > 0));
      timed.sort((left, right) => Number(right.at) - Number(left.at));
      return [...draft, ...timed, ...undated];
    }

    function HistoryPanel({ sessionId }) {
      const [open, setOpen] = React.useState(false);
      const [items, setItems] = React.useState([]);
      const [loading, setLoading] = React.useState(false);
      const [status, setStatus] = React.useState('');

      const load = React.useCallback(async () => {
        setLoading(true);
        setStatus('');
        const next = [];
        const helpers = w2mQueueJournalHelpers;
        // 草稿：直接读当前输入框（人类输入）。
        try {
          const composer = typeof helpers?.findComposer === 'function' ? helpers.findComposer() : null;
          const draft = composer === null ? '' : String(composer.value ?? composer.innerText ?? '').trim();
          if (draft !== '') next.push({ key: 'draft', tag: '草稿', text: draft, at: null });
        } catch { /* keep going */ }
        // 排队消息：队列日志里当前会话保存的官方队列镜像（人类排队输入）。
        try {
          const store = w2mJqStore();
          void store.refresh();
          const entries = Array.isArray(store.state?.entries) ? store.state.entries : [];
          const id = String(sessionId ?? '');
          const match = entries.find((entry) => {
            const raw = String(entry?.sessionKey || entry?.key || '');
            return raw !== '' && (raw === id || raw === 'session-' + id || raw.endsWith(id) || id.endsWith(raw));
          });
          const queue = Array.isArray(match?.queue) ? match.queue : [];
          for (const [index, item] of queue.entries()) {
            const text = String(item?.text ?? '').trim();
            if (text !== '') next.push({ key: 'queue-' + index, tag: '排队', text, at: Number(item?.at) || null });
          }
        } catch { /* queue store may not be mounted */ }
        // v3.3.6: 优先从宿主直接读 DSH 会话日志（与客户端 sessions 服务无关，长会话也可靠）。
        let hostHuman = [];
        try {
          const log = await sessionLogRequest(sessionId, 60);
          if (log !== null && log.found === true) {
            hostHuman = Array.isArray(log.human) ? log.human : [];
            for (const [index, item] of hostHuman.entries()) {
              const text = String(item?.text ?? '').trim();
              if (text !== '') next.push({ key: 'host-' + index, tag: '我说过', text, at: Number(item?.time) || null });
            }
          }
        } catch { /* fall back to the client service below */ }
        // 已发送的人类消息 + 待发送提交：客户端 sessions 服务的事件窗口（宿主路由不可用时的兜底）。
        try {
          const sessions = w2mClientSessions;
          if (hostHuman.length === 0 && sessions !== null && typeof sessions.using === 'function' && String(sessionId ?? '') !== '') {
            await sessions.using(sessionId, { source: 'w2m-history-panel' }, (reference) => {
              const pending = historyPendingMessages(reference);
              pending.forEach((item, index) => next.push({ key: 'pending-' + index, tag: '待发送', text: item.text, at: item.at }));
              const sent = historySentMessages(reference);
              sent.forEach((item, index) => next.push({ key: 'sent-' + index, tag: '我说过', text: item.text, at: item.at }));
            });
          }
        } catch { /* sessions service unavailable: draft/queue still listed */ }
        setItems(sortHistoryItems(next));
        setLoading(false);
      }, [sessionId]);

      React.useEffect(() => {
        if (!open) return undefined;
        void load();
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [open, load]);

      const fill = (text) => {
        const helper = w2mQueueJournalHelpers;
        const ok = typeof helper?.writeComposer === 'function' ? helper.writeComposer(text) : false;
        if (ok) { setStatus('已填入输入框'); setOpen(false); }
        else setStatus('未找到输入框，请先打开一个会话');
      };

      return h('span', { className: 'w2mHistWrap' }, [
        h('button', {
          key: 'button',
          type: 'button',
          className: 'w2mHistBtn',
          title: '历史对话：只显示人类输入（我发过的消息/草稿/排队消息），点击条目填入输入框',
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => setOpen((value) => !value),
        }, '历史对话'),
        open ? h('div', { key: 'window', className: 'w2mHistWindow', role: 'dialog', 'aria-label': '历史对话' }, [
          h('div', { key: 'head', className: 'w2mHistHead' }, [
            h('span', { key: 'title', className: 'w2mHistTitle' }, '历史对话'),
            h('span', { key: 'hint', className: 'w2mHistHint' }, '仅人类输入 · 从新到旧'),
            h('button', { key: 'close', type: 'button', className: 'w2mHistClose', onClick: () => setOpen(false) }, '关闭'),
          ]),
          loading ? h('div', { key: 'loading', className: 'w2mHistEmpty' }, '正在读取…') : null,
          !loading && items.length === 0 ? h('div', { key: 'empty', className: 'w2mHistEmpty' }, '当前没有人类输入记录：我发过的消息、草稿和排队消息都会显示在这里。') : null,
          !loading && items.length > 0 ? h('div', { key: 'list', className: 'w2mHistList' }, items.map((item) => h('button', {
            key: item.key,
            type: 'button',
            className: 'w2mHistItem',
            title: '点击填入输入框',
            onClick: () => fill(item.text),
          }, [
            h('span', { key: 'tag', className: 'w2mHistTag' }, item.tag),
            h('span', { key: 'text', className: 'w2mHistItemText' }, item.text.length > 240 ? item.text.slice(0, 237) + '…' : item.text),
            item.at === null ? null : h('span', { key: 'time', className: 'w2mHistMeta' }, historyTimeText(item.at)),
          ]))) : null,
          status === '' ? null : h('div', { key: 'status', className: 'w2mHistStatus', role: 'status' }, status),
        ]) : null,
      ]);
    }

    function mount(ctx) {
      // `ctx.slots` is legal to read because {@link inject} declares it — and declaring it is also
      // what makes this entry wait for the seat instead of racing it. The shape check is for callers
      // that are not a Cordis fiber at all (`test/client-bundle.test.mjs`): a missing or foreign
      // registry is a control that cannot be mounted, and a control that cannot be mounted must not
      // be allowed to take the whole page down with it.
      const slots = ctx?.slots;
      if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
        console.error(
          '@twinsearth/w2m-dsh-plugin: the client half found no slot registry on this context, so the ' +
            'dispatch-target control is not mounted; the rest of the page is unaffected',
        );
        return;
      }
      // Two copies of the bundle in one renderer would otherwise register every seat twice and
      // start two pollers. The guard lives on the host slot service, so it is shared across copies.
      const MOUNT_GUARD = Symbol.for('@twinsearth/w2m-dsh-plugin.client.mounted');
      try {
        if (slots[MOUNT_GUARD] === true) {
          console.warn('@twinsearth/w2m-dsh-plugin: the client half is already mounted in this renderer; skipping the duplicate');
          return;
        }
        Object.defineProperty(slots, MOUNT_GUARD, { value: true, configurable: true, enumerable: false });
      } catch { /* a frozen host service still gets the normal mount */ }
      const styleDisposer = injectStyle(typeof document === 'undefined' ? null : document);
      if (styleDisposer !== null && typeof ctx.effect === 'function') {
        ctx.effect(() => styleDisposer, 'w2m: composer target control styles');
      }
      // Dictionaries as early as the composition allows: a namespace registered after the UI has
      // mounted is still picked up, and the service is optional, so nothing here may block.
      const locale = readOptionalService(ctx, 'locale');
      // v3.2.10：会话标题来自客户端 sessions 服务；服务晚到时再抓一次并刷新队列日志。
      w2mClientSessions = readOptionalService(ctx, 'sessions') ?? null;
      try {
        ctx.inject(['sessions'], (child) => {
          w2mClientSessions = child?.get?.('sessions') ?? w2mClientSessions;
          try { void w2mJqStore().refresh(); } catch { /* queue UI may not be mounted yet */ }
        });
      } catch { /* optional service: keep the null capture */ }
      registerDictionaries(ctx, locale);
      const t = makeTranslator(() => readOptionalService(ctx, 'locale'));
      slots.inject('conversation.input.left', () => slots.register({
        name: 'conversation.input.left',
        id: 'w2m-target',
        // After the shipped permission control and the plan control: "attach, permissions, plan, where it runs".
        order: 40,
        label: 'dispatch target',
        inject: (sessionId) => ({ sessionId, t }),
      }, TargetSelect));        // v1.4.2: the Node-code-execution switch, one seat to the right of the chat panel.

        // v3.5.6/B1: everything below is registered from one book, only for rows whose health probe answered:
        // gpw -> launcher + main (its sidebar row is opt-in, v3.7.3); desktop -> 远程桌面 sidebar + main;
        // journal/decisions -> their own UI module/inbox (v3.5.7). In the all-failed fallback every surface
        // registers exactly as before.
        let gpwSidebarPinDisposer = null;
        const mountGpwSidebarPin = () => {
          if (gpwSidebarPinDisposer !== null || slots === undefined) return;
          let registerDispose = null;
          try {
            const injectDispose = slots.inject('sidebar.panellist', () => {
              registerDispose = slots.register({ name: 'sidebar.panellist', id: 'w2m-gpw', order: 4, label: () => '', inject: () => ({}) }, GpwSidebarPinEntry);
              return registerDispose;
            });
            gpwSidebarPinDisposer = () => {
              try { if (typeof registerDispose === 'function') registerDispose(); } catch { /* already gone */ }
              try { if (typeof injectDispose === 'function') injectDispose(); } catch { /* already gone */ }
            };
          } catch (error) {
            console.error('@twinsearth/w2m-dsh-plugin: the opt-in GPW sidebar row was not mounted', error);
          }
        };
        const unmountGpwSidebarPin = () => {
          const dispose = gpwSidebarPinDisposer;
          gpwSidebarPinDisposer = null;
          if (typeof dispose === 'function') dispose();
        };
        w2mGpwSidebarPinHandler = (pinned) => {
          if (pinned === true) mountGpwSidebarPin();
          else unmountGpwSidebarPin();
        };
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            unmountGpwSidebarPin();
            w2mGpwSidebarPinHandler = null;
          }, 'w2m: opt-in GPW sidebar row');
        }
        const surfaceSpec = w2mSurfaceSpec(t, ctx);
        const surfaceLive = new Map();
        const applySurfaces = (next, fallback) => {
          const gpwLive = fallback || next.gpw === true;
          const changed = syncW2mSurfaceEntries(slots, surfaceSpec, {
            gpw: gpwLive,
            desktop: fallback || next.desktop === true,
            journal: fallback || next.journal === true,
            decisions: fallback || next.decisions === true,
            teamAgent: fallback || next.teamAgent === true,
          }, surfaceLive);
          if (gpwLive && w2mGpwSidebarPinned()) mountGpwSidebarPin();
          else unmountGpwSidebarPin();
          return changed;
        };
        let probeInFlight = false;
        const probeSurfaceNow = async () => {
          if (probeInFlight) return;
          probeInFlight = true;
          try {
            const state = await probeW2mSurfaces((url, init) => fetch(url, init));
            publishW2mSurfaces(state);
            applySurfaces(state.available, state.fallback === true);
          } catch (error) {
            // The probe machinery itself failing is the same evidence as four non-definitive probes: keep the old behaviour.
            publishW2mSurfaces({ ok: false, available: {}, reasons: { all: String(error?.message ?? error) }, definite: false, probeBlocked: false, probedAt: new Date().toISOString(), fallback: true });
            applySurfaces({}, true);
          } finally {
            probeInFlight = false;
          }
        };
        if (typeof fetch !== 'function') {
          // No fetch: this host cannot answer a probe (headless bundle tests). Register everything now, which
          // is byte-for-byte the pre-v3.5.6 behaviour.
          publishW2mSurfaces({ ok: false, available: {}, reasons: { all: 'no fetch in this host' }, definite: false, probeBlocked: false, probedAt: new Date().toISOString(), fallback: true });
          applySurfaces({}, true);
        } else {
          void probeSurfaceNow();
          if (typeof window !== 'undefined' && typeof setInterval === 'function') {
            const visible = () => !(typeof document !== 'undefined' && document.visibilityState === 'hidden');
            const onVisibility = () => { if (visible()) void probeSurfaceNow(); };
            const surfaceTimer = setInterval(() => { if (visible()) void probeSurfaceNow(); }, W2M_SURFACE_POLL_MS);
            try { window.addEventListener('visibilitychange', onVisibility); } catch { /* headless */ }
            const stopProbes = () => {
              if (typeof clearInterval === 'function') clearInterval(surfaceTimer);
              try { window.removeEventListener('visibilitychange', onVisibility); } catch { /* headless */ }
            };
            if (typeof ctx.effect === 'function') ctx.effect(() => stopProbes, 'w2m: surface probes');
          }
        }
        // Settings sections: GPW, 编队绑定 and the update controls. They stay unconditional -- they are how an
        // operator discovers and enables a row, so hiding one would make a disabled feature unfindable.
        mountSlotEntry(slots, 'settings.section', { id: 'w2m-config-center', order: 10, label: () => '参数中心', inject: () => ({ t }) }, ConfigCenterSection, 'the parameter centre');
        mountSlotEntry(slots, 'settings.section', { id: 'w2m-gpw', order: 12, label: () => 'GPW', inject: () => ({ t }) }, GpwSettingsPage, 'the GPW settings tab');
        mountSlotEntry(slots, 'settings.section', { id: 'w2m-fleet', order: 11, label: () => '编队绑定', inject: () => ({ t }) }, FleetConfigSection, 'the fleet-binding settings section');
        mountSlotEntry(slots, 'plugins.bundle.config', { key: '@twinsearth/w2m-dsh-plugin', label: () => 'W2M 插件更新', inject: () => ({}) }, UpdateSettingsSection, 'the update settings section');
        // Composer entries: one 「历史对话」 button (the window opens on click, human input only) and the
        // Node-code-execution switch one seat to the right of the chat panel.
        mountSlotEntry(slots, 'conversation.input.left', { id: 'w2m-history', order: 44, label: '历史对话', inject: (sessionId) => ({ t, sessionId }) }, HistoryPanel, 'the history panel');
        mountSlotEntry(slots, 'conversation.input.left', { id: 'w2m-capability', order: 42, label: 'node code execution', inject: () => ({ t }) }, ExecCapability, 'the capability switch');

      // v3.6.0: 队列日志的主面是插槽（conversation.input.left + shell.overlay），降级面是
      // sidebar.panellist；模块自己发布 window.__W2M_QUEUE_JOURNAL__ 诊断。v3.5.7 起它由表面书按
      // dsh-queue-journal 行的 /health 挂载/卸载，这里不再无条件挂载。

      // in-conversation search (session header), the floating scroll controls, the fleet-chat view tab and
      // the bottom status bar. Each is its own entry: one missing seat must cost that control only.
      mountSlotEntry(slots, 'conversation.session.header.actions', { id: 'w2m-conversation-search', order: 90, label: () => '搜索本对话', inject: () => ({}) }, ConversationSearch, 'the conversation search control');
      try {
        const disposeFloat = installFloatingScrollControl();
        if (typeof disposeFloat === 'function' && typeof ctx.effect === 'function') {
          ctx.effect(() => disposeFloat, 'w2m: floating scroll buttons');
        }
      } catch (error) {
        console.error('@twinsearth/w2m-dsh-plugin: the floating scroll controls were not mounted', error);
      }
      mountSlotEntry(slots, 'conversation.view', { id: 'w2m-chat', order: 2, label: () => '编队群组', inject: (sessionId) => ({ sessionId, viewMode: true }) }, FleetChat, 'the fleet-chat view tab');
      // `shell.bottom` is a host-single slot (one occupant only). Experimental Inspector may already
      // own it, so take that seat only when it is empty; otherwise use the list slot `shell.overlay`
      // and render a compact floating copy. Never fight another plugin for a single slot.
      const fleetStatusEntries = slotEntryCount(slots, 'shell.bottom');
      let fleetStatusMounted = false;
      if (fleetStatusEntries === null || fleetStatusEntries === 0) {
        fleetStatusMounted = mountSlotEntry(slots, 'shell.bottom', { id: 'w2m-fleet-status', label: () => 'W2M 编队状态', inject: () => ({}) }, FleetStatusBar, 'the fleet status bar');
      }
      if (!fleetStatusMounted) {
        mountSlotEntry(slots, 'shell.overlay', { id: 'w2m-fleet-status', order: 900, label: () => 'W2M 编队状态', inject: () => ({}) }, FleetStatusOverlay, 'the fleet status bar overlay');
      }
      // The fleet-chat composer panel shares the session-scoped seat with the target control.
      mountSlotEntry(slots, 'conversation.input.left', { id: 'w2m-chat', order: 41, label: 'fleet chat', inject: (sessionId) => ({ sessionId }) }, FleetChat, 'the fleet chat panel');
      // v2.1.0: the remote-view settings toggle stays unconditional (it is where the feature is turned on);
      // its sidebar entry and viewer page belong to the surface book above (B1).
      mountSlotEntry(slots, 'settings.section', { id: 'w2m-remote-view', order: 13, label: () => '远程桌面', inject: () => ({ t }) }, RemoteViewSettings, 'the remote-view settings section');
      // v3.2.3: 会话席位，仅用于发布当前 sessionId（「待选」浮钮与会话筛选的数据来源）。
      mountSlotEntry(slots, 'conversation.input.left', { id: 'w2m-decision-session', order: 62, label: 'decision session', inject: (sessionId) => ({ sessionId }) }, DecisionSessionSeat, 'the decision session seat');
      // 右侧栏页签：宿主要求先向 sidebarRightTabs 注册 tab 类型，再挂 sidebar.right.pane.tab 主体。
      // 服务是可选的，所以走 ctx.inject；没有该服务的宿主上这里不会执行，也不影响其它入口。
      try {
        if (typeof ctx.inject === 'function') {
          ctx.inject(['sidebarRightTabs'], (child) => {
            try {
              const tabs = child.sidebarRightTabs;
              if (tabs === undefined || typeof tabs.register !== 'function') return;
              const slotsService = child.slots ?? slots;
              const tabId = 'w2m-decision-inbox-tab';
              const definition = {
                id: tabId,
                kind: 'w2m-decision-inbox',
                patterns: ['dsh-resource://w2m-decision-inbox/**'],
                priority: 'builtin',
                canOpen: (address) => String(address ?? '').startsWith('dsh-resource://w2m-decision-inbox/'),
                title: () => '决策收件箱',
              };
              tabs.register(definition);
              slotsService.inject('sidebar.right.pane.tab', () => slotsService.register({
                name: 'sidebar.right.pane.tab',
                key: tabId,
                label: () => '决策收件箱',
                inject: () => ({}),
              }, DecisionRightPaneTab));
              if (typeof document !== 'undefined' && document.body !== undefined) document.body.dataset.w2mDecisionRightTab = '1';
            } catch (error) {
              console.error('@twinsearth/w2m-dsh-plugin: the decision inbox right-pane tab was not mounted', error);
            }
          });
        }
      } catch (error) {
        console.error('@twinsearth/w2m-dsh-plugin: the decision inbox right-pane tab could not be wired', error);
      }
      // v3.2.1: 决策收件箱的右侧浮标 + 抽屉由表面书按 dsh-decision-center 行的 /health 挂载/卸载（v3.5.7）；
      // 没有 document 的环境（单元测试沙箱）由 mountW2mDecisionCenterUI 自己退回空 disposer。
      // v3.3.5: 把每轮末尾的 1/2/3/4、A/B/C/D 选择题镜像成决策中心待选 ticket。
      try {
        installChoiceWatcher(ctx);
      } catch (error) {
        console.error('@twinsearth/w2m-dsh-plugin: the choice prompt watcher was not mounted', error);
      }
      // v3.2.7: 红色 GPW 待审批的全局确认弹窗（GPW 面板关闭时也要可见、可确认）。
      try {
        if (typeof document !== 'undefined' && document.body !== undefined) {
          const disposeGpwRed = mountGpwRedAlert();
          if (typeof disposeGpwRed === 'function' && typeof ctx.effect === 'function') ctx.effect(() => disposeGpwRed, 'w2m: gpw red alert');
        }
      } catch (error) {
        console.error('@twinsearth/w2m-dsh-plugin: the GPW red alert was not mounted', error);
      }
    }

    /**
     * Cordis services this entry depends on: `slots` is the seat every registration goes through.
     *
     * Declaring a name makes it a *required* dependency (an entry waiting for a service that never
     * arrives is as fatal as a failed one), and reading an undeclared one throws — the v0.5.5 outage in
     * one sentence. Optional carriers are read with {@link readOptionalService}, never declared.
     */
    const inject = ['slots'];

    exports.apply = apply;
    exports.activateSearchMark = activateSearchMark;
    exports.centerSearchMark = centerSearchMark;
    exports.parseChoiceOptions = parseChoiceOptions;
    exports.groupTargetMachines = groupTargetMachines;
    exports.targetMachineKindOf = targetMachineKindOf;
    exports.choiceHash = choiceHash;
    exports.inject = inject;
    exports.TargetSelect = TargetSelect;
    exports.targetTokenForName = targetTokenForName;
    exports.planTargetMention = planTargetMention;
    exports.GpwLauncher = GpwLauncher;
    exports.GpwPrompt = GpwPrompt;
      exports.FleetChat = FleetChat;
    // v3.6.0: the queue journal's slotted surfaces and diagnostics are exposed so
    // `test/client-bundle.test.mjs` can drive the factory (registration targets, version guard,
    // fallback surface, inputActions bridge) without a browser.
    exports.createQueueJournalModule = createQueueJournalModule;
    // v3.5.0: the 编队版本 card and its helpers, exposed so `test/client-bundle.test.mjs` can render
    // the card (in its operation-panel section and on its own) and assert the guidance/copy
    // behaviour without a browser.
    exports.FleetVersionsCard = FleetVersionsCard;
    exports.OpsActionsSection = OpsActionsSection;
    exports.fleetVersionBlock = fleetVersionBlock;
    exports.buildVersionGuidance = buildVersionGuidance;
    exports.copyFleetGuidance = copyFleetGuidance;
    exports.injectStyle = injectStyle;
    // v3.5.6/B1：表面探测与差分注册暴露给 bundle 测试（注入 fetch，不需要浏览器）。
    exports.W2M_SURFACE_KEYS = W2M_SURFACE_KEYS;
    exports.W2M_HEALTH_PATHS = W2M_HEALTH_PATHS;
    exports.W2M_PROBE_TIMEOUT_MS = W2M_PROBE_TIMEOUT_MS;
    exports.probeW2mSurfaces = probeW2mSurfaces;
    exports.probeW2mSurface = probeW2mSurface;
    exports.syncW2mSurfaceEntries = syncW2mSurfaceEntries;
    exports.w2mSurfaceSpec = w2mSurfaceSpec;
    exports.makeTranslator = makeTranslator;
    exports.portalNode = portalNode;
    // v3.6.1: decision-center view helpers + store, exposed for the browser-less bundle test.
    exports.dcSessionView = dcSessionView; exports.dcOptionView = dcOptionView;
    exports.createW2mDecisionStore = createW2mDecisionStore;
    return module.exports;
  },
});
