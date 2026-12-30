import type { WebServices } from "@physgo/web-research";
import type { HostConnectorPorts } from "@physgo/workflow";

// Share the configured transport, DNS policy and one-use web approval flow.
export function workflowWeb(web: WebServices): NonNullable<HostConnectorPorts["web"]> {
	const result = <T>(data: T) => ({
		ok: true as const,
		outcome: "read_only" as const,
		data: web.redactForOutput(data),
	});
	return {
		kind: "web",
		async search({ query, limit }) {
			const found = await web.paperSearch({ query, limit });
			return result({
				fetchedAt: found.retrievedAt,
				hits: found.items.map((item) => ({
					title: item.title,
					authors: item.authors,
					url: item.url,
					source: item.source,
					fetchedAt: item.retrievedAt,
					doi: item.doi ?? undefined,
					arxiv: item.arxivId ?? undefined,
					abstract: item.abstract,
				})),
			});
		},
		async fetchUrl({ url }) {
			const page = await web.fetchPage({ url });
			return result({
				url: page.url,
				content: page.binary || page.status !== 200 ? "" : page.text,
				fetchedAt: page.retrievedAt,
			});
		},
		async verifyIdentifier({ identifier, kind }) {
			const identifierKind = kind ?? (identifier.startsWith("10.") ? "doi" : "arxiv");
			if (identifierKind === "url") {
				const page = await web.fetchPage({ url: identifier });
				return result({
					identifier,
					identifierKind,
					found: page.url === identifier && page.status === 200 && !!page.text.trim(),
					source: page.source,
					fetchedAt: page.retrievedAt,
				});
			}
			const arxivId = identifier.replace(/^arxiv:/i, "");
			const item = await web.paperResolve(identifierKind === "doi" ? { doi: identifier } : { arxivId });
			const found =
				identifierKind === "doi"
					? item.doi?.toLowerCase() === identifier.toLowerCase()
					: item.arxivId === arxivId || item.arxivId + "v" + item.version === arxivId;
			return result({
				identifier,
				identifierKind,
				found,
				title: item.title,
				authors: item.authors,
				source: item.source,
				fetchedAt: item.retrievedAt,
			});
		},
	};
}
