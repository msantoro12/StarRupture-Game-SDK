#!/usr/bin/env node
// Adds the runtime overrides to a freshly dumped SDK.
//
// Event wrappers also stop calling the compiled lookup address, which only fits
// the dumped build, and find their function by name. A name that is not found
// is logged once.
//
// Usage: node tools/apply-runtime-overrides.mjs [repository root]
//
// Every override starts with a "// runtime-override:" comment. An edit that is
// already in place is skipped, so the script is safe to run again, and one an
// earlier version wrote is brought up to date. Each edit must otherwise find
// its dumped text exactly once, or nothing is written.
// The one exception: a client or server dump that never names
// FindFunctionChecked has no lookup to override, so the lookup edits are left
// out for it and the rest are applied.

import { closeSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MARKER = '// runtime-override:';
// Dropped from a header an earlier run edited: the lookup no longer behaves as dumped.
const OLD_SENTENCE = ' Left unset, the SDK behaves as dumped.';
const lines = (...text) => text.join('\n') + '\n';

const declarationsAnchor = lines(
	'namespace InSDKUtils',
	'{',
	'\tuintptr_t GetImageBase();');

const declarations = lines(
	`${MARKER} values a host can supply at run time.`,
	'#define SDK_RUNTIME_OVERRIDES 1',
	'',
	'class UObject;',
	'class UFunction;',
	'',
	'namespace InSDKUtils',
	'{',
	"\t// Replaces FindFunctionChecked. Name is the FName's 8 bytes. Must never return null.",
	'\tinline UFunction* (*FindFunctionOverride)(const UObject* Obj, uint64 Name) = nullptr;',
	'',
	'\t// Address of a UWorld pointer that UWorld::GetWorld reads instead of the dumped one.',
	'\tinline void* const* GWorldOverride = nullptr;',
	'',
	"\t// Writable stand-in for a UFunction the host can't supply. UObject::ProcessEvent skips it.",
	'\talignas(16) inline thread_local unsigned char InertFunction[0x100]{};',
	'}',
	'') + declarationsAnchor;

const SDKS = ['Client', 'Server'];
const LOOKUP = 'FindFunctionChecked';
const lookupFile = (sdk) => `${sdk}/SDK/Basic.hpp`;

const findFunctionHead = lines(
	'\tinline UFunction* FindFunctionChecked(const UObject* Obj, const FName& Name)',
	'\t{');

const findFunctionBody = lines(
	'\t\tusing FFindFunctionCheckedType = UFunction*(__fastcall*)(const UObject*, uint64);',
	'\t\tauto FindFunctionCheckedAddress = reinterpret_cast<FFindFunctionCheckedType>(GetImageBase() + Offsets::FindFunctionChecked);',
	'',
	'\t\treturn CallGameFunction(FindFunctionCheckedAddress, Obj, *reinterpret_cast<const uint64*>(&Name));',
	'\t}');

const findFunctionOverride = lines(
	`\t\t${MARKER} ask the host for the function when it has set a lookup.`,
	'\t\tif (FindFunctionOverride)',
	'\t\t\treturn FindFunctionOverride(Obj, *reinterpret_cast<const uint64*>(&Name));',
	'');

const byNameComment = `\t\t${MARKER} never call the dumped address, which only fits the dumped build.`;

const declareByName = [
	`\t${MARKER} defined in Basic.cpp, where UObject is complete.`,
	'\tUFunction* FindFunctionByName(const UObject* Obj, const FName& Name);',
];

// The lookup as an earlier version of this script wrote it, with nothing logged.
const unloggedLookup = lines(...declareByName, '') + findFunctionHead + findFunctionOverride + lines(
	byNameComment,
	'\t\treturn FindFunctionByName(Obj, Name);',
	'\t}');

const declareWarning = [
	'\tvoid WarnMissingFunction(const UObject* Obj, const FName& Name);',
	'',
	`\t${MARKER} a lookup that gives the stand-in is logged.`,
	'\tinline UFunction* WarnIfMissing(UFunction* Function, const UObject* Obj, const FName& Name)',
	'\t{',
	'\t\tif (static_cast<const void*>(Function) == InertFunction)',
	'\t\t\tWarnMissingFunction(Obj, Name);',
	'\t\treturn Function;',
	'\t}',
];

const loggedLookup = lines(...declareByName, ...declareWarning, '') + findFunctionHead + lines(
	`\t\t${MARKER} ask the host for the function when it has set a lookup.`,
	'\t\tif (FindFunctionOverride)',
	'\t\t\treturn WarnIfMissing(FindFunctionOverride(Obj, *reinterpret_cast<const uint64*>(&Name)), Obj, Name);',
	'',
	byNameComment,
	'\t\treturn WarnIfMissing(FindFunctionByName(Obj, Name), Obj, Name);',
	'\t}');

const findViaClass = lines(
	'UFunction* BasicFilesImplUtils::FindFunctionViaClass(UClass* SearchClass, const char* OuterClassName, const char* FuncName)',
	'{',
	'\treturn SearchClass->GetFunction(OuterClassName, FuncName);',
	'}');

const defineByName = lines(
	'',
	`${MARKER} the lookup used when no host has set one. It searches by name`,
	"// from the object's own class up, so a Blueprint override is the one found.",
	"// Implemented interfaces are not searched: an interface event that none of",
	"// those classes declares gets the stand-in, so the call does nothing.",
	'UFunction* InSDKUtils::FindFunctionByName(const UObject* Obj, const FName& Name)',
	'{',
	'\tUFunction* Function = Obj->Class->GetFunction(Name);',
	'\treturn Function ? Function : reinterpret_cast<UFunction*>(InertFunction);',
	'}');

const defineWarning = lines(
	'',
	`${MARKER} one warning per function name, the first time it is not found.`,
	'void InSDKUtils::WarnMissingFunction(const UObject* Obj, const FName& Name)',
	'{',
	'\t// A fixed table, so there is no lock to hold and nothing to destroy at unload.',
	'\t// Once it is full, further names are not logged.',
	'\tstatic volatile LONG64 Warned[256];',
	'\t// Offset by one: zero marks a free slot, and the name None is all zeroes.',
	'\tconst LONG64 Key = *reinterpret_cast<const LONG64*>(&Name) + 1;',
	'\tfor (volatile LONG64& Slot : Warned)',
	'\t{',
	'\t\tconst LONG64 Held = InterlockedCompareExchange64(&Slot, Key, 0);',
	'\t\tif (Held == Key)',
	'\t\t\treturn;',
	'\t\tif (Held != 0)',
	'\t\t\tcontinue;',
	'',
	'\t\tconst std::string Message = "[SDK] Function " + Name.ToString() + " not found on class " +',
	'\t\t\tObj->Class->GetName() + ", so the call does nothing.";',
	'',
	'\t\t// Goes to ModLoader.log when the loader exports ModLoaderSdkWarning. Looked up',
	'\t\t// at run time, so this DLL also loads where it does not.',
	'\t\tconst HMODULE Loader = GetModuleHandleW(L"StarRupture-ModLoader-Core.dll");',
	'\t\tconst auto Warn = reinterpret_cast<void (*)(const char*)>(Loader ? GetProcAddress(Loader, "ModLoaderSdkWarning") : nullptr);',
	'\t\tif (Warn)',
	'\t\t\tWarn(Message.c_str());',
	'\t\telse',
	'\t\t\tOutputDebugStringA((Message + "\\n").c_str());',
	'\t\treturn;',
	'\t}',
	'}');

const processEventHead = lines(
	'\tvoid ProcessEvent(class UFunction* Function, void* Parms) const',
	'\t{');

const processEventBody = lines(
	'\t\tInSDKUtils::CallGameFunction(InSDKUtils::GetVirtualFunction<void(*)(const UObject*, class UFunction*, void*)>(this, Offsets::ProcessEventIdx), this, Function, Parms);',
	'\t}');

const processEventOverride = lines(
	`\t\t${MARKER} skip a missing function and the stand-in.`,
	'\t\tif (!Function || static_cast<const void*>(Function) == InSDKUtils::InertFunction)',
	'\t\t\treturn;',
	'');

const sizeCheckAnchor = lines('DUMPER7_ASSERTS_UFunction;');

const sizeCheck = sizeCheckAnchor + lines(
	`${MARKER} wrappers read and write UFunction members through the stand-in.`,
	'static_assert(sizeof(UFunction) <= sizeof(InSDKUtils::InertFunction), "InSDKUtils::InertFunction is smaller than UFunction");');

const getWorldHead = lines(
	'class UWorld* UWorld::GetWorld()',
	'{');

const getWorldBody = lines(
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

const getWorldOverride = lines(
	`\t${MARKER} read the host's world pointer when set. It may point at null.`,
	'\tif (InSDKUtils::GWorldOverride)',
	'\t\treturn static_cast<UWorld*>(*InSDKUtils::GWorldOverride);',
	'');

const insertInBody = (file, name, head, added, body) => ({ file, name, from: head + body, to: head + added + body });

// The second "from" is a header that already has the override. "earlier" is
// what this script wrote before, replaced even though the override is present.
const lookupEdits = (sdk) => [
	{
		file: lookupFile(sdk),
		name: LOOKUP,
		from: [findFunctionHead + findFunctionBody, findFunctionHead + findFunctionOverride + findFunctionBody],
		earlier: [unloggedLookup],
		to: loggedLookup,
	},
	{ file: `${sdk}/SDK/Basic.cpp`, name: 'lookup by name', from: findViaClass, to: findViaClass + defineByName },
	{ file: `${sdk}/SDK/Basic.cpp`, name: 'missing function warning', from: defineByName, to: defineByName + defineWarning },
];

const edits = SDKS.flatMap((sdk) => [
	{ file: `${sdk}/SDK/Basic.hpp`, name: 'declarations', from: declarationsAnchor, to: declarations },
	...lookupEdits(sdk).map((edit) => ({ lookupOf: sdk, ...edit })),
	insertInBody(`${sdk}/SDK/CoreUObject_classes.hpp`, 'UObject::ProcessEvent', processEventHead, processEventOverride, processEventBody),
	{ file: `${sdk}/SDK/CoreUObject_classes.hpp`, name: 'UFunction size check', from: sizeCheckAnchor, to: sizeCheck },
	insertInBody(`${sdk}/SDK/Engine_functions.cpp`, 'UWorld::GetWorld', getWorldHead, getWorldOverride, getWorldBody),
]);

// Matches whole lines only: the text must begin at the start of a line.
function positions(text, part) {
	const found = [];
	for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) {
		if (at === 0 || text[at - 1] === '\n' || text[at - 1] === '﻿') found.push(at);
	}
	return found;
}

// Whether any source of one SDK names the lookup. The declarations this script
// adds name it in a comment, so they don't count.
function namesLookup(root, sdk) {
	const first = join(root, lookupFile(sdk));
	let paths;
	try {
		readFileSync(first);
		paths = readdirSync(join(root, sdk), { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile() && /\.(h|hpp|inl|cpp)$/i.test(entry.name))
			.map((entry) => join(entry.parentPath, entry.name));
	} catch {
		return true; // keep the edit, so an unreadable file is reported
	}
	const added = declarations.slice(0, -declarationsAnchor.length);
	return [first, ...paths].some((path) =>
		readFileSync(path, 'utf8').replaceAll('\r\n', '\n').replace(OLD_SENTENCE, '').replace(added, '').includes(LOOKUP));
}

// Writes every file beside its target first, so a failed write changes nothing.
function replaceFiles(changed) {
	const temporary = [];
	const replaced = [];
	try {
		for (const [name, file] of changed) {
			const path = `${file.path}.runtime-overrides.tmp`;
			const handle = openSync(path, 'wx');
			temporary.push({ name, path, target: file.path });
			try {
				writeFileSync(handle, file.text, 'utf8');
			} finally {
				closeSync(handle);
			}
		}
		for (const { name, path, target } of temporary) {
			renameSync(path, target);
			replaced.push(name);
		}
	} catch (error) {
		error.replaced = replaced;
		throw error;
	} finally {
		for (const { path } of temporary) rmSync(path, { force: true });
	}
}

function apply(root) {
	const files = new Map();
	const errors = [];
	const withoutLookup = SDKS.filter((sdk) => !namesLookup(root, sdk));

	for (const edit of edits) {
		if (withoutLookup.includes(edit.lookupOf)) continue;

		let file = files.get(edit.file);
		if (!file) {
			const path = join(root, edit.file);
			let bytes;
			try {
				bytes = readFileSync(path);
			} catch (error) {
				errors.push(`${edit.file}: cannot read (${error.code})`);
				continue;
			}
			const text = bytes.toString('utf8');
			if (!Buffer.from(text, 'utf8').equals(bytes)) {
				errors.push(`${edit.file}: not valid UTF-8`);
				continue;
			}
			file = { path, original: text, text: text.replace(OLD_SENTENCE, ''), eol: text.includes('\r\n') ? '\r\n' : '\n' };
			files.set(edit.file, file);
		}

		const forms = [edit.from].flat().map((form) => form.replaceAll('\n', file.eol));
		const to = edit.to.replaceAll('\n', file.eol);
		if (positions(file.text, to).length === 1) continue;

		const find = (from) => positions(file.text, from).map((at) => ({ at, from }));
		const earlier = (edit.earlier ?? []).flatMap((form) => find(form.replaceAll('\n', file.eol)));
		const matches = earlier.length ? earlier : forms.flatMap(find);
		// An override that is present but not exactly as written here must not be applied over.
		const added = edit.to.split('\n').filter((line) => !forms[0].split(file.eol).includes(line));
		const ownMarker = added.find((line) => line.includes(MARKER)).trim();
		if (!earlier.length && file.text.includes(ownMarker)) {
			errors.push(`${edit.file}: ${edit.name}: the override is present but has been changed`);
		} else if (matches.length !== 1) {
			errors.push(`${edit.file}: ${edit.name}: expected the dumped text exactly once, found ${matches.length}. ` +
				'The anchor is missing or the dumped body has changed.');
		} else {
			const [{ at, from }] = matches;
			file.text = file.text.slice(0, at) + to + file.text.slice(at + from.length);
		}
	}

	if (errors.length) throw new Error(errors.join('\n'));

	const changed = [...files].filter(([, file]) => file.text !== file.original);
	replaceFiles(changed);
	return { changed: changed.map(([name]) => name), withoutLookup };
}

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
try {
	const { changed, withoutLookup } = apply(root);
	console.log(changed.length ? changed.map((name) => `changed ${name}`).join('\n') : 'Runtime overrides already applied.');
	for (const sdk of withoutLookup) {
		console.log(`note: the ${sdk.toLowerCase()} dump has no ${LOOKUP}, so there is no function lookup to override.`);
	}
} catch (error) {
	const outcome = error.replaced?.length
		? `stopped after replacing ${error.replaced.join(', ')}. Run it again.`
		: 'nothing written.';
	console.error(`apply-runtime-overrides: ${outcome}\n${error.message}`);
	process.exitCode = 1;
}
