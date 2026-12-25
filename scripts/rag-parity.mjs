// RAG parity probe: seeds the same labelled workspace on a live server and
// prints every query's ranked set as JSON, so two backends can be diffed.
//   node scripts/rag-parity.mjs > /tmp/parity-node.json
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness.js';

const HTTP = process.env.SMOKE_HTTP || 'http://127.0.0.1:3000';
const WS_URL = process.env.SMOKE_WS || 'ws://127.0.0.1:3000/ws';
const SUFFIX = Math.random().toString(36).slice(2, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(room, name) {
  const ws = new WebSocket(`${WS_URL}?room=${encodeURIComponent(room)}&name=${encodeURIComponent(name)}&color=%234f8cff`);
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const state = { ws, doc, hello: null };
  let serverVector = null;
  const safeSend = (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); };
  doc.on('update', (u, o) => { if (o !== 'server') safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(u)])); });
  awareness.on('update', () => safeSend(Buffer.concat([Buffer.from([1]), Buffer.from(encodeAwarenessUpdate(awareness, [doc.clientID]))])));
  ws.on('message', (d) => {
    const b = Buffer.from(d);
    if (b[0] <= 3) {
      const p = b.subarray(1);
      if (b[0] === 0) { Y.applyUpdate(doc, p, 'server'); if (serverVector) { safeSend(Buffer.concat([Buffer.from([0]), Buffer.from(Y.encodeStateAsUpdate(doc, serverVector))])); serverVector = null; } }
      else if (b[0] === 2) serverVector = p;
      else if (b[0] === 3) Y.applyUpdate(doc, p, 'server');
      else if (b[0] === 1) { try { awareness.applyUpdate(p); } catch { /* ignore */ } }
    } else {
      try { const m = JSON.parse(b.toString()); if (m.t === 'hello') { state.hello = m; safeSend(JSON.stringify({ t: 'register', clientId: doc.clientID })); safeSend(Buffer.concat([Buffer.from([2]), Buffer.from(Y.encodeStateVector(doc))])); } } catch { /* ignore */ }
    }
  });
  return state;
}

