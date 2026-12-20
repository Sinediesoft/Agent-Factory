// 測試用的 JSON Schema 驗證，只支援契約（tests/fixtures/hermes-sync/factory-events.v1.schema.json）用到的關鍵字。
// 回錯誤路徑的陣列，空陣列是通過。遇到不認得的關鍵字直接丟例外，免得契約用了新關鍵字卻被默默略過。
const KNOWN = new Set(['$schema', '$id', 'title', '$defs', '$ref', 'type', 'const', 'enum', 'required', 'properties',
  'additionalProperties', 'items', 'minItems', 'maxItems', 'minLength', 'maxLength', 'minimum', 'maximum', 'pattern',
  'allOf', 'if', 'then']);

const typeOf = v => v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;
const isType = (v, t) => t === 'number' ? typeof v === 'number' : typeOf(v) === t;

export function validate(root, schema, value, path = '$') {
  for (const key of Object.keys(schema)) if (!KNOWN.has(key)) throw new Error(`schema 用了不支援的關鍵字 ${key}`);
  if (schema.$ref) return validate(root, root.$defs[schema.$ref.replace('#/$defs/', '')], value, path);
  const errors = [], err = msg => errors.push(`${path}: ${msg}`);
  if (schema.type && ![schema.type].flat().some(t => isType(value, t))) return [`${path}: 應為 ${schema.type}`];
  if ('const' in schema && value !== schema.const) err(`應為 ${schema.const}`);
  if (schema.enum && !schema.enum.includes(value)) err(`不在 ${schema.enum.join('|')}`);
  if (typeof value === 'string') {
    const n = [...value].length;
    if (schema.minLength != null && n < schema.minLength) err('太短');
    if (schema.maxLength != null && n > schema.maxLength) err(`超過 ${schema.maxLength} 字`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) err(`不符 ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) err(`小於 ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) err(`大於 ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) err('筆數太少');
    if (schema.maxItems != null && value.length > schema.maxItems) err(`超過 ${schema.maxItems} 筆`);
    if (schema.items) value.forEach((v, i) => errors.push(...validate(root, schema.items, v, `${path}[${i}]`)));
  }
  if (typeOf(value) === 'object') {
    for (const k of schema.required ?? []) if (!(k in value)) err(`缺 ${k}`);
    for (const [k, v] of Object.entries(value)) {
      if (schema.properties?.[k]) errors.push(...validate(root, schema.properties[k], v, `${path}.${k}`));
      else if (schema.additionalProperties === false) err(`多了 ${k}`);
    }
  }
  for (const sub of schema.allOf ?? []) {
    if (sub.if && validate(root, sub.if, value, path).length) continue;
    errors.push(...validate(root, sub.then ?? sub, value, path));
  }
  return errors;
}
