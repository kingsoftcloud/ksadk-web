import { useMemo, useState, type MouseEvent, type ReactNode, type UIEvent } from 'react';

import { LoaderCircle, MessageSquarePlus, Pencil, Pin, PinOff, Search, Trash2 } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import {
  normalizeSidebarSessions,
  resolveCompactSessionMeta,
} from '@/utils/session-list.js';

import type { Session } from './types';

type ChatSidebarProps = {
  sessions: Session[];
  overlayContainer?: HTMLElement | null;
  currentSessionId: string | null;
  onCreateNewSession: () => void;
  headerAction?: ReactNode;
  onSelectSession: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, title: string) => Promise<void>;
  onDeleteSession: (sessionId: string, event: MouseEvent<HTMLButtonElement>) => void;
  onTogglePinSession: (sessionId: string, event: MouseEvent<HTMLButtonElement>) => void;
  onLoadMoreSessions?: () => void;
  sessionListError?: 'initial' | 'more' | null;
  onRetrySessionList?: () => void;
  sessionTitle: (session: Session) => string;
  pinnedSessionIds?: string[];
  hasMoreSessions?: boolean;
  isLoadingSessions?: boolean;
  className?: string;
};

export function ChatSidebar({
  sessions,
  overlayContainer,
  currentSessionId,
  onCreateNewSession,
  headerAction,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onTogglePinSession,
  onLoadMoreSessions,
  sessionListError,
  onRetrySessionList,
  sessionTitle,
  pinnedSessionIds = [],
  hasMoreSessions = false,
  isLoadingSessions = false,
  className,
}: ChatSidebarProps) {
  const [query, setQuery] = useState('');
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [renameError, setRenameError] = useState('');
  const [renaming, setRenaming] = useState(false);
  const visibleSessions = useMemo(
    () => normalizeSidebarSessions(sessions, query, { pinnedSessionIds }),
    [sessions, pinnedSessionIds, query],
  );
  const pinnedSet = useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds]);

  async function saveTitle() {
    const title = renameTitle.trim();
    if (!onRenameSession || !renameTarget || !title || renaming) return;
    setRenaming(true);
    setRenameError('');
    try {
      await onRenameSession(renameTarget, title);
      setRenameTarget(null);
    } catch {
      setRenameError('保存会话名称失败，请重试。');
    } finally {
      setRenaming(false);
    }
  }

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    if (sessionListError && onRetrySessionList) return;
    if (!onLoadMoreSessions || isLoadingSessions || !hasMoreSessions || query.trim()) {
      return;
    }
    const target = event.currentTarget;
    const distanceFromBottom = target.scrollHeight - target.scrollTop - target.clientHeight;
    if (distanceFromBottom < 200) {
      onLoadMoreSessions();
    }
  };

  return (
    <div className={cn('flex h-full min-h-0 flex-col bg-sidebar', className)}>
      <div className="flex flex-shrink-0 flex-col gap-2 border-b border-black/[0.06] px-3 py-3 dark:border-white/[0.08]">
        <div className="flex items-stretch gap-2">
          <button
            type="button"
            onClick={onCreateNewSession}
            className="flex min-h-[34px] min-w-0 flex-1 items-center justify-between rounded-[10px] px-2.5 text-sm font-medium text-sidebar-text-secondary transition-colors hover:bg-sidebar-hover hover:text-sidebar-text"
          >
            <span className="flex items-center gap-1.5">
              <MessageSquarePlus className="h-4 w-4" />
              <span>新对话</span>
            </span>
            <span className="rounded border border-black/[0.08] px-1.5 py-0.5 text-[11px] text-sidebar-text-muted dark:border-white/[0.1]">
              ⌘ N
            </span>
          </button>
          {headerAction}
        </div>
        <label className="flex h-9 items-center gap-2 rounded-[10px] border border-black/[0.06] bg-background px-2.5 text-xs text-sidebar-text-muted focus-within:border-primary/40 dark:border-white/[0.08]">
          <Search className="h-3.5 w-3.5 flex-shrink-0" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="min-w-0 flex-1 bg-transparent text-sm text-sidebar-text outline-none placeholder:text-sidebar-text-muted"
            placeholder="搜索会话、模型或摘要"
          />
        </label>
      </div>

      <div
        className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 pt-2 custom-scrollbar"
        onScroll={handleScroll}
      >
        <div className="px-2.5 py-2 text-xs font-medium text-sidebar-text-muted opacity-75">
          历史记录{query.trim() ? ` · ${visibleSessions.length}` : ''}
        </div>
        <div className="flex flex-col gap-0.5">
          {visibleSessions.length > 0 ? (
            visibleSessions.map((session) => {
              const meta = resolveCompactSessionMeta(session);
              const pinned = pinnedSet.has(session.SessionId);
              const selected = currentSessionId === session.SessionId;
              return (
                <div
                  key={session.SessionId}
                  className={cn(
                    'group relative flex h-[30px] items-center gap-1 rounded-[10px] border-l-2 border-transparent px-2 text-sm leading-5 transition-colors',
                    selected
                      ? 'border-l-2 border-primary bg-primary/10 font-medium text-sidebar-text'
                      : meta.running
                        ? 'cursor-pointer bg-primary/[0.035] text-sidebar-text'
                        : 'cursor-pointer text-sidebar-text-secondary hover:bg-sidebar-hover hover:text-sidebar-text',
                  )}
                >
                  <button
                    type="button"
                    aria-current={selected ? 'page' : undefined}
                    className="flex min-w-0 flex-1 items-center gap-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
                    onClick={() => onSelectSession(session.SessionId)}
                  >
                    <span className="min-w-0 flex-1 truncate text-[13px]">
                      {sessionTitle(session)}
                    </span>
                    {meta.running ? (
                      <span
                        aria-label="运行中"
                        className="h-1.5 w-1.5 flex-shrink-0 animate-spin rounded-full border border-primary border-t-transparent"
                      />
                    ) : meta.failed ? (
                      <span
                        aria-label="运行失败"
                        title="运行失败"
                        className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-rose-500/75"
                      />
                    ) : meta.label ? (
                      <span className="flex-shrink-0 text-[11px] leading-none text-sidebar-text-muted group-hover:hidden group-focus-within:hidden">
                        {meta.label}
                      </span>
                    ) : null}
                  </button>
                  <div className="pointer-events-none flex w-0 shrink-0 items-center justify-end gap-0.5 opacity-0 group-focus-within:pointer-events-auto group-focus-within:w-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:w-auto group-hover:opacity-100 max-md:pointer-events-auto max-md:w-auto max-md:opacity-100 [@media(pointer:coarse)]:pointer-events-auto [@media(pointer:coarse)]:w-auto [@media(pointer:coarse)]:opacity-100">
                    <button
                      type="button"
                      onClick={(event) => onTogglePinSession(session.SessionId, event)}
                      className={cn(
                        'flex h-6 w-6 items-center justify-center rounded-md text-sidebar-text-muted hover:bg-sidebar-active hover:text-sidebar-text',
                        pinned && 'text-primary opacity-100',
                      )}
                      title={pinned ? '取消置顶' : '置顶会话'}
                      aria-label={pinned ? '取消置顶会话' : '置顶会话'}
                    >
                      {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                    </button>
                    {onRenameSession && (
                      <button
                        type="button"
                        aria-label="重命名会话"
                        title="重命名会话"
                        className="flex h-6 w-6 items-center justify-center rounded-md text-sidebar-text-muted hover:bg-sidebar-active hover:text-sidebar-text"
                        onClick={() => {
                          setRenameTitle(session.Title || '');
                          setRenameError('');
                          setRenameTarget(session.SessionId);
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(event) => onDeleteSession(session.SessionId, event)}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-sidebar-text-muted hover:bg-sidebar-active hover:text-rose-500"
                      title="删除会话"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })
          ) : !isLoadingSessions && !sessionListError ? (
            <div className="rounded-xl border border-dashed border-black/[0.08] px-3 py-8 text-center text-xs text-sidebar-text-muted dark:border-white/[0.1]">
              没有匹配的会话
            </div>
          ) : null}
          {sessionListError && !isLoadingSessions ? (
            <div role="alert" className="flex items-center justify-center gap-2 px-3 py-3 text-xs text-sidebar-text-secondary">
              <span>{sessionListError === 'more' ? '更多会话加载失败' : '会话列表加载失败'}</span>
              {onRetrySessionList ? (
                <button type="button" aria-label="重试加载会话列表" className="underline" onClick={onRetrySessionList}>
                  重试
                </button>
              ) : null}
            </div>
          ) : null}
          {isLoadingSessions ? (
            <div className="flex items-center justify-center gap-2 px-3 py-3 text-xs text-sidebar-text-muted">
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
              <span>加载中</span>
            </div>
          ) : null}
        </div>
      </div>

      <Dialog open={renameTarget !== null} onOpenChange={(open) => {
        if (!open && !renaming) setRenameTarget(null);
      }}>
        <DialogContent portalContainer={overlayContainer} className="w-[calc(100%-2rem)] max-w-md rounded-lg">
          <DialogHeader>
            <DialogTitle>重命名会话</DialogTitle>
            <DialogDescription className="sr-only">修改历史记录中显示的名称。</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(event) => {
            event.preventDefault();
            void saveTitle();
          }}>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">会话名称</span>
              <Input
                value={renameTitle}
                placeholder="输入新名称"
                maxLength={200}
                disabled={renaming}
                onChange={(event) => setRenameTitle(event.target.value)}
              />
            </label>
            {renameError && <p role="alert" className="text-sm text-destructive">{renameError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={renaming} onClick={() => setRenameTarget(null)}>
                取消
              </Button>
              <Button type="submit" disabled={renaming || !renameTitle.trim()}>
                {renaming ? '保存中' : '保存'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <div className="border-t border-black/[0.06] px-4 py-3 text-center dark:border-white/[0.08]">
        <div className="text-[10px] font-medium tracking-[0.14em] text-sidebar-text-muted">
          POWERED BY
        </div>
        <div className="mt-1 bg-gradient-to-r from-blue-600 to-indigo-500 bg-clip-text text-xs font-bold text-transparent dark:from-blue-400 dark:to-indigo-300">
          Ksyun AgentEngine
        </div>
        <div className="mx-auto mt-2 max-w-[13rem] text-[10px] leading-4 text-sidebar-text-muted">
          Agent 可能产生不准确的信息，请独立验证。
        </div>
      </div>
    </div>
  );
}
