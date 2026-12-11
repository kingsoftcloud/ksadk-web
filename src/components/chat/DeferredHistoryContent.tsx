import { useEffect, useState } from 'react';
import type { Message } from './types.js';
import { useDeferredHistoryContent } from '../../hooks/useDeferredHistoryContent.js';
import type { ReadHistoryContent } from '../../utils/history-content.js';

export function DeferredHistoryContent({ label, read, onEmpty }: {
  label: string; read: ReadHistoryContent; onEmpty?: () => void;
}) {
  const { body, error, loading, load, clearBody } = useDeferredHistoryContent(read);
  useEffect(() => {
    if (body === '') onEmpty?.();
  }, [body, onEmpty]);
  return <div className="my-2 text-sm">
    <button type="button" disabled={loading} aria-expanded={body !== undefined}
      onClick={() => body === undefined ? void load() : clearBody()}>
      {loading ? '正在读取' : error ? '重试' : body === undefined ? '展开' : '收起'} {label}
    </button>
    {error && <span role="alert">{error}</span>}
    {body !== undefined && <pre className="max-h-96 overflow-auto whitespace-pre-wrap">{body}</pre>}
  </div>;
}

export function DeferredHistoryDetails({ entries }: { entries: NonNullable<Message['historyDetails']> }) {
  const [hidden, setHidden] = useState<Set<number>>(() => new Set());
  const visible = entries.filter(entry => !hidden.has(entry.seq));
  if (!visible.length) return null;
  return <details className="my-2 text-sm">
    <summary>更多历史详情</summary>
    {visible.map(entry => <DeferredHistoryContent key={entry.seq} label={`历史记录 ${entry.seq}`} read={entry.read}
      onEmpty={() => setHidden(previous => new Set(previous).add(entry.seq))} />)}
  </details>;
}
