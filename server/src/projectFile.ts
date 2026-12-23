import { spawn } from 'child_process'
import fs = require('fs')
import os = require('os')
import path = require('path')

const MAX_FILES = 2000
const MAX_DEPTH = 8
const CACHE_TIME = 10000
const TIMEOUT = 10000

/** Nearest *.das_project from the directory of the file up to the workspace. Several projects in one directory are ambiguous. */
export function findProjectFile(file: string, workspaceFolder: string): string | null {
	const root = path.resolve(workspaceFolder)
	let dir = path.dirname(path.resolve(file))
	const inside = path.relative(root, dir)
	if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside))
		return null
	for (; ;) {
		let projects: string[] = []
		try {
			projects = fs.readdirSync(dir).filter(it => it.endsWith('.das_project'))
		}
		catch { /* empty */ }
		if (projects.length > 0)
			return projects.length === 1 ? path.join(dir, projects[0]) : null
		if (dir === root || path.dirname(dir) === dir)
			return null
		dir = path.dirname(dir)
	}
}

export interface Compiler {
	path: string
	scriptDir: string
	/** arguments from settings, for example -dasroot */
	args: (script: string) => string[]
}

export interface ResolvedModule {
	/** both are empty when the project leaves the name to the default rules */
	mod: string
	file: string
}

/** Names to ask the project about, there is no way to list them */
interface Candidates {
	names: Set<string>
	/** names from `require` in files of the project */
	used: Set<string>
}

function collectCandidates(projectFile: string): Candidates {
	const names = new Set<string>()
	const used = new Set<string>()
	const root = path.dirname(projectFile)
	let count = 0
	const visit = (dir: string, parts: string[]) => {
		let entries: fs.Dirent[] = []
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true })
		}
		catch { /* empty */ }
		for (const entry of entries) {
			if (count >= MAX_FILES)
				return
			if (entry.name.startsWith('.') || entry.name === 'node_modules')
				continue
			const full = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				if (parts.length < MAX_DEPTH)
					visit(full, [...parts, entry.name])
			}
			else if (entry.name.endsWith('.das')) {
				count++
				const segments = [...parts, entry.name.substring(0, entry.name.length - '.das'.length)]
				// the project can use any directory as a root
				for (let i = 0; i < segments.length; i++) {
					names.add(segments.slice(i).join('/'))
					names.add(segments.slice(i).join('.'))
				}
				try {
					for (const match of fs.readFileSync(full, 'utf8').matchAll(/^\s*require\s+([^\s?]+)/gm)) {
						used.add(match[1])
						names.add(match[1])
					}
				}
				catch { /* empty */ }
			}
		}
	}
	visit(root, [])
	// if (req == "engine.core")
	for (const match of fs.readFileSync(projectFile, 'utf8').matchAll(/"([\w./%]+)"/g))
		names.add(match[1])
	return { names, used }
}

function runResolver(compiler: Compiler, projectFile: string, from: string, names: string[], onError?: (output: string) => void): Promise<Map<string, ResolvedModule> | null> {
	const script = path.join(compiler.scriptDir, 'resolve_requires.das')
	if (!fs.existsSync(script)) // old compiler
		return Promise.resolve(null)
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'das_requires_'))
	const namesFile = path.join(tempDir, 'names')
	const resultFile = path.join(tempDir, 'result')
	fs.writeFileSync(namesFile, names.join('\n'))
	const args = [...compiler.args(script), '--project-file', projectFile, '--from', from, '--names', namesFile, '--result', resultFile]
	return new Promise<Map<string, ResolvedModule> | null>(resolve => {
		let output = ''
		const child = spawn(compiler.path, args, { cwd: compiler.scriptDir, timeout: TIMEOUT })
		child.stdout.on('data', data => output += data)
		child.stderr.on('data', data => output += data)
		child.on('error', error => {
			output += error
			resolve(null)
		})
		child.on('close', code => {
			if (code !== 0 || !fs.existsSync(resultFile)) {
				console.error(`Failed to resolve modules with ${projectFile}:`, output)
				onError?.(output)
				resolve(null)
				return
			}
			const res = new Map<string, ResolvedModule>()
			for (const line of fs.readFileSync(resultFile, 'utf8').split('\n')) {
				const [name, mod, file] = line.split('\t')
				if (file !== undefined)
					res.set(name, { mod, file })
			}
			resolve(res)
		})
	}).finally(() => fs.rmSync(tempDir, { recursive: true, force: true }))
}

