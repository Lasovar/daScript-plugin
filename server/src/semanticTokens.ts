import { CompletionResult } from './completion'
import { CodeToken, ScopeVariable, ScopeView, isArgumentsBracket, isTypeExpected, visitScopes } from './completionContext'
import { DECLARATIONS, MODIFIERS, SemanticType, Structure, findDeclarations, findStructure, isDeclaration } from './declarations'

// Names are classified by the current text, so colors stay the same while the file has errors, in generics and in
// arguments of macros. The compiler only tells which names from other modules are types, functions, etc.
// Keywords, basic types, strings, numbers and comments are left to the grammar of the client.

export const SEMANTIC_TOKEN_TYPES: SemanticType[] = ['namespace', 'type', 'struct', 'class', 'enum', 'enumMember', 'parameter', 'variable', 'property',
	'function', 'method', 'decorator', 'keyword']

/** `global` - variables of modules, `variable.global` in themes */
export const SEMANTIC_TOKEN_MODIFIERS = ['global']

export interface SemanticToken {
	line: number
	column: number
	length: number
	type: SemanticType
	global: boolean
}

/** What the names mean outside of functions */
export interface KnownNames {
	types: Map<string, SemanticType>
	/** enums and bitfields */
	values: Set<string>
	functions: Set<string>
	fields: Set<string>
	globals: Set<string>
}

const KEYWORDS = new Set(['capture', 'struct', 'class', 'let', 'def', 'while', 'if', 'static_if', 'else', 'for', 'recover', 'true', 'false',
	'new', 'typeinfo', 'type', 'in', 'is', 'as', 'elif', 'static_elif', 'array', 'return', 'null', 'break', 'try', 'options',
	'table', 'expect', 'const', 'require', 'operator', 'enum', 'finally', 'delete', 'deref', 'typedef', 'typedecl', 'with',
	'aka', 'assume', 'cast', 'override', 'abstract', 'upcast', 'iterator', 'var', 'addr', 'continue', 'where', 'pass',
	'reinterpret', 'module', 'public', 'label', 'goto', 'implicit', 'explicit', 'shared', 'private', 'smart_ptr', 'unsafe',
	'inscope', 'static', 'fixed_array', 'default', 'uninitialized', 'generator', 'yield', 'sealed', 'template', 'self', '_', '__',
	'bool', 'void', 'string', 'auto', 'int', 'int2', 'int3', 'int4', 'uint', 'bitfield', 'uint2', 'uint3', 'uint4', 'float',
	'float2', 'float3', 'float4', 'range', 'urange', 'range64', 'urange64', 'block', 'int64', 'uint64', 'double', 'function',
	'lambda', 'int8', 'uint8', 'int16', 'uint16', 'tuple', 'variant'])

const ASSIGNS = new Set(['=', ':=', '<-'])
const FIELD_ACCESS = new Set(['.', '?.', '->'])

function emptyNames(): KnownNames {
	return { types: new Map(), values: new Set(), functions: new Set(), fields: new Set(), globals: new Set() }
}

/** The first layer with the name wins */
class NameLayers {
	constructor(private readonly layers: KnownNames[]) { }
	type(name: string): SemanticType | undefined {
		return this.layers.find(it => it.types.has(name))?.types.get(name)
	}
	hasValues = (name: string) => this.layers.some(it => it.values.has(name))
	isFunction = (name: string) => this.layers.some(it => it.functions.has(name))
	isField = (name: string) => this.layers.some(it => it.fields.has(name))
	isGlobal = (name: string) => this.layers.some(it => it.globals.has(name))
}

export function getCompilerNames(completion: CompletionResult | null | undefined): KnownNames {
	const names = emptyNames()
	for (const it of completion?.typeDefs ?? [])
		names.types.set(it.name, 'type')
	for (const it of completion?.structs ?? []) {
		if (it.isAnnotation || it.isLambda || it.isGenerator)
			continue
		names.types.set(it.name, it.isClass ? 'class' : 'struct')
		for (const field of it.fields ?? [])
			names.fields.add(field.name)
	}
	for (const it of completion?.enums ?? []) {
		names.types.set(it.name, 'enum')
		names.values.add(it.name)
	}
	for (const it of completion?.typeDecls ?? []) {
		// bitfield Foo { a; b }
		if (it.alias && it.baseType?.startsWith('bitfield') && it.fields?.length > 0) {
			names.types.set(it.alias, 'enum')
			names.values.add(it.alias)
		}
	}
	for (const it of completion?.functions ?? [])
		names.functions.add(it.name)
	for (const it of completion?.globals ?? [])
		names.globals.add(it.name)
	return names
}

