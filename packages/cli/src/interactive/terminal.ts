import { writeSync } from "node:fs";
import { ProcessTerminal, type Terminal } from "@earendil-works/pi-tui";

type WritePart = (buffer: Buffer, offset: number, length: number) => number;
const delays = [4, 12, 28, 56];

/** Keep an exact byte offset across interrupted frames, even within a multi-byte character. */
export function writeFrame(data: string, writePart: WritePart, pause: (ms: number) => void) {
	const bytes = Buffer.from(data);
	let retries = 0;
	let remaining = 100;
	for (let offset = 0; offset < bytes.length; ) {
		try {
			const written = writePart(bytes, offset, Math.min(32768, bytes.length - offset));
			if (written <= 0) throw Object.assign(new Error("Terminal made no write progress"), { code: "EIO" });
			offset += written;
			// A partial write ends this stall, but never renews the frame's total wait budget.
			retries = 0;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			const delay = delays[retries++];
			if (delay === undefined || delay > remaining || (code !== "EIO" && code !== "EINTR" && code !== "EAGAIN"))
				throw error;
			remaining -= delay;
			pause(delay);
		}
	}
}

/** A drag can emit several resize events per frame. Always read the last terminal size. */
export function resizeUpdates(repaint: () => void) {
	let timer: NodeJS.Timeout | undefined;
	let disposed = false;
	return {
		request() {
			if (disposed || timer) return;
			timer = setTimeout(() => {
				timer = undefined;
				repaint();
			}, 24);
		},
		dispose() {
			disposed = true;
			clearTimeout(timer);
			timer = undefined;
		},
	};
}

// Linux tty writes are synchronous. Node's stdout stream is destroyed on the
// first EIO, so an error listener alone cannot recover an interrupted redraw.
// Only retry within this frame, before returning to input/resize dispatch.
// All other platforms, test terminals and redirected streams retain Pi I/O.
class LinuxTerminal extends ProcessTerminal {
	private resize?: ReturnType<typeof resizeUpdates>;
	private lost = false;

	override start(onInput: (data: string) => void, onResize: () => void) {
		this.resize?.dispose();
		this.resize = resizeUpdates(() => {
			if (process.env.PHYS_GO_GRAPHICS !== "off" && this.onSixelCapability) this.write("\x1b[16t");
			onResize();
		});
		super.start(onInput, this.resize.request);
	}

	override stop() {
		this.resize?.dispose();
		this.resize = undefined;
		super.stop();
	}

	override write(data: string) {
		if (this.lost) return;
		try {
			writeFrame(
				data,
				(buffer, offset, count) => writeSync(process.stdout.fd, buffer, offset, count),
				(ms) => {
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
				},
			);
		} catch (error) {
			this.lost = true;
			// Use the kernel's normal terminal-loss cleanup after leaving the rendering stack.
			process.nextTick(() => process.stdout.emit("error", error));
		}
	}
}

export function createProductTerminal(): Terminal {
	return process.platform === "linux" && process.stdout.isTTY && !process.env.PI_TUI_WRITE_LOG
		? new LinuxTerminal()
		: new ProcessTerminal();
}
