/**
 * Browser-half entry for dsh-podman-sb — Settings -> Podman image cache page.
 *
 * Lists all locally stored Podman images, displays each image's automatic
 * last-used timestamp (updated by the host on pull/build/create/run), and
 * lets the user manually delete unused stale images.
 */
window.__ModuleLoader__.load({
  id: 'dsh-podman-sb',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const API = '/api/dsh-podman-sb';

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
      const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
      let value = bytes;
      let idx = 0;
      while (value >= 1024 && idx < units.length - 1) {
        value /= 1024;
        idx += 1;
      }
      return idx === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[idx]}`;
    }

    function formatRelative(ms, now) {
      if (!Number.isFinite(ms) || ms <= 0) return 'Never recorded';
      const diff = Math.max(0, (Number.isFinite(now) ? now : Date.now()) - ms);
      const mins = Math.floor(diff / 60000);
      if (mins < 1) return 'Just now';
      if (mins < 60) return `${mins}m ago`;
      const hours = Math.floor(mins / 60);
      if (hours < 24) return `${hours}h ago`;
      const days = Math.floor(hours / 24);
      if (days < 30) return `${days}d ago`;
      return new Date(ms).toLocaleDateString();
    }

    function formatTimestamp(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '';
      try {
        return new Date(ms).toLocaleString();
      } catch {
        return new Date(ms).toISOString();
      }
    }

    function toneForUsage(percent, thresholds) {
      const prune = thresholds && thresholds.prune ? thresholds.prune : 85;
      const evict = thresholds && thresholds.evict ? thresholds.evict : 90;
      const warn = thresholds && thresholds.warn ? thresholds.warn : 80;
      if (percent >= evict) return 'danger';
      if (percent >= prune || percent >= warn) return 'warn';
      return 'ok';
    }

    async function requestJson(path, body) {
      const response = await fetch(API + path, {
        method: body === undefined ? 'GET' : 'POST',
        cache: 'no-store',
        headers: body === undefined
          ? { accept: 'application/json' }
          : { 'content-type': 'application/json', accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        const reason = payload && typeof payload.error === 'string'
          ? payload.error
          : `HTTP ${response.status}`;
        throw new Error(reason);
      }
      return payload;
    }

    function PodmanSettings() {
      const [data, setData] = React.useState(null);
      const [loading, setLoading] = React.useState(true);
      const [busyId, setBusyId] = React.useState(null);
      const [confirmId, setConfirmId] = React.useState(null);
      const [message, setMessage] = React.useState(null);

      const refresh = React.useCallback(async () => {
        setLoading(true);
        try {
          const payload = await requestJson('/images');
          setData(payload);
          setMessage((prev) => (prev && prev.kind === 'err' ? null : prev));
        } catch (error) {
          setMessage({ kind: 'err', text: `Could not load Podman images: ${error instanceof Error ? error.message : String(error)}` });
        } finally {
          setLoading(false);
        }
      }, []);

      React.useEffect(() => {
        void refresh();
      }, [refresh]);

      const removeImage = React.useCallback(async (img) => {
        setBusyId(img.id);
        setConfirmId(null);
        setMessage(null);
        try {
          await requestJson('/images/remove', { id: img.id });
          setMessage({ kind: 'ok', text: `Removed ${img.primaryRef} (${img.shortId})` });
          await refresh();
        } catch (error) {
          setMessage({ kind: 'err', text: `Delete failed: ${error instanceof Error ? error.message : String(error)}` });
        } finally {
          setBusyId(null);
        }
      }, [refresh]);

      const disk = data && data.disk ? data.disk : null;
      const thresholds = disk && disk.thresholds ? disk.thresholds : { warn: 80, prune: 85, evict: 90, nuke: 95 };
      const usedPct = disk && Number.isFinite(disk.usedPercent) ? Math.min(100, Math.max(0, disk.usedPercent)) : 0;
      const tone = toneForUsage(usedPct, thresholds);
      const images = data && Array.isArray(data.images) ? data.images : [];
      const now = data && Number.isFinite(data.now) ? data.now : Date.now();
      const totalImageBytes = images.reduce((sum, img) => sum + (Number.isFinite(img.sizeBytes) ? img.sizeBytes : 0), 0);

      return h(
        'div',
        { className: 'psb-page' },
        h(
          'div',
          { className: 'psb-header' },
          h(
            'div',
            { className: 'psb-titleBlock' },
            h('h2', { className: 'psb-title' }, 'Podman images'),
            h('p', { className: 'psb-desc' }, 'Tagged images stay cached indefinitely to save bandwidth. Last used updates automatically on pull, build, create, and run.'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'psb-btn',
              disabled: loading || busyId !== null,
              onClick: () => { void refresh(); },
            },
            loading ? 'Loading…' : 'Refresh',
          ),
        ),
        disk
          ? h(
              'div',
              { className: 'psb-disk' },
              h(
                'div',
                { className: 'psb-diskHead' },
                h('span', { className: 'psb-diskLabel' }, `Container storage: ${usedPct.toFixed(1)}% used (${formatBytes(disk.freeBytes)} free of ${formatBytes(disk.totalBytes)})`),
                h('span', { className: 'psb-diskMeta' }, `${images.length} image(s) · ${formatBytes(totalImageBytes)}`),
              ),
              h(
                'div',
                { className: 'psb-bar', 'aria-hidden': true },
                h('span', { className: 'psb-barFill', 'data-tone': tone, style: { width: `${usedPct}%` } }),
              ),
              h(
                'div',
                { className: 'psb-thresholds' },
                `Auto-reclaim: ${thresholds.warn}% warn · ${thresholds.prune}% prune dangling/build cache · ${thresholds.evict}% evict containers · ${thresholds.nuke}% nuke`,
              ),
            )
          : null,
        message
          ? h('div', { className: 'psb-msg', 'data-kind': message.kind }, message.text)
          : null,
        loading && images.length === 0
          ? h('div', { className: 'psb-empty' }, 'Loading local Podman images…')
          : images.length === 0
            ? h('div', { className: 'psb-empty' }, 'No local Podman images found.')
            : h(
                'div',
                { className: 'psb-list', role: 'list' },
                images.map((img) => {
                  const inUse = img.containers > 0;
                  const isBusy = busyId === img.id;
                  const isConfirming = confirmId === img.id;
                  const extraTags = Array.isArray(img.tags) ? img.tags.slice(1) : [];
                  return h(
                    'div',
                    { key: img.id, className: 'psb-row', role: 'listitem' },
                    h(
                      'div',
                      { className: 'psb-rowMain' },
                      h(
                        'div',
                        { className: 'psb-refLine' },
                        h('span', { className: 'psb-ref', title: img.primaryRef }, img.primaryRef),
                        extraTags.length > 0
                          ? h('span', { className: 'psb-badge', title: extraTags.join(', ') }, `+${extraTags.length} tag${extraTags.length === 1 ? '' : 's'}`)
                          : null,
                        inUse
                          ? h('span', { className: 'psb-badge psb-badgeUse' }, `In use (${img.containers})`)
                          : null,
                      ),
                      h(
                        'div',
                        { className: 'psb-meta' },
                        h('span', { className: 'psb-mono' }, img.shortId),
                        h('span', null, '·'),
                        h('span', null, formatBytes(img.sizeBytes)),
                        h('span', null, '·'),
                        h(
                          'span',
                          { title: img.lastUsedAt ? formatTimestamp(img.lastUsedAt) : 'Not used since tracking started' },
                          `Last used: ${formatRelative(img.lastUsedAt, now)}`,
                        ),
                        img.createdAt
                          ? h('span', { className: 'psb-created', title: formatTimestamp(img.createdAt) }, `· Created ${new Date(img.createdAt).toLocaleDateString()}`)
                          : null,
                      ),
                    ),
                    h(
                      'div',
                      { className: 'psb-actions' },
                      isConfirming
                        ? h(
                            'div',
                            { className: 'psb-confirm' },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'psb-btn psb-btnDanger',
                                disabled: isBusy,
                                onClick: () => { void removeImage(img); },
                              },
                              'Confirm',
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'psb-btn',
                                disabled: isBusy,
                                onClick: () => setConfirmId(null),
                              },
                              'Cancel',
                            ),
                          )
                        : h(
                            'button',
                            {
                              type: 'button',
                              className: 'psb-btn psb-btnDanger',
                              disabled: isBusy || busyId !== null || inUse,
                              title: inUse ? `Used by ${img.containers} container(s)` : `Delete ${img.primaryRef}`,
                              onClick: () => setConfirmId(img.id),
                            },
                            isBusy ? 'Deleting…' : 'Delete',
                          ),
                    ),
                  );
                }),
              ),
      );
    }

    const CSS = `
.psb-page{max-width:760px;display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.psb-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.psb-titleBlock{display:flex;flex-direction:column;gap:4px;min-width:0}
.psb-title{margin:0;font-size:16px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary)}
.psb-desc{margin:0;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.psb-disk{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:var(--dsw-radius-sm,8px);border:.5px solid var(--dsw-alias-border-l4);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08))}
.psb-diskHead{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;font-size:12px}
.psb-diskLabel{color:var(--dsw-alias-label-primary);font-weight:500;font-variant-numeric:tabular-nums}
.psb-diskMeta{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.psb-bar{height:5px;border-radius:999px;background:var(--dsw-alias-border-l4);overflow:hidden}
.psb-barFill{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-state-success-primary,#22c55e)}
.psb-barFill[data-tone=warn]{background:var(--dsw-alias-state-warn-primary,#f59e0b)}
.psb-barFill[data-tone=danger]{background:var(--dsw-alias-state-error-primary,#ef4444)}
.psb-thresholds{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.psb-msg{padding:8px 10px;border-radius:var(--dsw-radius-sm,8px);font-size:12px;border:.5px solid var(--dsw-alias-border-l4)}
.psb-msg[data-kind=ok]{color:var(--dsw-alias-state-success-primary,#22c55e)}
.psb-msg[data-kind=err]{color:var(--dsw-alias-state-error-primary,#ef4444)}
.psb-empty{padding:16px 12px;border-radius:var(--dsw-radius-sm,8px);border:.5px dashed var(--dsw-alias-border-l4);color:var(--dsw-alias-label-tertiary);font-size:12px}
.psb-list{display:flex;flex-direction:column;border-top:.5px solid var(--dsw-alias-border-l2)}
.psb-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 2px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.psb-rowMain{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.psb-refLine{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.psb-ref{font-weight:500;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.psb-meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px;font-size:12px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.psb-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px}
.psb-created{color:var(--dsw-alias-label-tertiary)}
.psb-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:11px;line-height:16px;border:.5px solid var(--dsw-alias-border-l4);color:var(--dsw-alias-label-secondary)}
.psb-badgeUse{color:var(--dsw-alias-state-warn-primary,#f59e0b);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 40%,transparent)}
.psb-actions{flex:none;display:inline-flex;align-items:center}
.psb-confirm{display:inline-flex;align-items:center;gap:6px}
.psb-btn{height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);border:.5px solid var(--dsw-alias-border-l4);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.psb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.psb-btn:disabled{opacity:.45;cursor:default}
.psb-btnDanger{color:var(--dsw-alias-state-error-primary,#ef4444);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 45%,transparent)}
`;

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const tag = document.createElement('style');
          tag.dataset.plugin = 'dsh-podman-sb';
          tag.textContent = CSS;
          document.head.appendChild(tag);
          return () => {
            tag.remove();
          };
        });
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'podman-sb', order: 45, label: 'Podman' },
            () => h(PodmanSettings),
          ),
        );
      },
    };
  },
});
