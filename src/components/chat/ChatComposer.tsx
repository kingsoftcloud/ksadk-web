import type {
  ChangeEvent,
  ClipboardEvent,
  DragEvent,
  FormEvent,
  KeyboardEvent,
  RefObject,
  ReactNode,
} from 'react';

import { useState } from 'react';

import { ArrowUp, FileText, Paperclip, Square } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useImeComposition } from '@/hooks/useImeComposition.js';
import { useModelStore } from '../../stores/model.js';
import type { ModelStore } from '../../stores/model.js';
import type { ApprovalPolicyCapability, ExecutionPolicyCapability } from '../../types/capabilities.js';
import type { RuntimeExecutionMode } from '../../core/run/types.js';

import { ContextUsageIndicator } from './ContextUsageIndicator';
import { ExecutionModeMenu } from './ExecutionModeMenu';
import type { RuntimeExecutionModeSupport } from './ExecutionModeMenu';
import { ModelSettingsMenu } from './ModelSettingsMenu';
import { PermissionMenu } from './PermissionMenu';
import { permissionMenuVisible } from './permission-menu-visibility';
import { ExecutionPermissionMenu } from './ExecutionPermissionMenu';
import type { ComposerContextIndicator } from './types';

export type ChatComposerProps = {
  /** Optional host controls, such as an Agent selector. */
  headerSlot?: ReactNode;
  onCompactContext?: () => Promise<void>;
  attachments: File[];
  composerContextIndicator: ComposerContextIndicator;
  composerMaxHeight: number;
  fileInputRef: RefObject<HTMLInputElement | null>;
  input: string;
  isMobile: boolean;
  isStreaming: boolean;
  submissionBlocked?: boolean;
  attachmentsEnabled?: boolean;
  approvalEnabled?: boolean;
  approvalPolicy?: ApprovalPolicyCapability;
  executionPolicy?: ExecutionPolicyCapability | null;
  thinkingEnabled?: boolean;
  executionMode?: RuntimeExecutionMode;
  executionModeSupport: RuntimeExecutionModeSupport;
  queuedDrafts: Array<{ text: string; attachments: File[]; executionMode?: RuntimeExecutionMode }>;
  onAppendAttachments: (files: File[]) => void;
  onInputChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onSelectExecutionMode: (mode: RuntimeExecutionMode) => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onRemoveAttachment: (index: number) => void;
  onStopGeneration: () => void;
  onCancelRemote?: () => void;
  onSubmit: (text: string, attachments: File[]) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  className?: string;
};

