const modes = {
  easy: ['openai/gpt-oss-20b', 'low'],
  moderate: ['qwen/qwen3.8-27b', 'medium'],
  deep: ['openai/gpt-oss-120b', 'high']
};

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

function buildRequest({ model = 'easy', message, history = [], attachments = [] }) {
  if (typeof model !== 'string' || !Object.hasOwn(modes, model))
    throw failure(400, 'Choose Easy, Moderate or Deep Thinking.');
  if (typeof message !== 'string' || !message.trim() || !Array.isArray(history) ||
      !Array.isArray(attachments) || attachments.length > 1)
    throw failure(400, 'Send a message with at most one attachment.');
  const [id, reasoning_effort] = modes[model];
  const messages = [{ role: 'system', content: 'You are Neura AI, a helpful assistant. Match the user’s language and answer directly.' }];
  for (const turn of history.slice(-20)) {
    if (!['user', 'assistant'].includes(turn?.role) || typeof turn.content !== 'string' || !turn.content.trim())
      throw failure(400, 'Invalid chat history.');
    messages.push({ role: turn.role, content: turn.content });
  }
  let content = message;
  if (attachments.length) {
    const file = attachments[0];
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file?.mimeType) ||
        typeof file.data !== 'string' || !/^[a-zA-Z0-9+/]+={0,2}$/.test(file.data))
      throw failure(400, 'Attach a PNG, JPEG or WebP image.');
    if (model !== 'moderate') throw failure(400, 'Select Moderate for images.');
    content = [
      { type: 'text', text: message },
      { type: 'image_url', image_url: { url: 'data:' + file.mimeType + ';base64,' + file.data } }
    ];
  }
  messages.push({ role: 'user', content });
  return { model: id, messages, reasoning_effort, stream: true };
}

async function* generate(input, signal) {
  const body = buildRequest(input);
  const key = process.env.GROQ_API_KEY;
  if (!key) throw failure(503, 'Set GROQ_API_KEY on the backend.');
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 429) throw failure(429, 'Groq quota reached. Try again later.');
    if ([401, 403].includes(response.status)) throw failure(503, 'Check the Groq API key and project access.');
    if (response.status === 404) throw failure(503, 'Model unavailable. Choose another mode.');
    if ([400, 413].includes(response.status)) throw failure(400, 'Try a shorter chat or a smaller attachment.');
    throw failure(502, 'Groq is temporarily unavailable.');
  }
  let buffer = '', finish;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      const event = JSON.parse(payload);
      if (event.error) throw failure(502, 'Groq interrupted the answer.');
      const choice = event.choices?.[0];
      if (choice?.delta?.content) yield choice.delta.content;
      if (choice?.finish_reason) finish = choice.finish_reason;
    }
  }
  if (finish !== 'stop') throw failure(502, finish === 'length' ? 'Answer length limit reached.' : 'Groq stopped before completing the answer.');
}

async function chat(req, res) {
  const stream = req.path.endsWith('/stream');
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]);
  const send = data => res.write('data: ' + JSON.stringify(data) + '\n\n');
  try {
    let reply = '';
    for await (const chunk of generate(req.body, signal)) {
      reply += chunk;
      if (stream) {
        if (!res.headersSent) res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' });
        send({ chunk });
      }
    }
    if (!reply.trim()) throw failure(502, 'Groq returned an empty answer.');
    if (!stream) return res.json({ reply });
    send({ done: true });
    res.end();
  } catch (err) {
    if (controller.signal.aborted) return;
    const error = err.status ? err.message : signal.aborted ? 'Groq timed out.' : 'Unable to reach Groq. Please try again.';
    if (!res.headersSent) return res.status(err.status || 502).json({ error });
    send({ error, done: true });
    res.end();
  }
}

module.exports = { chat, modes, generate };
