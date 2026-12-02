/**
 * Model Context Protocol (MCP) tool definition, execution, and protocol contracts.
 * Matches the official MCP specification without requiring an external dependency.
 */

/**
 * JSON Schema property definition for tool parameter input validation.
 */
export interface JsonSchemaProperty {
  type?: string | string[];
  description?: string;
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  enum?: (string | number | boolean)[];
  [key: string]: unknown;
}

/**
 * MCP-compatible Tool input schema.
 */
export interface ToolInputSchema {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
  [key: string]: unknown;
}

/**
 * MCP-compatible Tool definition adhering to the Model Context Protocol specification.
 */
export interface McpToolDefinition {
  /** Deterministic and safe tool identifier (alphanumeric, underscores, hyphens). */
  name: string;
  /** Human- and AI-readable description of what the tool does. */
  description: string;
  /** JSON Schema defining the input arguments expected by the tool. */
  inputSchema: ToolInputSchema;
}

/**
 * MCP Tool execution request payload.
 */
export interface McpToolCallRequest {
  /** The registered tool identifier. */
  name: string;
  /** Dictionary of named arguments matching the tool's inputSchema. */
  arguments?: Record<string, unknown>;
}

/**
 * MCP content item in a tool call response.
 */
export interface McpContentItem {
  type: 'text';
  text: string;
}

/**
 * MCP-compatible Tool execution result.
 */
export interface McpToolCallResult {
  content: McpContentItem[];
  isError?: boolean;
}

/**
 * JSON-RPC 2.0 Request message.
 */
export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * JSON-RPC 2.0 Error object.
 */
export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

/**
 * JSON-RPC 2.0 Response message.
 */
export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

/**
 * MCP Server capabilities announced during initialization.
 */
export interface McpServerCapabilities {
  tools?: {
    listChanged?: boolean;
  };
  [key: string]: unknown;
}

/**
 * MCP Server initialization result payload.
 */
export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: McpServerCapabilities;
  serverInfo: {
    name: string;
    version: string;
  };
}
