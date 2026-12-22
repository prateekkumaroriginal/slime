import type { ExtensionToHostMessage, HostToExtensionMessage } from '@/shared/mcp-protocol';
import type { McpStatus } from '@/shared/types';
import { callMcpTool, MCP_INSTRUCTIONS, MCP_TOOLS } from '@/lib/mcp-tools';
import { createChunkAssembler, MCP_BRIDGE_PROTOCOL, MCP_HOST_NAME } from '@/shared/mcp-protocol';
import { getMcpSettings, saveMcpStatus, subscribeToMcp } from '@/storage/mcp';

const SETUP_HINT =
  'Download and run the setup file shown on this page. Slime connects automatically while this page is open.';

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Connects to the native MCP helper while MCP is enabled and answers its tool calls.
// Returns a function that connects again, such as after the helper is installed.
export function startMcpBridge(): (quiet?: boolean) => Promise<void> {
  let host: chrome.runtime.Port | null = null;
  let queue: Promise<void> = Promise.resolve();

  function stop() {
    const current = host;
    host = null;
    current?.disconnect();
  }

  // A quiet attempt keeps the current error visible instead of flashing Starting while the page polls for setup.
  async function connect(quiet: boolean) {
    stop();
    const settings = await getMcpSettings();
    if (!settings.enabled || !settings.token) return saveMcpStatus({ state: 'off' });
    if (!quiet) await saveMcpStatus({ state: 'starting' });

    let port: chrome.runtime.Port;
    try {
      // The open native port also keeps this worker alive while MCP is enabled.
      port = chrome.runtime.connectNative(MCP_HOST_NAME);
    } catch (error) {
      return saveMcpStatus({
        state: 'error',
        message: `${toMessage(error)} ${SETUP_HINT}`,
        setupNeeded: true,
      });
    }
    host = port;
    const assemble = createChunkAssembler();

    function post(message: ExtensionToHostMessage) {
      if (host === port) port.postMessage(message);
    }

    function fail(status: Extract<McpStatus, { state: 'error' }>) {
      if (host !== port) return;
      stop();
      void saveMcpStatus(status);
    }

    port.onDisconnect.addListener(() => {
      const reason = chrome.runtime.lastError?.message ?? 'The MCP helper stopped.';
      const setupNeeded = /not found|forbidden/i.test(reason);
      fail({
        state: 'error',
        message: setupNeeded
          ? `Chrome could not start the Slime MCP helper (${reason}) ${SETUP_HINT}`
          : reason,
        setupNeeded,
      });
    });

    port.onMessage.addListener((raw: HostToExtensionMessage) => {
      const message = (raw.type === 'chunk' ? assemble(raw) : raw) as
        | HostToExtensionMessage
        | undefined;
      if (!message) return;
      if (message.type === 'status') {
        if (message.protocol !== MCP_BRIDGE_PROTOCOL) {
          fail({
            state: 'error',
            message: `The installed MCP helper does not match this version of Slime. ${SETUP_HINT}`,
            setupNeeded: true,
          });
        } else if (message.state === 'error') {
          fail({ state: 'error', message: message.message });
        } else if (host === port) {
          void saveMcpStatus({ state: 'running', url: message.url });
        }
      } else if (message.type === 'call') {
        void callMcpTool(message.name, message.arguments).then((result) =>
          post({ type: 'result', id: message.id, result })
        );
      }
    });

    post({
      type: 'start',
      protocol: MCP_BRIDGE_PROTOCOL,
      port: settings.port,
      token: settings.token,
      version: chrome.runtime.getManifest().version,
      instructions: MCP_INSTRUCTIONS,
      tools: MCP_TOOLS,
    });
  }

  function reconnect(quiet = false): Promise<void> {
    queue = queue
      .then(() => connect(quiet))
      .catch((error: unknown) => {
        console.error('[Slime] Failed to start the MCP helper:', error);
        return saveMcpStatus({ state: 'error', message: toMessage(error) });
      });
    return queue;
  }

  subscribeToMcp({ onSettings: () => void reconnect() });
  void reconnect();
  return reconnect;
}
