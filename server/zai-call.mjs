// Z.AI via the bundled sandbox SDK (used only when no API key is set).
// The Rust server pipes the messages JSON over stdin and reads the reply
// JSON from stdout. Timeout is enforced on both sides.
import ZAI from 'z-ai-web-dev-sdk';

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const chunks = [];
let totalBytes = 0;
let aborted = false;

function writeAndExit(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj), () => process.exit(code));
}

process.stdin.on('data', (c) => {
  if (aborted) return;
  const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
  totalBytes += buf.length;
  if (totalBytes > MAX_STDIN_BYTES) {
    aborted = true;
    process.stdin.destroy();
    writeAndExit({ error: 'stdin payload too large (max 2 MiB)' }, 1);
    return;
  }
  chunks.push(buf);
});

process.stdin.on('end', async () => {
  if (aborted) return;
  let timer;
  try {
    const { messages = [], timeoutMs = 120000 } = JSON.parse(
      Buffer.concat(chunks).toString('utf8'),
    );
    const zai = await ZAI.create();
    const completion = await Promise.race([
      zai.chat.completions.create({ messages, thinking: { type: 'disabled' } }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('LLM timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    writeAndExit({ text: completion.choices?.[0]?.message?.content ?? '' }, 0);
  } catch (e) {
    writeAndExit({ error: String(e?.message || e) }, 0);
  } finally {
    if (timer) clearTimeout(timer);
  }
});
