// Single lazy worker for visible equations and binary image blocks. No file or network resolver.
import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";
import { encodeKitty, getImageDimensions, type InlineGraphic } from "@earendil-works/pi-tui";
import sharp from "sharp";
import { image2sixel } from "sixel";
import type { RenderJob } from "./research.ts";

// The packaged MathJax Node entry supplies a CJS API without type declarations.
interface Typesetter {
	init(config: object): Promise<void>;
	tex2svgPromise(tex: string, options: { display: boolean }): Promise<unknown>;
	startup: { adaptor: { serializeXML(node: unknown): string } };
}
let engine: Typesetter | undefined;
const svgCache = new Map<string, string>();

async function formula(tex: string, display: boolean) {
	const key = (display ? "D" : "I") + tex;
	if (svgCache.has(key)) return svgCache.get(key)!;
	if (!engine) {
		engine = createRequire(import.meta.url)("mathjax") as Typesetter;
		// Only load local, explicitly enabled TeX extensions. Unknown commands fall back to source.
		await engine.init({
			loader: { load: ["input/tex-base", "[tex]/ams", "[tex]/boldsymbol", "output/svg"] },
			tex: { packages: ["base", "ams", "boldsymbol"] },
			// MathJax otherwise emits sibling SVGs at inline breakpoints such as + or =.
			// The terminal wraps the resulting graphic as a single source-mapped span.
			svg: { fontCache: "none", linebreaks: { inline: false } },
		});
	}
	const node = await engine.tex2svgPromise(tex, { display });
	const markup = engine.startup.adaptor.serializeXML(node);
	const svg = markup.includes("data-mjx-error") ? "" : (markup.match(/<svg\b[\s\S]+<\/svg>/)?.[0] ?? "");
	if (svgCache.size >= 100) svgCache.delete(svgCache.keys().next().value!);
	if (svg.length < 384_000) svgCache.set(key, svg);
	return svg;
}

async function raster(job: RenderJob) {
	const { input, cell, protocol } = job;
	const cw = Math.max(1, Math.min(64, cell.widthPx)),
		ch = Math.max(1, Math.min(96, cell.heightPx));
	const maxWidth = Math.min(job.width * cw, 2400),
		maxHeight = Math.min(job.height * ch, 1400);
	let image: ReturnType<typeof sharp>, width: number, height: number, baseline: number | undefined;
	if (input.kind === "formula") {
		if (input.tex.length > 8192) return;
		let svg = await formula(input.tex, input.display);
		const w = Number(svg.match(/ width="([\d.]+)ex"/)?.[1]);
		const h = Number(svg.match(/ height="([\d.]+)ex"/)?.[1]);
		if (!(w > 0 && h > 0)) return;
		const ex = Math.min(ch * (input.display ? 0.51 : 0.39), maxWidth / w, maxHeight / h);
		// An illegibly reduced formula is less useful than wrapped source.
		if (ex < ch * 0.23) return;
		width = Math.ceil(w * ex);
		height = Math.ceil(h * ex);
		const descent = -Number(svg.match(/vertical-align:\s*(-?[\d.]+)ex/)?.[1] ?? 0) * ex;
		if (!input.display && height <= ch) baseline = Math.round(ch * 0.79 - height + descent);
		svg = svg
			.replace(/ width="[^"]*"/, ` width="${width}"`)
			.replace(/ height="[^"]*"/, ` height="${height}"`)
			.replaceAll("currentColor", job.foreground);
		image = sharp(Buffer.from(svg));
	} else {
		const size = getImageDimensions(input.data, input.mimeType);
		if (!size || !/^image\/(?:png|jpeg|webp|gif)$/.test(input.mimeType)) return;
		image = sharp(Buffer.from(input.data, "base64"), { limitInputPixels: 48_000_000 });
		const scale = input.zoom || Math.min(maxWidth / size.widthPx, maxHeight / size.heightPx);
		const cropWidth = Math.min(size.widthPx, Math.floor(maxWidth / scale) || 1);
		const cropHeight = Math.min(size.heightPx, Math.floor(maxHeight / scale) || 1);
		if (input.zoom)
			image.extract({
				left: Math.floor((size.widthPx - cropWidth) * (input.pan?.x ?? 0.5)),
				top: Math.floor((size.heightPx - cropHeight) * (input.pan?.y ?? 0.5)),
				width: cropWidth,
				height: cropHeight,
			});
		width = Math.max(1, Math.round((input.zoom ? cropWidth : size.widthPx) * scale));
		height = Math.max(1, Math.round((input.zoom ? cropHeight : size.heightPx) * scale));
		image = image.resize(width, height, { fit: "fill" });
	}
	const columns = Math.ceil(width / cw),
		rows = Math.ceil(height / ch);
	const fullWidth = columns * cw,
		fullHeight = rows * ch;
	const top = Math.max(0, Math.min(fullHeight - height, baseline ?? Math.floor((fullHeight - height) / 2)));
	const left = Math.floor((fullWidth - width) / 2);
	const canvas = image
		.extend({
			top,
			left,
			right: fullWidth - width - left,
			bottom: fullHeight - height - top,
			background: job.background,
		})
		.flatten({ background: job.background })
		.toColourspace("srgb")
		.ensureAlpha();
	const pixels = await canvas.raw().toBuffer();
	if (protocol === "text") {
		// A half-cell preview is for identification only. Never give it to the model as an image.
		const rgb = await sharp(pixels, { raw: { width: fullWidth, height: fullHeight, channels: 4 } })
			.resize(columns, rows * 2, { fit: "fill" })
			.removeAlpha()
			.raw()
			.toBuffer();
		const color = (x: number, y: number) => rgb.subarray((y * columns + x) * 3, (y * columns + x + 1) * 3).join(";");
		return {
			columns,
			rows: Array.from(
				{ length: rows },
				(_, y) =>
					`${Array.from(
						{ length: columns },
						(_, x) => `\x1b[38;2;${color(x, y * 2)};48;2;${color(x, y * 2 + 1)}m▀`,
					).join("")}\x1b[0m`,
			),
		};
	}
	const lines: string[] = [];
	for (let i = 0; i < rows; i++) {
		const data = pixels.subarray(i * ch * fullWidth * 4, (i + 1) * ch * fullWidth * 4);
		if (protocol === "sixel") {
			// sixel 0.16 reads the whole backing buffer, not the subarray bounds.
			lines.push(
				image2sixel(new Uint8Array(data), fullWidth, ch, input.kind === "formula" ? 24 : 96).replaceAll("\n", ""),
			);
		} else {
			const png = await sharp(data, { raw: { width: fullWidth, height: ch, channels: 4 } })
				.png()
				.toBuffer();
			lines.push(encodeKitty(png.toString("base64"), { columns, rows: 1, moveCursor: false }));
		}
	}
	return { columns, rows: lines };
}

// MathJax owns one document. Preserve job order even while a glyph resource is loading.
let queue = Promise.resolve();
parentPort?.on("message", (job: RenderJob) => {
	queue = queue.then(async () => {
		let graphic: InlineGraphic | undefined;
		try {
			graphic = await raster(job);
		} catch {
			/* Keep the source or image caption. */
		}
		parentPort?.postMessage({ id: job.id, graphic });
	});
});