/** Names declared in the text, it's newer than the data of the compiler */
function getTextNames(tokens: CodeToken[], structure: Structure): KnownNames {
	const names = emptyNames()
	for (const it of findDeclarations(tokens, structure)) {
		if (it.owner && it.type !== 'method')
			names.fields.add(it.name)
		else if (it.type === 'function' || it.type === 'method')
			names.functions.add(it.name)
		else {
			names.types.set(it.name, it.type)
			if (it.type === 'enum')
				names.values.add(it.name)
		}
	}
	return names
}

/** Is it the bracket of `[annotation, other(arg=1)]` */
function isAnnotationBracket(tokens: CodeToken[], structure: Structure, i: number): boolean {
	if (tokens[i]?.text !== '[' || tokens[i + 1]?.kind !== 'id' || tokens[i + 1].text === 'for')
		return false
	const prev = tokens[i - 1]?.text
	if (prev === '$' || prev === '@' || prev === '@@')
		return true
	const parent = structure.parents[i]
	return (parent < 0 || structure.bodies.has(parent)) && (tokens[i].first || prev === ']' || prev === ';')
}

/** Is it the name in `@@foo`, `@@mod::foo` or `@@<(a : int) : void> foo` */
function isFunctionAddress(tokens: CodeToken[], i: number): boolean {
	let before = i - 1
	if (tokens[before]?.text === '::')
		before -= 2
	if (tokens[before]?.text === '>') {
		let depth = 0
		for (; before >= 0 && !['{', '}'].includes(tokens[before].text); before--) {
			if (tokens[before].text === '>')
				depth++
			else if (tokens[before].text === '<' && --depth === 0)
				break
		}
		before--
	}
	return tokens[before]?.text === '@@'
}

function variableType(variable: ScopeVariable): SemanticType | 'global' {
	return variable.argument ? 'parameter' : variable.global ? 'global' : 'variable'
}

