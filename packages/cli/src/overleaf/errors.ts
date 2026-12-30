// Error taxonomy for the built-in Overleaf engine. Protocol behaviour is ported
// from overleaf-sync-engine (fork of moritzgloeckl/overleaf-sync olclient.py,
// MIT License, Copyright (c) 2021 Moritz Glöckl).

/** API failure with a stable code and retry classification. */
export class OverleafApiError extends Error {
	readonly errorCode: string;
	readonly retryable: boolean;

	constructor(message = "", errorCode = "unknown", retryable = false) {
		super(message);
		this.name = "OverleafApiError";
		this.errorCode = errorCode;
		this.retryable = retryable;
	}
}

/** Authentication/authorization failure. `forbidden` is an explicit HTTP 403. */
export class OverleafAuthError extends OverleafApiError {
	constructor(message = "", errorCode: "auth_expired" | "forbidden" = "auth_expired") {
		super(message, errorCode, false);
		this.name = "OverleafAuthError";
	}
}

/** A downloaded Overleaf zip exceeded limits or carried an unsafe entry. */
export class OverleafZipLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OverleafZipLimitError";
	}
}

/** Local filesystem containment or sync error. */
export class OverleafSyncError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OverleafSyncError";
	}
}
