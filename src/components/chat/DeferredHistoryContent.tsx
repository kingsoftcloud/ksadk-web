import { useDeferredHistoryContent } from '../../hooks/useDeferredHistoryContent.js';
import type { ReadHistoryContent } from '../../utils/history-content.js';

export function DeferredHistoryContent({ label, read }: {
  label: string; read: ReadHistoryContent;
}) {
  const { body, error, loading, load, clearBody } = useDeferredHistoryContent(read);
  return <div className="my-2 text-sm">
    <button type="button" disabled={loading} aria-expanded={body !== undefined}
      onClick={() => body === undefined ? void load() : clearBody()}>
      {loading ? '正在读取' : error ? '重试' : body === undefined ? '展开' : '收起'} {label}
    </button>
    {error && <span role="alert">{error}</span>}
    {body !== undefined && <pre className="max-h-96 overflow-auto whitespace-pre-wrap">{body}</pre>}
  </div>;
}
