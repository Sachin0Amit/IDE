'use client';

import { useState } from 'react';
import { IconGear, IconClose, IconPlay } from './Icons.jsx';

// Model router + agent roster. Picks which provider/model the room talks to,
// shows every agent currently working in the workspace, and dispatches new
// tasks. The bridge line tells you whether an agent can reach your machine.
export default function AIHub({
  config, agents = [], bridge, maxAgents, onSpawn, onStop, onSetActive, onOpenSettings,
}) {
  const [task, setTask] = useState('');
  const providers = config?.providers || [];
  const active = config?.active || {};
  const activeDef = providers.find((p) => p.id === active.provider);
  const models = activeDef?.models || [];
  const workingCount = agents.filter((a) => a.state === 'working').length;
  const hasLimit = typeof maxAgents === 'number' && maxAgents > 0;
  const atLimit = hasLimit && workingCount >= maxAgents;

  const submit = () => {
    const t = task.trim();
    if (!t || atLimit) return;
    setTask('');
    onSpawn?.(t);
  };

  return (
    <div className="ai-hub">
      <div className="ai-hub-row">
        <select
          value={active.provider || ''}
          disabled={!config}
          aria-label="AI provider"
          onChange={(e) => {
            const def = providers.find((p) => p.id === e.target.value);
            onSetActive?.({ provider: e.target.value, model: def?.model || def?.models?.[0] || '' });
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
          disabled={!config}
          aria-label="AI model"
          onChange={(e) => onSetActive?.({ provider: active.provider, model: e.target.value })}
          title="Model"
        >
          {active.model && !models.includes(active.model) ? (
            <option value={active.model}>{active.model}</option>
          ) : null}
          {models.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <button type="button" className="icon-btn sm" title="Configure AI providers" aria-label="Configure AI providers" onClick={onOpenSettings}>
          <IconGear width={13} height={13} />
        </button>
      </div>

      {agents.length ? (
        <div className="ai-agents">
          {agents.map((a) => {
            const isWorking = a.state === 'working';
            const actionLabel = isWorking ? `Stop ${a.name}` : `Dismiss ${a.name}`;
            return (
              <div className="ai-agent-row" key={a.id}>
                <span
                  className="peer-avatar sm"
                  style={{ '--peer-color': a.color }}
                  title={a.name}
                >
                  {(a.name || 'A').slice(0, 2).toUpperCase()}
                </span>
                <span className="aa-name">{a.name}</span>
                <span className="aa-task" title={a.error ? `${a.task || ''} — ${a.error}` : a.task}>
                  {a.error ? `${a.task || ''} (${a.error})` : a.task}
                </span>
                <span
                  className={`aa-state ${a.state === 'done' ? 'done' : a.state === 'error' ? 'error' : ''}`}
                  title={a.error || a.state}
                >
                  {isWorking ? 'working' : a.state === 'done' ? 'done' : a.state}
                </span>
                <button type="button" className="icon-btn sm" title={actionLabel} aria-label={actionLabel} onClick={() => onStop?.(a.id)}>
                  <IconClose width={11} height={11} />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="ai-dispatch">
        <input
          value={task}
          aria-label="Delegate a task to an agent"
          placeholder="Delegate a task to an agent…"
          onChange={(e) => setTask(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent?.isComposing) submit();
          }}
        />
        <button
          type="button"
          className="btn primary"
          onClick={submit}
          disabled={!task.trim() || atLimit}
          title={atLimit ? `Agent limit reached (${workingCount}/${maxAgents})` : 'Run as an autonomous agent'}
        >
          <IconPlay width={11} height={11} /> {hasLimit ? `Run (${workingCount}/${maxAgents})` : 'Run'}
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