const AUTH = `# session authentication
def verify_token(token, secret):
    """Validate a session token signature and expiry."""
    if not token or not secret:
        raise ValueError("missing token")
    payload = decode(token)
    if payload.exp < now():
        raise TokenExpired("token is no longer valid")
    return payload.sub

class TokenExpired(Exception):
    """Raised when a session token has expired."""
    pass
`;
const ROUTES = `# http routes for the account area
def login(request):
    """Handle the sign in form for an account."""
    user = verify_token(request.form.get("token"), SECRET)
    session = create_session(user)
    return render("account.html", session=session)

def logout(request):
    """End the session for an account."""
    request.session.clear()
    return redirect("/")
`;
const PRICING = `# price calculation for the shop
def total_price(items, tax_rate):
    """Sum line items and apply tax."""
    subtotal = sum(i.price * i.qty for i in items)
    return subtotal * (1 + tax_rate)

def apply_discount(amount, coupon):
    """Apply a coupon to an amount."""
    return amount * (1 - coupon.percent)
`;
const BILLING = `# invoice generation
def render_invoice(order):
    """Build the printable invoice for an order."""
    lines = [f"{i.sku} x{i.qty}" for i in order.items]
    return "\\n".join(lines) + f"\\nTOTAL {order.total}"
`;
const CACHE = `# memoisation helper
class LRUCache:
    """Least recently used cache with a bounded capacity."""
    def __init__(self, capacity):
        self.capacity = capacity
        self.map = {}
        self.order = []

    def get(self, key):
        if key not in self.map:
            return None
        self.order.remove(key)
        self.order.append(key)
        return self.map[key]

    def put(self, key, value):
        if key in self.map:
            self.order.remove(key)
        self.map[key] = value
        self.order.append(key)
        if len(self.order) > self.capacity:
            self._evict()

    def _evict(self):
        oldest = self.order.pop(0)
        del self.map[oldest]
`;
const REPORT = `# quarterly report generator
def quarterly_report(rows):
    """Render the quarterly report from row data."""
    header = "Q1,Q2,Q3,Q4"
    body = "\\n".join(f"{r.label},{r.value}" for r in rows)
    footer = "end of report"
    return header + "\\n" + body + "\\n" + footer

def annotate(section):
    """Annotate a report section with notes."""
    return section + " [annotated]"

def collapse(section):
    """Collapse a report section."""
    return section.replace("\\n", " ")

def summarise(section):
    """Summarise a report section."""
    return section[:80]

def reflow(section):
    """Reflow a report section."""
    return section.replace("  ", " ")
`;
const DUP_A = `def duplicate_handler(request):
    """Handle a duplicated request."""
    return request.body
`;
const DUP_B = `def duplicate_handler(request):
    """Handle a duplicated request."""
    return request.body
`;
const SHIPPING = `# carrier integration
def label_for(order):
    """Return a shipping label for an order."""
    return f"{order.name}\\n{order.street}\\n{order.city}"
`;
const INVENTORY = `# stock bookkeeping
def adjust_stock(sku, delta):
    """Apply a stock movement for a sku."""
    levels[sku] = levels.get(sku, 0) + delta
    return levels[sku]
`;
function filler(marker, words, count = 60) {
  const lines = [`# ${marker} — ${words.join(' ')} module`];
  for (let i = 1; i <= count; i++) {
    const w = words[i % words.length];
    lines.push(`def ${w}_${i}(value):`, `    """${marker} helper ${i}."""`, `    return value + ${i}`, '');
  }
  return lines.join('\n');
}
const FILES = {
  'filler_weather.py': filler('weather', ['weather', 'barometer', 'humidity', 'forecast', 'windchill']),
  'filler_recipes.py': filler('recipes', ['recipe', 'ingredient', 'kitchen', 'whisk']),
  'filler_planets.py': filler('planets', ['planet', 'orbit', 'telescope', 'asteroid']),
  'filler_chords.py': filler('chords', ['chord', 'guitar', 'fret', 'arpeggio']),
  'auth.py': AUTH, 'routes.py': ROUTES, 'pricing.py': PRICING, 'billing.py': BILLING,
  'cache.py': CACHE, 'report.py': REPORT, 'dup_a.py': DUP_A, 'dup_b.py': DUP_B,
  'shipping.py': SHIPPING, 'inventory.py': INVENTORY,
};
const QUERIES = [
  'what happens during login when a session token is checked',
  'caching behaviour when capacity is exceeded',
  'how do we purge stale entries',
  'printing an order document for the customer',
  'duplicated request handling',
  'what does the report footer say',
  'which exceptions can sign in raise',
  'apply a coupon to an amount',
  'adjust the stock level for a sku',
  'label for a shipment',
];

const room = `parity-${SUFFIX}`;
const c = connect(room, 'parity');
await new Promise((r) => { c.ws.once('open', r); setTimeout(r, 3000); });
// the server drops CRDT updates from clients it has not registered, so
// wait for the hello handshake before seeding (same as the other suites)
for (let i = 0; i < 80 && !c.hello; i++) await sleep(100);
if (!c.hello) { console.error('no hello from server'); process.exit(1); }
await sleep(300);
for (const [p, content] of Object.entries(FILES)) {
  c.doc.getMap('files').set(p, 1);
  c.doc.getText(`file:${p}`).insert(0, content);
}
for (let i = 0; i < 60; i++) {
  await sleep(250);
  const r = await fetch(`${HTTP}/api/ai/rag?room=${room}&q=token&topK=1&pipeline=hyper`);
  const j = await r.json();
  if ((j.stats?.indexed || 0) > 0) break;
}
c.ws.close();

const out = {};
for (const q of QUERIES) {
  const r = await fetch(`${HTTP}/api/ai/rag?room=${room}&q=${encodeURIComponent(q)}&topK=8&pipeline=hyper`);
  const j = await r.json();
  out[q] = (j.chunks || []).map((x) => `${x.path}:${x.startLine}-${x.endLine}:${x.score}`);
}
console.log(JSON.stringify(out, null, 1));
process.exit(0);
