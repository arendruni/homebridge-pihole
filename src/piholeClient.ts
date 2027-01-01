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

type LoginResponse = SessionResponse | ApiErrorResponse;

const isRateLimited = (body: LoginResponse): boolean => {
	return "error" in body && body.error?.key === "rate_limiting";
};

export class PiholeClient {
	private dispatcher?: Dispatcher;
	private session?: Session;
	// The session saved on disk is read only once, when the first request is made
	private savedSessionLoaded = false;
	// The session in use is saved on disk, it is kept on Pi-hole to be used after a restart
	private sessionOnDisk = false;
	// The login in progress, shared by all the requests that need a new session
	private sessionRenewal?: Promise<void>;
	// Set when Homebridge shuts down: a session created after the logout would never be deleted
	private closed = false;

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

	private async loadSession(): Promise<Session | undefined> {
		if (!this.options.sessionPath) {
			return undefined;
		}

		try {
			const data = await readFile(this.options.sessionPath, "utf-8");
			const session = JSON.parse(data);

			if (session && session.sid) {
				this.logInfo("Session loaded from disk");
				return session;
			}
		} catch (e) {
			if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") {
				this.logInfo("Session not found on disk");
			} else {
				this.logError("Failed to load session", e);
			}
		}

		return undefined;
	}

	// Returns whether the session was saved
	private async saveSession(session: Session): Promise<boolean> {
		if (!this.options.sessionPath) {
			return false;
		}

		try {
			await writeFile(this.options.sessionPath, JSON.stringify(session), {
				encoding: "utf-8",
				mode: 0o600,
			});
			// mode only applies to new files, restrict also the ones saved by previous versions
			await chmod(this.options.sessionPath, 0o600);

			this.logInfo("Session saved to disk");
			return true;
		} catch (e) {
			this.logError("Failed to save session", e);
			return false;
		}
	}

	private throwOnApiError(result: PiholeResponse<object>) {
		if ("error" in result.body) {
			throw new Error(`Api Error: ${describeApiError(result.body.error)}`, {
				cause: { statusCode: result.response.statusCode },
			});
		}
	}

	private async login(): Promise<Session> {
		const password = { password: this.options.auth };

		let result = await this.makeRequest<LoginResponse>("POST", "/auth", password);
		let attempts = 1;

		// Pi-hole accepts only a few logins per second, across all the clients.
		// api_seats_exceeded has the same status code, but retrying would not help.
		while (isRateLimited(result.body) && attempts < LOGIN_ATTEMPTS) {
			// The random part spreads out accessories that are logging in together
			await sleep(LOGIN_RETRY_DELAY_MS * (1 + Math.random() / 2));

			result = await this.makeRequest<LoginResponse>("POST", "/auth", password);
			attempts++;
		}

		this.throwOnApiError(result);

		const { session } = result.body as SessionResponse;

		if (!session.valid) {
			throw new Error(`Auth not valid: ${session.message}`);
		}

		return session;
	}

	private async createSession(): Promise<void> {
		// After a restart, use the session saved on disk if there is one
		if (!this.savedSessionLoaded) {
			this.savedSessionLoaded = true;
			this.session = await this.loadSession();

			if (this.session) {
				this.sessionOnDisk = true;
				return;
			}
		}

		// Without a password, the requests are made without a session
		if (!this.options.auth) {
			return;
		}

		this.session = await this.login();
		this.sessionOnDisk = await this.saveSession(this.session);
	}

	// Requests made at the same time wait for the same login,
	// otherwise each one would log in and use a Pi-hole API seat.
	private async renewSession(): Promise<void> {
		if (this.closed) {
			throw new Error("The client is closed");
		}

		if (!this.sessionRenewal) {
			this.sessionRenewal = this.createSession().finally(() => {
				this.sessionRenewal = undefined;
			});
		}

		await this.sessionRenewal;
	}

	private async authenticatedRequest<Res extends object>(
		method: "GET" | "POST",
		path: `/${string}`,
		body?: unknown,
	): Promise<PiholeResponse<Res>> {
		if (!this.session) {
			await this.renewSession();
		}

		const sessionUsed = this.session;
		let result = await this.makeRequest<Res>(method, path, body);

		// The session expired or was deleted: log in again and retry once
		if (result.response.statusCode === 401) {
			if (!this.options.auth) {
				throw new Error("Auth is required");
			}

			// Log in again, unless another request already replaced the session.
			// If a login is in progress, wait for it: the current session may be expired too.
			if (this.session === sessionUsed || this.sessionRenewal) {
				await this.renewSession();
			}

			result = await this.makeRequest<Res>(method, path, body);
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

	// Deletes the session from Pi-hole to free its API seat.
	// A session saved on disk is kept, to be used again after the restart.
	async close() {
		this.closed = true;

		// Wait for a login in progress, so that its session is deleted too
		if (this.sessionRenewal) {
			try {
				await this.sessionRenewal;
			} catch {
				// The login failed, there is no new session to delete
			}
		}

		if (this.sessionOnDisk || !this.session?.sid) {
			return;
		}

		const sid = this.session.sid;
		this.session = undefined;

		try {
			// Not made with makeRequest: the response has no body
			const response = await request(`${this.baseUrl}/auth`, {
				method: "DELETE",
				dispatcher: this.dispatcher,
				headers: { "User-Agent": "homebridge-pihole", "X-FTL-SID": sid },
				signal: AbortSignal.timeout(LOGOUT_TIMEOUT_MS),
			});
			await response.body.dump();

			this.logInfo(`DELETE /auth: ${response.statusCode}`);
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
