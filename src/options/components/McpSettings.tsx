import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ArrowLeft, Bot, Copy, Download, Eye, EyeOff, RefreshCw } from 'lucide-react';
import type { McpReconnectMessage } from '@/shared/types';
import { MCP_SETUP_FILE } from '@/shared/config';
import { createMcpToken, getMcpSettings, getMcpStatus, isValidMcpPort, subscribeToMcp, updateMcpSettings } from '@/lib/mcp-settings';
import type { McpSettings as Settings, McpStatus } from '@/lib/mcp-settings';
import { createMcpSetupScript } from '@/lib/mcp-protocol';
import { cn } from '@/lib/cn';
import { Button, Card, Input, Switch } from '@/components';

interface McpSettingsProps {
  onBack: () => void;
}

interface AgentConfig {
  name: string;
  intro: ReactNode;
  promptIntro?: string;
  config: string;
}

function sendReconnect(quiet = false): Promise<unknown> {
  const message: McpReconnectMessage = { type: 'MCP_RECONNECT', quiet };
  return chrome.runtime.sendMessage(message);
}

export default function McpSettings({ onBack }: McpSettingsProps) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [status, setStatus] = useState<McpStatus>({ state: 'off' });
  const [port, setPort] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [windows, setWindows] = useState(false);
  const [promptOpen, setPromptOpen] = useState(false);
  const [agentTab, setAgentTab] = useState('Claude Code');
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    void Promise.all([getMcpSettings(), getMcpStatus()]).then(([nextSettings, nextStatus]) => {
      if (!alive) return;
      setSettings(nextSettings);
      setPort(String(nextSettings.port));
      setStatus(nextStatus);
    }).catch(() => { if (alive) setError('Could not load MCP settings. Reopen this page to try again.'); });
    void chrome.runtime.getPlatformInfo().then((info) => { if (alive) setWindows(info.os === 'win'); });
    const unsubscribe = subscribeToMcp((next) => { setSettings(next); setPort(String(next.port)); }, setStatus);
    return () => { alive = false; unsubscribe(); clearTimeout(noticeTimer.current); };
  }, []);

  // While the helper is missing, keep checking so setup run in a terminal (or by an agent) connects without clicking Retry.
  const setupNeeded = status.state === 'error' && status.setupNeeded === true;
  useEffect(() => {
    if (!setupNeeded) return;
    const timer = setInterval(() => { void sendReconnect(true); }, 2000);
    return () => clearInterval(timer);
  }, [setupNeeded]);

  function showNotice(message: string) {
    setNotice(message);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(''), 4000);
  }

  async function update(change: Partial<Settings>) {
    setBusy(true);
    setError('');
    try { setSettings(await updateMcpSettings(change)); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save MCP settings.'); }
    finally { setBusy(false); }
  }

  function handleSavePort(event: FormEvent) {
    event.preventDefault();
    const value = Number(port);
    if (!isValidMcpPort(value)) { setError('Use a port from 1024 to 65535.'); return; }
    void update({ port: value });
  }

  async function copyText(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      showNotice(`${label} copied.`);
    } catch {
      setError('Could not copy. Select the text and copy it manually.');
    }
  }

  const url = status.state === 'running' ? status.url : `http://127.0.0.1:${settings?.port ?? ''}/mcp`;
  const token = settings?.token ?? '';
  const authorization = `Bearer ${token}`;
  const agents: AgentConfig[] = [
    { name: 'Claude Code', promptIntro: 'If you are Claude Code, run:', intro: 'Run this in a terminal. It adds Slime for all your projects.',
      config: `claude mcp add --transport http --scope user slime ${url} --header "Authorization: ${authorization}"` },
    { name: 'Codex', promptIntro: 'If you are Codex, add this to ~/.codex/config.toml:', intro: <>Add this to <code className="font-mono">~/.codex/config.toml</code>. The Codex CLI and IDE extension both read it.</>,
      config: `[mcp_servers.slime]\nurl = "${url}"\nhttp_headers = { Authorization = "${authorization}" }` },
    { name: 'Cursor', promptIntro: 'If you are Cursor, merge this into ~/.cursor/mcp.json:', intro: <>Add this to <code className="font-mono">~/.cursor/mcp.json</code>. If the file already lists servers, add <code className="font-mono">slime</code> next to them.</>,
      config: JSON.stringify({ mcpServers: { slime: { url, headers: { Authorization: authorization } } } }, null, 2) },
    { name: 'Other', intro: 'Most clients that support Streamable HTTP servers accept this. Check your client\'s documentation for where it goes.',
      config: JSON.stringify({ mcpServers: { slime: { type: 'http', url, headers: { Authorization: authorization } } } }, null, 2) },
  ];
  const selectedAgent = agents.find((agent) => agent.name === agentTab) ?? agents[0];
  const running = status.state === 'running';
  const prompt = agentSetupPrompt({ url, authorization, install: !running, agents: agents.slice(0, 3) });
  const copyPromptLabel = running ? 'Copy prompt' : 'Copy prompt and download setup file';
  const setupCommand = windows ? `node "$HOME\\Downloads\\${MCP_SETUP_FILE}"` : `node ~/Downloads/${MCP_SETUP_FILE}`;

  async function handleCopyPrompt() {
    try { await navigator.clipboard.writeText(prompt); } catch {
      setError('Could not copy. Open View prompt, then select the text and copy it manually.');
      return;
    }
    if (running) showNotice('Prompt copied. Paste it into your agent.');
    else if (await downloadSetup()) showNotice('Prompt copied and setup file downloaded. Paste the prompt into your agent.');
  }

  async function downloadSetup() {
    setError('');
    try {
      const [installer, host] = await Promise.all(['mcp/install.mjs', 'mcp/host.mjs'].map(async (path) => {
        const response = await fetch(chrome.runtime.getURL(path));
        if (!response.ok) throw new Error();
        return response.text();
      }));
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([createMcpSetupScript(installer, { extensionId: chrome.runtime.id, host })], { type: 'text/javascript' }));
      link.download = MCP_SETUP_FILE;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      return true;
    } catch {
      setError('This Slime build does not include the MCP helper. Run pnpm build and reload the extension.');
      return false;
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-4">
        <Button variant="ghost" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" />
          Back
        </Button>
        <h2 className="text-xl font-semibold text-zinc-200">Connect an AI agent</h2>
      </div>
      <p className="text-sm text-zinc-400">
        Let an AI agent, such as Claude Code, Codex, or Cursor, list, create, and edit your rules and collections over MCP. Agents can't run rules: you still start every fill from the popup or the floating button.
      </p>

      {error && (
        <p className="p-3 bg-red-500/10 border border-red-500/30 rounded-lg text-sm text-red-400" role="alert">{error}</p>
      )}
      {notice && (
        <p className="p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-lg text-sm text-emerald-400" role="status">{notice}</p>
      )}

      <Card>
        <div className="flex items-center justify-between gap-4">
          <h3 className="text-lg font-medium text-zinc-200">MCP server</h3>
          <Switch
            checked={settings?.enabled ?? false}
            label={settings?.enabled ? 'On' : 'Off'}
            title={settings?.enabled ? 'Turn the MCP server off' : 'Turn the MCP server on'}
            onChange={() => { if (settings && !busy) void update({ enabled: !settings.enabled }); }}
          />
        </div>
        <StatusLine status={status} />
        <form className="flex flex-wrap items-end gap-3 pt-4 border-t border-zinc-800" onSubmit={handleSavePort}>
          <Input
            label="Port"
            id="mcp-port"
            className="w-32"
            inputMode="numeric"
            value={port}
            disabled={!settings || busy}
            onChange={(event) => setPort(event.target.value)}
          />
          <Button variant="secondary" type="submit" disabled={!settings || busy || port === String(settings.port)}>
            Save port
          </Button>
        </form>
      </Card>

      {settings?.enabled && (
        <>
          <Card>
            <h3 className="text-lg font-medium text-zinc-200">Let your agent set it up</h3>
            <p className="text-sm text-zinc-400">
              {running
                ? 'Paste this prompt into Claude Code, Codex, or Cursor. The agent adds Slime to its own configuration.'
                : 'Paste this prompt into Claude Code, Codex, or Cursor. The agent runs the downloaded setup file and adds Slime to its own configuration. Keep this page open until it finishes. The setup file needs Node.js 20 or newer.'}
            </p>
            <div className="flex flex-wrap gap-3">
              <Button onClick={() => { void handleCopyPrompt(); }}>
                <Bot className="w-4 h-4" />
                {copyPromptLabel}
              </Button>
              <Button variant="secondary" onClick={() => setPromptOpen(!promptOpen)}>
                {promptOpen ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                {promptOpen ? 'Hide prompt' : 'View prompt'}
              </Button>
            </div>
            {promptOpen && <CodeBlock label="Prompt" onCopy={copyText}>{prompt}</CodeBlock>}
          </Card>

          <p className="text-sm font-medium text-zinc-400">Or set it up yourself</p>
          <Card>
            <h3 className="text-lg font-medium text-zinc-200">1. Install the helper</h3>
            <p className="text-sm text-zinc-400">
              Chrome can only start programs registered with it, so this is a one-time setup. It needs Node.js 20 or newer. Download the setup file, then run it in a terminal. Run it again after updating Slime.
            </p>
            <Button variant="secondary" className="w-fit" onClick={() => { void downloadSetup(); }}>
              <Download className="w-4 h-4" />
              Download setup file
            </Button>
            <CodeBlock label="Setup command" onCopy={copyText}>{setupCommand}</CodeBlock>
            <p className="text-xs text-zinc-500">
              If your browser saved the file somewhere else, use that path. Slime connects automatically while this page is open.
            </p>
          </Card>

          <Card>
            <h3 className="text-lg font-medium text-zinc-200">2. Add Slime to your agent</h3>
            <div className="flex flex-wrap gap-2" role="tablist" aria-label="Agent">
              {agents.map((agent) => (
                <Button
                  key={agent.name}
                  size="sm"
                  variant={agent.name === selectedAgent.name ? 'primary' : 'secondary'}
                  role="tab"
                  aria-selected={agent.name === selectedAgent.name}
                  onClick={() => setAgentTab(agent.name)}
                >
                  {agent.name}
                </Button>
              ))}
            </div>
            <p className="text-sm text-zinc-400">{selectedAgent.intro}</p>
            <CodeBlock label={`${selectedAgent.name} configuration`} onCopy={copyText}>{selectedAgent.config}</CodeBlock>
            <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-zinc-800">
              <p className="text-xs text-zinc-500">The access token works only on this computer. Regenerating it disconnects agents using the old token.</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" size="sm" disabled={!token} onClick={() => { void copyText(token, 'Token'); }}>
                  <Copy className="w-4 h-4" />
                  Copy token
                </Button>
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => { void update({ token: createMcpToken() }); }}>
                  <RefreshCw className="w-4 h-4" />
                  Regenerate token
                </Button>
              </div>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}

function StatusLine({ status }: { status: McpStatus }) {
  const [retrying, setRetrying] = useState(false);
  if (status.state === 'error') {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 p-3 bg-red-500/10 border border-red-500/30 rounded-lg text-sm text-red-400" role="alert">
        <span className="min-w-0 flex-1">{status.message}</span>
        <Button variant="secondary" size="sm" disabled={retrying} onClick={() => {
          setRetrying(true);
          void sendReconnect().finally(() => setRetrying(false));
        }}>Retry</Button>
      </div>
    );
  }
  const text = status.state === 'running' ? <>Running at <code className="font-mono text-zinc-300">{status.url}</code></>
    : status.state === 'starting' ? 'Starting…' : 'Off';
  return (
    <p className="flex items-center gap-2 text-sm text-zinc-400" role="status">
      <span className={cn('w-2 h-2 rounded-full', status.state === 'running' ? 'bg-emerald-500' : 'bg-zinc-600')} />
      {text}
    </p>
  );
}

interface CodeBlockProps {
  label: string;
  children: string;
  onCopy: (value: string, label: string) => Promise<void>;
}

function CodeBlock({ label, children, onCopy }: CodeBlockProps) {
  return (
    <div className="relative">
      <pre className="overflow-x-auto max-h-96 rounded-lg border border-zinc-700 bg-zinc-950 py-3 pl-3 pr-12 font-mono text-xs leading-5 text-zinc-300 whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</pre>
      <Button
        variant="ghost"
        size="icon-sm"
        className="absolute top-2 right-2"
        title={`Copy ${label.toLowerCase()}`}
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={() => { void onCopy(children, label); }}
      >
        <Copy className="w-4 h-4" />
      </Button>
    </div>
  );
}

interface PromptAgent {
  promptIntro?: string;
  config: string;
}

function agentSetupPrompt({ url, authorization, install, agents }: { url: string; authorization: string; install: boolean; agents: PromptAgent[] }) {
  const steps = [
    ...install ? [
      `Install the Slime MCP helper. I just downloaded its setup file, ${MCP_SETUP_FILE}, usually into my Downloads folder. If there are several copies, such as "slime-mcp-setup (1).mjs", use the newest one. Run it with Node.js 20 or newer: node <path to the file>. If Node.js 20 or newer isn't installed, stop and tell me.`,
      `Wait up to a minute for the server. Slime starts it automatically while its MCP settings page is open. It's ready when a POST request to ${url} without a token returns HTTP 401. If it doesn't, ask me to check the Slime MCP page for an error.`,
    ] : [],
    `Add the server to your own MCP configuration so it's available in every project. Replace any existing "slime" entry and keep the other servers.
   - Name: slime
   - Transport: Streamable HTTP
   - URL: ${url}
   - Header: Authorization: ${authorization}
${agents.map((agent) => `   ${agent.promptIntro}\n${agent.config.replace(/^/gm, '     ')}`).join('\n')}
   For any other client, use its own configuration format.`,
    'Tell me when it\'s done, and whether I need to restart you or start a new session before the Slime tools appear.',
  ];
  return `Connect yourself to Slime, a Chrome extension that fills web forms with saved rules, through its local MCP server. Do each step yourself, and only ask me if a step fails.\n\n${steps.map((step, index) => `${index + 1}. ${step}`).join('\n\n')}`;
}
