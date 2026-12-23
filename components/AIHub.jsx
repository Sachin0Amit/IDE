'use client';

import { useState } from 'react';
import { IconGear, IconClose, IconPlay } from './Icons.jsx';

// Model router + agent roster. Picks which provider/model the room talks to,
// shows every agent currently working in the workspace, and dispatches new
// tasks. The bridge line tells you whether an agent can reach your machine.
export default function AIHub({
  config, agents = [], bridge, onSpawn, onStop, onSetActive, onOpenSettings,
}) {
  const [task, setTask] = useState('');
  const providers = config?.providers || [];
  const active = config?.active || {};
  const activeDef = providers.find((p) => p.id === active.provider);
  const models = activeDef?.models || [];

  const submit = () => {
    const t = task.trim();
    if (!t) return;
    setTask('');
    onSpawn?.(t);
  };

  return (
    <div className="ai-hub">
      <div className="ai-hub-row">
        <select
          value={active.provider || ''}
          onChange={(e) => {
            const def = providers.find((p) => p.id === e.target.value);
            onSetActive?.({ provider: e.target.value, model: def?.models?.[0] || '' });
          }}
          title="AI provider"
        >
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}{p.enabled ? '' : ' ·'}
            </option>
          ))}
        </select>
        <select
          value={active.model || ''}
          onChange={(e) => onSetActive?.({ provider: active.provider, model: e.target.value })}
          title="Model"
        >
          {models.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <button className="icon-btn sm" title="Configure AI providers" onClick={onOpenSettings}>
          <IconGear width={13} height={13} />
        </button>
      </div>

      {agents.length ? (
        <div className="ai-agents">
          {agents.map((a) => (
            <div className="ai-agent-row" key={a.id}>
              <span
                className="peer-avatar sm"
                style={{ '--peer-color': a.color }}
                title={a.name}
              >
                {(a.name || 'A').slice(0, 2).toUpperCase()}
              </span>
              <span className="aa-name">{a.name}</span>
              <span className="aa-task" title={a.task}>{a.task}</span>
              <span className={`aa-state ${a.state === 'done' ? 'done' : a.state === 'error' ? 'error' : ''}`}>
                {a.state === 'working' ? 'working' : a.state === 'done' ? 'done' : a.state}
              </span>
              <button className="icon-btn sm" title={`Stop ${a.name}`} onClick={() => onStop?.(a.id)}>
                <IconClose width={11} height={11} />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <div className="ai-dispatch">
        <input
          value={task}
          placeholder="Delegate a task to an agent…"
          onChange={(e) => setTask(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
        />
        <button className="btn primary" onClick={submit} disabled={!task.trim()} title="Run as an autonomous agent">
          <IconPlay width={11} height={11} /> Run
        </button>
      </div>

      <div className="ai-hint">
        {bridge ? (
          <>Local bridge connected — agents can work on your machine.</>
        ) : (
          <>No local bridge. Run <code>npm run bridge</code> on your machine to let agents edit your real project.</>
        )}
      </div>
    </div>
  );
}
