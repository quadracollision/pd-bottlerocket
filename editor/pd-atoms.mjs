import { parseJson } from './data-files.mjs';
import { parsePdNumber } from './pd-message.mjs';

export function parsePdSourceAtom(atom) {
  const number = parsePdNumber(atom);
  if (Number.isNaN(number)) return atom;
  const rounded = Math.fround(number);
  if (!Number.isFinite(rounded)) throw new Error('A number must fit in a finite Pd float.');
  return rounded;
}

export function pdOperator(atom) {
  if (typeof atom !== 'string' || atom === '(' || atom === ')') {
    throw new Error('Expected an operator in the Pd expression.');
  }
  return atom;
}

export function parsePdLiteral(atom) {
  if (typeof atom !== 'string') return atom;
  if (atom.startsWith('"') || atom === 'true' || atom === 'false' || atom === 'null') return parseJson(atom);
  return atom;
}

export function parsePdInitialValue(atom) {
  if (typeof atom === 'string' && (atom.startsWith('[') || atom.startsWith('{'))) return parseJson(atom);
  return parsePdLiteral(atom);
}

export function parsePdGroups(atoms) {
  const operands = [];
  const groups = [operands];
  for (let index = 0; index < atoms.length; index++) {
    const atom = atoms[index];
    if (atom === '(') {
      groups.push([pdOperator(atoms[++index])]);
    } else if (atom === ')') {
      if (groups.length === 1) throw new Error('Unexpected ) in the Pd expression.');
      const group = groups.pop();
      groups.at(-1).push(group);
    } else {
      groups.at(-1).push(atom);
    }
  }
  if (groups.length !== 1) throw new Error('Missing ) in the Pd expression.');
  return operands;
}
