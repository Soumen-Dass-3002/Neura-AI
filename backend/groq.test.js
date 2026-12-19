const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const jwt = require('jsonwebtoken');
const auth = require('./middleware/auth');
const { chat } = require('./groq');

test('authenticated Groq chat', async t => {
  process.env.GROQ_API_KEY = 'test-key';
  process.env.JWT_SECRET = 'test-only';
  const authorization = 'Bearer ' + jwt.sign({ userId: 'test' }, process.env.JWT_SECRET);
  const post = async (model, stream = false, authorized = true) => {
    const req = {
      path: stream ? '/api/chat/stream' : '/api/chat',
      headers: authorized ? { authorization } : {},
      body: { model, message: 'next', history: [
        { role: 'user', content: 'first' }, { role: 'assistant', content: 'previous' }
      ], attachments: model === 'moderate' ? [{ mimeType: 'image/png', data: 'YQ==' }] : [] }
    };
    let status = 200, output = '';
    const res = Object.assign(new EventEmitter(), {
      status(code) { status = code; return this; },
      json(value) { output = JSON.stringify(value); },
      set() {},
      write(chunk) { this.headersSent = true; output += chunk; },
      end() {}
    });
    let allowed = false;
    await auth(req, res, () => { allowed = true; });
    if (allowed) await chat(req, res);
    return new Response(output, { status });
  };
  const calls = [];
  const upstream = t.mock.method(global, 'fetch', async (url, options) => {
    calls.push({ url, options });
    const event = choice => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n';
    const text = event({ delta: { reasoning: 'skip' } }) + event({ delta: { content: 'Hi' } }) +
      event({ delta: { content: ' 👋' }, finish_reason: 'stop' }) + 'data: [DONE]\n\n';
    return new Response(new ReadableStream({ start(controller) {
      const bytes = new TextEncoder().encode(text);
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
      controller.close();
    }}));
  });
  assert.equal((await post('easy', true, false)).status, 401);
  assert.equal((await post('unknown')).status, 400);
  assert.equal(calls.length, 0);
  for (const [mode, id, thinking] of [
    ['easy', 'openai/gpt-oss-20b', 'low'],
    ['moderate', 'qwen/qwen3.8-27b', 'medium'],
    ['deep', 'openai/gpt-oss-120b', 'high']
  ]) {
    const res = await post(mode);
    assert.deepEqual(await res.json(), { reply: 'Hi 👋' });
    const { url, options } = calls.at(-1);
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    const body = JSON.parse(options.body);
    assert.equal(body.model, id);
    assert.equal(body.reasoning_effort, thinking);
    assert.deepEqual(body.messages.map(c => c.role), ['system', 'user', 'assistant', 'user']);
    if (mode === 'moderate') assert.equal(body.messages[3].content[1].image_url.url, 'data:image/png;base64,YQ==');
  }
  const result = await post('deep', true);
  assert.equal(await result.text(), 'data: {"chunk":"Hi"}\n\ndata: {"chunk":" 👋"}\n\ndata: {"done":true}\n\n');
  upstream.mock.mockImplementation(async () => new Response('{}', { status: 429 }));
  assert.equal((await post('easy', true)).status, 429);
  assert.equal(upstream.mock.callCount(), 5);
  delete process.env.GROQ_API_KEY;
  assert.equal((await post('easy')).status, 503);
});
