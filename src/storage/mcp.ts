import { z } from 'zod';
import type { McpReconnectMessage, McpSettings, McpStatus } from '@/shared/types';
import { MCP_SETTINGS_KEY, MCP_STATUS_KEY } from '@/shared/config';
import { MCP_DEFAULT_PORT } from '@/shared/mcp-protocol';

const PortSchema = z.int().min(1024).max(65535);

const McpSettingsSchema = z.object({
  enabled: z.boolean().catch(false),
  port: PortSchema.catch(MCP_DEFAULT_PORT),
  token: z.string().catch(''),
});

function parseSettings(stored: unknown): McpSettings {
  return McpSettingsSchema.parse(stored ?? {});
}

function parseStatus(stored: unknown): McpStatus {
  return (stored as McpStatus | undefined) ?? { state: 'off' };
}

export function isValidMcpPort(value: number): boolean {
  return PortSchema.safeParse(value).success;
}

export function createMcpToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

export async function getMcpSettings(): Promise<McpSettings> {
  const result = await chrome.storage.local.get(MCP_SETTINGS_KEY);
  return parseSettings(result[MCP_SETTINGS_KEY]);
}

// Saving always leaves a token in place, so the endpoint is never unauthenticated.
export async function updateMcpSettings(update: Partial<McpSettings>): Promise<McpSettings> {
  return navigator.locks.request(MCP_SETTINGS_KEY, async () => {
    const next = { ...(await getMcpSettings()), ...update };
    if (!isValidMcpPort(next.port)) throw new Error('Use a port from 1024 to 65535.');
    if (!next.token) next.token = createMcpToken();
    await chrome.storage.local.set({ [MCP_SETTINGS_KEY]: next });
    return next;
  });
}

export async function getMcpStatus(): Promise<McpStatus> {
  const result = await chrome.storage.session.get(MCP_STATUS_KEY);
  return parseStatus(result[MCP_STATUS_KEY]);
}

export async function saveMcpStatus(status: McpStatus): Promise<void> {
  await chrome.storage.session.set({ [MCP_STATUS_KEY]: status });
}

// Call the handlers when settings or status change in any extension context
export function subscribeToMcp(handlers: {
  onSettings?: (settings: McpSettings) => void;
  onStatus?: (status: McpStatus) => void;
}): () => void {
  function handleChange(changes: Record<string, chrome.storage.StorageChange>, area: string) {
    if (area === 'local' && MCP_SETTINGS_KEY in changes) {
      handlers.onSettings?.(parseSettings(changes[MCP_SETTINGS_KEY].newValue));
    }
    if (area === 'session' && MCP_STATUS_KEY in changes) {
      handlers.onStatus?.(parseStatus(changes[MCP_STATUS_KEY].newValue));
    }
  }
  chrome.storage.onChanged.addListener(handleChange);
  return () => chrome.storage.onChanged.removeListener(handleChange);
}

// Ask the service worker to start the MCP server again
export async function requestMcpReconnect(quiet = false): Promise<void> {
  const message: McpReconnectMessage = { type: 'MCP_RECONNECT', quiet };
  await chrome.runtime.sendMessage(message);
}
