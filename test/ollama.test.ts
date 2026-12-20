import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { costUsd, ollamaCall } from '../server/creative.ts';

test('ollamaCall sends system + text with the JSON schema and returns the reply; local models cost nothing', async () => {
  let seen: any;
  const srv = createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      seen = { url: req.url, body: JSON.parse(b) };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'qwen2.5:3b', message: { content: '{"script":"hi"}' }, prompt_eval_count: 50, eval_count: 7 }));
    });
  }).listen(0);
  try {
    delete process.env.OLLAMA_URL;
    assert.equal(ollamaCall(), null);
    process.env.OLLAMA_URL = `http://127.0.0.1:${(srv.address() as any).port}/`;
    const schema = { type: 'object', properties: { script: { type: 'string' } } };
    const r = await ollamaCall()!({ system: 'sys', schema, content: [{ type: 'text', text: 'brief' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AA==' } }] });
    assert.equal(seen.url, '/api/chat');
    assert.deepEqual(seen.body.format, schema);
    assert.deepEqual(seen.body.messages, [{ role: 'system', content: 'sys' }, { role: 'user', content: 'brief' }]);
    assert.deepEqual(r, { text: '{"script":"hi"}', model: 'qwen2.5:3b', inputTokens: 50, outputTokens: 7, refused: false });
    assert.equal(costUsd('qwen2.5:3b', 1e6, 1e6), 0);
    assert.equal(costUsd('claude-opus-5-5', 1e6, 0), 4);
  } finally { srv.close(); delete process.env.OLLAMA_URL; }
});
