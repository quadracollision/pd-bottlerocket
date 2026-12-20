import { childPointer, isRecord } from './data-json.mjs';
import { compileDataShape, isReturnName } from './flow-inputs.mjs';
import { withPdSourceLocation } from './workflow-errors.mjs';

const jsonTypes = ['null', 'boolean', 'integer', 'number', 'string', 'array', 'object'];

function literalType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return Number.isInteger(value) ? 'integer' : typeof value;
}

export function shapeTypes(shape) {
  const { type, enum: literals, anyOf, allOf = [] } = shape;
  const possible = new Set(!type || type === 'json' ? jsonTypes : type === 'number' ? ['integer', 'number'] : [type]);
  const enumerated = literals && new Set(literals.map(literalType));
  const alternatives = anyOf && new Set(anyOf.flatMap((candidate) => [...shapeTypes(candidate)]));
  const requirements = allOf.map(shapeTypes);
  for (const candidate of possible) {
    if ((enumerated && !enumerated.has(candidate)) || (alternatives && !alternatives.has(candidate)) ||
        requirements.some((types) => !types.has(candidate))) {
      possible.delete(candidate);
    }
  }
  return possible;
}

function conjuncts(shape) {
  if (!shape.allOf) return [shape];
  const { allOf, ...base } = shape;
  return [base, ...allOf.flatMap(conjuncts)];
}

export function shapeConflict(left, right, path = '$') {
  const rightTypes = shapeTypes(right);
  const shared = [...shapeTypes(left)].filter((type) => rightTypes.has(type));
  if (!shared.length) return `${path} has no JSON type in common.`;
  if (left.allOf || right.allOf) {
    const requiredRight = conjuncts(right);
    for (const a of conjuncts(left)) {
      for (const b of requiredRight) {
        const conflict = shapeConflict(a, b, path);
        if (conflict) return conflict;
      }
    }
  }
  const literals = left.enum ?? right.enum;
  if (literals) {
    const validateLeft = compileDataShape(left), validateRight = compileDataShape(right);
    for (const value of literals) {
      try {
        validateLeft(value);
        validateRight(value);
        return;
      } catch {
        // Another allowed value might satisfy both shapes.
      }
    }
    return `${path} has no allowed value in common.`;
  }
  if (shared.every((type) => type === 'integer' || type === 'number')) {
    const minimum = Math.max(left.minimum ?? -Infinity, right.minimum ?? -Infinity);
    const maximum = Math.min(left.maximum ?? Infinity, right.maximum ?? Infinity);
    if (minimum > maximum || (shared[0] === 'integer' && shared.length === 1 &&
        Math.ceil(minimum) > Math.floor(maximum))) return `${path} has no numeric value in range for both shapes.`;
    return;
  }
  if (shared.length !== 1) return;
  if (shared[0] === 'string') {
    const minimum = Math.max(left.minLength ?? 0, right.minLength ?? 0);
    const maximum = Math.min(left.maxLength ?? Infinity, right.maxLength ?? Infinity);
    if (minimum > maximum) return `${path} has no string length in common.`;
  }
  if (shared[0] === 'array') {
    const minimum = Math.max(left.minItems ?? 0, right.minItems ?? 0);
    const maximum = Math.min(left.maxItems ?? Infinity, right.maxItems ?? Infinity);
    if (minimum > maximum) return `${path} has no array length in common.`;
    if (minimum > 0 && left.items && right.items) return shapeConflict(left.items, right.items, childPointer(path, 0));
  }
  if (shared[0] === 'object') {
    const required = new Set([...(left.required ?? []), ...(right.required ?? [])]);
    const leftFields = left.properties ?? {}, rightFields = right.properties ?? {};
    for (const field of required) {
      const existsLeft = Object.hasOwn(leftFields, field);
      const existsRight = Object.hasOwn(rightFields, field);
      const child = childPointer(path, field);
      if ((!existsLeft && left.additionalProperties === false) || (!existsRight && right.additionalProperties === false)) {
        return `${child} is required by one shape and forbidden by the other.`;
      }
      if (existsLeft && existsRight) {
        const conflict = shapeConflict(leftFields[field], rightFields[field], child);
        if (conflict) return conflict;
      }
    }
  }
}

export function compileNamedShapes(modules) {
  const declarations = new Map();
  const resolved = new Map();
  const visiting = new Set();
  for (const module of modules) {
    const definitions = module.spec.shapes === undefined ? {} : module.spec.shapes;
    const path = module.path ?? 'workflow';
    if (!isRecord(definitions)) throw new Error(`Shapes in ${path} must be an object keyed by name.`);
    const local = new Map();
    for (const [name, shape] of Object.entries(definitions)) {
      if (!isReturnName(name)) throw new Error(`Invalid shape name ${name} in ${path}.`);
      local.set(name, { shape, module, label: `${path}/${name}`, location: module.shapeLocations?.get(name) });
    }
    declarations.set(module, local);
  }

  function resolve(declaration) {
    if (resolved.has(declaration)) return resolved.get(declaration);
    if (visiting.has(declaration)) {
      const chain = [...visiting, declaration].map(({ label }) => label);
      throw new Error(`Circular shape reference: ${chain.join(' → ')}.`);
    }
    visiting.add(declaration);
    try {
      const shape = expand(declaration.shape, declaration.module);
      compileDataShape(shape);
      resolved.set(declaration, shape);
      return shape;
    } catch (error) {
      const failure = new Error(`Shape ${declaration.label}: ${error.message}`, { cause: error });
      if (error.sourceLocation) failure.sourceLocation = error.sourceLocation;
      throw withPdSourceLocation(failure, declaration.location);
    } finally {
      visiting.delete(declaration);
    }
  }

  function expand(shape, module) {
    if (!isRecord(shape)) return shape;
    if (Object.hasOwn(shape, '$shape')) {
      const ref = shape.$shape;
      if (Object.keys(shape).length !== 1 || typeof ref !== 'string') {
        throw new Error('Use $shape by itself with a shape name or a library alias and shape name.');
      }
      const parts = ref.split('/');
      if (parts.length > 2 || !parts.every(isReturnName)) throw new Error(`Invalid shape reference ${ref}.`);
      const owner = parts.length === 1 ? module : module.imports.get(parts[0]);
      const declaration = declarations.get(owner)?.get(parts.at(-1));
      if (!declaration) throw new Error(`Unknown shape ${ref} in ${module.path ?? 'workflow'}.`);
      return resolve(declaration);
    }
    const result = { ...shape };
    if (Object.hasOwn(shape, 'items')) result.items = expand(shape.items, module);
    if (Array.isArray(shape.anyOf)) result.anyOf = shape.anyOf.map((item) => expand(item, module));
    if (Array.isArray(shape.allOf)) result.allOf = shape.allOf.map((item) => expand(item, module));
    if (isRecord(shape.properties)) {
      result.properties = Object.fromEntries(Object.entries(shape.properties).map(([key, item]) => [key, expand(item, module)]));
    }
    return result;
  }

  for (const local of declarations.values()) {
    for (const declaration of local.values()) resolve(declaration);
  }
  return expand;
}
