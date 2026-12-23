import './globals.css';

export const metadata = {
  title: 'CloudStudio — Real-time Collaborative IDE',
  description: 'Full collaborative IDE in your browser: CRDT multi-cursor editing, split editors, command palette, minimap, problems, source control, terminal, sandboxed runs, AI agent peer, diff, checkpoints and session replay.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" data-theme="dark-plus">
      <body>{children}</body>
    </html>
  );
}
