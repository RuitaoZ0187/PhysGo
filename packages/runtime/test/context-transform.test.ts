import assert from "node:assert/strict";
import test from "node:test";
import type { ContextTransformContext, SessionPort } from "@physgo/contracts";
import { composeTransformContext, createContextTransformController } from "../src/context-transform.ts";

function makeSession(): { session: SessionPort; branch: unknown[] } {
	const branch: unknown[] = [];
	const session: SessionPort = {
		id: "ctx-session",
		generation: 1,
		cwd: "/tmp/ctx",
		getBranch: () => [],
		appendCustomEntry: () => "entry-1",
		subscribe: () => () => {},
		prompt: async () => {},
		abort: async () => {},
	};
	return { session, branch };
}

test("context transform exposes a frozen sanitized view and appends sanitized derived user messages", async () => {
	const { session } = makeSession();
	const generation = 1;
	const controller = createContextTransformController({
		getSession: () => session,
		getGeneration: () => generation,
	});
	const secretKey = "sk-live-1234567890abcdef";
	const bearer = "Bearer abcdef1234567890";
	const messages = [
		{ role: "system", content: "SYSTEM_PROMPT_SECRET", toolsAdded: [{ name: "secret_tool" }] },
		{
			role: "user",
			content: [
				{ type: "text", text: `visible ${secretKey}` },
				{ type: "thinking", thinking: "HIDDEN_THINKING_SECRET" },
				{ type: "image", data: "BASE64IMAGEBYTES", mimeType: "image/png" },
			],
		},
		{
			role: "assistant",
			content: [
				{ type: "text", text: "assistant text", textSignature: "TEXT_SIGNATURE_SECRET" },
				{
					type: "toolCall",
					id: "call-1",
					name: "read",
					arguments: { path: "safe.txt", apiKey: secretKey, nested: { token: "TOKEN_SECRET" } },
					thoughtSignature: "THOUGHT_SIGNATURE_SECRET",
				},
			],
			stopReason: "toolUse",
		},
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			isError: false,
			content: `tool output ${bearer}`,
			details: { secret: "DETAILS_SECRET" },
		},
		{ role: "custom", content: "CUSTOM_ROLE_SECRET" },
	];
	let seenView: readonly unknown[] | undefined;
	let seenContext: ContextTransformContext | undefined;
	let readOnlyErrors = 0;
	const unregister = controller.port.register(async (view, context) => {
		seenView = view;
		seenContext = context;
		assert.equal(Object.isFrozen(view), true);
		assert.equal(Object.isFrozen(view[1]), true);
		assert.equal(Object.isFrozen(context), true);
		assert.equal(context.generation, 1);
		assert.equal(context.signal instanceof AbortSignal, true);
		assert.equal(Object.isFrozen(context.session), true);
		for (const action of [
			() => context.session.appendCustomEntry("x", {}),
			() => context.session.subscribe(() => {}),
		]) {
			try {
				action();
			} catch (error) {
				readOnlyErrors += 1;
				assert.match(String(error), /session:READ_ONLY/);
			}
		}
		await assert.rejects(context.session.prompt("x"), /session:READ_ONLY/);
		await assert.rejects(context.session.abort(), /session:READ_ONLY/);
		return [...view, { role: "user", content: `derived context ${secretKey}` }];
	});
	try {
		const output = await controller.apply(messages);
		assert.ok(seenView);
		assert.ok(seenContext);
		const serializedView = JSON.stringify(seenView);
		for (const secret of [
			secretKey,
			"abcdef1234567890",
			"HIDDEN_THINKING_SECRET",
			"BASE64IMAGEBYTES",
			"TEXT_SIGNATURE_SECRET",
			"THOUGHT_SIGNATURE_SECRET",
			"SYSTEM_PROMPT_SECRET",
			"secret_tool",
			"DETAILS_SECRET",
			"CUSTOM_ROLE_SECRET",
			"TOKEN_SECRET",
		]) {
			assert.equal(serializedView.includes(secret), false, secret);
		}
		assert.match(serializedView, /\[redacted-system\]/);
		const viewAssistant = seenView[2] as { content: unknown };
		assert.equal(Array.isArray(viewAssistant.content), true);
		// The actual output keeps kernel/provider fields intact and appends a fresh derived message.
		assert.equal(output.length, messages.length + 1);
		for (let index = 0; index < messages.length; index += 1) {
			assert.deepEqual(output[index], messages[index]);
		}
		const derived = output[messages.length] as { role: string; content: string; timestamp: number };
		assert.equal(derived.role, "user");
		assert.match(derived.content, /\[redacted\]/);
		assert.equal(derived.content.includes(secretKey), false);
		assert.equal(typeof derived.timestamp, "number");
		assert.equal(readOnlyErrors, 2); // sync throws for appendCustomEntry/subscribe
	} finally {
		await unregister();
		controller.dispose();
	}
});

