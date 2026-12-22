import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ArrowLeft, Bot, Check, Copy, Download, Eye, EyeOff, RefreshCw } from 'lucide-react';
import type { McpSettings, McpStatus } from '@/shared/types';
import { Button, Card, Input, Switch } from '@/components';
import { cn } from '@/lib/cn';
import { createMcpSetupScript, MCP_SETUP_FILE } from '@/shared/mcp-protocol';
import {
  createMcpToken,
  getMcpSettings,
  getMcpStatus,
  isValidMcpPort,
  requestMcpReconnect,
  subscribeToMcp,
  updateMcpSettings,
} from '@/storage/mcp';

const SETUP_RETRY_MS = 2000;

interface AgentConfigProps {
  onBack: () => void;
}

export default function AgentConfig({ onBack }: AgentConfigProps) {
  const [settings, setSettings] = useState<McpSettings | null>(null);
  const [status, setStatus] = useState<McpStatus>({ state: 'off' });
  const [port, setPort] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [isWindows, setIsWindows] = useState(false);
  const [isPromptOpen, setIsPromptOpen] = useState(false);
  const [agentName, setAgentName] = useState('Claude Code');

  useEffect(() => {
    async function loadData() {
      try {
        const [loadedSettings, loadedStatus, platform] = await Promise.all([
          getMcpSettings(),
          getMcpStatus(),
          chrome.runtime.getPlatformInfo(),
        ]);
        setSettings(loadedSettings);
        setPort(String(loadedSettings.port));
        setStatus(loadedStatus);
        setIsWindows(platform.os === 'win');
      } catch {
        setError('Could not load agent settings. Reopen this page to try again.');
      }
    }

    loadData();
    return subscribeToMcp({
      onSettings: (next) => {
        setSettings(next);
        setPort(String(next.port));
      },
      onStatus: setStatus,
    });
  }, []);

  // While the helper is missing, keep checking so setup run in a terminal (or by an agent) connects by itself
  const isSetupNeeded = status.state === 'error' && status.setupNeeded === true;
  useEffect(() => {
    if (!isSetupNeeded) return;
    const timer = setInterval(() => void requestMcpReconnect(true), SETUP_RETRY_MS);
    return () => clearInterval(timer);
  }, [isSetupNeeded]);

  async function saveSettings(update: Partial<McpSettings>) {
    setSaving(true);
    setError('');
    try {
      setSettings(await updateMcpSettings(update));
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Could not save agent settings.');
    } finally {
      setSaving(false);
    }
  }

  function handleSavePort(event: FormEvent) {
    event.preventDefault();
    const value = Number(port);
    if (!isValidMcpPort(value)) {
      setError('Use a port from 1024 to 65535.');
      return;
    }
    void saveSettings({ port: value });
  }

  async function handleDownloadSetup() {
    setError('');
    try {
      const [installer, host] = await Promise.all(
        ['mcp/install.mjs', 'mcp/host.mjs'].map(async (path) => {
          const response = await fetch(chrome.runtime.getURL(path));
          return response.text();
        })
      );
      const script = createMcpSetupScript(installer, { extensionId: chrome.runtime.id, host });
      const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = MCP_SETUP_FILE;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch {
      setError('This Slime build does not include the MCP helper. Download a release or run pnpm build.');
    }
  }

  if (!settings) {
    return error ? (
      <ErrorMessage>{error}</ErrorMessage>
    ) : (
      <div className="flex items-center justify-center py-16">
        <div className="w-8 h-8 border-2 border-emerald-400 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  const isRunning = status.state === 'running';
  const url = isRunning ? status.url : `http://127.0.0.1:${settings.port}/mcp`;
  const authorization = `Bearer ${settings.token}`;
  const agents = getAgentConfigs(url, authorization);
  const agent = agents.find((item) => item.name === agentName) ?? agents[0];
  const prompt = getSetupPrompt({ url, authorization, agents, needsInstall: !isRunning });
  const setupCommand = isWindows
    ? `node "$HOME\\Downloads\\${MCP_SETUP_FILE}"`
    : `node ~/Downloads/${MCP_SETUP_FILE}`;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon" onClick={onBack} title="Back to Rules">
          <ArrowLeft className="w-5 h-5" />
        </Button>
        <h2 className="text-xl font-semibold text-zinc-200">Agents</h2>
      </div>

      <p className="text-sm text-zinc-400">
        Let an AI agent, such as Claude Code, Codex, or Cursor, create and manage your rules. Agents can
        read everything in your rules, including saved passwords. Their changes are saved immediately.
      </p>

      {error && <ErrorMessage>{error}</ErrorMessage>}

      <Card>
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-medium text-zinc-200">MCP Server</h3>
          <Switch
            checked={settings.enabled}
            onChange={() => void saveSettings({ enabled: !settings.enabled })}
            title={settings.enabled ? 'Turn off MCP server' : 'Turn on MCP server'}
          />
        </div>
        <StatusLine status={status} />
        <form onSubmit={handleSavePort} className="flex items-end gap-3 pt-4 border-t border-zinc-700">
          <Input
            label="Port"
            inputMode="numeric"
            value={port}
            onChange={(e) => setPort(e.target.value)}
          />
          <Button
            type="submit"
            variant="secondary"
            className="h-10"
            disabled={saving || port === String(settings.port)}
          >
            Save Port
          </Button>
        </form>
      </Card>

      {settings.enabled && (
        <>
          <Card>
            <h3 className="text-lg font-medium text-zinc-200">Let your agent set it up</h3>
            <p className="text-sm text-zinc-500">
              {isRunning
                ? 'Paste this prompt into Claude Code, Codex, or Cursor. The agent adds Slime to its own configuration.'
                : 'Paste this prompt into Claude Code, Codex, or Cursor. The agent runs the downloaded setup file and adds Slime to its own configuration. Keep this page open until it finishes. The setup file needs Node.js 20 or newer.'}
            </p>
            <div className="flex flex-wrap gap-2">
              <CopyButton
                text={prompt}
                variant="primary"
                onCopy={isRunning ? undefined : () => void handleDownloadSetup()}
              >
                {isRunning ? 'Copy Prompt' : 'Copy Prompt and Download Setup File'}
              </CopyButton>
              <Button variant="ghost" onClick={() => setIsPromptOpen(!isPromptOpen)}>
                {isPromptOpen ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                {isPromptOpen ? 'Hide Prompt' : 'View Prompt'}
              </Button>
            </div>
            {isPromptOpen && <CodeBlock>{prompt}</CodeBlock>}
          </Card>

          <h3 className="text-sm font-medium text-zinc-400">Or set it up yourself</h3>

          <Card>
            <h3 className="text-lg font-medium text-zinc-200">1. Install the helper</h3>
            <p className="text-sm text-zinc-500">
              Chrome only starts programs registered with it, so install the helper once. It needs Node.js
              20 or newer. Download the setup file and run it in a terminal. Do this again after updating
              Slime.
            </p>
            <div className="flex">
              <DownloadButton onClick={handleDownloadSetup} />
            </div>
            <CodeBlock>{setupCommand}</CodeBlock>
            <p className="text-xs text-zinc-500">
              Use a different path if your browser saved the file somewhere else. Slime connects by itself
              while this page is open.
            </p>
          </Card>

          <Card>
            <h3 className="text-lg font-medium text-zinc-200">2. Add Slime to your agent</h3>
            <div className="flex flex-wrap gap-2">
              {agents.map(({ name }) => (
                <Button
                  key={name}
                  size="sm"
                  variant={name === agent.name ? 'primary' : 'secondary'}
                  aria-pressed={name === agent.name}
                  onClick={() => setAgentName(name)}
                  className="text-sm"
                >
                  {name}
                </Button>
              ))}
            </div>
            <p className="text-sm text-zinc-500">{agent.instructions}</p>
            <CodeBlock>{agent.config}</CodeBlock>
            <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-zinc-700">
              <p className="text-xs text-zinc-500">
                The access token works only on this computer. Regenerating it disconnects agents that use
                the old one.
              </p>
              <Button
                variant="secondary"
                disabled={saving}
                onClick={() => void saveSettings({ token: createMcpToken() })}
              >
                <RefreshCw className="w-4 h-4" />
                Regenerate Token
              </Button>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}

function ErrorMessage({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="px-4 py-3 text-sm text-red-400 bg-red-500/10 border border-red-500/40 rounded-lg"
    >
      {children}
    </p>
  );
}

function StatusLine({ status }: { status: McpStatus }) {
  if (status.state === 'error') {
    return (
      <div className="flex items-center gap-3">
        <div className="flex-1 min-w-0">
          <ErrorMessage>{status.message}</ErrorMessage>
        </div>
        <Button variant="secondary" onClick={() => void requestMcpReconnect()}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <p role="status" className="flex items-center gap-2 text-sm text-zinc-400">
      <span
        className={cn(
          'w-2 h-2 rounded-full',
          status.state === 'running' ? 'bg-emerald-500' : 'bg-zinc-600'
        )}
      />
      {status.state === 'running' && (
        <span>
          Running at <code className="font-mono text-zinc-300">{status.url}</code>
        </span>
      )}
      {status.state === 'starting' && 'Starting…'}
      {status.state === 'off' && 'Off'}
    </p>
  );
}

function DownloadButton({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="secondary" onClick={onClick}>
      <Download className="w-4 h-4" />
      Download Setup File
    </Button>
  );
}

interface CopyButtonProps {
  text: string;
  variant: 'primary' | 'ghost';
  onCopy?: () => void;
  children?: ReactNode;
}

function CopyButton({ text, variant, onCopy, children }: CopyButtonProps) {
  const [isCopied, setIsCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setIsCopied(true);
      setTimeout(() => setIsCopied(false), 2000);
      onCopy?.();
    } catch {
      alert('Could not copy. Select the text and copy it manually.');
    }
  }

  const Icon = isCopied ? Check : children ? Bot : Copy;
  return (
    <Button
      variant={variant}
      size={children ? 'md' : 'icon-sm'}
      title={isCopied ? 'Copied' : 'Copy'}
      onClick={handleCopy}
    >
      <Icon className="w-4 h-4" />
      {children && (isCopied ? 'Copied' : children)}
    </Button>
  );
}

function CodeBlock({ children }: { children: string }) {
  return (
    <div className="relative">
      <pre className="max-h-96 overflow-y-auto py-3 pl-4 pr-12 text-xs leading-5 font-mono text-zinc-300 whitespace-pre-wrap wrap-anywhere bg-zinc-950 border border-zinc-700 rounded-lg">
        {children}
      </pre>
      <div className="absolute top-1.5 right-3">
        <CopyButton text={children} variant="ghost" />
      </div>
    </div>
  );
}

interface AgentSetup {
  name: string;
  instructions: string;
  config: string;
  prompt?: string; // How the setup prompt introduces this configuration
}

function getAgentConfigs(url: string, authorization: string): AgentSetup[] {
  const headers = { Authorization: authorization };
  return [
    {
      name: 'Claude Code',
      instructions: 'Run this in a terminal. It adds Slime for all your projects.',
      config: `claude mcp add --transport http --scope user slime ${url} --header "Authorization: ${authorization}"`,
      prompt: 'If you are Claude Code, run:',
    },
    {
      name: 'Codex',
      instructions: 'Add this to ~/.codex/config.toml. The Codex CLI and IDE extension both read it.',
      config: `[mcp_servers.slime]\nurl = "${url}"\nhttp_headers = { Authorization = "${authorization}" }`,
      prompt: 'If you are Codex, add this to ~/.codex/config.toml:',
    },
    {
      name: 'Cursor',
      instructions:
        'Add this to ~/.cursor/mcp.json. If the file already lists servers, add slime next to them.',
      config: JSON.stringify({ mcpServers: { slime: { url, headers } } }, null, 2),
      prompt: 'If you are Cursor, merge this into ~/.cursor/mcp.json:',
    },
    {
      name: 'Other',
      instructions:
        "Most clients that support Streamable HTTP servers accept this. Check your client's documentation for where it goes.",
      config: JSON.stringify({ mcpServers: { slime: { type: 'http', url, headers } } }, null, 2),
    },
  ];
}

interface SetupPromptOptions {
  url: string;
  authorization: string;
  agents: AgentSetup[];
  needsInstall: boolean;
}

function getSetupPrompt({ url, authorization, agents, needsInstall }: SetupPromptOptions): string {
  const installSteps = [
    `Install the Slime MCP helper. I just downloaded its setup file, ${MCP_SETUP_FILE}, usually into my Downloads folder. If there are several copies, such as "slime-mcp-setup (1).mjs", use the newest one. Run it with Node.js 20 or newer: node <path to the file>. If Node.js 20 or newer isn't installed, stop and tell me.`,
    `Wait up to a minute for the server. Slime starts it automatically while its Agents settings page is open. It's ready when a POST request to ${url} without a token returns HTTP 401. If it doesn't, ask me to check the Slime Agents page for an error.`,
  ];
  const configs = agents
    .filter((agent) => agent.prompt)
    .map((agent) => `   ${agent.prompt}\n${agent.config.replace(/^/gm, '     ')}`)
    .join('\n');
  const steps = [
    ...(needsInstall ? installSteps : []),
    `Add the server to your own MCP configuration so it's available in every project. Replace any existing "slime" entry and keep the other servers.
   - Name: slime
   - Transport: Streamable HTTP
   - URL: ${url}
   - Header: Authorization: ${authorization}
${configs}
   For any other client, use its own configuration format.`,
    "Tell me when it's done, and whether I need to restart you or start a new session before the Slime tools appear.",
  ];
  const list = steps.map((step, index) => `${index + 1}. ${step}`).join('\n\n');
  return `Connect yourself to Slime, a Chrome extension that fills web forms from saved rules, through its local MCP server. Do each step yourself, and only ask me if a step fails.\n\n${list}`;
}
