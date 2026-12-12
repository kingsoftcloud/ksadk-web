import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatMessageList } from '../../src/components/chat/ChatMessageList.js';
import type { Message } from '../../src/components/chat/types.js';
import '../../src/index.css';

const rows: Message[] = [
  { id: 'question', role: 'user', content: 'Find the research agent and explain the result.', timestamp: 0 },
  { id: 'thinking', role: 'model', content: '', timestamp: 1, runId: 'run-1', blocks: [
    { id: 'thinking-1', type: 'thinking', content: 'Inspect the target before making a call.', status: 'done' },
  ] },
  { id: 'intro', role: 'model', content: 'I will first find the target agent.', timestamp: 2, runId: 'run-1', blocks: [
    { id: 'intro-text', type: 'text', content: 'I will first find the target agent.', status: 'done' },
  ] },
  { id: 'discovery', role: 'model', content: '', timestamp: 3, runId: 'run-1', blocks: [
    { id: 'lookup', type: 'tool', toolName: 'list_a2a_agents', args: '{}', output: '{"target":"research"}', status: 'completed' },
  ] },
  { id: 'explanation', role: 'model', content: 'The target was found. I will now read its card.', timestamp: 4, runId: 'run-1', blocks: [
    { id: 'explanation-text', type: 'text', content: 'The target was found. I will now read its card.', status: 'done' },
  ] },
  { id: 'card', role: 'model', content: '', timestamp: 5, runId: 'run-1', blocks: [
    { id: 'read-card', type: 'tool', toolName: 'get_a2a_agent_card', args: '{}', output: '{"name":"Research"}', status: 'completed' },
  ] },
  { id: 'answer', role: 'model', content: 'The result is **7637**.', timestamp: 6, runId: 'run-1', responseId: 'response-1', blocks: [
    { id: 'answer-text', type: 'text', content: 'The result is **7637**.', status: 'done' },
  ] },
];

function Fixture() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [streaming, setStreaming] = useState(true);
  const [legacy, setLegacy] = useState(false);
  const [hideThinking, setHideThinking] = useState(false);
  const [feedback, setFeedback] = useState('');
  const messages = legacy ? rows.map(row => row.id === 'thinking' ? row : {
    ...row, blocks: undefined,
    ...(row.id === 'discovery' || row.id === 'card' ? { tools: {
      fixture: { name: row.id === 'card' ? 'get_a2a_agent_card' : 'list_a2a_agents', args: '{}', output: 'available', status: 'completed' as const },
    } } : {}),
  }) : rows;
  return <main style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
    <nav style={{ padding: 8, flexShrink: 0 }}>
      <button onClick={() => setStreaming(false)}>Replay history</button>{' '}
      <button onClick={() => setLegacy(true)}>Legacy messages</button>{' '}
      <button onClick={() => setHideThinking(true)}>Hide reasoning</button>
      <output aria-label="Saved feedback">{feedback}</output>
    </nav>
    <ChatMessageList agentName="Layout fixture" isMobile={false} isStreaming={streaming}
      activity={null} contextIndicator={null} messages={messages} scrollRef={scrollRef}
      onOpenAttachmentPreview={() => {}} onRespondToApproval={() => {}}
      onDeleteFeedback={() => setFeedback('deleted')}
      onSubmitFeedback={({ rating, comment }) => setFeedback(`${rating}:${comment || ''}`)}
      renderProcessingBlock={hideThinking ? block => block.type === 'thinking' ? null : undefined : undefined} />
  </main>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