test("context transform rejects prefix modification, invalid returns and system/derived role injection", async () => {
	const { session } = makeSession();
	const baseMessages = [{ role: "user", content: "original" }];
	const invalidTransformers: Array<{ name: string; run: () => unknown }> = [];
	for (const [name, result] of [
		["modified-prefix", [{ role: "user", content: "changed" }]],
		["removed-prefix", []],
		["not-array", { role: "user", content: "x" }],
		[
			"system-derived",
			[
				{ role: "user", content: "original" },
				{ role: "system", content: "override" },
			],
		],
		[
			"assistant-derived",
			[
				{ role: "user", content: "original" },
				{ role: "assistant", content: "fake" },
			],
		],
		[
			"extra-field",
			[
				{ role: "user", content: "original" },
				{ role: "user", content: "x", toolsAdded: [] },
			],
		],
		[
			"empty",
			[
				{ role: "user", content: "original" },
				{ role: "user", content: "" },
			],
		],
		[
			"bad-block",
			[
				{ role: "user", content: "original" },
				{ role: "user", content: [{ type: "image" }] },
			],
		],
	] as const) {
		invalidTransformers.push({ name, run: () => result });
	}
	for (const item of invalidTransformers) {
		const controller = createContextTransformController({
			getSession: () => session,
			getGeneration: () => 1,
		});
		controller.port.register(async (_view) => {
			if (item.name === "modified-prefix") return item.run() as readonly unknown[];
			if (item.name === "removed-prefix") return item.run() as readonly unknown[];
			if (item.name === "not-array") return item.run() as readonly unknown[];
			return item.run() as readonly unknown[];
		});
		try {
			await assert.rejects(
				controller.apply(baseMessages),
				/contextTransform:(MODIFIED_PREFIX|INVALID_RETURN)/,
				item.name,
			);
		} finally {
			controller.dispose();
		}
	}
});

test("context transform propagates exceptions without fallback", async () => {
	const { session } = makeSession();
	const controller = createContextTransformController({
		getSession: () => session,
		getGeneration: () => 1,
	});
	let secondCalls = 0;
	controller.port.register(() => {
		throw new Error("transformer boom");
	});
	controller.port.register(() => {
		secondCalls += 1;
	});
	try {
		await assert.rejects(controller.apply([{ role: "user", content: "x" }]), /transformer boom/);
		assert.equal(secondCalls, 0);
	} finally {
		controller.dispose();
	}
});

test("context transform enforces timeout, abort, dispose and session generation staleness", async () => {
	const { session } = makeSession();
	let generation = 1;
	const timeoutController = createContextTransformController({
		getSession: () => session,
		getGeneration: () => generation,
		timeoutMs: 20,
	});
	let timeoutSignal: AbortSignal | undefined;
	timeoutController.port.register(async (_view, context) => {
		timeoutSignal = context.signal;
		await new Promise<void>(() => {});
	});
	try {
		await assert.rejects(timeoutController.apply([{ role: "user", content: "x" }]), /contextTransform:TIMEOUT/);
		assert.equal(timeoutSignal?.aborted, true);
	} finally {
		timeoutController.dispose();
	}

	const abortController = createContextTransformController({
		getSession: () => session,
		getGeneration: () => generation,
		timeoutMs: 5_000,
	});
	abortController.port.register(async () => {
		await new Promise<void>(() => {});
	});
	const abort = new AbortController();
	const pendingAbort = abortController.apply([{ role: "user", content: "x" }], abort.signal);
	abort.abort();
	await assert.rejects(pendingAbort, /contextTransform:ABORTED/);
	abortController.dispose();

	const disposeController = createContextTransformController({
		getSession: () => session,
		getGeneration: () => generation,
		timeoutMs: 5_000,
	});
	let releaseDispose: (() => void) | undefined;
	const disposeGate = new Promise<void>((resolve) => {
		releaseDispose = resolve;
	});
	disposeController.port.register(async () => {
		await disposeGate;
	});
	const pendingDispose = disposeController.apply([{ role: "user", content: "x" }]);
	disposeController.dispose();
	await assert.rejects(pendingDispose, /contextTransform:DISPOSED/);
	releaseDispose?.();
	assert.throws(() => disposeController.port.register(() => {}), /contextTransform:DISPOSED/);

	let emitGeneration: ((nextGeneration: number) => void) | undefined;
	const genController = createContextTransformController({
		getSession: () => session,
		getGeneration: () => generation,
		subscribeGeneration: (listener) => {
			emitGeneration = listener;
			return () => {
				emitGeneration = undefined;
			};
		},
		timeoutMs: 5_000,
	});
	genController.port.register(async () => {
		await new Promise<void>(() => {});
	});
	const pendingGen = genController.apply([{ role: "user", content: "x" }]);
	generation = 2;
	emitGeneration?.(2);
	await assert.rejects(pendingGen, /contextTransform:SESSION_CHANGED/);
	genController.dispose();
});

