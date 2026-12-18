import { ExportedFunction, PackageApiAnalysis, ParameterInfo } from '../analyzer/types';
import { JsonSchemaProperty, ToolInputSchema, McpToolDefinition } from './types';

function sanitizePart(str: string): string {
  return str
    .replace(/^@/, '')
    .replace(/[/\\.]/g, '_')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[-_]+|[-_]+$/g, '');
}

/**
 * Sanitizes and formats an export into a valid, deterministic MCP tool name.
 * Tool names must contain only alphanumeric characters, underscores, and hyphens (up to 64 chars).
 *
 * @param packageName Optional package name (e.g. "lodash", "@scope/toolkit").
 * @param exportName The exported function name.
 * @param entryPoint Optional package subpath (e.g. "." or "./utils").
 */
export function sanitizeToolName(
  packageName?: string,
  exportName: string = 'tool',
  entryPoint?: string
): string {
  const cleanExport = sanitizePart(exportName) || 'tool';
  const cleanEntry =
    entryPoint && entryPoint !== '.' ? sanitizePart(entryPoint.replace(/^\.\//, '')) : '';
  const cleanPackage = packageName ? sanitizePart(packageName) : '';

  const parts: string[] = [];
  if (cleanPackage) {
    parts.push(cleanPackage);
  }
  if (cleanEntry) {
    parts.push(cleanEntry);
  }
  parts.push(cleanExport === 'default' && cleanPackage ? 'default' : cleanExport);

  return parts.join('_').slice(0, 64);
}

/**
 * Maps an extracted TypeScript/JavaScript parameter type string into a conservative JSON Schema property.
 *
 * Supported conversions:
 * - string -> string
 * - number -> number
 * - boolean -> boolean
 * - arrays (T[], Array<T>) -> array (with nested items schema if T is recognized)
 * - object ({...}, Record<...>, object, Map<...>) -> object
 * - rest parameters (...args) -> array
 *
 * Unrecognized, uncertain, or unannotated types remain conservative (no fabricated types).
 */
export function mapTypeToJsonSchema(
  typeStr?: string,
  isRest?: boolean
): JsonSchemaProperty {
  const schema: JsonSchemaProperty = {};

  if (isRest) {
    schema.type = 'array';
    if (typeStr) {
      const cleaned = typeStr.trim();
      if (cleaned.endsWith('[]')) {
        const itemType = cleaned.slice(0, -2).trim();
        const itemSchema = mapTypeToJsonSchema(itemType);
        if (itemSchema.type) {
          schema.items = itemSchema;
        }
      } else if (/^Array<(.+)>$/i.test(cleaned)) {
        const match = cleaned.match(/^Array<(.+)>$/i);
        if (match) {
          const itemSchema = mapTypeToJsonSchema(match[1].trim());
          if (itemSchema.type) {
            schema.items = itemSchema;
          }
        }
      }
    }
    schema.description = 'Rest parameter (...args)';
    return schema;
  }

  if (!typeStr) {
    return schema;
  }

  const raw = typeStr.trim();
  const lower = raw.toLowerCase();

  // 1. Primitive types
  if (lower === 'string') {
    schema.type = 'string';
  } else if (lower === 'number') {
    schema.type = 'number';
  } else if (lower === 'boolean') {
    schema.type = 'boolean';
  }
  // 2. Arrays
  else if (raw.endsWith('[]')) {
    schema.type = 'array';
    const innerType = raw.slice(0, -2).trim();
    const itemSchema = mapTypeToJsonSchema(innerType);
    if (itemSchema.type) {
      schema.items = itemSchema;
    }
  } else if (/^Array<(.+)>$/i.test(raw)) {
    schema.type = 'array';
    const match = raw.match(/^Array<(.+)>$/i);
    if (match) {
      const itemSchema = mapTypeToJsonSchema(match[1].trim());
      if (itemSchema.type) {
        schema.items = itemSchema;
      }
    }
  } else if (lower === 'array') {
    schema.type = 'array';
  }
  // 3. Objects
  else if (
    lower === 'object' ||
    lower.startsWith('record<') ||
    (raw.startsWith('{') && raw.endsWith('}')) ||
    lower.startsWith('map<')
  ) {
    schema.type = 'object';
  }
  // 4. Unknown / custom / union types: leave type unset in JSON Schema

  return schema;
}

function buildParameterSchema(param: ParameterInfo): JsonSchemaProperty {
  const typeText = param.confidence === 'uncertain' ? undefined : param.typeText;
  const schema = mapTypeToJsonSchema(typeText, param.rest);

  if (param.description?.trim()) {
    schema.description = param.description.trim();
  }

  return schema;
}

function allocateUniqueToolName(baseName: string, usedNames: Set<string>): string {
  if (!usedNames.has(baseName)) {
    usedNames.add(baseName);
    return baseName;
  }

  let index = 2;
  while (true) {
    const suffix = `_${index}`;
    const candidate = `${baseName.slice(0, 64 - suffix.length)}${suffix}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
    index++;
  }
}

/**
 * Converts an analyzed exported function into an MCP tool definition.
 *
 * @param fn The discovered exported function from package analysis.
 * @param packageName The name of the containing package.
 * @returns McpToolDefinition for the exported function.
 */
export function buildToolDefinition(
  fn: ExportedFunction,
  packageName?: string
): McpToolDefinition {
  const name = sanitizeToolName(packageName, fn.exportName, fn.entryPoint);
  const displayName = fn.exportName === 'default' && fn.name !== 'default'
    ? fn.name
    : fn.exportName;
  const description =
    fn.description?.trim() ||
    `Tool generated for ${displayName}${packageName ? ` from ${packageName}` : ''}.`;

  const properties: Record<string, JsonSchemaProperty> = {};
  const required: string[] = [];

  for (let i = 0; i < fn.parameters.length; i++) {
    const param = fn.parameters[i];
    properties[param.name] = buildParameterSchema(param);

    const optionalInOverload = Boolean(
      fn.overloads?.some(
        (ov) =>
          ov.parameters.length <= i ||
          ov.parameters[i]?.optional ||
          ov.parameters[i]?.rest
      )
    );

    // Rest parameters and parameters omitted/optional in any overload are not required.
    if (!param.optional && !param.rest && !optionalInOverload) {
      required.push(param.name);
    }
  }

  const inputSchema: ToolInputSchema = {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };

  return {
    name,
    description,
    inputSchema,
  };
}

/**
 * Converts a list of analyzed exported functions into MCP tool definitions
 * with deterministic collision-free names.
 *
 * @param functions List of analyzed exported functions.
 * @param packageName The name of the containing package.
 * @returns Array of MCP tool definitions.
 */
export function buildToolDefinitions(
  functions: ExportedFunction[],
  packageName?: string
): McpToolDefinition[] {
  const usedNames = new Set<string>();
  const tools: McpToolDefinition[] = [];

  for (const fn of functions) {
    const tool = buildToolDefinition(fn, packageName);
    tool.name = allocateUniqueToolName(tool.name, usedNames);
    tools.push(tool);
  }

  return tools;
}

/**
 * Converts a full PackageApiAnalysis into MCP tool definitions from callable
 * exported functions across all entry points (excluding non-callable values and classes).
 *
 * @param analysis The completed package API analysis.
 * @returns Array of MCP tool definitions.
 */
export function buildPackageTools(analysis: PackageApiAnalysis): McpToolDefinition[] {
  const functions = analysis.entryPoints.flatMap((ep) => ep.functions);
  return buildToolDefinitions(functions, analysis.packageName);
}
