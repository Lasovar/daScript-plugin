import { CodeToken, findScope, tokenize } from './completionContext'
import { Position, Range } from 'vscode-languageserver/node'

// Declarations found in the text, they are available when the compiler can't read the file.

export type SemanticType = 'namespace' | 'type' | 'struct' | 'class' | 'enum' | 'enumMember' | 'parameter' | 'variable' | 'property'
	| 'function' | 'method' | 'decorator' | 'keyword'

export const DECLARATIONS = new Map<string, SemanticType>([['struct', 'struct'], ['class', 'class'], ['enum', 'enum'], ['bitfield', 'enum'],
	['variant', 'type'], ['tuple', 'type'], ['typedef', 'type']])
export const MODIFIERS = new Set(['private', 'public', 'sealed', 'template', 'abstract', 'shared', 'static', 'override', 'const', 'operator'])

export interface Structure {
	/** innermost open bracket of each token, -1 for the top level */
	parents: Int32Array
	/** closing bracket -> open one and the opposite */
	pairs: Map<number, number>
	/** bracket or -1 -> kind of the body with fields or values */
	bodies: Map<number, SemanticType>
}

export function findStructure(tokens: CodeToken[]): Structure {
	const parents = new Int32Array(tokens.length)
	const pairs = new Map<number, number>()
	const bodies = new Map<number, SemanticType>()
	const stack: number[] = []
	let body: SemanticType = null
	for (let i = 0; i < tokens.length; i++) {
		const { text, kind, first } = tokens[i]
		if (kind === 'op' && (text === ')' || text === ']' || text === '}') && stack.length > 0) {
			const open = stack.pop()
			pairs.set(i, open)
			pairs.set(open, i)
		}
		parents[i] = stack.length > 0 ? stack[stack.length - 1] : -1
		if (kind === 'id' && isDeclaration(tokens, i))
			body = DECLARATIONS.get(text)
		else if (first && body && text !== '{')
			body = null
		if (kind === 'op' && (text === '(' || text === '[' || text === '{' || text === '"{')) {
			stack.push(i)
			if (body && text === '{') {
				bodies.set(i, body)
				body = null
			}
		}
	}
	return { parents, pairs, bodies }
}

/** Is it `struct Foo`, `enum private Foo`, etc */
export function isDeclaration(tokens: CodeToken[], i: number): boolean {
	const prev = tokens[i - 1]
	return DECLARATIONS.has(tokens[i].text) && (!prev || tokens[i].first || prev.text === ']' || prev.text === ';' || prev.text === '}')
		&& tokens[nameAfter(tokens, i)]?.kind === 'id'
}

export function nameAfter(tokens: CodeToken[], i: number): number {
	let name = i + 1
	while (MODIFIERS.has(tokens[name]?.text))
		name++
	return name
}

export interface Declaration {
	name: string
	type: SemanticType
	/** structure, enum, etc with this field, value or method */
	owner: string
	range: Range
}

/** Functions, types and their fields. Fields are found only in bodies with brackets */
export function findDeclarations(tokens: CodeToken[], structure: Structure): Declaration[] {
	const res: Declaration[] = []
	const owners = new Map<number, string>()
	let type = ''
	const add = (tok: CodeToken, type: SemanticType, owner = '') =>
		res.push({ name: tok.text, type, owner, range: Range.create(tok.line, tok.column, tok.line, tok.column + tok.text.length) })
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]
		if (structure.bodies.has(i))
			owners.set(i, type)
		if (tok.kind !== 'id')
			continue
		const parent = structure.parents[i]
		if (tok.text === 'def') {
			const name = tokens[nameAfter(tokens, i)]
			if (name?.kind === 'id')
				add(name, owners.has(parent) ? 'method' : 'function', owners.get(parent))
		}
		else if (isDeclaration(tokens, i)) {
			const name = tokens[nameAfter(tokens, i)]
			type = name.text
			add(name, DECLARATIONS.get(tok.text))
		}
		else if (owners.has(parent)) {
			const isEnum = structure.bodies.get(parent) === 'enum'
			const prev = tokens[i - 1]
			if (isEnum ? prev.text !== '=' : tokens[i + 1]?.text === ':' && prev.text !== ':')
				add(tok, isEnum ? 'enumMember' : 'property', owners.get(parent))
		}
	}
	return res
}

/** Finds the declaration of the name at the position without the compiler, it isn't `exact` when the type of the owner is unknown */
export function findTextDeclaration(text: string, position: Position, defaultGen2: boolean): { ranges: Range[], exact: boolean } {
	const none = { ranges: [], exact: false }
	const lines = text.split('\n')
	const line = lines[position.line] ?? ''
	const start = position.character - /[\w`]*$/.exec(line.substring(0, position.character))[0].length
	const name = /^[\w`]*/.exec(line.substring(start))[0]
	if (!/^[A-Za-z_`]/.test(name))
		return none
	const before = [...lines.slice(0, position.line), line.substring(0, start)].join('\n')
	const { tokens: tokensBefore, inText } = tokenize(before)
	if (inText)
		return none

	const { tokens } = tokenize(text, true)
	const declarations = findDeclarations(tokens, findStructure(tokens)).filter(it => it.name === name)
	const prev = tokensBefore[tokensBefore.length - 1]?.text
	if (prev === '.' || prev === '?.' || prev === '->') {
		const owner = tokensBefore[tokensBefore.length - 2]
		const variable = owner?.kind === 'id' ? findScope(before.substring(0, before.lastIndexOf(owner.text)), defaultGen2).variables.find(it => it.name === owner.text) : null
		const type = /\w+/.exec(variable?.type ?? '')?.[0] ?? owner?.text
		const members = declarations.filter(it => it.owner)
		const exact = members.filter(it => it.owner === type)
		if (exact.length > 0)
			return { ranges: exact.map(it => it.range), exact: true }
		if (members.length === 1)
			return { ranges: [members[0].range], exact: false }
		// foo.bar() is bar(foo) too
		return { ranges: declarations.filter(it => it.type === 'function').map(it => it.range), exact: false }
	}
	const variable = prev === '::' ? null : findScope(before, defaultGen2).variables.find(it => it.name === name)
	if (variable && name !== 'self')
		return { ranges: [Range.create(variable.line, variable.column, variable.line, variable.column + name.length)], exact: true }
	return { ranges: declarations.filter(it => !it.owner).map(it => it.range), exact: true }
}
