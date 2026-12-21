// The status always comes from the database; the model only words the answer.
export function classify(o) {
  const mins = (Date.now() - new Date(o.updated_at)) / 60000;
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return 'NOT_APPLICABLE';
  if (o.status === 'PLACED' && !o.paid) return 'AWAITING_PAYMENT';
  if (o.status === 'PLACED' && mins > 5) return 'RESTAURANT_NOT_ACCEPTING';
  if (o.status === 'ACCEPTED' && mins > 20) return 'SLOW_PREPARATION';
  if (o.status === 'READY' && !o.rider_id && mins > 2) return 'NO_RIDER_AVAILABLE';
  if (mins > 30) return 'SLOW_DELIVERY';
  return 'ON_TIME';
}

export async function answer(question, order) {
  const facts = { status: order.status, paid: order.paid, rider_assigned: !!order.rider_id, delay_reason: classify(order) };
  const fallback = `Your order is ${facts.status}. Delay check: ${facts.delay_reason}.`;
  if (!process.env.ANTHROPIC_API_KEY) return { answer: fallback, ...facts };

  const tools = [{ name: 'get_order_status', description: 'Real data for the current order',
    input_schema: { type: 'object', properties: {} } }];
  const call = async (messages, tool_choice) => {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 300, tools, tool_choice, messages,
        system: 'Answer briefly using only the tool data. Never invent a status or time.' }) });
    if (!res.ok) throw new Error(`model error ${res.status}`);
    return res.json();
  };
  try {
    const messages = [{ role: 'user', content: question }];
    const first = await call(messages, { type: 'tool', name: 'get_order_status' });
    const use = first.content.find((b) => b.type === 'tool_use');
    messages.push({ role: 'assistant', content: first.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify(facts) }] });
    const second = await call(messages, { type: 'none' });
    return { answer: second.content.find((b) => b.type === 'text')?.text ?? fallback, ...facts };
  } catch (e) {
    console.error(e.message);
    return { answer: fallback, ...facts };
  }
}
