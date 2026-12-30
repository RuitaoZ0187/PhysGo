/**
 * Host-neutral workflow tool controller: read/apply dispatch with explicit host
 * callbacks for service resolution, T6/save host integration and session
 * bindings. No Pi imports; runtime adapter and the legacy Pi extension share
 * this single implementation.
 */

import { validatePhaseArg, WorkflowGatewayError } from "./gateway.ts";
import { formatReconcileResult, validateApplyParams, WORKFLOW_OPS } from "./host-contract.ts";
import { validatePlanId } from "./preflight.ts";
import { buildSaveContentPlan } from "./save-content.ts";

export function createWorkflowToolController(options: any = {}) {
	if (typeof options.resolveService !== "function") {
		throw new Error("createWorkflowToolController requires resolveService");
	}
	const ARCHIVE_PLAN_CACHE = new Map<string, string>();
	const SERVER_PLAN_CACHE = new Map<string, string>();
	const DOCS_PREVIEW_CACHE = new Map<string, { file: string; operationJson: string }>();
	const ARCHIVE_PLAN_CACHE_MAX = 8;

	function cacheDocsPreview(previewId: any, entry: any): void {
		if (typeof previewId !== "string" || !previewId) return;
		if (DOCS_PREVIEW_CACHE.has(previewId)) DOCS_PREVIEW_CACHE.delete(previewId);
		DOCS_PREVIEW_CACHE.set(previewId, entry);
		while (DOCS_PREVIEW_CACHE.size > 8) {
			const oldest = DOCS_PREVIEW_CACHE.keys().next().value;
			if (oldest !== undefined) DOCS_PREVIEW_CACHE.delete(oldest);
		}
	}

	function cacheServerPlan(planSha: any, planJson: any): void {
		if (typeof planSha !== "string" || !planSha || typeof planJson !== "string") return;
		if (SERVER_PLAN_CACHE.has(planSha)) SERVER_PLAN_CACHE.delete(planSha);
		SERVER_PLAN_CACHE.set(planSha, planJson);
		while (SERVER_PLAN_CACHE.size > 8) {
			const oldest = SERVER_PLAN_CACHE.keys().next().value;
			if (oldest !== undefined) SERVER_PLAN_CACHE.delete(oldest);
		}
	}

	function cacheArchivePlan(planSha: any, planJson: any): void {
		if (typeof planSha !== "string" || !planSha || typeof planJson !== "string") return;
		if (ARCHIVE_PLAN_CACHE.has(planSha)) ARCHIVE_PLAN_CACHE.delete(planSha);
		ARCHIVE_PLAN_CACHE.set(planSha, planJson);
		while (ARCHIVE_PLAN_CACHE.size > ARCHIVE_PLAN_CACHE_MAX) {
			const oldest = ARCHIVE_PLAN_CACHE.keys().next().value;
			if (oldest !== undefined) ARCHIVE_PLAN_CACHE.delete(oldest);
		}
	}

	function summarizeArchivePlan(plan: any): any {
		if (!plan || typeof plan !== "object" || Array.isArray(plan) || plan.ok !== true) {
			return {
				schemaVersion: 1,
				kind: "archive_plan",
				readOnly: true,
				ok: false,
				error: {
					code: plan?.error_code ?? "ARCHIVE_PLAN_FAILED",
					message: String(plan?.error ?? plan?.detail ?? "archive plan rejected"),
				},
				errors: Array.isArray(plan?.errors) ? plan.errors.slice(0, 10) : [],
			};
		}
		const pre = plan.preflight && typeof plan.preflight === "object" ? plan.preflight : {};
		const items = Array.isArray(plan.items) ? plan.items : [];
		const preview = items.slice(0, 50).map((item: any) => {
			if (!item || typeof item !== "object") return { source: null };
			return {
				source: item.original_path ?? item.source ?? item.from ?? null,
				role: item.role ?? null,
				target: item.target_path ?? item.dest ?? null,
				bytes: typeof item.size === "number" ? item.size : null,
			};
		});
		return {
			schemaVersion: 1,
			kind: "archive_plan",
			readOnly: true,
			ok: true,
			planSha256: plan.plan_sha256 ?? null,
			planType: plan.plan_type ?? null,
			packageType: plan.package_type ?? null,
			targetPackage: plan.target_package ?? null,
			phase: plan.phase ?? pre.phase ?? null,
			plans: Array.isArray(pre.plans) ? pre.plans.slice(0, 50) : [],
			itemCount: items.length,
			itemsPreview: preview,
			deleteSources: Array.isArray(pre.delete_sources) ? pre.delete_sources.slice(0, 50) : [],
			requiresConfirmation: pre.requires_confirmation === true,
			reason: plan.reason ?? null,
		};
	}

	async function executeRead(params: any, cwd: any, ctx: any): Promise<any> {
		const op = params?.op;
		if (!WORKFLOW_OPS.includes(op)) {
			throw new WorkflowGatewayError(
				"INVALID_PARAMS",
				"op must be one of snapshot|phase|progress|next|resume|anchor|save_plan|discussion|review_preflight|run_plan|health|state|archive_plan|verify_brief|server_status|server_check|server_plan|docs_preview|git_pre_check|deficiency_report|docs_status|health_fix_preview|contract_summary|contract_validate|conventions",
			);
		}
		const rawPhase = params?.phase;
		let phase: any;
		if (rawPhase !== undefined) {
			if (typeof rawPhase !== "string") {
				throw new WorkflowGatewayError("PHASE_INVALID", "phase must be a phase query string like 04 or 01.1");
			}
			phase = validatePhaseArg(rawPhase.trim());
		}
		const rawPlan = params?.plan;
		let plan: any;
		if (rawPlan !== undefined) {
			if (typeof rawPlan !== "string") {
				throw new WorkflowGatewayError("INVALID_PARAMS", "plan must be a canonical plan id string");
			}
			plan = validatePlanId(rawPlan.trim());
			if (!plan) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "plan must be a canonical plan id like 04-01");
			}
		}
		const phaseRequired = op === "phase" || op === "discussion" || op === "review_preflight" || op === "archive_plan" || op === "phase_migrate_ghosts_preview";
		if (phaseRequired && !phase) {
			throw new WorkflowGatewayError("PHASE_INVALID", `op=${op} requires phase (e.g. 04)`);
		}
		if (op === "run_plan" && !plan) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=run_plan requires plan (e.g. 03-02)");
		}
		if (phase !== undefined && !["phase", "resume", "discussion", "review_preflight", "archive_plan", "phase_refs", "phase_next_decimal", "phase_assign_id_preview", "phase_migrate_ghosts_preview"].includes(op)) {
			throw new WorkflowGatewayError(
				"INVALID_PARAMS",
				"phase is only accepted for op=phase|resume|discussion|review_preflight|archive_plan|phase_refs|phase_next_decimal",
			);
		}
		if (plan !== undefined && op !== "review_preflight" && op !== "run_plan" && op !== "archive_plan") {
			throw new WorkflowGatewayError("INVALID_PARAMS", "plan is only accepted for op=review_preflight|run_plan");
		}
		if (op === "run_plan" && phase !== undefined) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "phase is not accepted for op=run_plan");
		}
		if (op === "health" && (phase !== undefined || plan !== undefined)) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "health does not accept phase/plan");
		}
		if (typeof cwd !== "string" || cwd.trim().length === 0) {
			throw new WorkflowGatewayError("NO_WORKSPACE", "session cwd is not available");
		}
		const service = options.resolveService();
		if (op === "snapshot") return { result: await service.snapshot(cwd), op };
		if (op === "phase") return { result: await service.phase(cwd, phase), op };
		if (op === "progress") return { result: await service.progress(cwd), op };
		if (op === "next") return { result: await service.next(cwd), op };
		if (op === "anchor") return { result: await service.anchor(cwd), op };
		if (op === "save_plan") {
			const t6Raw = options.buildT6Preflight ? options.buildT6Preflight(ctx) : null;
			const plan = await service.savePlan(cwd, {
				t6: t6Raw,
				sessionBinding: options.sessionBindingFrom ? options.sessionBindingFrom(ctx) : undefined,
			});
			return {
				result: {
					...plan,
					t6Candidates: options.summarizeT6Candidates ? options.summarizeT6Candidates(t6Raw) : null,
				},
				op,
			};
		}
		if (op === "discussion") return { result: await service.discussion(cwd, phase), op };
		if (op === "review_preflight") {
			return { result: await service.reviewPreflight(cwd, phase, plan), op };
		}
		if (op === "run_plan") {
			return { result: await service.runPlanGate(cwd, plan), op };
		}
		if (op === "health") {
			return { result: await service.health(cwd), op };
		}
		if (op === "state") {
			return { result: await service.state(cwd), op };
		}
		if (op === "git_pre_check") {
			if (phase !== undefined || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=git_pre_check does not accept phase/plan");
			if (!Array.isArray(params.files) || params.files.length === 0) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=git_pre_check requires files array");
			}
			return { result: await service.gitPreCheck(cwd, params.files), op };
		}
		if (op === "docs_preview") {
			if (phase !== undefined || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=docs_preview does not accept phase/plan");
			if (typeof params.path !== "string" || params.path.length === 0)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=docs_preview requires path");
			if (typeof params.operationPath !== "string" || params.operationPath.length === 0)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=docs_preview requires operationPath");
			const raw = await service.docsPreview(cwd, params.path, params.operationPath);
			if (raw && raw.ok === true && raw.candidate && raw.candidate.preview_id) {
				cacheDocsPreview(raw.candidate.preview_id, {
					file: params.path,
					operationJson: raw.operationJson,
				});
				return { result: raw.candidate, op };
			}
			return { result: raw, op };
		}
		if (op === "server_plan") {
			if (phase !== undefined || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=server_plan does not accept phase/plan");
			if (
				!params.serverPlanRequest ||
				typeof params.serverPlanRequest !== "object" ||
				Array.isArray(params.serverPlanRequest)
			) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=server_plan requires serverPlanRequest object");
			}
			const raw = await service.serverPlan(cwd, params.serverPlanRequest);
			if (raw && raw.ok === true && raw.plan && raw.plan.plan_sha256) {
				cacheServerPlan(raw.plan.plan_sha256, raw.planJson);
				return { result: raw.plan, op };
			}
			return { result: raw, op };
		}
		if (op === "contract_validate") {
			if (phase !== undefined || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=contract_validate does not accept phase/plan");
			if (typeof params.path !== "string" || params.path.length === 0)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=contract_validate requires path");
			return { result: await service.contractValidate(cwd, params.path, params.mode ?? "final"), op };
		}
		if (op === "contract_summary") {
			if (phase !== undefined || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=contract_summary does not accept phase/plan");
			return { result: await service.contractSummary(cwd), op };
		}
		if (op === "conventions") {
			if (phase !== undefined || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=conventions does not accept phase/plan");
			return { result: await service.conventionList(cwd), op };
		}
		if (op === "phase_recover_preview") {
			if (phase !== undefined || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=phase_recover_preview does not accept phase/plan");
			return { result: await service.phaseRecoverPreview(cwd), op };
		}
		if (op === "phase_assign_id_preview") {
			if (plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=phase_assign_id_preview does not accept plan");
			return { result: await service.phaseAssignIdPreview(cwd, phase), op };
		}
		if (op === "phase_migrate_ghosts_preview") {
			if (!phase || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=phase_migrate_ghosts_preview requires phase and does not accept plan");
			return { result: await service.phaseMigrateGhostsPreview(cwd, phase), op };
		}
		if (op === "project_ignore_preview") {
			if (phase !== undefined || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=project_ignore_preview does not accept phase/plan");
			return { result: await service.projectIgnorePreview(cwd), op };
		}
		if (op === "health_fix_preview") {
			if (phase !== undefined || plan !== undefined) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=health_fix_preview does not accept phase/plan");
			}
			return { result: await service.healthFixPreview(cwd), op };
		}
		if (op === "proof_validate") {
		if (phase !== undefined || plan !== undefined)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=proof_validate does not accept phase/plan");
		if (typeof params.path !== "string" || params.path.length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=proof_validate requires path");
		return { result: await service.proofValidate(cwd, params.path), op };
	}
	if (op === "review_snapshot") {
		if (phase !== undefined || plan !== undefined)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=review_snapshot does not accept phase/plan");
		if (typeof params.snapshotId !== "string" || params.snapshotId.length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=review_snapshot requires snapshotId");
		return { result: await service.reviewSnapshot(cwd, params.snapshotId), op };
	}
	if (op === "review_status" || op === "review_validate") {
		if (phase !== undefined || plan !== undefined)
			throw new WorkflowGatewayError("INVALID_PARAMS", `op=${op} does not accept phase/plan`);
		if (typeof params.path !== "string" || params.path.length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", `op=${op} requires path`);
		if (op === "review_status") return { result: await service.reviewStatus(cwd, params.path), op };
		if (params.response !== undefined && typeof params.response !== "boolean")
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=review_validate response must be boolean");
		return { result: await service.reviewValidate(cwd, params.path, params.response === true), op };
	}
	if (op === "result_show") {
		if (phase !== undefined || plan !== undefined)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=result_show does not accept phase/plan");
		return { result: await service.resultShow(cwd, params.resultId), op };
	}
	if (op === "result_search") {
		if (phase !== undefined || plan !== undefined)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=result_search does not accept phase/plan");
		if (typeof params.term !== "string" || params.term.length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=result_search requires term");
		return { result: await service.resultSearch(cwd, params.term), op };
	}
	if (op === "roadmap_analyze") {
		if (phase !== undefined || plan !== undefined)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=roadmap_analyze does not accept phase/plan");
		return { result: await service.roadmapAnalyze(cwd), op };
	}
	if (op === "state_validate") {
		if (phase !== undefined || plan !== undefined)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=state_validate does not accept phase/plan");
		return { result: await service.stateValidate(cwd), op };
	}
	if (op === "phase_resolve") {
		if (plan !== undefined) throw new WorkflowGatewayError("INVALID_PARAMS", "op=phase_resolve does not accept plan");
		if (typeof params.query !== "string" || params.query.trim().length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=phase_resolve requires query");
		return { result: await service.phaseResolve(cwd, params.query), op };
	}
	if (op === "brief_status") {
		if (phase !== undefined || plan !== undefined)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=brief_status does not accept phase/plan");
		if (typeof params.briefId !== "string" || params.briefId.length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=brief_status requires briefId");
		return { result: await service.briefStatus(cwd, params.briefId), op };
	}
	if (op === "brief_list") {
		if (phase !== undefined || plan !== undefined)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=brief_list does not accept phase/plan");
		if (params.includeExpired !== undefined && typeof params.includeExpired !== "boolean")
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=brief_list includeExpired must be boolean");
		return { result: await service.briefList(cwd, params.includeExpired === true), op };
	}
	if (op === "phase_refs") {
		if (!phase) throw new WorkflowGatewayError("PHASE_INVALID", "op=phase_refs requires phase");
		if (plan !== undefined) throw new WorkflowGatewayError("INVALID_PARAMS", "op=phase_refs does not accept plan");
		return { result: await service.phaseRefs(cwd, phase), op };
	}
	if (op === "phase_next_decimal") {
		if (!phase) throw new WorkflowGatewayError("PHASE_INVALID", "op=phase_next_decimal requires phase");
		if (plan !== undefined) throw new WorkflowGatewayError("INVALID_PARAMS", "op=phase_next_decimal does not accept plan");
		return { result: await service.phaseNextDecimal(cwd, phase), op };
	}
	if (op === "docs_audit") {
		if (phase !== undefined || plan !== undefined)
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=docs_audit does not accept phase/plan");
		if (params.full !== undefined && typeof params.full !== "boolean")
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=docs_audit full must be boolean");
		return { result: await service.docsAudit(cwd, params.full === true), op };
	}
	if (op === "docs_status") {
			if (phase !== undefined || plan !== undefined) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=docs_status does not accept phase/plan");
			}
			return { result: await service.docsStatus(cwd), op };
		}
		if (op === "deficiency_report") {
			if (phase !== undefined || plan !== undefined) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=deficiency_report does not accept phase/plan");
			}
			return { result: await service.deficiencyReport(cwd, params.since), op };
		}
		if (op === "server_status") {
			if (phase !== undefined || plan !== undefined) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=server_status does not accept phase/plan");
			}
			return { result: await service.serverStatus(cwd, params.bundleId), op };
		}
		if (op === "server_check") {
			if (phase !== undefined || plan !== undefined) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=server_check does not accept phase/plan");
			}
			if (typeof params.bundleId !== "string" || params.bundleId.length === 0) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=server_check requires bundleId");
			}
			return { result: await service.serverCheck(cwd, params.bundleId), op };
		}
		if (op === "verify_brief") {
			if (phase !== undefined || plan !== undefined) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=verify_brief does not accept phase/plan");
			}
			const result = await service.runPlanVerifyBrief(cwd, {
				briefId: params.briefId,
				purpose: params.purpose,
				role: params.role,
				taskMode: params.taskMode,
				templateVersion: params.templateVersion,
				...(params.promptText !== undefined ? { promptText: params.promptText } : {}),
				...(params.promptFile !== undefined ? { promptFile: params.promptFile } : {}),
				...(params.routeProvider !== undefined ? { routeProvider: params.routeProvider } : {}),
				...(params.routeModel !== undefined ? { routeModel: params.routeModel } : {}),
				...(params.finalClose !== undefined ? { finalClose: params.finalClose } : {}),
			});
			return { result, op };
		}
		if (op === "archive_list") {
			if (phase !== undefined || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=archive_list does not accept phase/plan");
			return { result: await service.archiveList(cwd, params.packageType), op };
		}
		if (op === "archive_show" || op === "archive_verify") {
			if (phase !== undefined || plan !== undefined)
				throw new WorkflowGatewayError("INVALID_PARAMS", `op=${op} does not accept phase/plan`);
			if (typeof params.packageId !== "string" || params.packageId.length === 0)
				throw new WorkflowGatewayError("INVALID_PARAMS", `op=${op} requires packageId`);
			if (op === "archive_show") return { result: await service.archiveShow(cwd, params.packageId), op };
			if (params.deep !== undefined && typeof params.deep !== "boolean")
				throw new WorkflowGatewayError("INVALID_PARAMS", "op=archive_verify deep must be boolean");
			return { result: await service.archiveVerify(cwd, params.packageId, params.deep === true), op };
		}
		if (op === "archive_plan") {
			const archiveInput: any = { phase };
			if (plan) archiveInput.plans = [plan];
			const raw = await service.archivePhasePlanJson(cwd, archiveInput);
			if (raw && raw.ok === true && raw.plan && raw.plan.ok === true) {
				cacheArchivePlan(raw.plan.plan_sha256, raw.planJson);
				return { result: summarizeArchivePlan(raw.plan), op };
			}
			return { result: summarizeArchivePlan(raw?.plan ?? raw), op };
		}
		return { result: await service.resume(cwd, phase), op };
	}

	async function executeApply(params: any, cwd: any, ctx: any): Promise<any> {
		const op = validateApplyParams(params);
		const service = options.resolveService();
		let result: any;
		if (op === "save_content") {
			const built = buildSaveContentPlan(params.savePlan);
			if (!built.ok) {
				result = {
					ok: false,
					status: "failed",
					error: { code: "INVALID_PLAN", message: `${built.code}: ${built.message}` },
				};
			} else {
				const reconciled = await reconcileActiveSaveReceipts(service, cwd);
				if (reconciled.blocked) {
					result = {
						ok: false,
						status: "blocked",
						error: {
							code: "ACTIVE_SAVE_RECEIPT",
							message: reconciled.notes.join(" | ").slice(0, 800) || "active save receipt blocks a new save",
						},
					};
				} else {
					const t6Controller = options.createSaveT6Controller
						? options.createSaveT6Controller(ctx, cwd, built.value)
						: null;
					if (!t6Controller) {
						result = {
							ok: false,
							status: "failed",
							error: { code: "T6_UNAVAILABLE", message: "save_content requires a host T6 controller" },
						};
					} else {
						result = await service.commitSaveContent(cwd, {
							plan: params.savePlan,
							approved: true,
							t6Controller,
							sessionBinding: options.sessionBindingFrom ? options.sessionBindingFrom(ctx) : undefined,
						});
					}
				}
			}
		} else if (op === "docs_apply") {
			const cached = DOCS_PREVIEW_CACHE.get(params.previewId);
			if (!cached) {
				result = {
					ok: false,
					error: {
						code: "DOCS_PREVIEW_NOT_FOUND",
						message: "call workflow_read op=docs_preview first and apply the exact previewId in the same session",
					},
				};
			} else {
				result = await service.docsApply(cwd, {
					file: cached.file,
					operationJson: cached.operationJson,
					expectedSha256: params.expectedSha256,
					previewId: params.previewId,
					approvalQuote: params.approvalQuote,
					confirmedAt: params.confirmedAt ?? new Date().toISOString(),
				});
			}
		} else if (op === "git_commit") {
			result = await service.gitCommit(cwd, { message: params.message, files: params.files });
		} else if (op === "proof_skeleton") {
			result = await service.proofSkeleton(cwd, {
				claimId: params.claimId,
				claimText: params.claimText,
				status: params.status,
				output: params.output,
			});
		} else if (op === "proof_finalize") {
			result = await service.proofFinalize(cwd, {
				path: params.path,
				claimId: params.claimId,
				claimText: params.claimText,
				proofArtifactPath: params.proofArtifactPath,
			});
		} else if (op === "project_init") {
			result = await service.projectInit(cwd, {
				dir: params.dir,
				name: params.name,
				mode: params.mode,
				...(params.git !== undefined ? { git: params.git } : {}),
			});
		} else if (op === "phase_recover_apply") {
			result = await service.phaseRecoverApply(cwd, { previewId: params.previewId });
		} else if (op === "phase_assign_id_apply") {
			result = await service.phaseAssignIdApply(cwd, {
				...(params.phase !== undefined ? { phase: params.phase } : {}),
				previewId: params.previewId,
			});
		} else if (op === "phase_migrate_ghosts_apply") {
			result = await service.phaseMigrateGhostsApply(cwd, {
				phase: params.phase,
				previewId: params.previewId,
			});
		} else if (op === "project_ensure_ignore") {
			result = await service.projectEnsureIgnore(cwd, { previewId: params.previewId });
		} else if (op === "result_persist") {
			result = await service.resultPersist(cwd, params.id);
		} else if (op === "result_add") {
			result = await service.addResult(cwd, {
				id: params.id,
				description: params.description,
				...(params.equation !== undefined ? { equation: params.equation } : {}),
				...(params.units !== undefined ? { units: params.units } : {}),
				...(params.validity !== undefined ? { validity: params.validity } : {}),
				...(params.phase !== undefined ? { phase: params.phase } : {}),
				...(params.verified !== undefined ? { verified: params.verified } : {}),
			});
		} else if (op === "phase_acceptance") {
			result = await service.applyPhaseAcceptance(cwd, params.phase, params.accepted);
		} else if (op === "server_approve") {
			const expected = String(params.expectedPlanSha256).toLowerCase();
			const planJson = SERVER_PLAN_CACHE.get(expected);
			if (!planJson) {
				result = {
					ok: false,
					error: {
						code: "SERVER_PLAN_NOT_PREVIEWED",
						message: "call workflow_read op=server_plan first and approve the exact previewed planSha256",
					},
				};
			} else {
				result = await service.serverApprove(cwd, {
					planJson,
					expectedPlanSha256: expected,
					approvalQuote: params.approvalQuote,
					...(params.approvedAt !== undefined ? { approvedAt: params.approvedAt } : {}),
				});
			}
		} else if (op === "content_review_snapshot") {
			result = await service.contentReviewSnapshot(cwd, params.phase, params.plan, {
				summaryTitle: params.summaryTitle,
				summaryMd: params.summaryMd,
				...(params.entry !== undefined ? { entry: params.entry } : {}),
				...(params.include !== undefined ? { include: params.include } : {}),
			});
		} else if (op === "content_review_record") {
			result = await service.recordContentReview(cwd, params.phase, params.plan, {
				status: params.status,
				reviewer: params.reviewer,
				...(params.inputsHash !== undefined ? { inputsHash: params.inputsHash } : {}),
				...(params.findings !== undefined ? { findings: params.findings } : {}),
				...(params.exemptions !== undefined ? { exemptions: params.exemptions } : {}),
				...(params.summaryTitle !== undefined ? { summaryTitle: params.summaryTitle } : {}),
				...(params.summaryMd !== undefined ? { summaryMd: params.summaryMd } : {}),
				...(params.entry !== undefined ? { entry: params.entry } : {}),
				...(params.scope !== undefined ? { scope: params.scope } : {}),
				...(params.snapshotId !== undefined ? { snapshotId: params.snapshotId } : {}),
			});
		} else if (op === "contract_set") {
			result = await service.contractSet(cwd, params.path, params.contractMode ?? params.mode ?? "final");
		} else if (op === "convention_set") {
			result = await service.conventionSet(cwd, params.key, params.value);
		} else if (op === "health_fix_apply") {
			result = await service.healthFixApply(cwd, params.confirmationToken);
		} else if (op === "deficiency_add") {
			result = await service.addDeficiency(cwd, {
				symptom: params.symptom,
				expected: params.expected,
				actual: params.actual,
				evidence: params.evidence,
				...(params.phase !== undefined ? { phase: params.phase } : {}),
				...(params.plan !== undefined ? { plan: params.plan } : {}),
				...(params.impact !== undefined ? { impact: params.impact } : {}),
				...(params.code !== undefined ? { code: params.code } : {}),
				...(params.surface !== undefined ? { surface: params.surface } : {}),
				...(params.repro !== undefined ? { repro: params.repro } : {}),
				...(params.status !== undefined ? { status: params.status } : {}),
				source: params.source ?? "user",
			});
		} else if (op === "run_plan_update") {
			result = await service.runPlanUpdate(cwd, params.plan, params.runPlanPatch);
		} else if (op === "run_plan_brief") {
			result = await service.runPlanBrief(cwd, {
				plan: params.plan,
				purpose: params.purpose,
				...(params.role !== undefined ? { role: params.role } : {}),
				...(params.taskMode !== undefined ? { taskMode: params.taskMode } : {}),
				...(params.criterion !== undefined ? { criterion: params.criterion } : {}),
				...(params.ttl !== undefined ? { ttl: params.ttl } : {}),
				...(params.dispatchMode !== undefined ? { dispatchMode: params.dispatchMode } : {}),
				...(params.reusedExisting !== undefined ? { reusedExisting: params.reusedExisting } : {}),
				...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
				...(params.dispatchReason !== undefined ? { dispatchReason: params.dispatchReason } : {}),
				...(params.constraintBasis !== undefined ? { constraintBasis: params.constraintBasis } : {}),
				...(params.reviewMode !== undefined ? { reviewMode: params.reviewMode } : {}),
				...(params.milestoneRisk !== undefined ? { milestoneRisk: params.milestoneRisk } : {}),
				...(params.isolationLevel !== undefined ? { isolationLevel: params.isolationLevel } : {}),
				...(params.rolesFile !== undefined ? { rolesFile: params.rolesFile } : {}),
			});
		} else if (op === "archive_apply") {
			const expected = String(params.expectedPlanSha256 ?? "").toLowerCase();
			const planJson = ARCHIVE_PLAN_CACHE.get(expected);
			if (!planJson) {
				result = {
					ok: false,
					error: {
						code: "ARCHIVE_PLAN_NOT_PREVIEWED",
						message: "call workflow_read op=archive_plan first and apply the exact previewed planSha256",
					},
				};
			} else {
				result = await service.archivePhaseApplyJson(cwd, {
					planJson,
					expectedPlanSha256: expected,
					approvalQuote: params.approvalQuote,
					...(params.approvedAt !== undefined ? { approvedAt: params.approvedAt } : {}),
				});
			}
		} else if (op === "phase_add") {
			result = await service.phaseAdd(cwd, {
				description: params.description,
				type: params.phaseType,
				subtypes: params.subtypes,
			});
		} else if (op === "phase_insert") {
			result = await service.phaseInsert(cwd, params.after, {
				description: params.description,
				type: params.phaseType,
				subtypes: params.subtypes,
			});
		} else if (op === "phase_set_type") {
			result = await service.phaseSetType(cwd, params.phase, {
				type: params.phaseType,
				subtypes: params.subtypes,
			});
		} else if (op === "phase_remove") {
			result = await service.phaseRemove(cwd, params.phase);
		} else if (op === "phase_sync_plan") {
			result = await service.phaseSyncPlan(cwd, params.phase);
		} else if (op === "discussion_add") {
			result = await service.appendDiscussion(cwd, params.phase, {
				type: params.discussionType,
				status: params.status,
				summary: params.summary,
			});
		} else if (op === "discussion_supersede") {
			result = await service.supersedeDiscussion(cwd, params.phase, params.discussionId, params.reason ?? "");
		} else if (op === "discussion_pointer") {
			result = await service.addDiscussionPointer(cwd, params.phase, params.discussionId, params.summary ?? "");
		} else if (op === "discussion_raw") {
			result = await service.appendDiscussionRaw(cwd, params.phase, params.date, params.path);
		} else if (op === "assessment_write") {
			result = await service.writeAssessment(cwd, params.phase, params.plan, params.path);
		} else if (op === "run_plan_init") {
			result = await service.runPlanInit(cwd, params.plan);
		}
		return { op, result };
	}

	async function reconcileActiveSaveReceipts(service: any, cwd: any): Promise<any> {
		const notes: string[] = [];
		let blocked = false;
		let receipts: any;
		try {
			receipts = await service.listSaveReceipts(cwd, { projectRoot: cwd });
		} catch (error: any) {
			const code = error?.code ?? "RECEIPT_STORE_ERROR";
			if (code === "RECEIPT_STORE_UNAVAILABLE") return { notes, blocked: false };
			return {
				notes: [`Workflow receipt check unavailable: ${code}: ${error?.message ?? String(error)}`],
				blocked: true,
			};
		}
		const active = receipts
			.filter((receipt: any) => receipt?.status === "pending" || receipt?.status === "unknown")
			.slice(0, 5);
		for (const receipt of active) {
			const result = await service.reconcileSave(cwd, receipt.opId, { projectRoot: cwd });
			notes.push(formatReconcileResult(result));
			if (result.ok !== true) {
				blocked = true;
				continue;
			}
			const status = result.receipt?.status;
			if (status === "pending" || status === "unknown") blocked = true;
		}
		if (receipts.length > active.length && active.length === 5) {
			const remaining =
				receipts.filter((r: any) => r?.status === "pending" || r?.status === "unknown").length - active.length;
			if (remaining > 0) blocked = true;
		}
		if (blocked) {
			notes.push(
				"Active save receipt remains pending/unknown; no new save plan commit will be attempted (no automatic retry).",
			);
		}
		return { notes, blocked };
	}

	return { executeRead, executeApply, reconcileActiveSaveReceipts, summarizeArchivePlan };
}