function classify(tokens: CodeToken[], i: number, scope: ScopeView, names: NameLayers, structure: Structure): SemanticType | 'global' | null {
	const tok = tokens[i]
	const name = tok.text
	const prev = tokens[i - 1]?.text ?? ''
	const next = tokens[i + 1]?.text ?? ''
	const parent = structure.parents[i]

	if (next === '::')
		return 'namespace'
	if (FIELD_ACCESS.has(prev) && !(prev === '->' && isTypeExpected(tokens, i))) {
		const owner = tokens[i - 2]
		if (prev === '.' && owner?.kind === 'id' && !FIELD_ACCESS.has(tokens[i - 3]?.text) && names.hasValues(owner.text) && !scope.find(owner.text))
			return 'enumMember'
		// a field can be called too: state.callback(1)
		return next === '(' && (names.isFunction(name) || !names.isField(name)) ? 'method' : 'property'
	}
	if (KEYWORDS.has(name))
		return null

	// [annotation(arg = value)] and @annotation
	if (prev === '@' && next !== '(')
		return 'decorator'
	if (isAnnotationBracket(tokens, structure, parent) && (prev === '[' || prev === ',' || prev === '::'))
		return 'decorator'
	if (ASSIGNS.has(next) && tokens[parent]?.text === '(' && (prev === '(' || prev === ',' || prev === ';') && !isArgumentsBracket(tokens, parent))
		return 'property'

	// declarations
	const variable = scope.declared.find(it => it.line === tok.line && it.column === tok.column)
	if (variable)
		return variableType(variable)
	let before = i - 1
	while (MODIFIERS.has(tokens[before]?.text))
		before--
	if (tokens[before]?.text === 'def')
		return scope.inStruct() || structure.bodies.has(parent) ? 'method' : 'function'
	if (before >= 0 && isDeclaration(tokens, before))
		return DECLARATIONS.get(tokens[before].text)
	if (prev !== ':' && prev !== '::' && (structure.bodies.has(parent) || (scope.inStruct() && tokens[parent]?.text !== '('))) {
		if (structure.bodies.get(parent) === 'enum' && !ASSIGNS.has(prev))
			return 'enumMember'
		if ([':', ',', ';', '}'].includes(next) || ASSIGNS.has(next)) {
			if (tok.first || ['{', ';', ',', '}'].includes(prev) || tokens[i - 2]?.text === '@')
				return 'property'
		}
	}

	if (isTypeExpected(tokens, prev === '::' ? i - 2 : i)) {
		// tuple<name : type>
		return next === ':' ? 'property' : names.type(name) ?? 'type'
	}
	if (tokens[parent]?.text === '(') {
		if (tokens[parent - 1]?.text === 'auto')
			return 'type'
		// function<(name : type) : type>
		if ((next === ':' || next === ',') && (isArgumentsBracket(tokens, parent) || tokens[parent - 2]?.text === '@@'))
			return 'parameter'
	}
	if (tokens[parent]?.text === '[' && ASSIGNS.has(next) && (prev === '[' || prev === ','))
		return tokens[parent - 1]?.text === '(' ? 'parameter' : 'property' // foo([arg = 1])
	if (prev === 'is' || prev === 'as') // variant field or a type
		return names.type(name) ?? 'property'
	if (isFunctionAddress(tokens, i))
		return 'function'

	if (prev !== '::') {
		const local = scope.find(name)
		// a variable can have the name of a function: let count = count()
		if (local && !(next === '(' && names.isFunction(name) && !/\b(block|function|lambda)\b/.test(local.type)))
			return variableType(local)
	}
	const type = names.type(name)
	if (type && !(next === '(' && names.isFunction(name) && !/^[A-Z]/.test(name)))
		return type
	if (names.isGlobal(name) && next !== '(')
		return 'global'
	if (names.isField(name) && !names.isFunction(name) && prev !== '|>' && scope.find('self')) // `field` in a method is `self.field`
		return 'property'
	if (next === '(' || next === '<|' || next === '$' || prev === '|>' || prev === 'typeinfo' || names.isFunction(name))
		return 'function'
	return 'variable'
}

export function getSemanticTokens(text: string, defaultGen2: boolean, compilerNames: KnownNames[]): SemanticToken[] {
	const res: SemanticToken[] = []
	let structure: Structure = null
	let names: NameLayers = null
	let moduleLine = -1
	let optionsLine = -1
	visitScopes(text, defaultGen2, (tokens, from, to, scope) => {
		if (!structure) {
			structure = findStructure(tokens)
			names = new NameLayers([getTextNames(tokens, structure), ...compilerNames])
		}
		for (let i = from; i <= to; i++) {
			const tok = tokens[i]
			if (tok.first && (tok.text === 'require' || tok.text === 'module'))
				moduleLine = tok.line
			else if (tok.first && (tok.text === 'options' || tok.text === 'expect'))
				optionsLine = tok.line
			// grammars read `@@foo` and `@capture` as annotations
			if (tok.text === '@@' || tok.text === '@' && tokens[i + 1].text === 'capture')
				res.push({ line: tok.line, column: tok.column, length: tok.text.length, type: 'keyword', global: false })
			if (tok.kind !== 'id' || tok.line === optionsLine)
				continue
			const type = tok.line === moduleLine
				? (KEYWORDS.has(tok.text) && !['/', '.'].includes(tokens[i - 1]?.text) ? null : 'namespace')
				: classify(tokens, i, scope, names, structure)
			if (type)
				res.push({ line: tok.line, column: tok.column, length: tok.text.length, type: type === 'global' ? 'variable' : type, global: type === 'global' })
		}
	})
	return res
}

/** Encodes tokens as described in the LSP specification */
export function encodeSemanticTokens(tokens: SemanticToken[]): number[] {
	const res: number[] = []
	let line = 0
	let column = 0
	for (const it of tokens) {
		res.push(it.line - line, it.line === line ? it.column - column : it.column, it.length, SEMANTIC_TOKEN_TYPES.indexOf(it.type), it.global ? 1 : 0)
		line = it.line
		column = it.column
	}
	return res
}
