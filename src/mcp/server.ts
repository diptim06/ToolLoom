import { Readable, Writable } from 'stream';
import {
  JsonRpcRequest,
  JsonRpcResponse,
  McpInitializeResult,
  McpToolCallResult,
} from './types';
import { ToolRegistry, executeToolCall } from './execution';

/**
 * Standard protocol version supported by this MCP server.
 */
export const SUPPORTED_MCP_PROTOCOL_VERSION = '2024-11-05';

/**
 * Transport interface for Model Context Protocol messaging.
 */
export interface McpTransport {
  start(onMessage: (message: string) => Promise<void> | void): Promise<void> | void;
  send(message: string): Promise<void> | void;
  close(): Promise<void> | void;
}

/**
 * In-memory transport for testing and direct in-process MCP client communication.
 */
export class InMemoryMcpTransport implements McpTransport {
  private serverReceiver?: (message: string) => Promise<void> | void;
  private clientReceiver?: (message: string) => void;
  private pendingRequests = new Map<string | number, (response: JsonRpcResponse) => void>();
  private closed = false;

  start(onMessage: (message: string) => Promise<void> | void): void {
    this.serverReceiver = onMessage;
  }

  send(message: string): void {
    if (this.closed) return;
    try {
      const parsed = JSON.parse(message) as JsonRpcResponse;
      if (parsed.id !== undefined && parsed.id !== null) {
        const resolver = this.pendingRequests.get(parsed.id);
        if (resolver) {
          this.pendingRequests.delete(parsed.id);
          resolver(parsed);
          return;
        }
      }
    } catch {
      // Non-JSON or notification
    }
    this.clientReceiver?.(message);
  }

  close(): void {
    this.closed = true;
    this.serverReceiver = undefined;
    this.clientReceiver = undefined;
    this.pendingRequests.clear();
  }

  /**
   * Simulates a client sending a request and awaiting the JSON-RPC response.
   */
  async clientRequest(
    method: string,
    params?: Record<string, unknown>,
    id: string | number = Date.now() + Math.random()
  ): Promise<JsonRpcResponse> {
    if (!this.serverReceiver) {
      throw new Error('Server transport is not started.');
    }

    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    return new Promise((resolve) => {
      this.pendingRequests.set(id, resolve);
      Promise.resolve(this.serverReceiver!(JSON.stringify(request))).catch((err) => {
        this.pendingRequests.delete(id);
        resolve({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: String(err) },
        });
      });
    });
  }

  /**
   * Simulates a client sending a notification (no response expected).
   */
  async clientNotify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (!this.serverReceiver) {
      throw new Error('Server transport is not started.');
    }
    const notification: JsonRpcRequest = {
      jsonrpc: '2.0',
      method,
      params,
    };
    await Promise.resolve(this.serverReceiver(JSON.stringify(notification)));
  }
}

/**
 * Standard I/O transport using newline-delimited JSON-RPC messages (e.g. process.stdin/stdout).
 * Conforms to the MCP stdio transport specification.
 * Diagnostic output MUST be sent to stderr; stdout is reserved exclusively for JSON-RPC messages.
 */
export class StdioMcpTransport implements McpTransport {
  private stdin: Readable;
  private stdout: Writable;
  private buffer = '';
  private onMessageCallback?: (message: string) => Promise<void> | void;
  private closed = false;

  constructor(stdin: Readable = process.stdin, stdout: Writable = process.stdout) {
    this.stdin = stdin;
    this.stdout = stdout;
  }

  start(onMessage: (message: string) => Promise<void> | void): void {
    this.closed = false;
    this.onMessageCallback = onMessage;

    if (typeof this.stdin.setEncoding === 'function') {
      this.stdin.setEncoding('utf8');
    }

    const onData = (chunk: string | Buffer) => {
      if (this.closed) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.buffer += text;
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && this.onMessageCallback) {
          Promise.resolve(this.onMessageCallback(trimmed)).catch((err) => {
            // Diagnostic logs MUST go to stderr, never stdout
            process.stderr.write(`[Toolloom Stdio Transport Error] ${err instanceof Error ? err.message : String(err)}\n`);
          });
        }
      }
    };

    const onEnd = () => {
      this.close();
    };

    this.stdin.on('data', onData);
    this.stdin.once('end', onEnd);
  }

  send(message: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed || this.stdout.destroyed || (this.stdout as { writableEnded?: boolean }).writableEnded) {
        resolve();
        return;
      }
      this.stdout.write(message + '\n', 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stdin.removeAllListeners('data');
    this.stdin.removeAllListeners('end');
    this.onMessageCallback = undefined;
    this.buffer = '';
  }
}

export interface McpServerOptions {
  registry?: ToolRegistry;
  serverInfo?: {
    name: string;
    version: string;
  };
}

/**
 * Model Context Protocol (MCP) Server for Toolloom.
 *
 * Exposes registered package tools to MCP clients via standard JSON-RPC 2.0.
 *
 * SAFETY BOUNDARY NOTE:
 * Package execution currently uses require() in Toolloom's process and is NOT sandboxed.
 */
