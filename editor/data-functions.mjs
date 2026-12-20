import { compileFunction, expressionErrorPointer, isRecord } from './data-expression.mjs';
import { childPointer } from './data-json.mjs';
import { compileDataShape } from './flow-inputs.mjs';
import { compileNamedShapes } from './flow-shapes.mjs';
import { parsePdGroups, parsePdLiteral, parsePdSourceAtom } from './pd-atoms.mjs';
import { parsePdExpressionGroup } from './pd-expression.mjs';
import { parsePdShapeForm } from './pd-shape.mjs';
import { pdAnnotations, pdImportDeclarations, pdShapeDeclarations } from './pd-source.mjs';
import { withPdSourceLocation } from './workflow-errors.mjs';

const functionName = /^[A-Za-z_][\w-]*$/;

function pdFunctionContracts(clauses) {
  const parameters = new Map();
  let returnShape;
  for (const clause of clauses) {
    if (!Array.isArray(clause)) throw new Error('@function contracts use ( param name shape ) or ( returns shape ).');
    const [type, first, second] = clause;
    if (type === 'param' && clause.length === 3 && typeof first === 'string') {
      if (parameters.has(first)) throw new Error(`Duplicate @function parameter contract: ${first}.`);
      parameters.set(first, parsePdShapeForm(second));
    } else if (type === 'returns' && clause.length === 2) {
      if (returnShape) throw new Error('Duplicate @function return contract.');
      returnShape = parsePdShapeForm(first);
    } else {
      throw new Error('@function contracts use ( param name shape ) or ( returns shape ).');
    }
  }
  return {
    ...(parameters.size ? { parameterShapes: Object.fromEntries(parameters) } : {}),
    ...(returnShape ? { returnShape } : {}),
  };
}

function parsePdLibrary(source, path, withFunctions) {
  const functions = new Map();
  const locations = new Map();
  const annotations = [...pdAnnotations(source, path)];
  const imports = pdImportDeclarations(annotations);
  for (const { annotation, atoms, location } of annotations) {
    if (!withFunctions || annotation !== 'function') continue;
    try {
      const [name, parameters, body, ...contracts] = parsePdGroups(atoms.map(parsePdSourceAtom));
      if (typeof name !== 'string' || !functionName.test(name) || !Array.isArray(parameters) ||
          parameters[0] !== 'params' || !Array.isArray(body)) {
        throw new Error('@function expects name ( params ... ) ( expression ... ).');
      }
      if (functions.has(name)) throw new Error(`Duplicate @function: ${name}.`);
      functions.set(name, {
        parameters: parameters.slice(1).map(parsePdLiteral), body: parsePdExpressionGroup(body), ...pdFunctionContracts(contracts),
      });
      locations.set(name, location);
    } catch (error) {
      throw withPdSourceLocation(error, location);
    }
  }
  const { shapes, shapeLocations } = pdShapeDeclarations(annotations);
  if (withFunctions && !functions.size && !imports.size && !Object.keys(shapes).length) {
    throw new Error(`${path} contains no @function or @shape declarations.`);
  }
  return { path, imports, functions: Object.fromEntries(functions), locations, shapes, shapeLocations };
}