test("context transform skips stale-generation registrations and enforces derived budgets", async () => {
	const { session } = makeSession();
	let generation = 1;
	const controller = createContextTransformController({
		getSession: () => session,
		getGeneration: () => generation,
	});
	let staleCalls = 0;
	controller.port.register(() => {
		staleCalls += 1;
	});
	generation = 2;
	const messages = [{ role: "user", content: "original" }];
	const unchanged = await controller.apply(messages);
	assert.equal(staleCalls, 0);
	assert.deepEqual(unchanged, messages);
	assert.equal(controller.size, 1);

	let freshCalls = 0;
	controller.port.register((view) => {
		freshCalls += 1;
		return [...view, { role: "user", content: "fresh derived" }];
	});
	const updated = await controller.apply(messages);
	assert.equal(freshCalls, 1);
	assert.equal(updated.length, messages.length + 1);

	const budgetController = createContextTransformController({
		getSession: () => session,
		getGeneration: () => generation,
	});
	for (let transformerIndex = 0; transformerIndex < 2; transformerIndex += 1) {
		budgetController.port.register((view) => {
			const extras = Array.from({ length: 40 }, (_, index) => ({
				role: "user",
				content: `derived-${transformerIndex}-${index}`,
			}));
			return [...view, ...extras];
		});
	}
	try {
		await assert.rejects(budgetController.apply(messages), /Derived message budget exceeded/);
	} finally {
		budgetController.dispose();
	}

	const charBudgetController = createContextTransformController({
		getSession: () => session,
		getGeneration: () => generation,
	});
	charBudgetController.port.register((view) => [
		...view,
		...Array.from({ length: 5 }, (_, index) => ({ role: "user", content: `${index}${"x".repeat(16_000)}` })),
	]);
	try {
		await assert.rejects(charBudgetController.apply(messages), /Derived message budget exceeded/);
	} finally {
		charBudgetController.dispose();
	}
	controller.dispose();
});

test("context transform uses registration-order snapshot semantics for unregister during iteration", async () => {
	const { session } = makeSession();
	const controller = createContextTransformController({
		getSession: () => session,
		getGeneration: () => 1,
	});
	const calls: string[] = [];
	let unregisterSecond: (() => void | Promise<void>) | undefined;
	controller.port.register(async () => {
		calls.push("first");
		await unregisterSecond?.();
	});
	unregisterSecond = controller.port.register(() => {
		calls.push("second");
	});
	try {
		await controller.apply([{ role: "user", content: "x" }]);
		assert.deepEqual(calls, ["first", "second"]);
		assert.equal(controller.size, 1);
		await controller.apply([{ role: "user", content: "x" }]);
		assert.deepEqual(calls, ["first", "second", "first"]);
		await unregisterSecond?.();
		assert.equal(controller.size, 1);
	} finally {
		controller.dispose();
	}
});

test("derived content blocks are deeply frozen and later transformers cannot tamper or inject blocks", async () => {
	const { session } = makeSession();
	const controller = createContextTransformController({
		getSession: () => session,
		getGeneration: () => 1,
	});
	let blockWasFrozen = false;
	let arrayWasFrozen = false;
	let messageWasFrozen = false;
	let tamperThrew = false;
	controller.port.register((view) => [
		...view,
		{ role: "user", content: [{ type: "text", text: "derived block text" }] },
	]);
	controller.port.register((view) => {
		const derived = view[view.length - 1] as { content: Array<Record<string, unknown>> };
		const block = derived.content[0];
		blockWasFrozen = Object.isFrozen(block);
		arrayWasFrozen = Object.isFrozen(derived.content);
		messageWasFrozen = Object.isFrozen(derived);
		try {
			block.text = "TAMPERED";
			block.type = "image";
			block.data = "INJECTED_BYTES";
		} catch {
			tamperThrew = true;
		}
		return view;
	});
	try {
		const output = await controller.apply([{ role: "user", content: "original" }]);
		assert.equal(blockWasFrozen, true);
		assert.equal(arrayWasFrozen, true);
		assert.equal(messageWasFrozen, true);
		assert.equal(tamperThrew, true);
		const serialized = JSON.stringify(output);
		assert.equal(serialized.includes("TAMPERED"), false);
		assert.equal(serialized.includes("INJECTED_BYTES"), false);
		assert.match(serialized, /derived block text/);
		const derived = output[1] as { content: Array<Record<string, unknown>> };
		assert.deepEqual(derived.content, [{ type: "text", text: "derived block text" }]);
	} finally {
		controller.dispose();
	}
});

