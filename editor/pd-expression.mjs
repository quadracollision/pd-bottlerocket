import { parsePdGroups, parsePdLiteral, pdOperator } from './pd-atoms.mjs';
import { parsePdShapeForm } from './pd-shape.mjs';

function operand(atom) {
  if (typeof atom === 'string' && atom.startsWith('/')) return ['get', atom];
  return parsePdLiteral(atom);
}

function namedValues(args, context, noun) {
  if (args.length % 2) throw new Error(`${context} expects ${noun} names paired with values.`);
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    if (typeof key !== 'string') throw new Error(`${context} ${noun} names must be strings.`);
    if (values.has(key)) throw new Error(`Duplicate ${context} ${noun}: ${key}.`);
    values.set(key, args[index + 1]);
  }
  return Object.fromEntries(values);
}

function taggedOperands(spec, tag, context) {
  if (!Array.isArray(spec) || spec[0] !== tag) {
    throw new Error(`${context} requires a ( ${tag} ... ) group.`);
  }
  return spec.slice(1);
}

function finishCall(call) {
  const [name, ...args] = call;
  if (name === 'object') return [name, namedValues(args, name, 'field')];
  if (name === 'let') {
    const [bindings, ...body] = args;
    return [name, namedValues(taggedOperands(bindings, 'bindings', name), name, 'variable'), ...body];
  }
  if (name === 'let-fn' || name === 'let-rec') {
    const [helper, parameters, ...body] = args;
    return [name, helper, taggedOperands(parameters, 'params', name), ...body];
  }
  return call;
}

export function parsePdOperands(atoms) {
  return parsePdGroups(atoms).map(parsePdOperand);
}

export function parsePdOperand(atom) {
  return Array.isArray(atom) ? parsePdExpressionGroup(atom) : operand(atom);
}

export function parsePdExpressionGroup([name, ...args]) {
  if ((name === 'matches-shape' || name === 'shape-errors') && args.length === 2 && Array.isArray(args[1])) {
    return [name, parsePdOperand(args[0]), parsePdShapeForm(args[1])];
  }
  return finishCall([name, ...args.map(parsePdOperand)]);
}

export function parsePdExpression([name, ...atoms]) {
  return parsePdExpressionGroup([pdOperator(name), ...parsePdGroups(atoms)]);
}

export function literalPdOperand(value, context) {
  if (!Array.isArray(value)) return value;
  const [op, ...args] = value;
  if (op === 'array') return args.map((item) => literalPdOperand(item, context));
  if (op === 'object') {
    return Object.fromEntries(Object.entries(args[0]).map(([key, field]) => [key, literalPdOperand(field, context)]));
  }
  throw new Error(`${context} must be a literal. Use ( array ... ) or ( object ... ) for collections.`);
}