const checkedProjects = new Map<string, Promise<boolean>>()

/** The compiler can't check files at all when the project is broken. `onError` is called once for each version of the project */
export function isProjectValid(compiler: Compiler, projectFile: string, onError: (output: string) => void): Promise<boolean> {
	let time = 0
	try {
		time = fs.statSync(projectFile).mtimeMs
	}
	catch { /* empty */ }
	const key = [compiler.path, ...compiler.args(''), projectFile, time].join('\n')
	let res = checkedProjects.get(key)
	if (!res) {
		res = runResolver(compiler, projectFile, projectFile, [], onError).then(it => it !== null)
		checkedProjects.set(key, res)
	}
	return res
}

function declaredModule(file: string): string {
	try {
		return /^\s*module\s+(\w+)/m.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? ''
	}
	catch {
		return ''
	}
}

export interface ProjectModules {
	/** require name -> file, empty for builtin modules */
	modules: Map<string, string>
	/** names which use the default rules */
	isDefault: (name: string) => boolean
}

async function resolveModules(compiler: Compiler, projectFile: string, from: string, libraryNames: string[], builtinMods: string[]): Promise<ProjectModules | null> {
	const { names, used } = collectCandidates(projectFile)
	libraryNames.forEach(it => names.add(it))
	const resolved = await runResolver(compiler, projectFile, from, [...names])
	if (!resolved)
		return null

	const builtin = new Set(builtinMods)
	const modules = new Map<string, string>()
	const byFile = new Map<string, string[]>()
	for (const [name, it] of resolved) {
		if (builtin.has(it.mod)) {
			if (it.mod === name)
				modules.set(name, '')
			continue
		}
		if (!it.file)
			continue
		const file = path.resolve(path.dirname(projectFile), it.file)
		if (!fs.existsSync(file) || file === path.resolve(from))
			continue
		byFile.set(file, [...(byFile.get(file) ?? []), name])
	}
	// the same file can have many names: game/player, game.player. Prefer the one which is already used in the project
	const usedDots = [...used].filter(it => /^\w+(\.\w+)+$/.test(it)).length
	const usedSlashes = [...used].filter(it => it.includes('/') && !it.startsWith('daslib/')).length
	const penalty = (name: string) => (used.has(name) ? 0 : 1000) + ((usedDots > usedSlashes ? name.includes('/') : name.includes('.')) ? 500 : 0) + name.length
	for (const [file, fileNames] of byFile) {
		// the compiler checks that the name returned by the project is the declared one
		const declared = declaredModule(file)
		const valid = fileNames.filter(it => !declared || resolved.get(it).mod === declared)
		if (valid.length > 0)
			modules.set(valid.reduce((a, b) => penalty(b) < penalty(a) ? b : a), file)
	}
	return {
		modules,
		isDefault: name => {
			const it = resolved.get(name)
			return it !== undefined && !it.mod && !it.file
		},
	}
}

const cache = new Map<string, { time: number, result: Promise<ProjectModules | null> }>()

export function getProjectModules(compiler: Compiler, projectFile: string, from: string, libraryNames: string[], builtinMods: string[]): Promise<ProjectModules | null> {
	const key = [compiler.path, ...compiler.args(''), projectFile, from].join('\n')
	const now = Date.now()
	const cached = cache.get(key)
	if (cached && now - cached.time < CACHE_TIME)
		return cached.result
	const result = resolveModules(compiler, projectFile, from, libraryNames, builtinMods).catch(e => {
		console.error('Failed to resolve project modules', e)
		return null
	})
	cache.set(key, { time: now, result })
	return result
}
