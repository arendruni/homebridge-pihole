import { chmod, readFile, writeFile } from "fs/promises";
import { Logger } from "homebridge";
import { join } from "path";
import { setTimeout as sleep } from "timers/promises";
import { Agent, Dispatcher, request } from "undici";
import { LogLevel } from "./types";

interface PiholeClientOptions {
	auth?: string;
	path?: string;
	baseUrl: string;
	rejectUnauthorized: boolean;
	logLevel: LogLevel;
	sessionPath?: string;
}

export type BlockingResponse = {
	timer?: number | null;
	blocking: "enabled" | "disabled" | "failed" | "unknown";
	took?: number;
};

export type PiholeResponse<T> = {
	body: T;
	response: Dispatcher.ResponseData;
};

type Session = {
	valid: boolean;
	sid: string | null;
	validity: number;
	totp: boolean;
	csrf: string | null;
	message: string | null;
};

type SessionResponse = {
	session: Session;
	took?: number;
};

const LOGIN_ATTEMPTS = 4;
const LOGIN_RETRY_DELAY_MS = 1000;
const LOGOUT_TIMEOUT_MS = 3000;

// Only the key and message are kept, the rest of the body could contain sensitive data
const describeApiError = (error: unknown): string => {
	if (typeof error !== "object" || error === null) {
		return String(error);
	}

	const { key, message } = error as { key?: string; message?: string };

	return `${message} (${key})`;
};

type ApiErrorResponse = {
	error: { key?: string; message?: string } | null;
};

export class PiholeClient {
	private dispatcher?: Dispatcher;
	private session?: Session;
	private pendingAuthentication?: Promise<void>;

	private readonly baseUrl: string;

	constructor(
		private readonly options: PiholeClientOptions,
		readonly logger: Logger,
	) {
		const url = new URL(this.options.path ?? "/api", this.options.baseUrl);
		this.baseUrl = url.toString();

		if (this.baseUrl.endsWith("/")) {
			this.baseUrl = this.baseUrl.slice(0, -1);
		}

		if (url.protocol === "https:" && options.rejectUnauthorized === false) {
			this.dispatcher = new Agent({ connect: { rejectUnauthorized: options.rejectUnauthorized } });
		}
	}

	static getFilePath(path: string, serialNumber: string): string {
		return join(path, `pihole-session-${serialNumber}.json`);
	}

	// Never log or attach to errors the request body, the response body or the headers:
	// they contain the password, the session id and the CSRF token.
	private async makeRequest<Res>(
		method: "GET" | "POST",
		path: `/${string}`,
		body?: unknown,
	): Promise<PiholeResponse<Res>> {
		const url = `${this.baseUrl}${path}`;

		const startedAt = Date.now();
		const response = await request(url, {
			method,
			dispatcher: this.dispatcher,
			body: body ? JSON.stringify(body) : undefined,
			headers: {
				"Content-Type": "application/json",
				"User-Agent": "homebridge-pihole",
				...(this.session?.sid ? { "X-FTL-SID": this.session.sid } : {}),
			},
		});

		const { statusCode } = response;

		this.logInfo(`${method} ${path}: ${statusCode} (${Date.now() - startedAt} ms)`);

		const responseBody = await response.body.json();

		if (typeof responseBody !== "object" || responseBody === null) {
			throw new Error("Invalid response", { cause: { method, path, statusCode } });
		}

		return { body: responseBody as Res, response };
	}

