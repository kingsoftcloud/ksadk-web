import { X } from 'lucide-react';
import { useSessionStore } from '../../stores/session.js';
import { useResponsiveViewport } from '../../hooks/useResponsiveViewport';
import { ChatSidebar } from './ChatSidebar';
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from '../ui/sheet';
import { useUIStore } from '../../stores/ui.js';
import { isHostedChatEnabled } from '../../utils/capabilities.js';
import { resolveSidebarVisibility } from '../../utils/mobile-layout.js';
import type { UiCapabilities } from '../../types/capabilities.js';
import { cn } from '@/lib/utils';
import { sessionTitle } from '../../utils/session-helpers.js';

type ConnectedSidebarProps = {
  uiCapabilities: UiCapabilities;
  overlayContainer: HTMLElement | null;
  createNewSession: () => void;
  deleteSession: (sessionId: string) => void;
  renameSession?: (sessionId: string, title: string) => Promise<void>;
  loadSession: (sessionId: string) => void;
  loadMoreSessions?: () => void;
  retrySessionList?: () => void;
};

export function ConnectedSidebar({
  uiCapabilities,
  overlayContainer,
  createNewSession,
  deleteSession,
  renameSession,
  loadSession,
  loadMoreSessions,
  retrySessionList,
}: ConnectedSidebarProps) {
  const sessions = useSessionStore(s => s.sessions);
  const currentSessionId = useSessionStore(s => s.currentSessionId);
  const pinnedSessionIds = useSessionStore(s => s.pinnedSessionIds);
  const isLoadingSessions = useSessionStore(s => s.isLoadingSessions);
  const sessionListError = useSessionStore(s => s.sessionListError);
  const hasMoreSessions = useSessionStore(s => s.hasMoreSessions);
  const sidebarOpen = useUIStore(s => s.sidebarOpen);
  const mobileSidebarOpen = useUIStore(s => s.mobileSidebarOpen);

  const { isMobile } = useResponsiveViewport();

  const hostedChatEnabled = isHostedChatEnabled(uiCapabilities);
  const { desktopSidebarVisible } = resolveSidebarVisibility({
    isMobile,
    desktopSidebarOpen: sidebarOpen,
    mobileSidebarOpen,
  });

  if (!hostedChatEnabled) return null;

  if (!isMobile) {
    return (
      <aside
        className={cn(
          'flex-shrink-0 overflow-hidden border-r border-slate-200 transition-[width] duration-300 ease-in-out dark:border-slate-800',
          desktopSidebarVisible ? 'w-[280px]' : 'w-0 border-r-0',
        )}
      >
        <ChatSidebar
          sessions={sessions}
          overlayContainer={overlayContainer}
          currentSessionId={currentSessionId}
          onCreateNewSession={createNewSession}
          onSelectSession={loadSession}
          onRenameSession={renameSession}
          onDeleteSession={(sessionId, event) => {
            event.stopPropagation();
            deleteSession(sessionId);
          }}
          onTogglePinSession={(sessionId, event) => {
            event.stopPropagation();
            useSessionStore.getState().togglePinnedSession(sessionId);
          }}
          onLoadMoreSessions={loadMoreSessions}
          sessionListError={sessionListError}
          onRetrySessionList={retrySessionList}
          sessionTitle={sessionTitle}
          pinnedSessionIds={pinnedSessionIds}
          hasMoreSessions={hasMoreSessions}
          isLoadingSessions={isLoadingSessions}
        />
      </aside>
    );
  }

  return (
    <Sheet open={mobileSidebarOpen} onOpenChange={(v) => useUIStore.getState().setMobileSidebarOpen(v)}>
      <SheetContent
        side="left"
        portalContainer={overlayContainer}
        showCloseButton={false}
        className="w-[88vw] max-w-sm border-slate-200 bg-slate-50 p-0 dark:border-slate-800 dark:bg-slate-950"
      >
        <SheetTitle className="sr-only">历史记录</SheetTitle>
        <SheetDescription className="sr-only">查看和切换历史对话。</SheetDescription>
        <ChatSidebar
          headerAction={(
            <SheetClose
              aria-label="关闭历史记录"
              className="flex size-10 shrink-0 items-center justify-center rounded-[10px] text-sidebar-text-secondary hover:bg-sidebar-hover hover:text-sidebar-text focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-4" />
            </SheetClose>
          )}
          sessions={sessions}
          overlayContainer={overlayContainer}
          currentSessionId={currentSessionId}
          onCreateNewSession={createNewSession}
          onSelectSession={(sessionId) => {
            // Only a user's selection should dismiss the drawer. History
            // restoration and background refreshes also call loadSession.
            useUIStore.getState().setMobileSidebarOpen(false);
            loadSession(sessionId);
          }}
          onRenameSession={renameSession}
          onDeleteSession={(sessionId, event) => {
            event.stopPropagation();
            deleteSession(sessionId);
          }}
          onTogglePinSession={(sessionId, event) => {
            event.stopPropagation();
            useSessionStore.getState().togglePinnedSession(sessionId);
          }}
          onLoadMoreSessions={loadMoreSessions}
          sessionListError={sessionListError}
          onRetrySessionList={retrySessionList}
          sessionTitle={sessionTitle}
          pinnedSessionIds={pinnedSessionIds}
          hasMoreSessions={hasMoreSessions}
          isLoadingSessions={isLoadingSessions}
        />
      </SheetContent>
    </Sheet>
  );
}
