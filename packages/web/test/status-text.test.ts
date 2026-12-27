import { describe, expect, it } from 'vitest';
import { describeChatStatus, describeCompaction, describeRoutineRun, describeRunError, describeStoppedResponse, describeToolStatus } from '../src/lib/status-text';

describe('status text', () => {
  it('summarizes only outstanding tasks after the response stops', () => {
    expect(describeStoppedResponse()).toBe('Response stopped');
    const states = ['running', 'waiting', 'stopping', 'running', 'stopped', 'completed', 'failed'] as const;
    expect(describeStoppedResponse(states.map((status, i) => ({ conversationId: String(i), title: 'Review', status }))))
      .toBe('Response stopped · 2 delegated tasks running · 1 delegated task waiting for approval · 1 delegated task stopping');
  });

  it('says that a run reached its time limit and keeps other errors', () => {
    expect(describeRunError('time limit reached')).toBe('This response reached its time limit.');
    expect(describeRunError('turn limit')).toBe('This response reached its turn limit.');
    expect(describeRunError('model error')).toBe('model error');
    expect(describeRunError('model error', 'chatgpt_reconnect')).toBe('Reconnect ChatGPT in Settings to restore access.');
    expect(describeRunError('model error', 'request_rejected')).toBe('The provider rejected this request. Choose another model or change your message.');
    expect(describeRunError('no model')).toBe('The model for this response is unavailable. Choose another model.');
  });

  it('asks for a decision while a routine run waits and gives the reason a run failed', () => {
    expect(describeRoutineRun({ status: 'waiting' })).toBe('Waiting for approval');
    expect(describeRoutineRun({ status: 'failed', reason: 'time limit reached' })).toBe('failed · time limit reached');
    expect(describeRoutineRun({ status: 'failed', reason: 'restart_limit' })).toBe('failed · restart limit');
    expect(describeRoutineRun({ status: 'completed' })).toBe('completed');
    expect(describeRoutineRun({ status: 'failed', reason: 'model_error', failureReason: 'chatgpt_reconnect' }))
      .toBe('failed · Reconnect ChatGPT in Settings to restore access.');
  });

  it('describes tool and chat states in words', () => {
    expect(['call', 'pending', 'sleeping', 'running', 'completed', 'failed'].map(describeToolStatus))
      .toEqual(['awaiting result', 'waiting', 'waiting', 'running', 'completed', 'failed']);
    const message = { id: '1.0', text: 'Text' };
    expect(describeChatStatus()).toBe('Opening chat…');
    expect(describeChatStatus({ status: 'running', messages: [] })).toBe('Replying…');
    expect(describeChatStatus({ status: 'idle', messages: [] })).toBe('Ready');
    expect(describeChatStatus({ status: 'idle', messages: [{ ...message, role: 'user' }, { ...message, role: 'assistant' }] })).toBe('Reply finished');
    expect(describeChatStatus({ status: 'idle', messages: [{ ...message, role: 'assistant', outputLimited: true }] })).toBe('Reply cut short at the output limit');
    expect(describeChatStatus({ status: 'idle', messages: [{ ...message, role: 'assistant', text: '' }] })).toBe('No reply from the model');
    expect(describeChatStatus({ status: 'idle', messages: [{ ...message, role: 'assistant', text: '', sources: [{ url: 'https://example.org' }] }] })).toBe('Reply finished');
    expect(describeChatStatus({ status: 'idle', messages: [{ ...message, role: 'assistant' }], pendingQuestionId: message.id })).toBe('Waiting for your answer');
    expect(describeChatStatus({ status: 'failed', messages: [{ ...message, role: 'user' }] })).toBe('Response failed');
  });

  it('names the next summary attempt and switches back to progress when the wait ends', () => {
    const task = { taskId: '3', trigger: 'threshold' as const, blocking: false, attempt: 1 };
    const retry = { from: 0, at: 5_000, reason: 'rate_limit' as const };
    expect(describeCompaction({ ...task, retry }, 1_000)).toBe('Retrying the background summary in 4 seconds (attempt 2). The provider received too many requests.');
    expect(describeCompaction({ ...task, blocking: true, retry }, 1_000)).toBe('Retrying the summary in 4 seconds (attempt 2). The provider received too many requests.');
    expect(describeCompaction({ ...task, retry }, 5_000)).toBe('Retrying the background summary now (attempt 2). The provider received too many requests.');
    expect(describeCompaction({ ...task, retry }, -10_000)).toBe('Retrying the background summary in 5 seconds (attempt 2). The provider received too many requests.');
    expect(describeCompaction({ ...task, attempt: 2 })).toBe('Summarizing earlier messages in the background (attempt 2)…');
    expect(describeChatStatus({ status: 'running', messages: [], retry: { ...retry, attempt: 1 } })).toBe('Trying again. The provider received too many requests.');
    expect(describeChatStatus({ status: 'running', messages: [], compactions: [{ ...task, blocking: true, retry }] })).toBe('Trying again. The provider received too many requests.');
    expect(describeChatStatus({ status: 'running', messages: [], compactions: [{ ...task, retry }] })).toBe('Replying…');
  });
});