	private async loadSession() {
		if (!this.options.sessionPath) {
			return;
		}

		try {
			const data = await readFile(this.options.sessionPath, "utf-8");
			const session = JSON.parse(data);

			if (session && session.sid) {
				this.session = session;
				this.logInfo("Session loaded from disk");
			}
		} catch (e) {
			if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") {
				this.logInfo("Session not found on disk");
			} else {
				this.logError("Failed to load session", e);
			}
		}
	}

	private async saveSession(session: Session) {
		if (!this.options.sessionPath) {
			return;
		}

		try {
			await writeFile(this.options.sessionPath, JSON.stringify(session), {
				encoding: "utf-8",
				mode: 0o600,
			});
			// mode only applies to new files, restrict also the ones saved by previous versions
			await chmod(this.options.sessionPath, 0o600);

			this.logInfo("Session saved to disk");
		} catch (e) {
			this.logError("Failed to save session", e);
		}
	}

	private throwOnApiError({ body, response: { statusCode } }: PiholeResponse<object>) {
		if ("error" in body) {
			throw new Error(`Api Error: ${describeApiError(body.error)}`, { cause: { statusCode } });
		}
	}

	private async login(): Promise<Session> {
		for (let attempt = 1; ; attempt++) {
			const result = await this.makeRequest<SessionResponse | ApiErrorResponse>("POST", "/auth", {
				password: this.options.auth,
			});

			// Pi-hole accepts only a few logins per second, across all the clients.
			// api_seats_exceeded has the same status code, but retrying would not help.
			if (
				"error" in result.body &&
				result.body.error?.key === "rate_limiting" &&
				attempt < LOGIN_ATTEMPTS
			) {
				// The random part spreads out accessories that are logging in together
				await sleep(LOGIN_RETRY_DELAY_MS * (1 + Math.random() / 2));
				continue;
			}

			this.throwOnApiError(result);

			const { session } = result.body as SessionResponse;

			if (!session.valid) {
				throw new Error(`Auth not valid: ${session.message}`);
			}

			return session;
		}
	}

	// Replaces the session rejected by Pi-hole, or creates the first one when there is none.
	// Simultaneous requests share the same login, otherwise each one would use a Pi-hole API seat.
	private async authenticate(rejected?: Session): Promise<void> {
		if (this.session !== rejected) {
			return; // Already replaced by another request
		}

		this.pendingAuthentication ??= (async () => {
			if (!rejected) {
				await this.loadSession();
			}

			if (this.session === rejected && this.options.auth) {
				this.session = await this.login();
				await this.saveSession(this.session);
			}
		})().finally(() => {
			this.pendingAuthentication = undefined;
		});

		await this.pendingAuthentication;
	}

	private async authenticatedRequest<Res extends object>(
		...args: Parameters<typeof this.makeRequest>
	): Promise<PiholeResponse<Res>> {
		if (!this.session) {
			await this.authenticate();
		}

		const { session } = this;
		let result = await this.makeRequest<Res>(...args);

		if (result.response.statusCode === 401) {
			if (!this.options.auth) {
				throw new Error("Auth is required");
			}

			await this.authenticate(session);
			result = await this.makeRequest<Res>(...args);
		}

		this.throwOnApiError(result);

		return result;
	}

	async setBlocking(blocking: boolean, timer?: number) {
		return this.authenticatedRequest<BlockingResponse>("POST", "/dns/blocking", {
			blocking,
			timer,
		});
	}

	async getBlocking() {
		return this.authenticatedRequest<BlockingResponse>("GET", "/dns/blocking");
	}

	// Frees the Pi-hole API seat, unless the session is persisted to be used after a restart
	async close() {
		try {
			await this.pendingAuthentication?.catch(() => undefined); // Already reported by the request

			if (this.options.sessionPath || !this.session?.sid) {
				return;
			}

			const { sid } = this.session;
			this.session = undefined;

			const { statusCode, body } = await request(`${this.baseUrl}/auth`, {
				method: "DELETE",
				dispatcher: this.dispatcher,
				headers: { "User-Agent": "homebridge-pihole", "X-FTL-SID": sid },
				signal: AbortSignal.timeout(LOGOUT_TIMEOUT_MS),
			});
			await body.dump();

			this.logInfo(`DELETE /auth: ${statusCode}`);
		} catch (e) {
			this.logError("Failed to close the session", e);
		}
	}

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	logError(message: string, ...parameters: any[]) {
		if (this.options.logLevel >= LogLevel.ERROR) {
			this.logger.error(message, ...parameters);
		}
	}

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	logInfo(message: string, ...parameters: any[]) {
		if (this.options.logLevel >= LogLevel.INFO) {
			this.logger.info(message, ...parameters);
		}
	}
}
