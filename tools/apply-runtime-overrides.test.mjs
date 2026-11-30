// node --test tools/apply-runtime-overrides.test.mjs
//
// Runs the script on untouched copies of the dumped files, taken from git.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const DUMP = '8e1b5a7a';
const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'apply-runtime-overrides.mjs');
const FILES = ['Client', 'Server'].flatMap((sdk) =>
	['Basic.hpp', 'CoreUObject_classes.hpp', 'Engine_functions.cpp'].map((name) => `${sdk}/SDK/${name}`));
const scratch = mkdtempSync(join(tmpdir(), 'runtime-overrides-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const dumped = new Map(FILES.map((file) => [file, execFileSync('git', ['show', `${DUMP}:${file}`],
	{ cwd: join(here, '..'), encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true })]));

function copy(eol = '\n', change = (file, text) => text) {
	const root = mkdtempSync(join(scratch, 'dump-'));
	for (const [file, text] of dumped) {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, change(file, text).replaceAll('\n', eol));
	}
	return root;
}

const run = (root) => spawnSync(process.execPath, [script, root], { encoding: 'utf8', windowsHide: true });
const snapshot = (root) => new Map(FILES.map((file) => [file, readFileSync(join(root, file), 'utf8')]));

for (const [label, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
	test(`applies once and keeps ${label} endings and the byte order mark`, () => {
		const root = copy(eol);
		const first = run(root);
		assert.equal(first.status, 0, first.stderr);

		const applied = snapshot(root);
		for (const [file, text] of applied) {
			assert.match(text, /\/\/ runtime-override:/, file);
			assert.ok(text.startsWith('﻿'), file);
			assert.equal(text.split(eol).join('').match(/[\r\n]/), null, file);

			// Edits only add lines: every dumped line is still there, in order.
			const result = text.split(eol);
			let at = 0;
			for (const line of dumped.get(file).split('\n')) {
				at = result.indexOf(line, at) + 1;
				assert.notEqual(at, 0, `${file}: lost line ${line}`);
			}
		}
		assert.match(applied.get('Client/SDK/Basic.hpp'), /if \(FindFunctionOverride\)/);
		assert.doesNotMatch(applied.get('Server/SDK/Basic.hpp'), /if \(FindFunctionOverride\)/);

		const second = run(root);
		assert.equal(second.status, 0, second.stderr);
		assert.match(second.stdout, /already applied/);
		assert.deepEqual(snapshot(root), applied);
	});
}

for (const [label, file, find, replace] of [
	['a missing anchor', 'Server/SDK/CoreUObject_classes.hpp', 'DUMPER7_ASSERTS_UFunction;\n', ''],
	['a changed body', 'Server/SDK/Engine_functions.cpp', 'return Engine->GameViewport->World;', 'return nullptr;'],
]) {
	test(`writes nothing on ${label}`, () => {
		const root = copy('\n', (name, text) => {
			if (name !== file) return text;
			assert.ok(text.includes(find));
			return text.replace(find, replace);
		});
		const before = snapshot(root);
		const result = run(root);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /nothing written/);
		assert.ok(result.stderr.includes(file), result.stderr);
		assert.deepEqual(snapshot(root), before);
	});
}

test('rejects an override that has been edited', () => {
	const root = copy();
	assert.equal(run(root).status, 0);
	const path = join(root, 'Client/SDK/Engine_functions.cpp');
	writeFileSync(path, readFileSync(path, 'utf8').replace('return static_cast<UWorld*>(*InSDKUtils::GWorldOverride);', 'return nullptr;'));
	const before = snapshot(root);
	const result = run(root);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /has been changed/);
	assert.deepEqual(snapshot(root), before);
});
