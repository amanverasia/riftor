export interface JsonSchema {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: readonly string[];
  [key: string]: unknown;
}

export function objSchema(
  properties: Record<string, JsonSchema & { optional?: boolean }>,
): JsonSchema {
  const cleanProps: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [key, schema] of Object.entries(properties)) {
    const { optional, ...rest } = schema;
    cleanProps[key] = rest;
    if (!optional) required.push(key);
  }
  return {
    type: "object",
    properties: cleanProps,
    ...(required.length > 0 ? { required } : {}),
  };
}

export function strSchema(description?: string, optional = false): JsonSchema & { optional: boolean } {
  return { type: "string", ...(description ? { description } : {}), optional };
}

export function enumSchema(
  values: readonly string[],
  description?: string,
  optional = false,
): JsonSchema & { optional: boolean } {
  return {
    type: "string",
    enum: [...values],
    ...(description ? { description } : {}),
    optional,
  };
}

export function arrSchema(
  items: JsonSchema,
  description?: string,
  optional = false,
): JsonSchema & { optional: boolean } {
  return {
    type: "array",
    items,
    ...(description ? { description } : {}),
    optional,
  };
}

export function boolSchema(description?: string, optional = false): JsonSchema & { optional: boolean } {
  return { type: "boolean", ...(description ? { description } : {}), optional };
}

export function numSchema(description?: string, optional = false): JsonSchema & { optional: boolean } {
  return { type: "number", ...(description ? { description } : {}), optional };
}
