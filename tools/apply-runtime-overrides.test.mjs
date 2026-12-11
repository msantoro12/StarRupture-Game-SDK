// node --test tools/apply-runtime-overrides.test.mjs
//
// Runs the script on small stand-ins for the dumped files, holding only the
// text it looks for.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'apply-runtime-overrides.mjs');
const scratch = mkdtempSync(join(tmpdir(), 'runtime-overrides-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

// A dumped file starts with a byte order mark.
const file = (...text) => '﻿#pragma once\n\n' + text.join('\n') + '\n';

const offsets = [
	'namespace Offsets',
	'{',
	'\tconstexpr int32 FindFunctionChecked  = 0x01780910;',
	'}',
	'',
].join('\n');

const finder = [
	'',
	'\tinline UFunction* FindFunctionChecked(const UObject* Obj, const FName& Name)',
	'\t{',
	'\t\tusing FFindFunctionCheckedType = UFunction*(__fastcall*)(const UObject*, uint64);',
	'\t\tauto FindFunctionCheckedAddress = reinterpret_cast<FFindFunctionCheckedType>(GetImageBase() + Offsets::FindFunctionChecked);',
	'',
	'\t\treturn CallGameFunction(FindFunctionCheckedAddress, Obj, *reinterpret_cast<const uint64*>(&Name));',
	'\t}',
	'',
].join('\n');

const basic = (...members) => ['namespace InSDKUtils', '{', '\tuintptr_t GetImageBase();', ...members, '}'].join('\n');

const coreClasses = file(
	'class UObject',
	'{',
	'public:',
	'\tvoid ProcessEvent(class UFunction* Function, void* Parms) const',
	'\t{',
	'\t\tInSDKUtils::CallGameFunction(InSDKUtils::GetVirtualFunction<void(*)(const UObject*, class UFunction*, void*)>(this, Offsets::ProcessEventIdx), this, Function, Parms);',
	'\t}',
	'};',
	'',
	'DUMPER7_ASSERTS_UFunction;');

const engineFunctions = file(
	'class UWorld* UWorld::GetWorld()',
	'{',
	'\tif constexpr (Offsets::GWorld != 0)',
	'\t\treturn *reinterpret_cast<UWorld**>(InSDKUtils::GetImageBase() + Offsets::GWorld);',
	'',
	'\tif (UEngine* Engine = UEngine::GetEngine())',
	'\t{',
	'\t\tif (!Engine->GameViewport)',
	'\t\t\treturn nullptr;',
	'',
	'\t\treturn Engine->GameViewport->World;',
	'\t}',
	'',
	'\treturn nullptr;',
	'}');

const basicSource = file(
	'UFunction* BasicFilesImplUtils::FindFunctionViaClass(UClass* SearchClass, const char* OuterClassName, const char* FuncName)',
	'{',
	'\treturn SearchClass->GetFunction(OuterClassName, FuncName);',
	'}');

const dumped = new Map([
	['Client/SDK/Basic.hpp', file(offsets, basic(finder))],
	['Client/SDK/CoreUObject_classes.hpp', coreClasses],
	['Client/SDK/Engine_functions.cpp', engineFunctions],
	['Server/SDK/Basic.hpp', file(offsets, basic(finder))],
	['Server/SDK/Basic.cpp', basicSource],
	['Server/SDK/CoreUObject_classes.hpp', coreClasses],
	['Server/SDK/Engine_functions.cpp', engineFunctions],
]);
const FILES = [...dumped.keys()];

// Dumps from before one or both SDKs had a function lookup.
const withoutLookup = (...sdks) => (name, text) =>
	sdks.some((sdk) => name === `${sdk}/SDK/Basic.hpp`) ? text.replace(offsets, '').replace(finder, '') : text;

function copy(eol = '\n', change = (name, text) => text, extra = []) {
	const root = mkdtempSync(join(scratch, 'dump-'));
	for (const [name, text] of [...dumped, ...extra]) {
		const path = join(root, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, change(name, text).replaceAll('\n', eol));
	}
	return root;
}

const run = (root) => spawnSync(process.execPath, [script, root], { encoding: 'utf8', windowsHide: true });
const snapshot = (root) => new Map(FILES.map((name) => [name, readFileSync(join(root, name), 'utf8')]));
const temporaries = (root) => readdirSync(root, { recursive: true }).filter((name) => name.endsWith('.tmp'));

// Edits only add lines: every dumped line is still there, in order. The one
// exception is the server's lookup body, which is replaced.
function assertKept(name, before, after, eol) {
	assert.ok(after.startsWith('﻿'), name);
	assert.equal(after.split(eol).join('').match(/[\r\n]/), null, name);
	const result = after.split(eol);
	let at = 0;
	for (const line of before.split(eol)) {
		at = result.indexOf(line, at) + 1;
		assert.notEqual(at, 0, `${name}: lost line ${line}`);
	}
}

for (const [label, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
	test(`applies once and keeps ${label} endings and the byte order mark`, () => {
		const root = copy(eol);
		const original = snapshot(root);
		const first = run(root);
		assert.equal(first.status, 0, first.stderr);
		assert.doesNotMatch(first.stdout, /note:/);

		const applied = snapshot(root);
		for (const [name, text] of applied) {
			assert.match(text, /\/\/ runtime-override:/, name);
			if (name !== 'Server/SDK/Basic.hpp') assertKept(name, original.get(name), text, eol);
		}
		for (const sdk of ['Client', 'Server']) {
			assert.match(applied.get(`${sdk}/SDK/Basic.hpp`), /if \(FindFunctionOverride\)/, sdk);
		}
		assert.match(applied.get('Client/SDK/Basic.hpp'), /GetImageBase\(\) \+ Offsets::FindFunctionChecked/);
		assert.doesNotMatch(applied.get('Server/SDK/Basic.hpp'), /GetImageBase\(\) \+ Offsets::FindFunctionChecked/);
		assert.match(applied.get('Server/SDK/Basic.hpp'), /return FindFunctionByName\(Obj, Name\);/);
		assert.match(applied.get('Server/SDK/Basic.cpp'), /UFunction\* InSDKUtils::FindFunctionByName\(/);
		assert.deepEqual(temporaries(root), []);

		const second = run(root);
		assert.equal(second.status, 0, second.stderr);
		assert.match(second.stdout, /already applied/);
		assert.deepEqual(snapshot(root), applied);
	});

	for (const missing of [['Client'], ['Server'], ['Client', 'Server']]) {
		test(`applies the rest with no lookup in ${missing.join(' and ')} (${label})`, () => {
			const root = copy(eol, withoutLookup(...missing));
			const original = snapshot(root);
			const first = run(root);
			assert.equal(first.status, 0, first.stderr);

			const applied = snapshot(root);
			for (const [name, text] of applied) {
				// With no server lookup there is nothing to add to its Basic.cpp.
				if (name === 'Server/SDK/Basic.cpp' && missing.includes('Server')) {
					assert.equal(text, original.get(name), name);
					continue;
				}
				assert.match(text, /\/\/ runtime-override:/, name);
				if (name !== 'Server/SDK/Basic.hpp') assertKept(name, original.get(name), text, eol);
			}

			const second = run(root);
			assert.equal(second.status, 0, second.stderr);
			assert.match(second.stdout, /already applied/);
			assert.deepEqual(snapshot(root), applied);

			for (const sdk of ['Client', 'Server']) {
				const header = applied.get(`${sdk}/SDK/Basic.hpp`);
				assert.match(header, /#define SDK_RUNTIME_OVERRIDES 1/, sdk);
				assert.match(header, /\(\*FindFunctionOverride\)\(const UObject\* Obj, uint64 Name\)/, sdk);
				const lacks = missing.includes(sdk);
				assert.equal(header.includes('if (FindFunctionOverride)'), !lacks, sdk);
				for (const { stdout } of [first, second]) {
					const note = `note: the ${sdk.toLowerCase()} dump has no FindFunctionChecked`;
					assert.equal(stdout.includes(note), lacks, sdk);
				}
			}
		});
	}
}

for (const [label, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
	test(`moves an already overridden server header to the lookup by name (${label})`, () => {
		const override = [
			'\t\t// runtime-override: ask the host for the function when it has set a lookup.',
			'\t\tif (FindFunctionOverride)',
			'\t\t\treturn FindFunctionOverride(Obj, *reinterpret_cast<const uint64*>(&Name));',
			'',
			'',
		].join('\n');
		const fresh = copy(eol);
		assert.equal(run(fresh).status, 0);

		const older = copy(eol, (name, text) =>
			name === 'Server/SDK/Basic.hpp' ? text.replace('\t{\n', `\t{\n${override}`) : text);
		const result = run(older);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(snapshot(older), snapshot(fresh));
	});
}

function assertRefused(root, expected) {
	const before = snapshot(root);
	const result = run(root);
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, /nothing written/);
	assert.match(result.stderr, expected);
	assert.deepEqual(snapshot(root), before);
}

for (const [label, name, find, replace] of [
	['a missing anchor', 'Server/SDK/CoreUObject_classes.hpp', 'DUMPER7_ASSERTS_UFunction;\n', ''],
	['a changed body', 'Server/SDK/Engine_functions.cpp', 'return Engine->GameViewport->World;', 'return nullptr;'],
	['a changed lookup body', 'Client/SDK/Basic.hpp', 'return CallGameFunction(', 'return Call('],
	['a lookup offset with no function', 'Client/SDK/Basic.hpp', finder, ''],
	['a changed server lookup body', 'Server/SDK/Basic.hpp', 'return CallGameFunction(', 'return Call('],
	['a changed server lookup source', 'Server/SDK/Basic.cpp', 'return SearchClass->', 'return Class->'],
]) {
	test(`writes nothing on ${label}`, () => {
		const root = copy('\n', (file, text) => {
			if (file !== name) return text;
			assert.ok(text.includes(find));
			return text.replace(find, replace);
		});
		assertRefused(root, new RegExp(name));
	});
}

for (const sdk of ['Client', 'Server']) {
	test(`writes nothing when only a ${sdk} wrapper still names the lookup`, () => {
		const wrapper = file('\tFunc = InSDKUtils::FindFunctionChecked(this, Name);');
		assertRefused(copy('\n', withoutLookup(sdk), [[`${sdk}/SDK/Some_functions.cpp`, wrapper]]),
			new RegExp(`${sdk}/SDK/Basic\\.hpp: FindFunctionChecked`));
	});
}

test('writes nothing when an output cannot be written', () => {
	const root = copy();
	// A folder where the last output's temporary file goes makes that write fail.
	const blocker = join(root, 'Server/SDK/Engine_functions.cpp.runtime-overrides.tmp');
	mkdirSync(blocker);
	writeFileSync(join(blocker, 'keep'), '');
	assertRefused(root, /runtime-overrides\.tmp/);
	assert.ok(existsSync(join(blocker, 'keep')));
	assert.equal(temporaries(root).length, 1);
});

test('rejects an override that has been edited', () => {
	const root = copy();
	assert.equal(run(root).status, 0);
	const path = join(root, 'Client/SDK/Engine_functions.cpp');
	writeFileSync(path, readFileSync(path, 'utf8').replace('return static_cast<UWorld*>(*InSDKUtils::GWorldOverride);', 'return nullptr;'));
	assertRefused(root, /has been changed/);
});