export function ChatComposer({
  headerSlot,
  onCompactContext,
  attachments,
  composerContextIndicator,
  composerMaxHeight,
  fileInputRef,
  input,
  isMobile,
  isStreaming,
  submissionBlocked = false,
  attachmentsEnabled = true,
  approvalEnabled = false,
  approvalPolicy,
  executionPolicy,
  thinkingEnabled = false,
  executionMode,
  executionModeSupport,
  queuedDrafts,
  onAppendAttachments,
  onInputChange,
  onSelectExecutionMode,
  onPaste,
  onRemoveAttachment,
  onStopGeneration,
  onCancelRemote,
  onSubmit,
  textareaRef,
  className,
}: ChatComposerProps) {
  const [isCompacting, setIsCompacting] = useState(false);
  const isImeComposing = useImeComposition();
  const compactContext = onCompactContext ? async () => {
    setIsCompacting(true);
    try { await onCompactContext(); } finally { setIsCompacting(false); }
  } : undefined;
  const placeholderText = executionMode === 'goal'
    ? '描述需要持续完成的目标…'
    : executionMode === 'plan'
      ? '描述需要先规划的任务…'
      : isMobile ? '发送消息...' : '发送消息…';
  const activeStopTitle = onCancelRemote ? '保留恢复点并结束本次执行' : '停止生成';
  const canSubmit = !submissionBlocked && (executionMode === 'goal'
    ? Boolean(input.trim())
    : Boolean(input.trim() || attachments.length > 0));

  // wework 风格:model/思考 chip 放输入框工具栏(从 model store 直读,不经 props)。
  const availableModels = useModelStore((s: ModelStore) => s.availableModels);
  const selectedModel = useModelStore((s: ModelStore) => s.selectedModel);
  const thinkingMode = useModelStore((s: ModelStore) => s.thinkingMode);
  const setSelectedModel = useModelStore((s: ModelStore) => s.setSelectedModel);
  const setThinkingMode = useModelStore((s: ModelStore) => s.setThinkingMode);
  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();

    if (attachmentsEnabled && event.dataTransfer.files && event.dataTransfer.files.length > 0) {
      onAppendAttachments(Array.from(event.dataTransfer.files));
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isCompacting) return;
    if (isStreaming) {
      if (onCancelRemote) {
        onCancelRemote();
      } else {
        onStopGeneration();
      }
      return;
    }
    const text = input.trim();
    if (!canSubmit) return;
    onSubmit(text, attachments);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      // Enter confirms an IME candidate while composing. It must never
      // send or stop a run. Use the shared hook so the check is reliable
      // even when the engine fires compositionend before this keydown.
      if (isImeComposing(event)) return;
      event.preventDefault();
      // A held key must not submit the draft when the active turn settles.
      if (isStreaming || event.repeat) return;
      event.currentTarget.form?.requestSubmit();
    }
  };

  return (
    <div
      className={cn('relative z-10 flex-shrink-0 bg-background/95 px-3 py-3 backdrop-blur sm:px-4 sm:py-3', className)}
      data-slot="composer"
    >
      <div className="mx-auto w-full max-w-[64rem]">
        {isCompacting && (
          <div role="status" className="mb-3 flex items-center gap-2 px-2 text-sm text-text-muted">
            <FileText size={16} aria-hidden="true" />
            <span className="waiting-thinking-text">正在压缩上下文</span>
          </div>
        )}
        {queuedDrafts.length > 0 ? (
          <div className="mb-2 rounded-2xl border border-neutral-200/80 bg-neutral-50/80 px-3 py-2 text-xs text-neutral-900 shadow-sm dark:border-neutral-900/60 dark:bg-neutral-950/30 dark:text-neutral-100">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="font-semibold">发送队列 · {queuedDrafts.length}</span>
              <span className="text-neutral-700/75 dark:text-neutral-200/75">当前回复完成后依次发送</span>
            </div>
            <div className="flex flex-col gap-1">
              {queuedDrafts.slice(0, 3).map((draft, index) => {
                const preview = draft.text.trim() || (draft.attachments.length > 0 ? '仅附件消息' : '空消息');
                return (
                  <div
                    key={`${index}-${preview}-${draft.attachments.length}`}
                    className="flex items-center gap-2 rounded-xl bg-background/70 px-2 py-1.5"
                  >
                    <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-neutral-100 font-mono text-[10px] text-neutral-700 dark:bg-neutral-900/50 dark:text-neutral-100">
                      {index + 1}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-text-secondary">
                      {preview}
                    </span>
                    {draft.attachments.length > 0 ? (
                      <span className="flex-shrink-0 rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] text-neutral-700 dark:bg-neutral-900/50 dark:text-neutral-100">
                        {draft.attachments.length} 附件
                      </span>
                    ) : null}
                  </div>
                );
              })}
              {queuedDrafts.length > 3 ? (
                <div className="px-2 pt-0.5 text-[11px] text-neutral-700/80 dark:text-neutral-200/80">
                  还有 {queuedDrafts.length - 3} 条等待发送
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        <div data-slot="composer-surface" className="relative rounded-[var(--chat-composer-radius,28px)] bg-surface shadow-[0_0_0_0.5px_rgba(15,23,42,0.08),0_5px_18px_rgba(15,23,42,0.07)] dark:shadow-[0_0_0_0.5px_rgba(255,255,255,0.06),0_8px_24px_rgba(0,0,0,0.24)]">
          <div className="flex items-center gap-3">
            <form
              data-slot="composer-form"
              onSubmit={handleSubmit}
              onDragOver={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onDrop={handleDrop}
              className="relative flex min-h-[116px] min-w-0 flex-1 flex-col rounded-[var(--chat-composer-radius,28px)] border border-border/55 bg-background px-4 pb-3 pt-3 transition-all focus-within:border-primary/40 focus-within:ring-2 focus-within:ring-primary/15 sm:px-5"
            >
              {headerSlot != null ? <div data-slot="composer-header" className="mb-2 min-w-0">{headerSlot}</div> : null}
              {attachments.length > 0 ? (
                <div className="mb-1.5 flex flex-wrap gap-2">
                  {attachments.map((file, index) => (
                    <div
                      key={`${file.name}-${file.size}-${index}`}
                      className={cn(
                        'group relative flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 text-xs',
                        isMobile ? 'max-w-full' : 'max-w-[14rem]',
                      )}
                    >
                      <span className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg bg-muted text-text-muted">
                        <Paperclip className="h-3.5 w-3.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-text-primary">{file.name}</span>
                        <span className="block text-[10px] text-text-muted">{formatFileSize(file.size)}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => onRemoveAttachment(index)}
                        className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full border border-border bg-background text-text-muted shadow-sm transition hover:text-rose-500"
                        aria-label={`移除附件 ${file.name}`}
                      >
                        <span className="text-[11px] leading-none">×</span>
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}

              {isStreaming && (input.trim() || attachments.length > 0) ? (
                <p role="status" className="mb-1 text-xs text-text-muted">回复结束后，请手动发送草稿</p>
              ) : null}
              <textarea
                data-slot="composer-input"
                ref={textareaRef}
                rows={1}
                value={input}
                onChange={onInputChange}
                onKeyDown={handleKeyDown}
                onPaste={onPaste}
                placeholder={placeholderText}
                className={cn(
                  'custom-scrollbar max-h-[176px] min-h-[62px] w-full resize-none overflow-y-auto border-0 bg-transparent px-0 pb-1 pt-1 text-[15px] leading-6 text-text-primary outline-none placeholder:text-text-muted/60',
                  isMobile ? 'text-[16px]' : 'text-[14px]',
                )}
                style={{ maxHeight: `${composerMaxHeight}px`, overflowY: 'auto' }}
              />

              <div data-slot="composer-toolbar" className="mt-auto flex min-h-8 items-center justify-between gap-2 pt-1.5">
                <div data-slot="composer-toolbar-start" className="flex min-w-0 items-center gap-1.5">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(event) => {
                      if (event.target.files && event.target.files.length > 0) {
                        onAppendAttachments(Array.from(event.target.files));
                        event.target.value = '';
                      }
                    }}
                  />
                  <ExecutionModeMenu
                    attachmentsEnabled={attachmentsEnabled}
                    mode={executionMode}
                    support={executionModeSupport}
                    onSelectMode={onSelectExecutionMode}
                    onUpload={() => fileInputRef.current?.click()}
                  />

                  {executionPolicy && (executionPolicy.Modes?.length ?? 0) > 0 ? (
                    <ExecutionPermissionMenu executionPolicy={executionPolicy} />
                  ) : null}

                  {approvalEnabled && permissionMenuVisible(approvalPolicy) ? (
                    <PermissionMenu approvalPolicy={approvalPolicy} />
                  ) : null}
                </div>

                <div data-slot="composer-toolbar-end" className="flex min-w-0 items-center gap-1.5">
                  {composerContextIndicator ? <ContextUsageIndicator indicator={composerContextIndicator} onCompact={compactContext} disabled={isStreaming} /> : null}

                  {availableModels.length > 0 ? (
                    <ModelSettingsMenu
                      availableModels={availableModels}
                      selectedModel={selectedModel}
                      thinkingEnabled={thinkingEnabled}
                      thinkingMode={thinkingMode}
                      onSelectModel={setSelectedModel}
                      onSelectThinkingMode={setThinkingMode}
                    />
                  ) : null}

                  <button
                    type="submit"
                    disabled={isCompacting || (!isStreaming && !canSubmit)}
                    className={cn(
                      'flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30',
                      isStreaming
                        ? 'bg-[#1f1f1f] text-white hover:opacity-80'
                        : canSubmit
                          ? 'bg-[#1f1f1f] text-white hover:opacity-80'
                          : 'bg-muted text-text-muted/45',
                    )}
                    title={isStreaming ? activeStopTitle : '发送消息'}
                  >
                    {isStreaming ? <Square className="h-3.5 w-3.5 fill-current" /> : <ArrowUp className="h-[18px] w-[18px]" />}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
