import { Position, Range } from 'vscode-languageserver/node'

const MAX_DIFF_LINES = 1500

/** Moves ranges of an old version of the text to the current one */
export class PositionMapper {
	private readonly oldLines: string[]
	private readonly newLines: string[]
	/** old line -> new line, -1 when the line was removed */
	private readonly lines: number[]

	constructor(oldText: string, newText: string) {
		this.oldLines = oldText.split('\n')
		this.newLines = newText.split('\n')
		this.lines = matchLines(this.oldLines, this.newLines)
	}

	/** Line in the current text, -1 if it was removed */
	mapLine(line: number): number {
		return this.lines[line] ?? -1
	}

	/** Returns null if the text in the range was changed. `edited` - something else in the line was changed */
	map(range: Range): { range: Range, edited: boolean } | null {
		if (range.start.line !== range.end.line)
			return null
		const line = this.lines[range.start.line] ?? -1
		if (line < 0)
			return null
		const oldLine = this.oldLines[range.start.line]
		const newLine = this.newLines[line]
		const start = range.start.character
		const end = range.end.character
		if (oldLine === newLine)
			return { range: Range.create(line, start, line, end), edited: false }

		const minLength = Math.min(oldLine.length, newLine.length)
		let prefix = 0
		while (prefix < minLength && oldLine[prefix] === newLine[prefix])
			prefix++
		let suffix = 0
		while (suffix < minLength - prefix && oldLine[oldLine.length - suffix - 1] === newLine[newLine.length - suffix - 1])
			suffix++
		let shift = 0
		if (end > prefix) {
			if (start < oldLine.length - suffix)
				return null
			shift = newLine.length - oldLine.length
		}
		// the name can become longer: `foo|` -> `foo1|`
		const isId = (ch: string) => ch !== undefined && /\w/.test(ch)
		if (isId(newLine[end + shift]) || isId(newLine[start + shift - 1]))
			return null
		return { range: Range.create(Position.create(line, start + shift), Position.create(line, end + shift)), edited: true }
	}
}

/** Moves a declaration, its text could be changed: it's enough to find the place */
export function mapDeclaration(mapper: PositionMapper, range: Range): Range | null {
	const mapped = mapper.map(range)?.range
	if (mapped)
		return mapped
	const start = mapper.mapLine(range.start.line)
	const end = mapper.mapLine(range.end.line)
	if (start < 0)
		return null
	if (range.start.line === range.end.line || end < start)
		return Range.create(start, 0, start, 1)
	return Range.create(start, range.start.character, end, range.end.character)
}

function matchLines(a: string[], b: string[]): number[] {
	const res = new Array<number>(a.length).fill(-1)
	let start = 0
	while (start < a.length && start < b.length && a[start] === b[start]) {
		res[start] = start
		start++
	}
	let endA = a.length
	let endB = b.length
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1])
		res[--endA] = --endB

	// longest common subsequence of changed lines
	const n = endA - start
	const m = endB - start
	if (n > 0 && m > 0 && n <= MAX_DIFF_LINES && m <= MAX_DIFF_LINES) {
		const width = m + 1
		const lengths = new Uint16Array((n + 1) * width)
		for (let i = n - 1; i >= 0; i--)
			for (let j = m - 1; j >= 0; j--)
				lengths[i * width + j] = a[start + i] === b[start + j]
					? lengths[(i + 1) * width + j + 1] + 1
					: Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1])
		let i = 0
		let j = 0
		while (i < n && j < m) {
			if (a[start + i] === b[start + j])
				res[start + i++] = start + j++
			else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])
				i++
			else
				j++
		}
	}

	// edited lines: the same number of unmatched lines between matched ones
	let nextB = start
	for (let i = start; i < endA; i++) {
		if (res[i] >= 0) {
			nextB = res[i] + 1
			continue
		}
		let last = i
		while (last < endA && res[last] < 0)
			last++
		const limit = last < endA ? res[last] : endB
		if (last - i === limit - nextB) {
			for (let k = i; k < last; k++)
				res[k] = nextB + k - i
		}
		i = last - 1
	}
	return res
}
