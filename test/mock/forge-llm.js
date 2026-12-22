// Stand-in for @forge/llm, answering in the documented response format.
export const llmState = { fail: false, skipId: null, calls: [] };

export async function list() {
  return { models: [
    { model: 'claude-opus-4-20250514', status: 'deprecated' },
    { model: 'claude-sonnet-4-5-20250929', status: 'active' },
    { model: 'claude-haiku-4-5-20251001', status: 'active' },
  ] };
}

export async function chat(prompt) {
  llmState.calls.push(prompt);
  if (llmState.fail) throw new Error('Forge LLM rate limit exceeded');
  const text = prompt.messages.find((m) => m.role === 'user').content[0].text;
  const tool = prompt.tool_choice.function.name;
  if (tool === 'record_explanations') {
    const findings = JSON.parse(text.slice(text.indexOf('[')));
    return { choices: [{ finish_reason: 'tool_use', message: { role: 'assistant', content: [], tool_calls: [{
      id: 't1', type: 'function', index: 0,
      function: { name: tool, arguments: { explanations: [
        ...findings.filter((f) => f.id !== llmState.skipId).map((f) => ({ id: f.id, summary: `AI says ${f.title} matters.`, steps: ['Step one', 'Step two'] })),
        { id: 'INJECTED-1', summary: 'should be ignored', steps: [] },
      ] } },
    }] } }] };
  }
  return { choices: [{ finish_reason: 'tool_use', message: { role: 'assistant', content: [], tool_calls: [{
    id: 't2', type: 'function', index: 0,
    function: { name: tool, arguments: { summary: 'AI executive summary.', priorities: ['Fix A', 'Fix B', 'Fix C', 'Fix D'] } },
  }] } }] };
}