function loadPdLibraryModules(entry, read, resolveImport, withFunctions) {
  const modules = [];
  const indexes = new Map();
  const visiting = new Set();
  function visit(path) {
    const displayPath = path.replace(/^\/project-\d+\//, '');
    if (visiting.has(path)) throw new Error(`Cyclic Pd ${withFunctions ? 'function' : 'shape'} import: ${displayPath}.`);
    if (indexes.has(path)) return indexes.get(path);

    const { imports, ...declarations } = parsePdLibrary(read(path), displayPath, withFunctions);
    const module = { ...declarations, imports: Object.create(null) };
    const index = modules.length;
    indexes.set(path, index);
    modules.push(module);
    visiting.add(path);
    for (const [alias, { filename, location }] of imports) {
      try {
        module.imports[alias] = visit(resolveImport(path, filename));
      } catch (error) {
        throw withPdSourceLocation(error, location);
      }
    }
    visiting.delete(path);
    return index;
  }
  visit(entry);
  return modules;
}

export function compilePdLibrary(entry, read, resolveImport, { withFunctions = true } = {}) {
  const modules = loadPdLibraryModules(entry, read, resolveImport, withFunctions);
  const shapeModules = modules.map(({ path, shapes, shapeLocations }) => ({
    path, spec: { shapes }, shapeLocations, imports: new Map(),
  }));
  for (const [index, module] of modules.entries()) {
    for (const [alias, target] of Object.entries(module.imports)) {
      shapeModules[index].imports.set(alias, shapeModules[target]);
    }
  }
  const expand = compileNamedShapes(shapeModules);
  const resolveContract = (index, shape) => expand(shape, shapeModules[index]);
  const resolveFunction = withFunctions && compileFunctionLibrary(
    modules, (index, expression) => resolveContract(index, expression[2]), resolveContract,
  );
  return {
    resolveShape: (shape) => resolveContract(0, shape),
    resolveFunction: resolveFunction ? (name) => resolveFunction(0, name) : undefined,
  };
}

export function compileFunctionLibrary(modules, resolveShape, resolveContract = (_, shape) => shape) {
  const sources = modules.map(({ path, imports, functions, locations }) => {
    if (!isRecord(functions)) throw new Error(`Functions in ${path} must be an object keyed by name.`);
    const declarations = new Map();
    for (const [name, spec] of Object.entries(functions)) {
      if (!functionName.test(name) || !isRecord(spec) || !Array.isArray(spec.parameters) ||
          !Object.hasOwn(spec, 'body') ||
          !Object.keys(spec).every((key) => ['parameters', 'body', 'parameterShapes', 'returnShape'].includes(key))) {
        throw new Error(`Invalid expression function ${name} in ${path}.`);
      }
      declarations.set(name, { name, spec });
    }
    return { path, imports, declarations, locations };
  });
  const visiting = new Set();
  const compiled = new Map();

  function compile(moduleIndex, declaration) {
    if (compiled.has(declaration)) return compiled.get(declaration);
    const { name, spec } = declaration;
    const { parameters, body, parameterShapes = {} } = spec;
    if (visiting.has(declaration)) throw new Error(`Recursive expression function: ${name}.`);
    visiting.add(declaration);
    try {
      if (!isRecord(parameterShapes)) throw new Error('Parameter shapes must be an object keyed by parameter name.');
      const inputs = Object.entries(parameterShapes).map(([parameter, shape]) => {
        const index = parameters.indexOf(parameter);
        if (index < 0) throw new Error(`Unknown parameter shape ${parameter}.`);
        return { index, validate: functionShape(resolveContract(moduleIndex, shape), name, `parameter ${parameter}`) };
      });
      const validateReturn = Object.hasOwn(spec, 'returnShape') ?
        functionShape(resolveContract(moduleIndex, spec.returnShape), name, 'return') : undefined;
      const evaluateBody = compileFunction(parameters, body, (ref) => resolve(moduleIndex, ref),
        resolveShape && ((expression) => resolveShape(moduleIndex, expression)));
      const evaluate = inputs.length || validateReturn ? (values) => {
        for (const { index, validate } of inputs) validate(values[index]);
        const value = evaluateBody(values);
        validateReturn?.(value);
        return value;
      } : evaluateBody;
      const result = { parameters, evaluate };
      compiled.set(declaration, result);
      return result;
    } catch (error) {
      const { path: file, locations } = sources[moduleIndex];
      const failure = new Error(`Function ${name} in ${file}: ${error.message}`, { cause: error });
      if (error.sourceLocation) failure.sourceLocation = error.sourceLocation;
      if (resolveShape && !locations) {
        const pointer = expressionErrorPointer(error, body, body, `${childPointer('/functions', name)}/body`);
        if (error.manifest || pointer !== undefined) failure.manifest = error.manifest ?? { file, pointer };
      }
      throw withPdSourceLocation(failure, locations instanceof Map ? locations.get(name) : undefined);
    } finally {
      visiting.delete(declaration);
    }
  }

  function resolve(moduleIndex, reference) {
    if (typeof reference !== 'string') return;
    const source = sources[moduleIndex];
    const [name, imported, extra] = reference.split('/');
    if (extra !== undefined) return;
    if (imported !== undefined) {
      if (!Object.hasOwn(source.imports, name)) return;
      moduleIndex = source.imports[name];
    }
    const declaration = sources[moduleIndex].declarations.get(imported ?? name);
    return declaration && compile(moduleIndex, declaration);
  }

  for (const [index, source] of sources.entries()) {
    for (const declaration of source.declarations.values()) compile(index, declaration);
  }
  return resolve;
}

function functionShape(shape, name, part) {
  let validate;
  try {
    validate = compileDataShape(shape);
  } catch (error) {
    throw new Error(`Invalid ${part} shape: ${error.message}`, { cause: error });
  }
  return (value) => {
    try {
      validate(value);
    } catch (error) {
      throw new Error(`Function ${name} ${part}: ${error.message}`, { cause: error });
    }
  };
}
