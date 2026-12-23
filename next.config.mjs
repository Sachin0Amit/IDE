/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: false, // editor/view lifecycles are simpler without double-mounting
  allowedDevOrigins: ['127.0.0.1', 'localhost', 'http://127.0.0.1:3000', 'http://localhost:3000'],
  // keep a single yjs instance: the custom server and Next's SSR must share it
  serverExternalPackages: ['yjs', 'y-protocols', 'lib0', 'y-codemirror.next'],
  // `npm run build` sets CS_EXPORT=1 to emit a static site (out/) that the
  // Rust backend serves as a single binary. `npm run build:node` builds the
  // classic bundle for the in-process Node server.
  ...(process.env.CS_EXPORT === '1' ? { output: 'export' } : {}),
};

export default nextConfig;
