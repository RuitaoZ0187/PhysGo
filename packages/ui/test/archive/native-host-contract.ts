import type { AutocompleteProvider, Editor, Terminal } from "@earendil-works/pi-tui";
import type { DecisionPort, NotificationPort, QuestionPort, ToolApprovalPort } from "@physgo/contracts";
import type { DialogBroker } from "../../src/dialog-broker.ts";
import type { DialogAction, DialogKind, DialogResult } from "../../src/dialog-contract.ts";

export type NativeSpikeThemeName = "dark" | "light" | "no-color";

export interface NativeSpikeTheme {
	readonly name: NativeSpikeThemeName;
	accent(text: string): string;
	dim(text: string): string;
	warning(text: string): string;
	danger(text: string): string;
	border(text: string): string;
}

export interface NativeSpikeSession {
	readonly id: string;
	readonly title: string;
	readonly updatedAt?: string;
}

export interface NativeSpikeDialogInput {
	readonly kind: DialogKind;
	readonly title: string;
	readonly body?: string;
	readonly options?: readonly string[];
	readonly expiresAt?: number;
}

export interface NativeSpikeDialogHandle {
	readonly ok: true;
	readonly requestId: string;
	readonly status: "active" | "queued";
	readonly result: Promise<DialogResult>;
}

export interface NativeSpikeDialogRejection {
	readonly ok: false;
	readonly code: string;
	readonly reason: string;
}

export interface NativeSpikeKeyEvent {
	readonly keyId: string;
	readonly isRepeat: boolean;
	readonly isRelease: boolean;
	readonly now?: number;
}

export interface NativeSpikePointerEvent {
	readonly type: "move" | "click";
	readonly x: number;
	readonly y: number;
}

export interface NativeSpikePointerResult {
	readonly handled: boolean;
	readonly submitted: boolean;
	readonly reason?: string;
	readonly selection?: number;
}

export interface NativeSpikeMockFeature {
	readonly runs: number;
	readonly lastTitle: string | null;
}

export interface NativeSpikeHost {
	readonly editor: Editor;
	readonly broker: DialogBroker;
	readonly terminal: Terminal;
	readonly autocomplete: AutocompleteProvider;
	readonly decisionPort: DecisionPort;
	readonly approvalPort: ToolApprovalPort;
	readonly questionPort: QuestionPort;
	readonly notificationPort: NotificationPort;
	readonly mockFeature: NativeSpikeMockFeature;
	expireDueDialogs(nowArg?: number): readonly DialogResult[];
	get viewport(): { readonly cols: number; readonly rows: number };
	get theme(): NativeSpikeThemeName;
	setTheme(name: NativeSpikeThemeName): void;
	resize(cols: number, rows: number): void;
	setSidebarOpen(open: boolean): void;
	setSessions(sessions: readonly NativeSpikeSession[]): void;
	openSessionPicker(filter?: string): void;
	setSessionFilter(filter: string): void;
	moveSessionSelection(delta: number): void;
	confirmSessionSelection(): string | null;
	cancelSessionPicker(): void;
	requestDialog(input: NativeSpikeDialogInput): NativeSpikeDialogHandle | NativeSpikeDialogRejection;
	settleActive(
		action: DialogAction,
		optionId?: string,
		text?: string,
	): ReturnType<DialogBroker["settle"]> | { ok: false; status: "rejected"; code: string; reason: string };
	cancelActive(): ReturnType<DialogBroker["cancel"]> | { ok: false; status: "rejected"; code: string; reason: string };
	handleKey(event: NativeSpikeKeyEvent): { handled: boolean; reason?: string; settled?: boolean };
	handlePointer(event: NativeSpikePointerEvent): NativeSpikePointerResult;
	triggerMockApproval(title: string): NativeSpikeDialogHandle | NativeSpikeDialogRejection;
	setTranscript(lines: readonly string[]): void;
	/** Cancel pending dialogs/questions belonging to a previous session generation. */
	invalidateSession(reason?: string, nextGeneration?: number): void;
	requestRender(): void;
	render(width?: number): string[];
	start(): void;
	stop(): void;
	dispose(): void;
	isStarted(): boolean;
}
