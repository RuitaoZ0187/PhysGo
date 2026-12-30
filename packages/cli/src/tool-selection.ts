import {
	allToolNames,
	applyToolModifiers,
	createToolNameMatcher,
	getToolListError,
	isToolModifier,
} from "@earendil-works/pi-coding-agent";
import { MANAGED_BUILTIN_TOOL_NAMES } from "@physgo/permission";

// Pi's permission extension registers same-named replacements for these seven
// tools. They stay active as extension tools under --no-builtin-tools.
const managed = new Set<string>([...MANAGED_BUILTIN_TOOL_NAMES, "grep", "find", "ls"]);
const builtins: ReadonlySet<string> = allToolNames;

export function selectProductTools(
	available: string[],
	filter: { tools?: string[]; excludeTools?: string[]; noTools?: boolean; noBuiltinTools?: boolean },
): string[] {
	const { tools, excludeTools, noTools, noBuiltinTools } = filter;
	const error = tools && getToolListError(tools);
	if (error) throw new Error(`Invalid tools option: ${error}`);
	const granted = [...new Set(available)];
	const excluded = createToolNameMatcher(excludeTools ?? []);
	if (tools && !tools.some(isToolModifier)) {
		const selected = createToolNameMatcher(tools);
		return granted.filter((name) => selected(name) && !excluded(name));
	}
	const defaults = noTools
		? []
		: noBuiltinTools
			? granted.filter((name) => !builtins.has(name) || managed.has(name))
			: granted;
	// Apply explicit removals after extension activation, so re-registering an
	// override cannot undo a user's -name. Never return names outside the grant.
	const selected = new Set(applyToolModifiers(defaults, tools ?? []));
	return granted.filter((name) => selected.has(name) && !excluded(name));
}
