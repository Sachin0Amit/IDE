// Z.AI via the bundled sandbox SDK (used only when no API key is set).
// The Rust server pipes the messages JSON over stdin and reads the reply
// JSON from stdout. Timeout is enforced on both sides.
import ZAI from 'z-ai-web-dev-sdk';

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', async () => {
  try {
    const { messages = [], timeoutMs = 120000 } = JSON.parse(
      Buffer.concat(chunks).toString('utf8'),
    );
    const zai = await ZAI.create();
    const completion = await Promise.race([
      zai.chat.completions.create({ messages, thinking: { type: 'disabled' } }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('LLM timeout')), timeoutMs)),
    ]);
    process.stdout.write(JSON.stringify({
      text: completion.choices?.[0]?.message?.content ?? '',
    }));
  } catch (e) {
    process.stdout.write(JSON.stringify({ error: String(e?.message || e) }));
  }
  process.exit(0);
});
