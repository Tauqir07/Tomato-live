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

const factsOf = (o) => ({ status: o.status, paid: o.paid, rider_assigned: !!o.rider_id,
  minutes_in_this_status: Math.round((Date.now() - new Date(o.updated_at)) / 60000),
  delay_reason: classify(o) });

// Groq is OpenAI-compatible, so one function covers any such provider.
async function chat(body) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: JSON.stringify({ model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile', temperature: 0, ...body }) });
  if (!res.ok) throw new Error(`model error ${res.status}`);
  return (await res.json()).choices[0].message;
}

export async function answer(question, order) {
  const facts = factsOf(order);
  const fallback = `Your order is ${facts.status}. Delay check: ${facts.delay_reason}.`;
  if (!process.env.GROQ_API_KEY) return { answer: fallback, ...facts, source: 'template' };
  const tools = [{ type: 'function', function: { name: 'get_order_status',
    description: 'Get the real, current status of the order being asked about',
    parameters: { type: 'object', properties: {} } } }];
  const system = 'You are order support. Answer in 1-2 sentences using only data from the tool. Never invent a status, time or reason.';
  try {
    const messages = [{ role: 'system', content: system }, { role: 'user', content: question }];
    const first = await chat({ messages, tools, tool_choice: 'required' });
    const call = first.tool_calls?.[0];
    if (!call) throw new Error('model did not call the tool');
    messages.push(first, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(facts) });
    const second = await chat({ messages });
    return { answer: second.content || fallback, ...facts, source: 'tool_call' };
  } catch (e) {
    console.error(e.message);
    return { answer: fallback, ...facts, source: 'template' };
  }
}