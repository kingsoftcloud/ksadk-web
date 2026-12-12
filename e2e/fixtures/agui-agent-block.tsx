import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import framesText from '../../src/__tests__/fixtures/a2a_remote_agent/v1/a2a_stream_tool_terminal.jsonl?raw';
import { ChatMessageList } from '../../src/components/chat/ChatMessageList.js';
import { AguiRunClient } from '../../src/core/run/agui.js';
import { dispatchRunEventToStores } from '../../src/core/run/dispatcher.js';
import { useMessageStore } from '../../src/stores/message.js';
import { useSessionStore } from '../../src/stores/session.js';
import '../../src/index.css';

const frames = framesText.trim().split('\n').map(line => JSON.parse(line))
  .filter(row => row.kind === 'runtime_event').map(row => row.payload);
const custom = (frame: Record<string, unknown>) => ({ type: 'CUSTOM', name: 'ksadk.session_event', value: {
  family: 'runtime', family_version: 2, session_id: 'session', event_id: frame.event_id,
  event_type: frame.event_type, run_id: frame.run_id, seq: frame.seq, payload: frame,
} });
const encode = (events: unknown[]) => new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
useSessionStore.getState().setCurrentSessionId('session');
useMessageStore.getState().setMessages([
  { id: 'question', role: 'user', content: 'Find the research agent and run its report.', timestamp: 1, invocationId: 'wire' },
]);
let finish: (() => void) | undefined;
const client = new AguiRunClient({ url: '/fixture-stream', agentId: 'agent', threadId: 'session',
  onEvent: dispatchRunEventToStores,
  fetch: async () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(encode([{ type: 'RUN_STARTED', threadId: 'session', runId: 'wire' },
      ...frames.slice(0, 13).map((frame: Record<string, unknown>) => custom(frame))]));
    finish = () => {
      controller.enqueue(encode([...frames.slice(13).map((frame: Record<string, unknown>) => custom(frame)),
        { type: 'TEXT_MESSAGE_START', messageId: 'wire:text', role: 'assistant' },
        { type: 'TEXT_MESSAGE_CONTENT', messageId: 'wire:text', delta: 'Root final answer' },
        { type: 'TEXT_MESSAGE_END', messageId: 'wire:text' },
        { type: 'RUN_FINISHED', threadId: 'session', runId: 'wire', outcome: { type: 'success' } },
      ]));
      controller.close();
    };
  } }), { headers: { 'content-type': 'text/event-stream' } }),
});
client.configure({ 'ksadk.presentation': { profile: 'agent-block-v1' } });

function Fixture() {
  const messages = useMessageStore(state => state.messages);
  const [running, setRunning] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  return <main style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
    <nav style={{ padding: 8 }}>
      <button onClick={() => { setRunning(true); void client.run('Report', 'wire').finally(() => setRunning(false)); }}>Run A2A</button>{' '}
      <button onClick={() => finish?.()}>Complete remote run</button>
    </nav>
    <ChatMessageList agentName="Assistant" isMobile={false} isStreaming={running}
      activity={null} contextIndicator={null} messages={messages} scrollRef={scrollRef}
      onOpenAttachmentPreview={() => {}} onRespondToApproval={() => {}}
      onDeleteFeedback={() => {}} onSubmitFeedback={() => {}} />
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
