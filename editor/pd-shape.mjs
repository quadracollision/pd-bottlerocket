import { parsePdGroups, parsePdInitialValue, parsePdLiteral } from './pd-atoms.mjs';

const scalarClauses = new Set([
  'additionalProperties', 'description', 'pattern', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems',
]);

function shapeClause(name, values) {
  if (name === 'enum' && values.every((value) => !Array.isArray(value))) return values.map(parsePdInitialValue);
  if (name === 'anyOf' || name === 'allOf') return values.map(parsePdShapeForm);
  if (values.length === 1) {
    const [value] = values;
    if (name === 'items') return parsePdShapeForm(value);
    if (scalarClauses.has(name) && !Array.isArray(value)) return parsePdLiteral(value);
  }
  throw new Error(`Invalid shape clause: ${name}.`);
}

export function parsePdShapeForm(form) {
  if (typeof form === 'string') return { type: form };
  if (!Array.isArray(form)) throw new Error('Expected a shape type or a parenthesized shape.');
  const [type, ...clauses] = form;
  if (type === 'ref') {
    if (clauses.length !== 1 || typeof clauses[0] !== 'string') throw new Error('Use ( ref name ) to refer to a named shape.');
    return { $shape: clauses[0] };
  }
  const options = new Map([['type', type]]);
  const properties = new Map();
  const required = [];
  for (const clause of clauses) {
    if (!Array.isArray(clause)) throw new Error('Expected a parenthesized shape clause.');
    const [name, ...values] = clause;
    if (name === 'required' || name === 'optional') {
      const [field, declaration] = values;
      if (values.length !== 2 || typeof field !== 'string') {
        throw new Error(`${name} expects a field name and shape.`);
      }
      const key = field.startsWith('"') ? parsePdLiteral(field) : field;
      if (properties.has(key)) throw new Error(`Duplicate shape field: ${key}.`);
      properties.set(key, parsePdShapeForm(declaration));
      if (name === 'required') required.push(key);
    } else {
      if (options.has(name)) throw new Error(`Duplicate shape clause: ${name}.`);
      options.set(name, shapeClause(name, values));
    }
  }
  if (properties.size) options.set('properties', Object.fromEntries(properties));
  if (required.length) options.set('required', required);
  return Object.fromEntries(options);
}

export function parsePdShape(atoms, box) {
  const forms = parsePdGroups(atoms);
  const [form, flag] = forms;
  const allErrors = box === 'data/validate' && flag === '-all' && forms.length === 2;
  if (forms.length !== 1 && !allErrors) {
    throw new Error(box === 'data/validate' ? 'Use shape declaration [-all] in data/validate.' : 'Use shape declaration in data/assert.');
  }
  const spec = parsePdShapeForm(form);
  return allErrors ? { shape: spec, allErrors } : spec;
}
