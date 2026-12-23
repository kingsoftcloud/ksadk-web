import { groupThinking } from '../utils/group-thinking.js';
import type { Message } from '../components/chat/types.js';

import { expect, it } from 'vitest';
import { prependItemHistory } from '../utils/session-items.js';
import type { ApiFacade } from '../core/api/types.js';
import type { SessionHistoryItem } from '../api/messages.js';

const run='run-example',scopeId='root-example',session='session-example';
const scope={HistoryEpoch:'epoch-example',SnapshotSeqId:1000};
function event(seq:number,type:string,itemId?:string,kind?:string,body:Record<string,unknown>={}):SessionHistoryItem {
 const frame={schema_version:2,event_id:`event-${seq}`,event_type:type,seq,run_id:run,
  scope_id:scopeId,item_id:itemId,item_kind:kind,timestamp:1800000000,source:{framework:'langgraph'},...body};
 return {ItemId:`event-${seq}`,SeqId:seq,InvocationId:run,EventType:type,
  Event:{EventId:`event-${seq}`,SeqId:seq,InvocationId:run,SessionId:session,EventType:type,
   Timestamp:1800000000,Content:{runtime_event:frame}}} as SessionHistoryItem;
}
const text=(value:string)=>({content_type:'text',part_id:'text',text:value});
const call={content_type:'tool_call',part_id:'call-part',call_id:'call-example',name:'calculate',arguments:{expression:'6*30'}};
const rows:SessionHistoryItem[]=[
 {ItemId:'user',SeqId:4,InvocationId:run,EventType:'user_message',Event:{EventId:'user',SessionId:session,SeqId:4,InvocationId:run,EventType:'user_message',Content:{parts:[{text:'Plan the migration'}]}}},
 event(7,'run.started'),
 {...event(10,'item.started'),ReasoningRef:{SeqId:10}},
 event(74,'item.started','intro','message'),
 event(76,'item.updated','intro','message',{op:'append',update:text('I will calculate capacity.')}),
 event(303,'item.completed','intro','message',{snapshot:{parts:[text('I will calculate capacity.')]}}),
 event(410,'item.started','calculation','tool_call',{initial:{parts:[call]}}),
 event(413,'item.completed','calculation','tool_call',{snapshot:{parts:[call]}}),
 {...event(427,'item.started'),ReasoningRef:{SeqId:427}},
 event(494,'item.started','answer','message'),
 event(496,'item.updated','answer','message',{op:'append',update:text('The verified capacity is 180.')}),
 event(918,'item.completed','answer','message',{snapshot:{parts:[text('The verified capacity is 180.')]}}),
 event(924,'run.completed'),
];
for(const profile of ['flat-v1','agent-block-v1'] as const){
 it(`keeps canonical text, tools and deferred reasoning in source order for ${profile}`,()=>{
  const api={} as ApiFacade;
  const tail=prependItemHistory(rows.slice(8),api,session,scope,profile);
  const output=prependItemHistory(rows.slice(0,8),api,session,scope,profile,tail);
  expect(output.messages.map(row=>row.content||Object.values(row.tools||{})[0]?.name))
   .toEqual(['Plan the migration','思考过程','I will calculate capacity.','calculate','思考过程','The verified capacity is 180.']);
  expect(output.messages.map(row=>row.historyOrder?.seq)).toEqual([4,10,74,410,427,494]);
  expect(output.messages.filter(row=>row.historyContentKind==='reasoning')).toHaveLength(2);
  expect(output.messages.filter(row=>row.historyContentKind==='reasoning').every(row=>typeof row.readHistoryContent==='function')).toBe(true);
 });
}

for (const profile of ['flat-v1', 'agent-block-v1'] as const) {
  it('attaches feedback to the selected canonical answer only ' + profile, () => {
    const records = structuredClone(rows);
    records.find(item => item.SeqId === 918)!.Event.Metadata = { response_id: run };
    const result = prependItemHistory(records, {} as ApiFacade, session, scope, profile);
    expect(result.messages.filter(row => row.responseId).map(row => row.content))
      .toEqual(['The verified capacity is 180.']);
  });
}

it('joins lazy thinking on demand across pages, retains literals and isolates missing IDs', async () => {
  const calls: number[] = [];
  const api = { listSessionMessages: async (_id: string, { contentSeqId }: { contentSeqId: number }) => {
    calls.push(contentSeqId);
    return { ...scope, HistoryView: 'timeline-v1', ContentSeqId: contentSeqId, NextReasoningAfterSeqId: null,
      ReasoningPatches: [{ Op: 'snapshot', Parts: [['text', '[start] segment ' + contentSeqId]] }] };
  } } as unknown as ApiFacade;
  const tail = prependItemHistory(rows.slice(8), api, session, scope, 'flat-v1');
  const original = prependItemHistory(rows.slice(0, 8), api, session, scope, 'flat-v1', tail).messages;
  const grouped = groupThinking([...original, original[1]]);
  expect(calls).toEqual([]);
  expect(grouped.map(row => row.historyOrder?.seq)).toEqual([4, 10, 74, 410, 494]);
  expect(await grouped[1].readHistoryContent!(new AbortController().signal))
    .toBe('[start] segment 10\n\n[start] segment 427');
  expect(calls).toEqual([10, 427]);
  expect(original).toHaveLength(6);
  const unknown = { ...original[1], invocationId: undefined, runId: undefined };
  expect(groupThinking([unknown, unknown, original[1], original[0], original[4]])).toHaveLength(5);
});

it('keeps cards and tools in place and never groups across runs or distinct sources with equal text', () => {
  const thought = (id: string, runId: string): Message => ({ id, role: 'model', content: '', timestamp: 1, runId,
    eventId: id, blocks: [{ type: 'thinking', status: 'done', content: 'same', id }] });
  const approval: Message = { id: 'card', role: 'a2ui', content: 'approve', timestamp: 2 };
  const output = groupThinking([thought('a', 'r'), approval, thought('b', 'r'), thought('a', 'r'), thought('c', 'next')]);
  expect(output.map(message => message.id)).toEqual(['a', 'card', 'c']);
  expect(output[0].blocks![0]).toMatchObject({ content: 'same\n\nsame' });
});
