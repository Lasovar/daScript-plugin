import { CompletionItem, CompletionItemKind, Range, TextEdit } from 'vscode-languageserver/node'
import { BUILTIN_SORT, CURRENT_MODULE_SORT, KEYWORD_SORT, REQUIRED_MODULE_SORT } from './completion'
import { ProjectModules } from './projectFile'
import fs = require('fs')
import path = require('path')

export interface RequirePosition {
	/** typed part of the path */
	path: string
	/** the path is finished: `require foo |` */
	finished: boolean
}

export function findRequirePosition(lineBefore: string): RequirePosition | null {
	const match = /^\s*require\s+(?:\?\s*)?([^\s?]*)(\s+\w*)?$/.exec(lineBefore)
	return match ? { path: match[1], finished: match[2] !== undefined && match[1].length > 0 } : null
}

function readDir(dir: string): fs.Dirent[] {
	try {
		return fs.readdirSync(dir, { withFileTypes: true })
	}
	catch {
		return []
	}
}

function readFile(file: string): string {
	try {
		return fs.readFileSync(file, 'utf8')
	}
	catch {
		return ''
	}
}

function moduleNames(dir: string): string[] {
	return readDir(dir).filter(it => !it.isDirectory() && it.name.endsWith('.das') && !it.name.startsWith('.'))
		.map(it => it.name.substring(0, it.name.length - '.das'.length))
}

/** Modules shipped with the compiler: require path -> file */
function collectLibrary(dasRoot: string, builtinMods: Set<string>): Map<string, string> {
	const all = new Map<string, string>()
	for (const name of moduleNames(path.join(dasRoot, 'daslib')))
		all.set(`daslib/${name}`, path.join(dasRoot, 'daslib', `${name}.das`))
	for (const name of moduleNames(path.join(dasRoot, 'dastest'))) {
		const file = path.join(dasRoot, 'dastest', `${name}.das`)
		if (/^\s*module\s/m.test(readFile(file))) // skip scripts
			all.set(`dastest/${name}`, file)
	}
	// packages, the manifest is written by the compiler: np <prefix> <name> <file>
	for (const dir of readDir(path.join(dasRoot, 'modules'))) {
		for (const line of readFile(path.join(dasRoot, 'modules', dir.name, '.das_module.manifest')).split(/\r?\n/)) {
			const [kind, prefix, name, file] = line.split('\t')
			if (kind === 'np' && file)
				all.set(`${prefix}/${name}`, file)
		}
	}

	// packages can depend on native modules which this compiler can't load
	const loadable = new Map<string, boolean>()
	const isLoadable = (file: string): boolean => {
		if (loadable.has(file))
			return loadable.get(file)
		loadable.set(file, true) // cyclic dependency
		const text = readFile(file)
		let res = text.length > 0
		for (const match of text.matchAll(/^\s*require\s+([^\s?]+)/gm)) {
			const req = match[1]
			const relative = path.join(path.dirname(file), req.endsWith('.das') ? req : `${req}.das`)
			const dependency = all.get(req) ?? (fs.existsSync(relative) ? relative : null)
			if (!builtinMods.has(req) && (!dependency || !isLoadable(dependency))) {
				res = false
				break
			}
		}
		loadable.set(file, res)
		return res
	}
	for (const [name, file] of all) {
		if (!isLoadable(file))
			all.delete(name)
	}
	return all
}

let libraryCache: { key: string, modules: Map<string, string> } = null

function hasModules(dir: string, depth: number): boolean {
	const entries = readDir(dir)
	return entries.some(it => !it.isDirectory() && it.name.endsWith('.das'))
		|| (depth > 0 && entries.some(it => isSourceDir(it) && hasModules(path.join(dir, it.name), depth - 1)))
}

function isSourceDir(entry: fs.Dirent): boolean {
	return entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules'
}

/** Uses names from the project, names which the project leaves to the default rules are taken from `items` */
export function applyProject(items: CompletionItem[], project: ProjectModules, projectFile: string, range: Range, required: Set<string>): CompletionItem[] {
	const res = items.filter(it => it.kind !== CompletionItemKind.Folder && !project.modules.has(it.label) && project.isDefault(it.label))
	const root = path.dirname(projectFile)
	for (const [label, file] of project.modules) {
		if (required.has(label))
			continue
		const inside = file && !path.relative(root, file).startsWith('..')
		res.push({
			label,
			kind: CompletionItemKind.Module,
			detail: file || 'builtin module',
			sortText: !file ? BUILTIN_SORT : inside ? CURRENT_MODULE_SORT : REQUIRED_MODULE_SORT,
			filterText: label,
			textEdit: TextEdit.replace(range, label),
		})
	}
	return res
}

/**
 * @param range typed part of the path
 * @param required modules which are already required
 */
export function getRequireItems(position: RequirePosition, range: Range, file: string, dasRoot: string, builtinMods: string[], required: Set<string>): CompletionItem[] {
	if (position.finished)
		return [{ label: 'public', kind: CompletionItemKind.Keyword, documentation: 'keyword public', sortText: KEYWORD_SORT }]

	const items = new Map<string, CompletionItem>()
	const add = (label: string, kind: CompletionItemKind, detail: string, sortText: string) => {
		if (!items.has(label) && !required.has(label))
			// `/` splits words in editors, so replace the whole path
			items.set(label, { label, kind, detail, sortText, filterText: label, textEdit: TextEdit.replace(range, label) })
	}

	const prefix = position.path.substring(0, position.path.lastIndexOf('/') + 1)
	const dir = path.resolve(path.dirname(file), prefix)
	// path with dots requires the extension
	const extension = prefix.startsWith('.') ? '.das' : ''
	for (const name of moduleNames(dir)) {
		const full = path.join(dir, `${name}.das`)
		if (full !== file)
			add(`${prefix}${name}${extension}`, CompletionItemKind.Module, full, CURRENT_MODULE_SORT)
	}
	for (const entry of readDir(dir)) {
		if (isSourceDir(entry) && hasModules(path.join(dir, entry.name), 2))
			add(`${prefix}${entry.name}/`, CompletionItemKind.Folder, path.join(dir, entry.name), CURRENT_MODULE_SORT)
	}
	if (position.path.startsWith('.') && /^(\.\.\/)*\.{0,2}$/.test(position.path))
		add(`${prefix}../`, CompletionItemKind.Folder, path.dirname(dir), CURRENT_MODULE_SORT)

	if (dasRoot) {
		const key = [dasRoot, ...builtinMods].join('\n')
		if (libraryCache?.key !== key)
			libraryCache = { key, modules: collectLibrary(dasRoot, new Set(builtinMods)) }
		for (const [name, moduleFile] of libraryCache.modules)
			add(name, CompletionItemKind.Module, moduleFile, REQUIRED_MODULE_SORT)
	}
	for (const name of builtinMods) {
		if (/^\w+$/.test(name))
			add(name, CompletionItemKind.Module, 'builtin module', BUILTIN_SORT)
	}
	return [...items.values()]
}
