window.__ModuleLoader__.load({
  id: '@twinsearth/restore-dsh-plugin',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const PREFIX = '/api/w2m/restore-point';
    const STYLE_ID = 'restore-dsh-style';

    async function request(path, init = {}) {
      const response = await fetch(PREFIX + path, {
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
        ...init,
      });
      let body;
      try {
        body = await response.json();
      } catch {
        body = { ok: false, reason_code: 'RESTORE_BAD_RESPONSE', detail: `HTTP ${response.status}` };
      }
      if (!response.ok || body?.ok === false) {
        const error = new Error(body?.detail ?? body?.reason_code ?? `HTTP ${response.status}`);
        error.payload = body;
        throw error;
      }
      return body;
    }

    function formatTime(value) {
      if (typeof value !== 'string' || value === '') return '—';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return value;
      return date.toLocaleString('zh-CN', { hour12: false });
    }

    function formatBytes(value) {
      const bytes = Number(value);
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
      if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
      if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
      if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
      return `${bytes} B`;
    }

    function countText(point) {
      const counts = point?.counts ?? point?.point?.counts ?? {};
      return `会话 ${counts.sessions ?? 0} · 配置 ${counts.config ?? 0} · 状态 ${counts.state ?? 0} · 插件 ${counts.plugins ?? 0}`;
    }

    function injectStyle(doc) {
      if (doc === null || doc === undefined || doc.getElementById === undefined) return null;
      if (doc.getElementById(STYLE_ID) !== null) return null;
      const style = doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = `
.rdsh-root{color:var(--dsh-text-primary,#1f2329);font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;display:flex;flex-direction:column;gap:12px;min-width:0}
.rdsh-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.rdsh-title{font-size:17px;font-weight:650;letter-spacing:.01em;margin:0}
.rdsh-sub{color:var(--dsh-text-secondary,#6b7280);font-size:12px;margin-top:4px}
.rdsh-card{background:var(--dsh-bg-primary,#fff);border:1px solid var(--dsh-border,#e5e7eb);border-radius:12px;padding:14px;box-shadow:0 1px 2px rgba(0,0,0,.03)}
.rdsh-cardTitle{font-weight:600;font-size:13px;margin:0 0 10px;display:flex;align-items:center;gap:8px;justify-content:space-between;flex-wrap:wrap}
.rdsh-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.rdsh-grow{flex:1;min-width:160px}
.rdsh-muted{color:var(--dsh-text-secondary,#6b7280);font-size:12px}
.rdsh-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;word-break:break-all}
.rdsh-tag{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;background:var(--dsh-bg-secondary,#f3f4f6);color:var(--dsh-text-secondary,#4b5563);font-size:11px;white-space:nowrap}
.rdsh-tag.ok{background:#e8f7ee;color:#177245}
.rdsh-tag.warn{background:#fff4e5;color:#9a5b00}
.rdsh-btn{appearance:none;border:1px solid var(--dsh-border,#d1d5db);background:var(--dsh-bg-primary,#fff);color:inherit;border-radius:8px;padding:6px 11px;font-size:12px;cursor:pointer;line-height:1.3}
.rdsh-btn:hover:not(:disabled){border-color:#9ca3af;background:var(--dsh-bg-secondary,#f9fafb)}
.rdsh-btn:disabled{opacity:.5;cursor:not-allowed}
.rdsh-btn.primary{background:#2563eb;border-color:#2563eb;color:#fff;font-weight:600}
.rdsh-btn.primary:hover:not(:disabled){background:#1d4ed8;border-color:#1d4ed8}
.rdsh-btn.danger{background:#b91c1c;border-color:#b91c1c;color:#fff}
.rdsh-btn.danger:hover:not(:disabled){background:#991b1b;border-color:#991b1b}
.rdsh-btn.ghost{border-color:transparent;background:transparent;padding:4px 6px}
.rdsh-btn.ghost:hover:not(:disabled){background:var(--dsh-bg-secondary,#f3f4f6)}
.rdsh-input{border:1px solid var(--dsh-border,#d1d5db);background:var(--dsh-bg-primary,#fff);color:inherit;border-radius:8px;padding:6px 9px;font-size:12px;min-width:0}
.rdsh-input:focus{outline:2px solid rgba(37,99,235,.25);border-color:#2563eb}
.rdsh-check{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border:1px solid var(--dsh-border,#e5e7eb);border-radius:10px;background:var(--dsh-bg-secondary,#fafafa);cursor:pointer;flex:1;min-width:180px}
.rdsh-check input{margin-top:2px;accent-color:#2563eb}
.rdsh-check b{font-size:12px;display:block;margin-bottom:2px}
.rdsh-check span{color:var(--dsh-text-secondary,#6b7280);font-size:11px}
.rdsh-tabs{display:flex;gap:4px;padding:3px;background:var(--dsh-bg-secondary,#f3f4f6);border-radius:9px;width:max-content;max-width:100%;flex-wrap:wrap}
.rdsh-tab{border:0;background:transparent;color:var(--dsh-text-secondary,#4b5563);border-radius:7px;padding:5px 10px;font-size:12px;cursor:pointer}
.rdsh-tab.active{background:var(--dsh-bg-primary,#fff);color:inherit;box-shadow:0 1px 2px rgba(0,0,0,.08);font-weight:600}
.rdsh-list{display:flex;flex-direction:column;gap:8px}
.rdsh-point{border:1px solid var(--dsh-border,#e5e7eb);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;background:var(--dsh-bg-primary,#fff)}
.rdsh-pointTop{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.rdsh-pointTime{font-weight:600;font-size:12px}
.rdsh-pointMeta{color:var(--dsh-text-secondary,#6b7280);font-size:11px;display:flex;gap:10px;flex-wrap:wrap}
.rdsh-pointActions{display:flex;gap:6px;margin-left:auto;flex-wrap:wrap}
.rdsh-empty{border:1px dashed var(--dsh-border,#d1d5db);border-radius:10px;padding:20px;text-align:center;color:var(--dsh-text-secondary,#6b7280);font-size:12px}
.rdsh-banner{border-radius:10px;padding:9px 12px;font-size:12px;display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.rdsh-banner.error{background:#fef2f2;border:1px solid #fecaca;color:#991b1b}
.rdsh-banner.success{background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46}
.rdsh-banner.info{background:#eff6ff;border:1px solid #bfdbfe;color:#1e40af}
.rdsh-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
.rdsh-kv{border:1px solid var(--dsh-border,#e5e7eb);border-radius:9px;padding:8px 10px;background:var(--dsh-bg-secondary,#fafafa)}
.rdsh-kv b{display:block;font-size:15px;line-height:1.2;margin-bottom:2px}
.rdsh-kv span{font-size:11px;color:var(--dsh-text-secondary,#6b7280)}
.rdsh-details{border:1px solid var(--dsh-border,#e5e7eb);border-radius:10px;padding:0 12px;background:var(--dsh-bg-secondary,#fafafa)}
.rdsh-details summary{cursor:pointer;padding:9px 0;font-size:12px;font-weight:600;color:var(--dsh-text-secondary,#4b5563)}
.rdsh-detailsBody{padding:0 0 10px;font-size:11px;color:var(--dsh-text-secondary,#6b7280);line-height:1.6}
.rdsh-modalMask{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:1000;display:flex;align-items:center;justify-content:center;padding:18px}
.rdsh-modal{background:var(--dsh-bg-primary,#fff);color:var(--dsh-text-primary,#111827);border-radius:14px;max-width:620px;width:100%;max-height:86vh;overflow:auto;padding:18px;box-shadow:0 20px 60px rgba(0,0,0,.25);display:flex;flex-direction:column;gap:12px}
.rdsh-modal h3{margin:0;font-size:15px}
.rdsh-modal ul{margin:0;padding-left:18px;font-size:12px;color:var(--dsh-text-secondary,#4b5563);line-height:1.7}
.rdsh-modal .rdsh-row{justify-content:flex-end}
.rdsh-icon{width:18px;height:18px;display:block}
.rdsh-side{display:flex;align-items:center;justify-content:center;width:32px;height:32px;border:0;background:transparent;color:inherit;border-radius:8px;cursor:pointer}
.rdsh-side:hover{background:var(--dsh-bg-secondary,#f3f4f6)}
@media (max-width:640px){.rdsh-pointActions{margin-left:0}.rdsh-card{padding:12px}}
`;
      (doc.head ?? doc.documentElement).appendChild(style);
      return () => {
        try { style.remove(); } catch { /* already gone */ }
      };
    }

    function useStatus() {
      const [status, setStatus] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState(null);
      const refresh = useCallback(async () => {
        setLoading(true);
        try {
          const next = await request('/status');
          setStatus(next);
          setError(null);
          return next;
        } catch (caught) {
          setError(caught.payload ?? { reason_code: 'RESTORE_STATUS_FAILED', detail: caught.message });
          return null;
        } finally {
          setLoading(false);
        }
      }, []);
      useEffect(() => { void refresh(); }, [refresh]);
      return { status, loading, error, refresh, setError };
    }

    function Banner({ kind, title, detail, onClose }) {
      if (title === null || title === undefined || title === '') return null;
      return h('div', { className: `rdsh-banner ${kind}` }, [
        h('span', { key: 't' }, [h('b', { key: 'b' }, title), detail ? h('div', { key: 'd', className: 'rdsh-muted' }, detail) : null]),
        onClose ? h('button', { key: 'x', type: 'button', className: 'rdsh-btn ghost', onClick: onClose, 'aria-label': '关闭' }, '×') : null,
      ]);
    }

    function PointRow({ point, kind, onRestore, onDetails, busy }) {
      const p = point.point ?? {};
      return h('div', { className: 'rdsh-point', 'data-rdsh-point': kind },
        h('div', { className: 'rdsh-pointTop' }, [
          h('span', { key: 'time', className: 'rdsh-pointTime' }, formatTime(p.created_at)),
          h('span', { key: 'src', className: 'rdsh-tag' }, p.source_machine ?? '本机'),
          point.metadata_source === 'sidecar' ? null : h('span', { key: 'v', className: 'rdsh-tag warn' }, '待校验'),
          h('span', { key: 'size', className: 'rdsh-tag' }, formatBytes(point.bytes)),
          h('span', { key: 'actions', className: 'rdsh-pointActions' }, [
            h('button', { key: 'detail', type: 'button', className: 'rdsh-btn ghost', onClick: () => onDetails(point) }, '详情'),
            h('button', { key: 'restore', type: 'button', className: 'rdsh-btn danger', disabled: busy, onClick: () => onRestore(point) }, '还原'),
          ]),
        ]),
        h('div', { key: 'meta', className: 'rdsh-pointMeta' }, [
          h('span', { key: 'counts' }, countText(point)),
          h('span', { key: 'opt' }, `范围：${p.session_scope === 'all' ? '所有会话' : p.session_scope === 'archived' ? '已归档' : '活跃会话'}`),
          h('span', { key: 'file', className: 'rdsh-mono', title: point.file }, point.file),
        ]),
      );
    }

    function PlanModal({ plan, busy, onCancel, onConfirm }) {
      if (plan === null) return null;
      const will = plan.will ?? {};
      return h('div', { className: 'rdsh-modalMask', role: 'dialog', 'aria-modal': 'true' },
        h('div', { className: 'rdsh-modal' }, [
          h('h3', { key: 'h' }, '确认还原到本机'),
          h('div', { key: 'src', className: 'rdsh-muted' }, `${formatTime(plan.point?.created_at)} · 来自 ${plan.point?.source_machine ?? '未知机器'} · ${formatBytes(plan.bytes)}`),
          h('div', { key: 'grid', className: 'rdsh-grid' }, [
            h('div', { key: 's', className: 'rdsh-kv' }, [h('b', { key: 'n' }, String(will.sessions ?? 0)), h('span', { key: 'l' }, '会话')]),
            h('div', { key: 'a', className: 'rdsh-kv' }, [h('b', { key: 'n' }, String(will.attachments ?? 0)), h('span', { key: 'l' }, '附件')]),
            h('div', { key: 'c', className: 'rdsh-kv' }, [h('b', { key: 'n' }, String(will.config_files ?? 0)), h('span', { key: 'l' }, '配置文件')]),
            h('div', { key: 'p', className: 'rdsh-kv' }, [h('b', { key: 'n' }, String(will.plugins ?? 0)), h('span', { key: 'l' }, '第三方插件')]),
          ]),
          will.plugins > 0 ? h('div', { key: 'plugins', className: 'rdsh-muted' }, `将联网安装 npm latest：${(plan.plugins ?? []).map((row) => row.name).join('、')}`) : null,
          h('ul', { key: 'warn' }, (plan.warnings ?? []).map((text, index) => h('li', { key: String(index) }, text))),
          h('div', { key: 'actions', className: 'rdsh-row' }, [
            h('button', { key: 'cancel', type: 'button', className: 'rdsh-btn', disabled: busy, onClick: onCancel }, '取消'),
            h('button', { key: 'go', type: 'button', className: 'rdsh-btn danger', disabled: busy, onClick: onConfirm }, busy ? '还原中…' : '确认还原'),
          ]),
        ]),
      );
    }

    function RestorePointBody({ compact = false, onDone = null }) {
      const { status, loading, error, refresh, setError } = useStatus();
      const [tab, setTab] = useState('manual');
      const [options, setOptions] = useState({ includeConfig: true, includePlugins: true, includeSessions: true, includePluginPackages: false, sessionScope: 'active' });
      const [busy, setBusy] = useState('');
      const [plan, setPlan] = useState(null);
      const [notice, setNotice] = useState(null);
      const [details, setDetails] = useState(null);
      const [autoTime, setAutoTime] = useState('22:00');
      const [autoOn, setAutoOn] = useState(false);
      const synced = useRef(false);

      useEffect(() => {
        if (status === null || synced.current) return;
        synced.current = true;
        setOptions({
          includeConfig: status.include_config !== false,
          includePlugins: status.include_plugins !== false,
          includeSessions: status.include_sessions !== false,
          includePluginPackages: status.include_plugin_packages === true,
          sessionScope: status.session_scope ?? 'active',
        });
        setAutoTime(status.auto_time ?? '22:00');
        setAutoOn(status.auto_enabled === true);
      }, [status]);

      const stores = status?.stores ?? { manual: { points: [] }, auto: { points: [] }, imported: { points: [] } };
      const points = tab === 'auto' ? (stores.auto?.points ?? []) : tab === 'imported' ? (stores.imported?.points ?? []) : (stores.manual?.points ?? []);

      const run = async (label, work) => {
        if (busy !== '') return;
        setBusy(label);
        setError(null);
        setNotice(null);
        try {
          const result = await work();
          await refresh();
          return result;
        } catch (caught) {
          setError(caught.payload ?? { reason_code: 'RESTORE_FAILED', detail: caught.message });
          return null;
        } finally {
          setBusy('');
        }
      };

      const create = () => run('create', async () => {
        const result = await request('/create', { method: 'POST', body: JSON.stringify(options) });
        setNotice({ kind: 'success', title: '还原点已创建', detail: `${result.file} · ${formatBytes(result.bytes)}` });
        return result;
      });

      const pickRoot = () => run('pick', async () => {
        const picked = await request('/pick-root', { method: 'POST', body: '{}' });
        if (!picked.ok) return picked;
        await request('/settings', { method: 'POST', body: JSON.stringify({ root: picked.root }) });
        setNotice({ kind: 'success', title: '保存文件夹已设置', detail: picked.root });
        return picked;
      });

      const importPoint = () => run('import', async () => {
        const picked = await request('/pick-file', { method: 'POST', body: '{}' });
        if (!picked.ok) return picked;
        const result = await request('/import', { method: 'POST', body: JSON.stringify({ file: picked.file }) });
        setNotice({ kind: 'success', title: '还原点已导入', detail: result.file });
        setTab('imported');
        return result;
      });

      const saveAuto = async (nextOn = autoOn, nextTime = autoTime) => {
        setAutoOn(nextOn);
        await run('settings', async () => {
          await request('/settings', { method: 'POST', body: JSON.stringify({ autoEnabled: nextOn, autoTime: nextTime }) });
          setNotice({ kind: 'success', title: nextOn ? '已开启定时还原点' : '已关闭定时还原点', detail: nextOn ? `每天 ${nextTime} 自动保存一份，保留 ${status?.keep_auto ?? 2} 份` : null });
        });
      };

      const startRestore = (point) => run('plan', async () => {
        const next = await request('/plan', { method: 'POST', body: JSON.stringify({ file: point.file }) });
        setPlan(next);
        return next;
      });

      const confirmRestore = () => run('restore', async () => {
        const result = await request('/restore', {
          method: 'POST',
          body: JSON.stringify({ file: plan.file, confirm: 'restore', useSavedPackages: true }),
        });
        setPlan(null);
        setNotice({ kind: 'success', title: '还原完成', detail: result.display_hint ?? '正在刷新客户端…' });
        if (typeof window !== 'undefined') {
          window.setTimeout(() => { try { window.location.reload(); } catch { /* headless */ } }, 1800);
        }
        onDone?.(result);
        return result;
      });

      const toggleOption = (key) => setOptions((current) => ({ ...current, [key]: !current[key] }));
      const canCreate = status?.root !== '' && status?.root_writable !== false && points !== null;

      if (loading && status === null) {
        return h('div', { className: 'rdsh-root' }, h('div', { className: 'rdsh-empty' }, '正在读取还原点状态…'));
      }

      if (status?.root === '') {
        return h('div', { className: 'rdsh-root' },
          h('div', { className: 'rdsh-head' }, [
            h('div', { key: 't' }, [h('h2', { className: 'rdsh-title' }, 'DSH 一键还原点'), h('div', { className: 'rdsh-sub' }, '先选择保存文件夹，之后所有还原点都放在这里。')]),
          ]),
          h('div', { className: 'rdsh-card' }, [
            h('div', { key: 'h', className: 'rdsh-cardTitle' }, '选择还原点保存文件夹'),
            h('div', { key: 'p', className: 'rdsh-muted' }, status?.platform === 'win32'
              ? `Windows 默认使用 ${status?.root_default ?? 'D:\\ToFuture'}；也可以换到其他磁盘。`
              : 'macOS / Linux 不会自动写死路径，请选择你自己的文件夹。'),
            h('div', { key: 'r', className: 'rdsh-row', style: { marginTop: 10 } }, [
              h('button', { key: 'pick', type: 'button', className: 'rdsh-btn primary', disabled: busy !== '', onClick: pickRoot }, busy === 'pick' ? '正在打开…' : '选择文件夹'),
              status?.root_defaultable ? h('button', { key: 'default', type: 'button', className: 'rdsh-btn', disabled: busy !== '', onClick: () => run('settings', () => request('/settings', { method: 'POST', body: JSON.stringify({ root: status.root_default }) })) }, `使用默认 ${status.root_default}`) : null,
            ]),
            h('div', { key: 'e', className: 'rdsh-mono', style: { marginTop: 8 } }, status?.root || '尚未选择'),
          ]),
          error ? h(Banner, { kind: 'error', title: '读取失败', detail: `${error.reason_code ?? ''} ${error.detail ?? ''}` }) : null,
        );
      }

      const counts = status?.counts ?? {};
      return h('div', { className: 'rdsh-root', 'data-rdsh-surface': compact ? 'settings' : 'main' },
        h('div', { className: 'rdsh-head' }, [
          h('div', { key: 't', style: { minWidth: 220 } }, [
            h('h2', { className: 'rdsh-title' }, 'DSH 一键还原点'),
            h('div', { key: 's', className: 'rdsh-sub' }, `保存到 ${status?.root ?? ''} · DSH ${status?.dsh_home ?? ''} · ${status?.plugin_count ?? 0} 个第三方插件`),
          ]),
          h('div', { key: 'a', className: 'rdsh-row' }, [
            h('button', { key: 'pick', type: 'button', className: 'rdsh-btn ghost', disabled: busy !== '', onClick: pickRoot }, '更改文件夹'),
            h('button', { key: 'refresh', type: 'button', className: 'rdsh-btn ghost', disabled: busy !== '', onClick: () => void refresh() }, '刷新'),
          ]),
        ]),
        notice ? h(Banner, { kind: notice.kind, title: notice.title, detail: notice.detail, onClose: () => setNotice(null) }) : null,
        error ? h(Banner, { kind: 'error', title: '操作失败', detail: `${error.reason_code ?? ''} ${error.detail ?? ''}`, onClose: () => setError(null) }) : null,

        h('div', { className: 'rdsh-card', 'data-rdsh-create': 'true' }, [
          h('div', { key: 'h', className: 'rdsh-cardTitle' }, [
            h('span', { key: 't' }, '一键设置还原点'),
            h('span', { key: 'n', className: 'rdsh-tag' }, `手动保留 ${status?.keep_manual ?? 2} 份`),
          ]),
          h('div', { key: 'grid', className: 'rdsh-row', style: { alignItems: 'stretch' } }, [
            h('label', { key: 'config', className: 'rdsh-check' }, [
              h('input', { type: 'checkbox', checked: options.includeConfig, onChange: () => toggleOption('includeConfig') }),
              h('span', { key: 'x' }, [h('b', { key: 'b' }, '用户插件配置'), h('span', { key: 's' }, 'cordis.patch.yml、package.json、DSH 通用配置、自定义模型（账户与凭据除外）')]),
            ]),
            h('label', { key: 'plugins', className: 'rdsh-check' }, [
              h('input', { type: 'checkbox', checked: options.includePlugins, onChange: () => toggleOption('includePlugins') }),
              h('span', { key: 'x' }, [h('b', { key: 'b' }, '第三方插件安装列表'), h('span', { key: 's' }, `还原时联网安装 npm latest；当前 ${status?.plugin_count ?? 0} 个，不保存安装包`) ]),
            ]),
            h('label', { key: 'sessions', className: 'rdsh-check' }, [
              h('input', { type: 'checkbox', checked: options.includeSessions, onChange: () => toggleOption('includeSessions') }),
              h('span', { key: 'x' }, [h('b', { key: 'b' }, '会话与文件'), h('span', { key: 's' }, '每个会话按 Session ID 单独存放，并生成 RESTORE-GUIDE.json 还原引导')]),
            ]),
          ]),
          h('div', { key: 'row', className: 'rdsh-row', style: { marginTop: 10 } }, [
            h('select', { key: 'scope', className: 'rdsh-input', value: options.sessionScope, onChange: (event) => setOptions((current) => ({ ...current, sessionScope: event.target.value })) }, [
              h('option', { key: 'active', value: 'active' }, '活跃会话'),
              h('option', { key: 'all', value: 'all' }, '所有会话'),
              h('option', { key: 'archived', value: 'archived' }, '已归档会话'),
            ]),
            h('label', { key: 'pkg', className: 'rdsh-check', style: { minWidth: 220, padding: '4px 8px' } }, [
              h('input', { type: 'checkbox', checked: options.includePluginPackages, onChange: () => toggleOption('includePluginPackages') }),
              h('span', { key: 'x' }, [h('b', { key: 'b' }, '同时备份插件安装包'), h('span', { key: 's' }, '默认关闭；勾选后还原可离线安装')]),
            ]),
            h('button', { key: 'go', type: 'button', className: 'rdsh-btn primary', style: { marginLeft: 'auto' }, disabled: busy !== '' || canCreate !== true, onClick: create }, busy === 'create' ? '正在写入…' : '一键设置还原点'),
          ]),
        ]),

        h('div', { className: 'rdsh-card', 'data-rdsh-auto': 'true' }, [
          h('div', { key: 'h', className: 'rdsh-cardTitle' }, [
            h('span', { key: 't' }, '自动还原点'),
            h('span', { key: 'n', className: `rdsh-tag ${status?.auto_enabled ? 'ok' : ''}` }, status?.auto_enabled ? `已开启 · 每天 ${status?.auto_time}` : '默认关闭'),
          ]),
          h('div', { key: 'r', className: 'rdsh-row' }, [
            h('label', { key: 'sw', className: 'rdsh-check', style: { minWidth: 180, padding: '6px 9px' } }, [
              h('input', { type: 'checkbox', checked: autoOn, onChange: (event) => void saveAuto(event.target.checked, autoTime) }),
              h('span', { key: 'x' }, [h('b', { key: 'b' }, '定时更新还原点'), h('span', { key: 's' }, `自动存放，保留 ${status?.keep_auto ?? 2} 份，和手动分开显示`)]),
            ]),
            h('input', { key: 'time', className: 'rdsh-input', type: 'time', value: autoTime, onChange: (event) => setAutoTime(event.target.value), onBlur: () => void saveAuto(autoOn, autoTime), disabled: busy !== '' }),
            h('button', { key: 'run', type: 'button', className: 'rdsh-btn', disabled: busy !== '' || !status?.auto_enabled, onClick: () => run('auto', () => request('/auto/run', { method: 'POST', body: '{}' })) }, '立即生成一份'),
          ]),
          status?.last_auto_at ? h('div', { key: 'last', className: 'rdsh-muted', style: { marginTop: 6 } }, `上次自动：${formatTime(status.last_auto_at)}${status.last_auto_error ? ` · 失败：${status.last_auto_error}` : ''}`) : null,
        ]),

        h('div', { className: 'rdsh-card', 'data-rdsh-list': 'true' }, [
          h('div', { key: 'h', className: 'rdsh-cardTitle' }, [
            h('span', { key: 't' }, '还原点'),
            h('div', { key: 'a', className: 'rdsh-row' }, [
              h('button', { key: 'imp', type: 'button', className: 'rdsh-btn', disabled: busy !== '', onClick: importPoint }, '导入其他机器的还原点'),
            ]),
          ]),
          h('div', { key: 'tabs', className: 'rdsh-tabs' }, [
            h('button', { key: 'manual', type: 'button', className: `rdsh-tab ${tab === 'manual' ? 'active' : ''}`, onClick: () => setTab('manual') }, `手动 ${counts.manual ?? 0}`),
            h('button', { key: 'auto', type: 'button', className: `rdsh-tab ${tab === 'auto' ? 'active' : ''}`, onClick: () => setTab('auto') }, `自动 ${counts.auto ?? 0}`),
            h('button', { key: 'imported', type: 'button', className: `rdsh-tab ${tab === 'imported' ? 'active' : ''}`, onClick: () => setTab('imported') }, `导入 ${counts.imported ?? 0}`),
          ]),
          points.length === 0
            ? h('div', { key: 'empty', className: 'rdsh-empty', style: { marginTop: 10 } }, tab === 'manual' ? '还没有手动还原点。点上面的「一键设置还原点」即可创建第一份。' : tab === 'auto' ? '自动还原点默认关闭；打开上面的开关，或先手动生成一份。' : '还没有导入其他机器的还原点。')
            : h('div', { key: 'list', className: 'rdsh-list', style: { marginTop: 10 } }, points.map((point) => h(PointRow, { key: point.file, point, kind: tab, busy: busy !== '', onRestore: startRestore, onDetails: setDetails }))),
        ]),

        h('details', { key: 'adv', className: 'rdsh-details' }, [
          h('summary', { key: 's' }, '高级选项（默认关闭）'),
          h('div', { key: 'b', className: 'rdsh-detailsBody' }, [
            h('div', { key: 'p1' }, '旧版备份使用的仓库、加密、轮转与 GC 机制已从界面隐藏，并在配置中默认关闭。'),
            h('div', { key: 'p2' }, '当前版本只提供上面的「还原点」：一份自包含文件，创建和还原使用同一套归档格式，不需要用户理解仓库或密钥。'),
            h('div', { key: 'p3', className: 'rdsh-mono' }, `format: ${status?.schema ?? 'twinsearth-restore-point/1'} · profile: ${status?.profile ?? 'desktop'}`),
          ]),
        ]),

        details === null ? null : h('div', { className: 'rdsh-modalMask', role: 'dialog', 'aria-modal': 'true' },
          h('div', { className: 'rdsh-modal' }, [
            h('h3', { key: 'h' }, '还原点详情'),
            h('div', { key: 'meta', className: 'rdsh-muted' }, `${formatTime(details.point?.created_at)} · ${details.point?.source_machine ?? ''} · ${formatBytes(details.bytes)}`),
            h('div', { key: 'path', className: 'rdsh-mono' }, details.file),
            h('div', { key: 'counts', className: 'rdsh-grid' }, [
              h('div', { key: 's', className: 'rdsh-kv' }, [h('b', { key: 'n' }, String(details.counts?.sessions ?? 0)), h('span', { key: 'l' }, '会话')]),
              h('div', { key: 'c', className: 'rdsh-kv' }, [h('b', { key: 'n' }, String(details.counts?.config ?? 0)), h('span', { key: 'l' }, '配置')]),
              h('div', { key: 'st', className: 'rdsh-kv' }, [h('b', { key: 'n' }, String(details.counts?.state ?? 0)), h('span', { key: 'l' }, '状态')]),
              h('div', { key: 'p', className: 'rdsh-kv' }, [h('b', { key: 'n' }, String(details.counts?.plugins ?? 0)), h('span', { key: 'l' }, '插件')]),
            ]),
            h('div', { key: 'plugins', className: 'rdsh-muted' }, `插件清单：${(details.point?.plugins ?? []).map((row) => row.name).join('、') || '未包含'}`),
            h('div', { key: 'actions', className: 'rdsh-row' }, [
              h('button', { key: 'close', type: 'button', className: 'rdsh-btn', onClick: () => setDetails(null) }, '关闭'),
              h('button', { key: 'go', type: 'button', className: 'rdsh-btn danger', onClick: () => { setDetails(null); void startRestore(details); } }, '还原这份'),
            ]),
          ])),
        h(PlanModal, { plan, busy: busy === 'restore', onCancel: () => setPlan(null), onConfirm: confirmRestore }),
      );
    }

    function MainPage() {
      return h('div', { style: { padding: '18px 20px', maxWidth: 1080, margin: '0 auto' } }, h(RestorePointBody, {}));
    }

    function SettingsSection() {
      return h('div', { style: { padding: '4px 0' } }, h(RestorePointBody, { compact: true }));
    }

    function SettingsGeneralRow({ open }) {
      return h('div', {
        className: 'rdsh-row',
        style: { width: '100%', justifyContent: 'space-between', gap: 16, padding: '10px 0' },
        'data-rdsh-general-entry': 'true',
      }, [
        h('div', { key: 'text', style: { minWidth: 0 } }, [
          h('div', { key: 'title', style: { fontWeight: 600, fontSize: 13 } }, 'DSH 一键还原点'),
          h('div', { key: 'desc', className: 'rdsh-muted', style: { marginTop: 2 } }, '创建、导入和还原 DSH 还原点；旧版仓库/加密机制已隐藏并默认关闭。'),
        ]),
        h('button', {
          key: 'open',
          type: 'button',
          className: 'rdsh-btn',
          onClick: () => { try { open?.(); } catch { /* layout unavailable */ } },
        }, '打开'),
      ]);
    }

    function SidebarEntry({ size = 18 }) {
      return h('svg', {
        className: 'rdsh-icon',
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        'data-rdsh-sidebar': 'true',
      }, [
        h('path', { key: 'a', d: 'M4 12a8 8 0 0 1 13.7-5.6L20 8' }),
        h('path', { key: 'b', d: 'M20 3v5h-5' }),
        h('path', { key: 'c', d: 'M20 12a8 8 0 0 1-13.7 5.6L4 16' }),
        h('path', { key: 'd', d: 'M4 21v-5h5' }),
      ]);
    }

    function mount(ctx) {
      const slots = ctx?.slots;
      if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
        console.error('@twinsearth/restore-dsh-plugin: no slot registry; the restore-point UI is not mounted');
        return () => {};
      }
      const guard = Symbol.for('@twinsearth/restore-dsh-plugin.client.mounted');
      try {
        if (slots[guard] === true) return () => {};
        Object.defineProperty(slots, guard, { value: true, configurable: true, enumerable: false });
      } catch { /* frozen host */ }
      const disposers = [];
      const styleDisposer = injectStyle(typeof document === 'undefined' ? null : document);
      if (typeof styleDisposer === 'function') disposers.push(styleDisposer);
      const mount = (seat, options, component, what) => {
        try {
          const dispose = slots.inject(seat, () => slots.register({ ...options, name: seat }, component));
          if (typeof dispose === 'function') disposers.push(dispose);
          return true;
        } catch (error) {
          console.error(`@twinsearth/restore-dsh-plugin: ${what} was not mounted`, error);
          return false;
        }
      };
      const layout = ctx?.layout ?? (typeof ctx?.get === 'function' ? ctx.get('layout') : undefined);
      const openPanel = () => {
        try {
          layout?.selectPanel?.('restore-dsh');
        } catch (error) {
          console.error('@twinsearth/restore-dsh-plugin: could not open the restore-point panel', error);
        }
      };
      mount('settings.section', { id: 'restore-dsh-settings', order: 80, label: () => 'DSH 一键还原点', inject: () => ({}) }, SettingsSection, 'the settings section');
      mount('settings.general.item', { id: 'restore-dsh-general', order: 80, label: () => 'DSH 一键还原点', inject: () => ({ open: openPanel }) }, SettingsGeneralRow, 'the general-settings row');
      mount('sidebar.panellist', { id: 'restore-dsh', order: 7, label: () => '一键还原点', inject: () => ({}) }, SidebarEntry, 'the sidebar entry');
      mount('main', { key: 'restore-dsh', label: () => 'DSH 一键还原点', inject: () => ({}) }, MainPage, 'the main page');
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          for (const dispose of disposers.splice(0)) {
            try { dispose(); } catch { /* already gone */ }
          }
        }, 'restore-dsh: UI surfaces');
      }
      return () => {
        for (const dispose of disposers.splice(0)) {
          try { dispose(); } catch { /* already gone */ }
        }
      };
    }

    const inject = ['slots'];
    exports.apply = (ctx) => {
      const dispose = mount(ctx);
      return dispose;
    };
    exports.inject = inject;
    exports.RestorePointBody = RestorePointBody;
    exports.MainPage = MainPage;
    exports.SettingsSection = SettingsSection;
    exports.SettingsGeneralRow = SettingsGeneralRow;
    exports.SidebarEntry = SidebarEntry;
    exports.injectStyle = injectStyle;
    exports.formatBytes = formatBytes;
    exports.formatTime = formatTime;
    exports.ROUTE_PREFIX = PREFIX;
    return exports;
  },
});
