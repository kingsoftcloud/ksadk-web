import { useEffect, useRef, useState } from 'react';

import type { HistoryContentCheckpoint, ReadHistoryContent } from '../utils/history-content.js';

export function useDeferredHistoryContent(read: ReadHistoryContent) {
  const [body, setBody] = useState<string>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const checkpoint = useRef<HistoryContentCheckpoint>({});

  useEffect(() => () => {
    request.current?.abort();
    checkpoint.current = {};
  }, []);

  const load = async () => {
    if (request.current && !request.current.signal.aborted) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError('');
    try {
      const value = await read(controller.signal, checkpoint.current);
      if (!controller.signal.aborted) setBody(value);
    } catch {
      if (!controller.signal.aborted) setError('读取失败。');
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  return { body, error, loading, load, clearBody: () => setBody(undefined) };
}