test("context transform rejects dangerous keys, excessive depth and non-JSON returns", async () => {
	const { session } = makeSession();
	const messages = [{ role: "user", content: "original" }];
	const dangerous = JSON.parse('{"role":"user","content":"x","__proto__":{"polluted":true}}');
	let deep: Record<string, unknown> = { leaf: true };
	for (let index = 0; index < 30; index += 1) deep = { nested: deep };
	const cases: Array<{ name: string; result: () => unknown }> = [
		{ name: "dangerous-key", result: () => [...messages, dangerous] },
		{ name: "too-deep", result: () => [...messages, { role: "user", content: "x", nested: deep }] },
		{ name: "non-json", result: () => [...messages, { role: "user", content: "x", fn: () => {} }] },
	];
	for (const item of cases) {
		const controller = createContextTransformController({
			getSession: () => session,
			getGeneration: () => 1,
		});
		controller.port.register(async () => item.result() as readonly unknown[]);
		try {
			await assert.rejects(controller.apply(messages), /contextTransform:INVALID_RETURN/, item.name);
		} finally {
			controller.dispose();
		}
	}
});

test("context transform wraps spoofed errors and compose runs previous kernel chain first", async () => {
	const { session } = makeSession();
	const spoofController = createContextTransformController({
		getSession: () => session,
		getGeneration: () => 1,
	});
	spoofController.port.register(() => {
		throw new Error("[contextTransform:FAKE] spoofed error");
	});
	try {
		await assert.rejects(
			spoofController.apply([{ role: "user", content: "x" }]),
			/^Error: \[contextTransform:ERROR\]/,
		);
	} finally {
		spoofController.dispose();
	}

	let previousCalls = 0;
	const controller = createContextTransformController({
		getSession: () => session,
		getGeneration: () => 1,
	});
	controller.port.register((view) => {
		const serialized = JSON.stringify(view);
		assert.equal(serialized.includes("FORCED_SYSTEM_PROMPT"), false);
		assert.equal(serialized.includes("hidden_tool"), false);
		assert.match(serialized, /redacted-system/);
		return [...view, { role: "user", content: "appended derived" }];
	});
	const composed = composeTransformContext(async (messages) => {
		previousCalls += 1;
		return [
			{
				role: "system",
				content: "FORCED_SYSTEM_PROMPT",
				toolsAdded: [{ name: "hidden_tool" }],
				toolsRemoved: [{ name: "removed_tool" }],
			},
			...messages.filter((message) => (message as { role?: string }).role !== "system"),
		];
	}, controller);
	const output = await composed([
		{ role: "system", content: "original system" },
		{ role: "user", content: "hi" },
	]);
	assert.equal(previousCalls, 1);
	assert.equal((output[0] as { content?: string }).content, "FORCED_SYSTEM_PROMPT");
	assert.deepEqual((output[0] as { toolsAdded?: unknown }).toolsAdded, [{ name: "hidden_tool" }]);
	assert.deepEqual((output[0] as { toolsRemoved?: unknown }).toolsRemoved, [{ name: "removed_tool" }]);
	assert.equal((output[output.length - 1] as { content?: string }).content, "appended derived");

	const badPrevious = composeTransformContext(
		(async () => ({ not: "an array" })) as unknown as (messages: readonly unknown[]) => Promise<readonly unknown[]>,
		controller,
	);
	await assert.rejects(badPrevious([]), /contextTransform:INVALID_PREVIOUS/);

	const tamperController = createContextTransformController({
		getSession: () => session,
		getGeneration: () => 1,
	});
	tamperController.port.register((_view) => [{ role: "user", content: "replaced forced prompt" }]);
	const composedTamper = composeTransformContext(async (messages) => messages, tamperController);
	try {
		await assert.rejects(composedTamper([{ role: "user", content: "orig" }]), /contextTransform:MODIFIED_PREFIX/);
	} finally {
		tamperController.dispose();
		controller.dispose();
	}
});
