import { CompletionResult, CompletionStruct } from './completion'

/** Annotation which registers a class as a macro -> how the macro is used */
const USAGE = new Map<string, MacroUsage>([
	['function_macro', 'annotation'],
	['block_macro', 'annotation'],
	['structure_macro', 'annotation'],
	['enumeration_macro', 'annotation'],
	['contract', 'annotation'],
	['call_macro', 'call'],
	['reader_macro', 'reader'],
	['typeinfo_macro', 'typeinfo'],
	['type_macro', 'type'],
])

type MacroUsage = 'annotation' | 'call' | 'reader' | 'typeinfo' | 'type'

export interface MacroReference {
	name: string
	/** empty without `mod::` */
	mod: string
	usages: MacroUsage[]
}

/** Is the end of `before` a place for a name in `[name, name(args)]` */
function isAnnotationName(before: string): boolean {
	const match = /^\s*\[(?!\[)(.*)$/.exec(before)
	if (!match)
		return false
	let depth = 0
	let quote = false
	for (let i = 0; i < match[1].length; i++) {
		const ch = match[1][i]
		if (quote) {
			if (ch === '\\')
				i++
			else if (ch === '"')
				quote = false
		}
		else if (ch === '"')
			quote = true
		else if (ch === '(')
			depth++
		else if (ch === ')')
			depth--
		else if (ch === ']' && depth === 0)
			return false
	}
	return depth === 0 && !quote && !/=\s*$/.test(before)
}

/** Name at the position in the line which can be a macro */
export function findMacroReference(line: string, character: number): MacroReference | null {
	const start = character - /\w*$/.exec(line.substring(0, character))[0].length
	const name = /^\w*/.exec(line.substring(start))[0]
	if (!/^[A-Za-z_]/.test(name))
		return null
	const prefix = /(\w+)::$/.exec(line.substring(0, start))
	const mod = prefix?.[1] ?? ''
	const before = line.substring(0, start - (prefix?.[0].length ?? 0))
	const after = line.substring(start + name.length)
	if (/%\s*$/.test(before) && after.startsWith('~'))
		return { name, mod, usages: ['reader'] }
	if (/\btypeinfo\s*\(?\s*$/.test(before))
		return { name, mod, usages: ['typeinfo'] }
	if (isAnnotationName(before))
		return { name, mod, usages: ['annotation'] }
	if (/[.@]\s*$/.test(before)) // field or annotation of a field
		return null
	return { name, mod, usages: ['call', 'type'] }
}

/** Classes which implement the macro */
export function findMacros(ref: MacroReference, completion: CompletionResult): CompletionStruct[] {
	return completion.structs.filter(st => st.macroName === ref.name
		&& (ref.mod === '' || ref.mod === st.mod)
		&& ref.usages.includes(USAGE.get(st.macroKind)))
}
