import { useEffect, useRef, useState } from 'react';
import { GuestPageError, guestStatus, openGuest, sendGuest, type GuestVisit } from '../api/guest.js';
import { useImeComposition } from '../hooks/useImeComposition.js';
import { Button } from './ui/button.js';
import { Input } from './ui/input.js';

interface Turn {
  question: string;
  answer: string;
  failed?: boolean;
}

interface GuestConversationProps {
  visit: GuestVisit;
  onClose: (error: GuestPageError) => void;
}

function GuestConversation({ visit, onClose }: GuestConversationProps) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [visitLost, setVisitLost] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const stream = useRef<AbortController>(null);
  const isComposing = useImeComposition();
  const canSend = !sending && !!draft.trim();

  useEffect(() => {
    const controller = new AbortController();
    const expires = Date.parse(visit.ExpiresAt);
    let deadline = performance.now() + expires - Date.parse(visit.ServerTime);
    let timer: number;

    function schedule() {
      clearTimeout(timer);
      const remaining = deadline - performance.now();
      const delay = remaining <= 0 ? 5000 : document.hidden ? remaining : Math.min(remaining, 5000);
      // A 30-day link exceeds the signed 32-bit timeout limit.
      timer = delay > 2_147_483_647
        ? window.setTimeout(schedule, 2_147_483_647)
        : window.setTimeout(check, delay);
    }

    async function check() {
      clearTimeout(timer);
      try {
        const { ServerTime } = await guestStatus(visit.ShareToken, controller.signal);
        deadline = performance.now() + expires - Date.parse(ServerTime);
      } catch (error) {
        if (error instanceof GuestPageError) return onClose(error);
      }
      if (!controller.signal.aborted) schedule();
    }

    const onVisibility = () => document.hidden ? schedule() : void check();
    document.addEventListener('visibilitychange', onVisibility);
    schedule();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      clearTimeout(timer);
      controller.abort();
      stream.current?.abort();
    };
  }, [visit, onClose]);

  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [turns]);

  async function send() {
    if (!canSend) return;
    const question = draft.trim();
    let answer = '';
    setSending(true);
    setDraft('');
    setTurns([...turns, { question, answer }]);
    stream.current = new AbortController();
    try {
      const result = await sendGuest(visit, question, stream.current.signal, delta => {
        answer += delta;
        setTurns([...turns, { question, answer }]);
      });
      if (result === 'reopen') {
        setTurns([]);
        setVisitLost(true);
      }
    } catch (error) {
      if (stream.current.signal.aborted) return;
      if (error instanceof GuestPageError) return onClose(error);
      setTurns([...turns, { question, answer, failed: true }]);
    } finally {
      setSending(false);
    }
  }

  if (visitLost) return <p role="status" className="text-slate-600">本次会话已失效，请重新打开分享链接。</p>;

  return <section className="flex min-h-36 flex-1 flex-col rounded-xl border border-slate-200 bg-white shadow-sm">
    <div className="custom-scrollbar flex-1 space-y-5 overflow-y-auto p-4 text-[15px] leading-7 whitespace-pre-wrap wrap-anywhere sm:p-6"
      ref={log} role="log" aria-label="对话">
      {turns.map(({ question, answer, failed }, index) => (
        <div key={index} className="space-y-2">
          <p><strong className="font-medium text-indigo-700">你：</strong>{question}</p>
          {(!failed || answer) && <p><strong className="font-medium">Agent：</strong>{answer || '…'}</p>}
          {failed && <p role="alert" className="text-red-700">服务暂不可用，请稍后重试。</p>}
        </div>
      ))}
    </div>
    <div className="flex gap-2 p-4 pt-0 sm:gap-3 sm:p-6 sm:pt-0">
      <Input
        aria-label="输入消息"
        placeholder="输入消息"
        autoComplete="off"
        value={draft}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !isComposing(event)) void send();
        }}
        className="min-w-0 border-slate-300 focus-visible:ring-indigo-500"
      />
      <Button disabled={!canSend} onClick={send}
        className="bg-[#5064f7] px-5 hover:bg-indigo-700 focus-visible:ring-indigo-500">发送</Button>
    </div>
  </section>;
}

function GuestPage({ token }: { token: string }) {
  const [page, setPage] = useState<GuestVisit | GuestPageError>();

  useEffect(() => {
    const controller = new AbortController();
    void openGuest(token, controller.signal).then(setPage).catch(error => {
      if (!controller.signal.aborted) {
        setPage(error instanceof GuestPageError ? error : new GuestPageError('unavailable'));
      }
    });
    return () => controller.abort();
  }, [token]);

  const name = page?.AgentName;
  return <div className="ksadk-web" lang="zh-CN">
    <main className="fixed inset-0 overflow-y-auto bg-[#f5f7fb] px-4 py-8 text-[#242a3d] sm:px-6 sm:py-12">
      <div className="mx-auto flex h-full max-w-3xl flex-col gap-6">
        {name && <h1 className="text-2xl font-bold tracking-tight wrap-anywhere sm:text-3xl">{name}</h1>}
        {page instanceof GuestPageError
          ? <p role="status" className="text-slate-600">{page.message}</p>
          : page && <GuestConversation visit={page} onClose={setPage} />}
      </div>
    </main>
  </div>;
}

export function AgentShareChat() {
  const [token, setToken] = useState(() => window.location.hash.slice(1));
  useEffect(() => {
    const changeLink = () => setToken(window.location.hash.slice(1));
    window.addEventListener('hashchange', changeLink);
    return () => window.removeEventListener('hashchange', changeLink);
  }, []);
  return <GuestPage key={token} token={token} />;
}
