// A small client that knows only the served OpenAPI document (#3234). It reads the paths,
// the parameters and the schemas at run time, so a route or a field that the document
// does not give cannot be called or read here.
import assert from 'node:assert/strict';

// The subset of JSON Schema that the document uses.
export function matches(value, schema) {
  if ('const' in schema) return value === schema.const;
  if (schema.enum) return schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value));
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const wanted = [schema.type].flat().filter(Boolean);
  if (wanted.length && !wanted.includes(kind) && !(kind === 'number' && wanted.includes('integer') && Number.isInteger(value))) return false;
  if (kind === 'string') {
    return (!schema.pattern || new RegExp(schema.pattern).test(value)) && !(value.length > schema.maxLength);
  }
  if (kind === 'array') return !schema.items || value.every(item => matches(item, schema.items));
  if (kind === 'object') {
    if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
    return Object.entries(value).every(([key, item]) => Object.hasOwn(schema.properties ?? {}, key)
      ? matches(item, schema.properties[key]) : schema.additionalProperties !== false);
  }
  return true;
}

// Give one function for each operationId of the document at `base`.
export async function openapiClient(base, token) {
  const document = await (await fetch(base + '/api/v1/openapi.json')).json();
  const operations = {};
  for (const [path, item] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      operations[operation.operationId] = async ({ path: values = {}, body, headers = {} } = {}) => {
        const url = base + path.replace(/\{(\w+)\}/g, (_, name) => encodeURIComponent(values[name] ?? assert.fail('No value for ' + name)));
        const schema = operation.requestBody?.content['application/json'].schema;
        if (schema) assert.ok(matches(body, schema), 'The request does not fit the schema of ' + operation.operationId);
        for (const parameter of operation.parameters.filter(item => item.in === 'header' && item.required)) {
          assert.ok(headers[parameter.name], 'No value for the header ' + parameter.name);
        }
        const response = await fetch(url, { method: method.toUpperCase(),
          headers: { ...(operation.security.length && token && { authorization: 'Bearer ' + token }),
            ...(schema && { 'content-type': 'application/json' }), ...headers },
          body: schema ? JSON.stringify(body) : undefined });
        assert.ok(operation.responses[response.status], operation.operationId + ' does not list status ' + response.status);
        const reply = await response.json();
        const promised = operation.responses[response.status].content?.['application/json'].schema;
        if (promised && !promised.$ref) assert.ok(matches(reply, promised), 'The reply does not fit the schema of ' + operation.operationId);
        return { status: response.status, body: reply };
      };
    }
  }
  return { document, operations };
}
