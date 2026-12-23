import { CompletionResult } from './completion'

// The compiler keeps only the structure of variants and tuples: `Option<int>` is reported as `variant<none,some:int>`.
// Restore names by comparing the structure with declarations from modules visible in the file.

interface TypeTemplate {
	name: string
	params: string[]
	fields: { name: string, type: string }[]
}

export interface TypeNames {
	/** `variant` or `tuple` + field names -> templates */
	templates: Map<string, TypeTemplate[]>
	/** structure -> typedef name */
	aliases: Map<string, string>
	cache: Map<string, string>
}

const STRUCTURAL_TYPE = /(^|[^\w`:])(variant|tuple|bitfield)</g

/** Splits `a:int,b:array<int>` by top level commas */
function splitFields(text: string): string[] {
	const res: string[] = []
	let depth = 0
	let start = 0
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]
		if (ch === '<' || ch === '(' || ch === '[')
			depth++
		else if ((ch === '>' && text[i - 1] !== '-') || ch === ')' || ch === ']')
			depth--
		else if (ch === ',' && depth === 0) {
			res.push(text.substring(start, i))
			start = i + 1
		}
	}
	res.push(text.substring(start))
	return res
}

function parseField(text: string): { name: string, type: string } {
	const match = /^\s*([\w`]+)\s*(?::(?!:)\s*(.*))?$/s.exec(text)
	return match ? { name: match[1], type: match[2] ?? 'void' } : { name: '', type: text }
}

function templateKey(kind: string, fields: { name: string }[]): string {
	return `${kind} ${fields.map(it => it.name).join(' ')}`
}

export function collectTypeNames(uri: string, completions: CompletionResult[]): TypeNames {
	const res: TypeNames = { templates: new Map(), aliases: new Map(), cache: new Map() }
	const local = new Set<string>()
	const ambiguous = new Set<string>()
	for (const completion of completions) {
		for (const st of completion?.structs ?? []) {
			if (!st.templateKind)
				continue
			const fields = st.fields.filter(it => !it._property).map(it => ({ name: it.name, type: it.tdk }))
			const key = templateKey(st.templateKind, fields)
			res.templates.set(key, [...(res.templates.get(key) ?? []), { name: st.name, params: st.templateParams ?? [], fields }])
		}
		for (const td of completion?.typeDefs ?? []) {
			// tuples without names are too common to guess: tuple<int,int>
			if (!/^(variant|bitfield)<.+>$|^tuple<\w+:(?!:).*>$/s.test(td.tdk))
				continue
			const known = res.aliases.get(td.tdk)
			if (td._uri === uri && !local.has(td.tdk)) {
				local.add(td.tdk)
				ambiguous.delete(td.tdk)
				res.aliases.set(td.tdk, td.name)
			}
			else if (known === undefined)
				res.aliases.set(td.tdk, td.name)
			else if (known !== td.name)
				ambiguous.add(td.tdk)
		}
	}
	ambiguous.forEach(it => res.aliases.delete(it))
	return res
}

function applyTemplate(template: TypeTemplate, types: string[], names: TypeNames): string | null {
	const args = new Map<string, string>()
	for (let i = 0; i < types.length; i++) {
		const pattern = template.fields[i].type
		if (template.params.includes(pattern)) {
			if (args.has(pattern) && args.get(pattern) !== types[i])
				return null
			args.set(pattern, types[i])
		}
		else if (pattern !== types[i])
			return null
	}
	if (template.params.some(it => !args.has(it)))
		return null
	return `${template.name}<${template.params.map(it => restoreTypeNames(args.get(it), names)).join(', ')}>`
}

/** Replaces structures with their names, `text` can contain anything besides types */
export function restoreTypeNames(text: string, names: TypeNames): string {
	if (!text || !names)
		return text
	const cached = names.cache.get(text)
	if (cached !== undefined)
		return cached

	let res = ''
	let pos = 0
	STRUCTURAL_TYPE.lastIndex = 0
	const starts = [...text.matchAll(STRUCTURAL_TYPE)]
	for (const match of starts) {
		const start = match.index + match[1].length
		if (start < pos)
			continue // inside of the processed one
		const open = match.index + match[0].length - 1
		let depth = 0
		let end = open
		for (; end < text.length; end++) {
			if (text[end] === '<')
				depth++
			else if (text[end] === '>' && text[end - 1] !== '-' && --depth === 0)
				break
		}
		if (end >= text.length)
			break
		const kind = match[2]
		const content = text.substring(open + 1, end)
		const fields = splitFields(content).map(parseField)
		let name: string = null
		for (const template of names.templates.get(templateKey(kind, fields)) ?? [])
			name = name ?? applyTemplate(template, fields.map(it => it.type), names)
		name = name ?? names.aliases.get(text.substring(start, end + 1))
		res += text.substring(pos, start) + (name ?? `${kind}<${restoreTypeNames(content, names)}>`)
		pos = end + 1
	}
	res += text.substring(pos)
	names.cache.set(text, res)
	return res
}
