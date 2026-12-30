// ask_user_question tool schema constants (pure; UI/dialog execution waits for a question port).

export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";

export const ASK_USER_QUESTION_DESCRIPTION =
	"Ask the user one or more structured questions in a single interactive TUI dialog. " +
	"Each question has an id, question text, optional header, optional options " +
	"({label, description?}) and optional multi_select. An Other (custom answer) row is " +
	"always appended automatically. In the dialog: Up/Down move; Space toggles in " +
	"multi-select; Enter selects/submits (or opens Other); Tab on an option selects/keeps " +
	"it and opens an inline note editor for that option's extra note; Left/Right move " +
	"between questions keeping drafts; Esc goes back/cancels; Ctrl+C cancels. " +
	'Returns JSON {"answers":[{"id","selected":[...],"note"?,"custom"?}]} in ' +
	"question order. selected:[] means the question was skipped. note is an option " +
	"supplement; custom only comes from the Other/free-text row. " +
	"Answers are questionnaire data only and are NEVER permission approvals.";

export const ASK_USER_QUESTION_PARAMETERS: Readonly<Record<string, unknown>> = {
	type: "object",
	additionalProperties: false,
	properties: {
		questions: {
			type: "array",
			minItems: 1,
			description: "Questions to ask in one batch.",
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					id: {
						type: "string",
						minLength: 1,
						description: "Stable id for this question; echoed in the answer.",
					},
					question: {
						type: "string",
						minLength: 1,
						description: "The question to ask the user.",
					},
					header: {
						type: "string",
						description: "Optional short heading.",
					},
					options: {
						type: "array",
						description: "Choices; an Other/custom answer row is appended automatically.",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								label: {
									type: "string",
									minLength: 1,
									description: "Short option label; unique within the question.",
								},
								description: {
									type: "string",
									description: "Optional one-line explanation of the choice/tradeoff.",
								},
							},
							required: ["label"],
						},
					},
					multi_select: {
						type: "boolean",
						description: "Allow selecting multiple options. Default false.",
					},
				},
				required: ["id", "question"],
			},
		},
	},
	required: ["questions"],
};
