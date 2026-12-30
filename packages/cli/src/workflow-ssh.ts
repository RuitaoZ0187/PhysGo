import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { HostConnectorPorts } from "@physgo/workflow";

const execute = promisify(execFile);
export function terminalSsh(
	home: string,
	socket?: string,
	config?: string,
	testShell?: string,
): NonNullable<HostConnectorPorts["terminalSsh"]> {
	const env = { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: home, ...(socket ? { SSH_AUTH_SOCK: socket } : {}) };
	const ssh = [
		"-o",
		"BatchMode=yes",
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		"ClearAllForwardings=yes",
		"-o",
		"ForwardAgent=no",
		"-o",
		"ConnectTimeout=15",
		"-o",
		"ServerAliveInterval=15",
		"-o",
		"ServerAliveCountMax=2",
		"-o",
		"PasswordAuthentication=no",
		...(config ? ["-F", config] : []),
	];
	const valid = (alias: string) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(alias);
	return {
		resolve(alias) {
			if (!valid(alias)) throw Error("Invalid SSH alias");
			const output = execFileSync("/usr/bin/ssh", ["-G", ...ssh, alias], {
				cwd: "/",
				env,
				encoding: "utf8",
				timeout: 5000,
				stdio: ["ignore", "pipe", "ignore"],
			});
			const field = (key: string) =>
				output
					.split("\n")
					.find((line) => line.startsWith(key + " "))
					?.slice(key.length + 1);
			const host = field("hostname"),
				user = field("user"),
				port = Number(field("port"));
			if (!host || !user || !port) throw Error("Unresolved SSH alias");
			return {
				alias,
				host,
				user,
				port,
				hostIdentity: "openssh-" + createHash("sha256").update(output).digest("hex"),
			};
		},
		async transfer({ alias, root, localPath, remotePath, direction, paths, preview, backup }) {
			if (!valid(alias) || !isAbsolute(root)) throw Error("Invalid transfer target");
			const local = join(root, localPath);
			if (realpathSync(local) !== local || !lstatSync(local).isDirectory())
				throw Error("Select a real local directory");
			const upload = direction === "upload";
			const source = upload ? local + "/" : alias + ":" + remotePath + "/";
			const dest = upload ? alias + ":" + remotePath + "/" : local + "/";
			const args = [
				"-r",
				"-s",
				"--checksum",
				"--itemize-changes",
				"--out-format=%i %l %C %n",
				"--no-links",
				"--partial-dir=.physgo-partial",
				"--backup",
				"--backup-dir=" + backup,
				"--exclude=.*",
				"--exclude=secrets.json",
				"--exclude=secret.json",
				"--exclude=*.pem",
				"--exclude=*.key",
				"--exclude=id_*",
				"--exclude=authorized_keys*",
				"--exclude=known_hosts*",
				"--exclude=config.json",
				"--exclude=*.p12",
				"--exclude=*.pfx",
				"--exclude=*.ppk",
				"--exclude=*.kdbx",
				"--exclude=state/",
				"--exclude=PhysGo/",
				"-e",
				// rsync splits -e itself. Preserve explicit config paths containing spaces.
				testShell ?? ["/usr/bin/ssh", ...ssh].map((s) => "'" + s.replaceAll("'", "''") + "'").join(" "),
			];
			if (preview) args.push("--dry-run");
			if (paths.length) args.push("--relative");
			const sources = paths.length ? paths.map((path) => source + "./" + path) : [source];
			try {
				const { stdout } = await execute("/usr/bin/rsync", [...args, "--", ...sources, dest], {
					env,
					cwd: "/",
					timeout: 600000,
					maxBuffer: 1048576,
				});
				return stdout;
			} catch (error) {
				const { sshTransferError } = await import("@physgo/workflow");
				throw sshTransferError(error, alias);
			}
		},
	};
}