export class McpServer {
  private running = false;
  private initialized = false;
  private transport?: McpTransport;
  private registry: ToolRegistry;
  private serverInfo: { name: string; version: string };

  constructor(options: McpServerOptions = {}) {
    this.registry = options.registry || new ToolRegistry();
    this.serverInfo = options.serverInfo || {
      name: 'toolloom-mcp-server',
      version: '0.0.1',
    };
  }

  /**
   * Returns the underlying tool registry.
   */
  getRegistry(): ToolRegistry {
    return this.registry;
  }

  /**
   * Starts the MCP server on the provided transport.
   * Throws if the server is already active.
   */
  async start(transport: McpTransport): Promise<void> {
    if (this.running) {
      throw new Error('MCP server is already running.');
    }
    this.transport = transport;
    this.running = true;
    this.initialized = false;

    await this.transport.start((rawMessage) => this.handleMessage(rawMessage));
  }

  /**
   * Stops the server and releases transport resources.
   */
  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.initialized = false;
    if (this.transport) {
      await this.transport.close();
      this.transport = undefined;
    }
  }

  /**
   * Checks whether the server is currently running.
   */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * Handles an incoming JSON-RPC raw message string.
   */
  async handleMessage(rawMessage: string): Promise<void> {
    if (!this.running || !this.transport) {
      return;
    }

    let request: JsonRpcRequest;
    try {
      request = JSON.parse(rawMessage);
    } catch {
      await this.sendResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: Invalid JSON.' },
      });
      return;
    }

    if (
      !request ||
      typeof request !== 'object' ||
      request.jsonrpc !== '2.0' ||
      typeof request.method !== 'string'
    ) {
      await this.sendResponse({
        jsonrpc: '2.0',
        id: request?.id ?? null,
        error: { code: -32600, message: 'Invalid Request: Not a valid JSON-RPC 2.0 object.' },
      });
      return;
    }

    const isNotification = request.id === undefined || request.id === null;

    try {
      switch (request.method) {
        // Protocol initialization handshake
        case 'initialize': {
          const initResult: McpInitializeResult = {
            protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: {
                listChanged: true,
              },
            },
            serverInfo: this.serverInfo,
          };
          this.initialized = true;
          await this.sendResponse({
            jsonrpc: '2.0',
            id: request.id!,
            result: initResult,
          });
          break;
        }

        // Initialization acknowledgment
        case 'notifications/initialized': {
          this.initialized = true;
          break;
        }

        // Connection keepalive / health check
        case 'ping': {
          if (!isNotification) {
            await this.sendResponse({
              jsonrpc: '2.0',
              id: request.id!,
              result: {},
            });
          }
          break;
        }

        // List registered tools
        case 'tools/list': {
          const tools = this.registry.getAll().map((t) => t.toolDefinition);
          if (!isNotification) {
            await this.sendResponse({
              jsonrpc: '2.0',
              id: request.id!,
              result: { tools },
            });
          }
          break;
        }

        // Execute a tool call
        case 'tools/call': {
          if (
            request.params !== undefined &&
            (typeof request.params !== 'object' ||
              Array.isArray(request.params) ||
              request.params === null)
          ) {
            if (!isNotification) {
              await this.sendResponse({
                jsonrpc: '2.0',
                id: request.id!,
                error: {
                  code: -32602,
                  message: 'Invalid params: "params" must be a JSON object.',
                },
              });
            }
            break;
          }

          const params = (request.params ?? {}) as Record<string, unknown>;
          const toolName = typeof params.name === 'string' ? params.name : '';

          if (
            params.arguments !== undefined &&
            (typeof params.arguments !== 'object' ||
              Array.isArray(params.arguments) ||
              params.arguments === null)
          ) {
            if (!isNotification) {
              await this.sendResponse({
                jsonrpc: '2.0',
                id: request.id!,
                error: {
                  code: -32602,
                  message: 'Invalid params: "arguments" must be a JSON object.',
                },
              });
            }
            break;
          }

          const args = (params.arguments ?? {}) as Record<string, unknown>;

          const toolResult: McpToolCallResult = await executeToolCall(
            { name: toolName, arguments: args },
            this.registry
          );

          if (!isNotification) {
            await this.sendResponse({
              jsonrpc: '2.0',
              id: request.id!,
              result: toolResult,
            });
          }
          break;
        }

        // Unknown method
        default: {
          if (!isNotification) {
            await this.sendResponse({
              jsonrpc: '2.0',
              id: request.id!,
              error: {
                code: -32601,
                message: `Method not found: "${request.method}".`,
              },
            });
          }
          break;
        }
      }
    } catch (err: unknown) {
      if (!isNotification) {
        const message = err instanceof Error ? err.message : String(err);
        await this.sendResponse({
          jsonrpc: '2.0',
          id: request.id!,
          error: { code: -32603, message: `Internal error: ${message}` },
        });
      }
    }
  }

  private async sendResponse(response: JsonRpcResponse): Promise<void> {
    if (this.transport && this.running) {
      await this.transport.send(JSON.stringify(response));
    }
  }
}
