import { MAX_SIGNS } from '../core/model';
import type { FragmentReport } from '../core/fragmentCache';

export interface ExportUiState {
  status: 'idle' | 'running' | 'done' | 'error';
  done: number;
  total: number;
  phase: 'render' | 'zip' | 'done';
  message?: string;
  /** 最近一次导出的片段复用统计（成功或失败保留时都可能有值） */
  fragmentReport?: FragmentReport | null;
}

export const IDLE_EXPORT: ExportUiState = {
  status: 'idle',
  done: 0,
  total: 0,
  phase: 'done',
  fragmentReport: null,
};

export function Header({
  signCount,
  exportState,
  onExport,
}: {
  signCount: number;
  exportState: ExportUiState;
  onExport: () => void;
}) {
  const running = exportState.status === 'running';
  const pct =
    exportState.phase === 'zip'
      ? Math.min(100, exportState.done)
      : exportState.total > 0
        ? Math.round((exportState.done / exportState.total) * 100)
        : 0;
  const report = exportState.fragmentReport ?? null;

  return (
    <header className="app-header">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          <svg width="30" height="30" viewBox="0 0 32 32">
            <rect x="2" y="2" width="28" height="28" rx="6" fill="#143D6B" />
            <path d="M9 22 V10 h3 v10 h8 v3 H9 Z" fill="#E3B341" />
            <path d="M20 10 h4 l-5 7 5 7 h-4 l-5-7 z" fill="#FFFFFF" opacity="0.92" />
          </svg>
        </span>
        <div className="brand-text">
          <h1>楼层导览牌套版系统</h1>
          <p>一份母版 · 字段级继承与逐项恢复 · 最多 {MAX_SIGNS} 块 · 相同图层片段整套共用</p>
        </div>
      </div>

      <div className="header-export">
        <div className={`export-status status-${exportState.status}`} role="status" aria-live="polite">
          {running && (
            <>
              <span className="spinner" aria-hidden="true" />
              <span>
                正在{exportState.phase === 'zip' ? '压缩打包' : '出图'} {exportState.done}
                {exportState.phase === 'render' ? ` / ${exportState.total}` : '%'}
                （可继续编辑，内容以点击导出时为准）
              </span>
              <span className="progress-track">
                <span className="progress-fill" style={{ width: `${pct}%` }} />
              </span>
            </>
          )}
          {exportState.status === 'done' && (
            <div className="export-result" data-testid="export-result">
              <span className="export-done" data-testid="export-done-message">
                ✓ {exportState.message ?? `已导出 ${signCount} 块牌`}
              </span>
              {report?.committed && (
                <span className="fragment-stats" data-testid="fragment-stats">
                  本次新生成 <strong className="fragment-new-count">{report.generatedFragments}</strong> 个可见图层片段
                  {report.reusedLastSuccessFragments > 0 && (
                    <>
                      {' '}· 复用最近成功片段 <strong>{report.reusedLastSuccessFragments}</strong> 个
                    </>
                  )}
                  {report.sharedSlots > 0 && (
                    <>
                      {' '}· 包内同值共用 <strong>{report.sharedSlots}</strong> 处
                    </>
                  )}
                  <span className="fragment-stats-hint" title="跨导出只从最近一次成功打包用过的片段中查找复用项">
                    （相同生效值只出一次图）
                  </span>
                </span>
              )}
            </div>
          )}
          {exportState.status === 'error' && (
            <div className="export-result export-result-error" data-testid="export-error-result">
              <span className="export-error">导出失败：{exportState.message}</span>
              {report?.retained && report.distinctFragments > 0 && (
                <span className="fragment-stats fragment-stats-retained" data-testid="fragment-retained">
                  本批 {report.distinctFragments} 个片段已照留（保留库累计 {report.retainedPoolSize} 个），修正后可直接重试
                </span>
              )}
            </div>
          )}
          {exportState.status === 'idle' && (
            <span className="export-idle">
              点击导出时对母版与全部单牌改动做快照；相同图层片段自动共用，仅新值才重新出图
            </span>
          )}
        </div>
        <button type="button" className="btn btn-primary export-btn" onClick={onExport} disabled={running}>
          {running ? `出图中 ${pct}%` : `导出整套 SVG（ZIP · ${signCount} 块）`}
        </button>
      </div>
    </header>
  );
}
