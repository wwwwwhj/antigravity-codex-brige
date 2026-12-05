import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseTranscript } from '../src/server/session-snapshot.ts';

it('renders visible turns and their shell output in order, ignoring incomplete and internal events', () => {
  const records = [
    ['event_msg', { type: 'user_message', message: 'check status' }],
    ['response_item', { type: 'reasoning', content: 'internal' }],
    ['response_item', { type: 'function_call', name: 'exec_command', call_id: 'a', arguments: '{"cmd":"git status"}' }],
    ['response_item', { type: 'function_call_output', call_id: 'other', output: 'unrelated' }],
    ['response_item', { type: 'function_call_output', call_id: 'a', output: 'clean' }],
    ['event_msg', { type: 'agent_message', message: '**Done**' }],
  ].map(([type, payload]) => JSON.stringify({ type, payload }));
  assert.deepEqual(parseTranscript([...records, '{"type":'].join('\n')), [
    { kind: 'user', text: 'check status' }, { kind: 'command', text: 'git status' },
    { kind: 'output', text: 'clean' }, { kind: 'assistant', text: '**Done**' },
  ]);
});
