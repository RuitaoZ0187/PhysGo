/**
 * Inline `/subagent` SettingsList UI.
 *
 * Migrated from the legacy subagents plugin host module. Pure config-update
 * helpers live in `packages/features/subagents/src/settings.ts` and are imported
 * from there rather than duplicated here.
 */
import { FramedContainer, scopedTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Input,
	type SettingItem,
	SettingsList,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import {
	applyCodexDefaultSelection,
	applyRoleRouteSelection,
	applySettingChange,
	CODEX_EFFORTS,
	type CodexEffort,
	chatLabel,
	codexDefaultModelChoices,
	codexModelChoices,
	codexRangeSummary,
	configPathFor,
	type FixedRoleName,
	findModel,
	isValidKeybindingString,
	listModelsInScope,
	type ModelOption,
	modelRef,
	parseModelRef,
	roleModelChoices,
	type SubagentsConfig,
	saveConfig,
	type ThinkingLevel,
	thinkingLevelsForModel,
	toggleCodexEffort,
	toggleCodexModel,
} from "@physgo/subagents";
import { PickerComponent, type PickerOption } from "./picker.ts";

function filterScopedCodexModels(ctx: unknown, options: ModelOption[]): ModelOption[] {
	if (!(ctx as { limitModelsToScope?: boolean } | null)?.limitModelsToScope) return options;
	const allowed = new Set(listModelsInScope(ctx).map(modelRef));
	return options.filter((model) => allowed.has(modelRef(model)));
}

function defaultThinkingFor(model: ModelOption | undefined, allowed?: readonly string[]): ThinkingLevel {
	const levels = allowed ? (allowed as ThinkingLevel[]) : thinkingLevelsForModel(model);
	if (levels.includes("high")) return "high";
	if (levels.includes("off")) return "off";
	return levels[0] ?? "off";
}

function defaultCodexEffort(allowed: readonly CodexEffort[]): CodexEffort {
	if (allowed.includes("high")) return "high";
	return allowed[0] ?? "high";
}

/** Tracks focus and swaps the active step of a chained picker flow. */
class FlowHost implements Component {
	private active: Component;
	private _focused = false;
	private readonly tui: TUI;

	constructor(tui: TUI, initial: Component) {
		this.tui = tui;
		this.active = initial;
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		try {
			(this.active as any).focused = value;
		} catch {}
	}

	setActive(component: Component): void {
		this.active = component;
		try {
			(component as any).focused = this._focused;
		} catch {}
		this.tui.requestRender();
	}

	render(width: number): string[] {
		return this.active.render(width) as string[];
	}

	invalidate(): void {
		this.active.invalidate?.();
	}

	handleInput(data: string): void {
		this.active.handleInput?.(data);
		this.tui.requestRender();
	}

	handleMouse(event: any): any {
		return (this.active as any).handleMouse?.(event);
	}
}

const THINKING_DESCRIPTIONS: Record<string, string> = {
	off: "No reasoning",
	low: "Light reasoning",
	medium: "Moderate reasoning",
	high: "Deep reasoning",
	xhigh: "Extra-high reasoning",
	max: "Maximum reasoning",
};

function doneSubmenu(done: (value?: string) => void): void {
	done(undefined);
}

function makeRoleFlow(args: {
	role: FixedRoleName;
	ctx: unknown;
	tui: TUI;
	theme: any;
	getConfig: () => SubagentsConfig;
	persist: (next: SubagentsConfig) => string | undefined;
	done: (value?: string) => void;
}): Component {
	const { role, ctx, tui, theme, getConfig, persist, done } = args;
	const models = roleModelChoices(ctx);
	const current = getConfig().roles[role];
	const currentRef = `${current.provider}/${current.model}`;
	let host: FlowHost;

	const buildModelPicker = (preselectRef: string): PickerComponent =>
		new PickerComponent({
			title: `${chatLabel(role)} · model`,
			subtitle:
				models.length > 0
					? `范围与 /model 一致（/scoped-models）· 当前 ${currentRef}`
					: "当前 /model 范围内没有可选模型；按 Esc 返回",
			options: models.map((m) => ({
				value: modelRef(m),
				label: modelRef(m),
				description: `${m.reasoning ? "reasoning" : "no reasoning"}${modelRef(m) === currentRef ? " · current" : ""}`,
			})),
			preselect: preselectRef,
			searchable: true,
			maxVisible: 10,
			hint: "Type to filter · ↑↓ Select · Enter Choose · Esc Back",
			theme,
			clickToNavigate: true,
			onSelect: (ref) => {
				const parsed = parseModelRef(ref);
				const selected = parsed ? findModel(models, parsed.provider, parsed.model) : undefined;
				if (!parsed || !selected) return;
				const levels = thinkingLevelsForModel(selected);
				const sameModel = ref === currentRef;
				let preselectLevel: ThinkingLevel =
					sameModel && levels.includes(current.thinking) ? current.thinking : defaultThinkingFor(selected);
				if (!levels.includes(preselectLevel)) preselectLevel = defaultThinkingFor(selected);
				let thinkingPicker: PickerComponent;
				thinkingPicker = new PickerComponent({
					title: `${chatLabel(role)} · thinking`,
					subtitle: `模型 ${ref} · 可选：${levels.join(" / ")}`,
					options: levels.map((level) => ({
						value: level,
						label: level,
						description: `${THINKING_DESCRIPTIONS[level] ?? ""}${sameModel && level === current.thinking ? " · current" : ""}`,
					})),
					preselect: preselectLevel,
					maxVisible: 8,
					hint: "↑↓ Select · Enter Save · Esc Back",
					theme,
					onSelect: (level) => {
						const result = applyRoleRouteSelection(getConfig(), role, ref, level, models);
						if (result.error || !result.config) {
							thinkingPicker.setError(result.error ?? "invalid configuration");
							tui.requestRender();
							return;
						}
						const err = persist(result.config);
						if (err) {
							thinkingPicker.setError(err);
							tui.requestRender();
							return;
						}
						doneSubmenu(done);
					},
					onCancel: () => host.setActive(buildModelPicker(ref)),
				});
				host.setActive(thinkingPicker);
			},
			onCancel: () => doneSubmenu(done),
		});

	const initial = buildModelPicker(currentRef);
	host = new FlowHost(tui, initial);
	return host;
}

function makeCodexDefaultFlow(args: {
	ctx: unknown;
	tui: TUI;
	theme: any;
	getConfig: () => SubagentsConfig;
	persist: (next: SubagentsConfig) => string | undefined;
	done: (value?: string) => void;
}): Component {
	const { ctx, tui, theme, getConfig, persist, done } = args;
	const models = filterScopedCodexModels(ctx, codexDefaultModelChoices(getConfig(), ctx));
	const current = getConfig().roles.codex;
	let host: FlowHost;

	const buildModelPicker = (preselectId: string): PickerComponent =>
		new PickerComponent({
			title: "codex default · model",
			subtitle: `默认模型必须在 codex allowed range 内 · 当前 openai/${current.defaultModel} · ${current.defaultThinking}`,
			options: models.map((m) => ({
				value: m.id,
				label: `openai/${m.id}`,
				description: m.id === current.defaultModel ? "current default" : "allowed",
			})),
			preselect: preselectId,
			maxVisible: 8,
			hint: "↑↓ Select · Enter Choose · Esc Back",
			theme,
			clickToNavigate: true,
			onSelect: (modelId) => {
				const cfg = getConfig();
				const efforts = codexAllowedEfforts(cfg, modelId);
				if (efforts.length === 0) {
					host.setActive(buildModelPicker(modelId));
					return;
				}
				const same = modelId === cfg.roles.codex.defaultModel;
				const preselectEffort =
					same && efforts.includes(cfg.roles.codex.defaultThinking)
						? cfg.roles.codex.defaultThinking
						: defaultCodexEffort(efforts);
				let thinkingPicker: PickerComponent;
				thinkingPicker = new PickerComponent({
					title: "codex default · thinking",
					subtitle: `模型 openai/${modelId} · 该模型允许：${efforts.join(" / ")}`,
					options: efforts.map((effort) => ({
						value: effort,
						label: effort,
						description: `${THINKING_DESCRIPTIONS[effort] ?? ""}${same && effort === cfg.roles.codex.defaultThinking ? " · current" : ""}`,
					})),
					preselect: preselectEffort,
					maxVisible: 8,
					hint: "↑↓ Select · Enter Save default · Esc Back",
					theme,
					onSelect: (effort) => {
						const result = applyCodexDefaultSelection(getConfig(), modelId, effort);
						if (result.error || !result.config) {
							thinkingPicker.setError(result.error ?? "invalid configuration");
							tui.requestRender();
							return;
						}
						const err = persist(result.config);
						if (err) {
							thinkingPicker.setError(err);
							tui.requestRender();
							return;
						}
						doneSubmenu(done);
					},
					onCancel: () => host.setActive(buildModelPicker(modelId)),
				});
				host.setActive(thinkingPicker);
			},
			onCancel: () => doneSubmenu(done),
		});

	const hostRef: FlowHost = new FlowHost(tui, buildModelPicker(current.defaultModel));
	host = hostRef;
	return hostRef;
}

function codexAllowedEfforts(config: SubagentsConfig, model: string): CodexEffort[] {
	const allowed = config.roles.codex.allowed[model] ?? [];
	return CODEX_EFFORTS.filter((e) => allowed.includes(e));
}

/** Multi-select codex allowed range: models list -> efforts checklist. */
class CodexRangeFlow implements Component {
	private stage: "models" | "efforts" = "models";
	private selectedModel = "";
	private errorText = "";
	private picker: PickerComponent;
	private _focused = false;
	private readonly ctx: unknown;
	private readonly tui: TUI;
	private readonly theme: any;
	private readonly getConfig: () => SubagentsConfig;
	private readonly persist: (next: SubagentsConfig) => string | undefined;
	private readonly done: (value?: string) => void;

	constructor(
		ctx: unknown,
		tui: TUI,
		theme: any,
		getConfig: () => SubagentsConfig,
		persist: (next: SubagentsConfig) => string | undefined,
		done: (value?: string) => void,
	) {
		this.ctx = ctx;
		this.tui = tui;
		this.theme = scopedTheme(theme, "subagents.settings");
		this.getConfig = getConfig;
		this.persist = persist;
		this.done = done;
		this.picker = this.buildModelsPicker(this.getConfig().roles.codex.defaultModel);
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.picker.focused = value;
	}

	invalidate(): void {
		this.picker.invalidate();
	}

	private codexScopeSet(): Set<string> {
		const scoped = listModelsInScope(this.ctx);
		return new Set(scoped.filter((m) => m.provider === "openai").map((m) => `openai/${m.id}`));
	}

	private buildModelsPicker(preselect: string): PickerComponent {
		const cfg = this.getConfig();
		const inScope = this.codexScopeSet();
		const options: PickerOption[] = filterScopedCodexModels(this.ctx, codexModelChoices(cfg, this.ctx)).map((m) => {
			const allowed = m.id in cfg.roles.codex.allowed;
			const isDefault = cfg.roles.codex.defaultModel === m.id;
			const notInScope = !inScope.has(`openai/${m.id}`);
			const effortCount = cfg.roles.codex.allowed[m.id]?.length ?? 0;
			const descParts = ["openai"];
			if (isDefault) descParts.push("default");
			if (allowed) descParts.push(`${effortCount} effort${effortCount === 1 ? "" : "s"}`);
			if (notInScope) descParts.push("not in /model scope");
			return {
				value: m.id,
				label: `${allowed ? "[✓]" : "[ ]"} ${m.id}`,
				description: descParts.join(" · "),
			};
		});
		const picker = new PickerComponent({
			title: "codex allowed range · models",
			subtitle: `模型列表与 /model 范围一致（仅 openai）· 当前允许 ${Object.keys(cfg.roles.codex.allowed).length} 个模型`,
			options,
			preselect,
			maxVisible: 10,
			hint: "Enter Effort · Space Toggle · Esc Back",
			error: this.errorText || undefined,
			theme: this.theme,
			clickToNavigate: true,
			onSelect: (model) => this.enterEfforts(model),
			onCancel: () => this.done(undefined),
		});
		return picker;
	}

	private buildEffortsPicker(model: string, preselect: string): PickerComponent {
		const cfg = this.getConfig();
		const allowed = new Set(codexAllowedEfforts(cfg, model));
		const isDefaultModel = cfg.roles.codex.defaultModel === model;
		const defaultEffort = isDefaultModel ? cfg.roles.codex.defaultThinking : undefined;
		const options: PickerOption[] = CODEX_EFFORTS.map((effort) => ({
			value: effort,
			label: `${allowed.has(effort) ? "[✓]" : "[ ]"} ${effort}`,
			description: `${THINKING_DESCRIPTIONS[effort] ?? ""}${effort === defaultEffort ? " · default" : ""}`,
		}));
		return new PickerComponent({
			title: `codex allowed range · ${model} · thinking`,
			subtitle: "多选该模型允许的思考强度；完成后 Esc 返回模型列表可继续选择其他模型",
			options,
			preselect,
			maxVisible: 8,
			hint: "↑↓ Select · Enter/Space Toggle · Esc Back",
			error: this.errorText || undefined,
			theme: this.theme,
			onSelect: (effort) => this.toggleEffort(effort),
			onCancel: () => this.backToModels(model),
		});
	}

	private enterEfforts(model: string): void {
		let cfg = this.getConfig();
		if (!(model in cfg.roles.codex.allowed)) {
			const result = toggleCodexModel(cfg, model, true);
			if (result.error || !result.config) {
				this.errorText = result.error ?? "cannot add model";
				this.picker = this.buildModelsPicker(model);
				this.picker.focused = this._focused;
				this.tui.requestRender();
				return;
			}
			const err = this.persist(result.config);
			if (err) {
				this.errorText = err;
				this.picker = this.buildModelsPicker(model);
				this.picker.focused = this._focused;
				this.tui.requestRender();
				return;
			}
			cfg = this.getConfig();
		}
		this.errorText = "";
		this.selectedModel = model;
		this.stage = "efforts";
		const allowed = codexAllowedEfforts(cfg, model);
		const preselect =
			cfg.roles.codex.defaultModel === model && allowed.includes(cfg.roles.codex.defaultThinking)
				? cfg.roles.codex.defaultThinking
				: (allowed[0] ?? "high");
		this.picker = this.buildEffortsPicker(model, preselect);
		this.picker.focused = this._focused;
		this.tui.requestRender();
	}

	private backToModels(preselect: string): void {
		this.errorText = "";
		this.stage = "models";
		this.picker = this.buildModelsPicker(preselect);
		this.picker.focused = this._focused;
		this.tui.requestRender();
	}

	private toggleEffort(effort: string): void {
		const model = this.selectedModel;
		if (!model) return;
		const cfg = this.getConfig();
		const allowedEfforts = cfg.roles.codex.allowed[model] ?? [];
		const currentlyAllowed = allowedEfforts.includes(effort as CodexEffort);
		const result = toggleCodexEffort(cfg, model, effort as CodexEffort, !currentlyAllowed);
		if (result.error || !result.config) {
			this.errorText = result.error ?? "cannot change effort";
			this.picker = this.buildEffortsPicker(model, effort);
			this.picker.focused = this._focused;
			this.tui.requestRender();
			return;
		}
		const err = this.persist(result.config);
		if (err) {
			this.errorText = err;
			this.picker = this.buildEffortsPicker(model, effort);
			this.picker.focused = this._focused;
			this.tui.requestRender();
			return;
		}
		this.errorText = "";
		this.picker = this.buildEffortsPicker(model, effort);
		this.picker.focused = this._focused;
		this.tui.requestRender();
	}

	private toggleModel(model: string): void {
		const cfg = this.getConfig();
		const currentlyAllowed = model in cfg.roles.codex.allowed;
		const result = toggleCodexModel(cfg, model, !currentlyAllowed);
		if (result.error || !result.config) {
			this.errorText = result.error ?? "cannot change model";
			this.picker = this.buildModelsPicker(model);
			this.picker.focused = this._focused;
			this.tui.requestRender();
			return;
		}
		const err = this.persist(result.config);
		if (err) {
			this.errorText = err;
			this.picker = this.buildModelsPicker(model);
			this.picker.focused = this._focused;
			this.tui.requestRender();
			return;
		}
		this.errorText = "";
		this.picker = this.buildModelsPicker(model);
		this.picker.focused = this._focused;
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (data === " ") {
			if (this.stage === "models") {
				const model = this.picker.getSelectedValue();
				if (model) this.toggleModel(model);
				return;
			}
			const effort = this.picker.getSelectedValue();
			if (effort) this.toggleEffort(effort);
			return;
		}
		this.picker.handleInput(data);
		this.tui.requestRender();
	}

	render(width: number): string[] {
		return this.picker.render(width) as string[];
	}

	handleMouse(event: any): any {
		return (this.picker as any).handleMouse?.(event);
	}
}

class SubagentSettingsComponent extends FramedContainer {
	private _focused = false;
	private readonly tui: TUI;
	private readonly list: SettingsList;
	private readonly title: Component;

	constructor(tui: TUI, list: SettingsList, title: Component, theme: Theme) {
		super("Subagent settings", theme);
		this.tui = tui;
		this.list = list;
		this.title = title;
		this.addChild(this.title);
		this.addChild(this.list);
	}

	get capturesViewportInput(): boolean {
		return this.list.capturesViewportInput;
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		try {
			const sub = (this.list as any).submenuComponent;
			if (sub && "focused" in sub) sub.focused = value;
		} catch {}
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
		this.tui.requestRender();
	}
}

class NumberInputComponent implements Component {
	private readonly input: Input;
	private errorText = "";
	private readonly tui: TUI;
	private readonly theme: any;
	private readonly titleText: string;
	private readonly validate: (value: string) => string | undefined;
	private readonly onClose: (value?: string) => void;

	constructor(
		tui: TUI,
		theme: any,
		titleText: string,
		current: string,
		validate: (value: string) => string | undefined,
		onClose: (value?: string) => void,
	) {
		this.tui = tui;
		this.theme = scopedTheme(theme, "subagents.settings");
		this.titleText = titleText;
		this.validate = validate;
		this.onClose = onClose;
		this.input = new Input({ prompt: "> ", placeholder: current });
		this.input.setValue(current);
		this.input.onSubmit = (value: string) => {
			const err = this.validate(value.trim());
			if (err) {
				this.errorText = err;
				this.tui.requestRender();
				return;
			}
			this.onClose(value.trim());
		};
		this.input.onEscape = () => this.onClose(undefined);
	}

	invalidate(): void {
		this.input.invalidate();
	}

	render(width: number): string[] {
		const lines = [
			truncateToWidth(this.theme.fg("text", this.theme.bold(this.titleText)), width),
			truncateToWidth(this.theme.fg("dim", "  Enter saves · Esc cancels"), width),
			"",
			...this.input.render(width),
		];
		if (this.errorText) lines.push(truncateToWidth(this.theme.fg("warning", `  ${this.errorText}`), width));
		return lines;
	}

	handleInput(data: string): void {
		this.input.handleInput(data);
		this.tui.requestRender();
	}

	handleMouse(event: any): any {
		return this.input.handleMouse?.(event);
	}
}

function numberItem(
	id: string,
	label: string,
	description: string,
	currentValue: string,
	titleText: string,
	validate: (value: string) => string | undefined,
	tui: TUI,
	theme: any,
): SettingItem {
	return {
		id,
		label,
		description,
		currentValue,
		submenu: (_current, done) =>
			new NumberInputComponent(tui, theme, titleText, currentValue, validate, (value) => done(value)),
	};
}

export function createAgentSettings(
	tui: TUI,
	theme: Theme,
	ctx: unknown,
	agentDir: string,
	active: SubagentsConfig,
	notify: (message: string) => void,
	done: () => void,
): Component {
	let config = active;
	theme = scopedTheme(theme, "subagents.settings");
	const routeSummary = (role: FixedRoleName): string =>
		`${config.roles[role].provider}/${config.roles[role].model} · ${config.roles[role].thinking}`;
	const codexDefaultSummary = (): string =>
		`openai/${config.roles.codex.defaultModel} · ${config.roles.codex.defaultThinking}`;

	const roleItem = (role: FixedRoleName): SettingItem => ({
		id: role,
		label: chatLabel(role),
		description: "模型与思考强度；模型选择范围与 /model 一致（/scoped-models）。",
		currentValue: routeSummary(role),
		submenu: (_currentValue, subDone) =>
			makeRoleFlow({
				role,
				ctx,
				tui,
				theme,
				getConfig: () => config,
				persist: (next) => persist(next),
				done: subDone,
			}),
	});

	const items: SettingItem[] = [
		roleItem("worker"),
		roleItem("thinker"),
		roleItem("reviewer"),
		roleItem("discuss"),
		{
			id: "codex.default",
			label: "codex default",
			description: "codex 默认模型与思考强度；两者必须在 allowed range 内。",
			currentValue: codexDefaultSummary(),
			submenu: (_currentValue, subDone) =>
				makeCodexDefaultFlow({
					ctx,
					tui,
					theme,
					getConfig: () => config,
					persist: (next) => persist(next),
					done: subDone,
				}),
		},
		{
			id: "codex.range",
			label: "codex allowed range",
			description: "多选允许的模型及每个模型的思考强度（模型列表仅 openai，按 /model 范围）。",
			currentValue: codexRangeSummary(config),
			submenu: (_currentValue, subDone) =>
				new CodexRangeFlow(
					ctx,
					tui,
					theme,
					() => config,
					(next) => persist(next),
					subDone,
				),
		},
		numberItem(
			"limits.maxRunning",
			"max concurrent runs",
			"Maximum simultaneous runs across all subagents and Chat threads.",
			String(config.limits.maxRunning),
			"Max concurrent runs (1-24)",
			(v) => {
				const n = Number(v);
				if (!Number.isInteger(n) || n < 1 || n > 24) return "Enter an integer from 1 to 24";
				return undefined;
			},
			tui,
			theme,
		),
		numberItem(
			"limits.idleSuspendMinutes",
			"idle suspend (min)",
			"Idle agents are suspended after this many minutes (0 disables).",
			String(config.limits.idleSuspendMinutes),
			"Idle suspend minutes (0-10080)",
			(v) => {
				const n = Number(v);
				if (!Number.isInteger(n) || n < 0 || n > 10080) return "Enter an integer from 0 to 10080";
				return undefined;
			},
			tui,
			theme,
		),
		numberItem(
			"context.warnPercent",
			"context warn %",
			"Warn when current context exceeds this percent of the context window.",
			String(config.context.warnPercent),
			"Context warn percent (1-100)",
			(v) => {
				const n = Number(v);
				if (!Number.isInteger(n) || n < 1 || n > 100) return "Enter an integer from 1 to 100";
				return undefined;
			},
			tui,
			theme,
		),
		{
			id: "context.warnBasis",
			label: "context warn basis",
			description: "Compare the warn threshold against the full context window or usable context.",
			currentValue: config.context.warnBasis,
			values: ["window", "usable"],
		},
		numberItem(
			"context.reserveTokens",
			"context reserve tokens",
			"Reserved tokens excluded from usable context.",
			String(config.context.reserveTokens),
			"Context reserve tokens (0-2000000)",
			(v) => {
				const n = Number(v);
				if (!Number.isInteger(n) || n < 0 || n > 2_000_000) return "Enter an integer from 0 to 2000000";
				return undefined;
			},
			tui,
			theme,
		),
		numberItem(
			"context.warnTokens",
			"context warn tokens",
			"Absolute token warning threshold, or 'null' to use only warn % / warn basis.",
			config.context.warnTokens === null ? "null" : String(config.context.warnTokens),
			"Context warn tokens (null or 1-10000000)",
			(v) => {
				if (v.trim().toLowerCase() === "null") return undefined;
				const n = Number(v);
				if (!Number.isInteger(n) || n < 1 || n > 10_000_000) return "Enter 'null' or an integer from 1 to 10000000";
				return undefined;
			},
			tui,
			theme,
		),
		{
			id: "discuss.defaultContext",
			label: "Chat default context",
			description: "Context mode for new Chat threads: clean starts fresh, fork carries the current branch.",
			currentValue: config.discuss.defaultContext,
			values: ["clean", "fork"],
		},
		numberItem(
			"keybindings.discussInterrupt",
			"Chat interrupt key",
			"Key binding for interrupting the selected Chat thread.",
			config.keybindings.discussInterrupt,
			"Chat interrupt key (e.g. alt+x)",
			(v) => (isValidKeybindingString(v) ? undefined : "Enter a valid key binding such as alt+x"),
			tui,
			theme,
		),
		numberItem(
			"keybindings.discussInject",
			"Chat quote key",
			"Key binding for quoting a Chat reply in Main.",
			config.keybindings.discussInject,
			"Chat quote key (e.g. alt+s)",
			(v) => (isValidKeybindingString(v) ? undefined : "Enter a valid key binding such as alt+s"),
			tui,
			theme,
		),
		numberItem(
			"keybindings.discussContext",
			"Chat context key",
			"Key binding for toggling the Chat Context layer.",
			config.keybindings.discussContext,
			"Chat context key (e.g. alt+c)",
			(v) => (isValidKeybindingString(v) ? undefined : "Enter a valid key binding such as alt+c"),
			tui,
			theme,
		),
		numberItem(
			"codex.maxContextTokens",
			"codex max payload tokens",
			"Payload estimate budget for codex dispatch (task+context+fork+inbox; excludes system/tools).",
			String(config.roles.codex.maxContextTokens),
			"Codex max dispatch payload tokens (100-2000000)",
			(v) => {
				const n = Number(v);
				if (!Number.isInteger(n) || n < 100 || n > 2_000_000) return "Enter an integer from 100 to 2000000";
				return undefined;
			},
			tui,
			theme,
		),
	];

	let list: SettingsList;
	const syncMainItems = (): void => {
		for (const role of ["worker", "thinker", "reviewer", "discuss"] as FixedRoleName[]) {
			list?.updateValue(role, routeSummary(role));
		}
		list?.updateValue("codex.default", codexDefaultSummary());
		list?.updateValue("codex.range", codexRangeSummary(config));
		list?.updateValue("context.warnPercent", String(config.context.warnPercent));
		list?.updateValue("context.warnBasis", config.context.warnBasis);
		list?.updateValue("context.reserveTokens", String(config.context.reserveTokens));
		list?.updateValue(
			"context.warnTokens",
			config.context.warnTokens === null ? "null" : String(config.context.warnTokens),
		);
		list?.updateValue("discuss.defaultContext", config.discuss.defaultContext);
		list?.updateValue("keybindings.discussInterrupt", config.keybindings.discussInterrupt);
		list?.updateValue("keybindings.discussInject", config.keybindings.discussInject);
		list?.updateValue("keybindings.discussContext", config.keybindings.discussContext);
	};
	const persist = (next: SubagentsConfig): string | undefined => {
		const saved = saveConfig(agentDir, next);
		if (!saved.ok) return saved.error ?? "failed to save config";
		Object.assign(active, next);
		config = active;
		syncMainItems();
		return undefined;
	};

	const listTheme = {
		label: (text: string, selected: boolean) => (selected ? theme.fg("accent", text) : text),
		value: (text: string, selected: boolean) => theme.fg(selected ? "accent" : "muted", text),
		description: (text: string) => theme.fg("dim", text),
		cursor: theme.fg("accent", "→ "),
		hint: (text: string) => theme.fg("dim", text),
	};
	list = new SettingsList(
		items,
		Math.min(items.length + 2, 18),
		listTheme,
		(id, newValue) => {
			// Numeric submenus use value changes; model/range flows persist themselves.
			const result = applySettingChange(config, id, newValue, listModelsInScope(ctx));
			if (result.error || !result.config) {
				notify(`/subagent: ${result.error ?? "invalid setting"}`);
				return;
			}
			const err = persist(result.config);
			if (err) {
				notify(`/subagent: ${err}`);
				return;
			}
			syncMainItems();
			tui.requestRender();
		},
		() => done(),
		// One transcript row, two frame borders, two header rows and the two-line footer.
		{ availableRows: () => (tui.terminal?.rows ?? 40) - 7 },
	);

	const title: Component = {
		render(width: number): string[] {
			return [
				truncateToWidth(theme.fg("dim", configPathFor(agentDir)), width),
				truncateToWidth(theme.fg("dim", "Enter Edit · Esc Back · Auto-save"), width),
			];
		},
		invalidate(): void {},
	};
	return new SubagentSettingsComponent(tui, list, title, theme);
}
