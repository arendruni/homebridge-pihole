import { MockAgent, setGlobalDispatcher } from "undici";
import { PiholeClient } from "./piholeClient";
import { LogLevel } from "./types";
import { Logger } from "homebridge";
import * as fs from "fs/promises";
import { inspect } from "util";

// Mock fs/promises
jest.mock("fs/promises");

const mockLogger = {
	info: jest.fn(),
	error: jest.fn(),
	warn: jest.fn(),
	debug: jest.fn(),
	log: jest.fn(),
} as unknown as Logger;

// Helper to create a standard ENOENT error
const createEnoentError = () => {
	const error = new Error("ENOENT");
	Object.assign(error, { code: "ENOENT" });
	return error;
};

// Helper to mock a successful login
const mockValidAuthSession = (mockPool: ReturnType<MockAgent["get"]>, sid = "test-sid") => {
	mockPool
		.intercept({ path: "/api/auth", method: "POST" })
		.reply(200, { session: { valid: true, sid } });
};

// Helper to mock a successful login with the given password
const mockAuthLoginFlow = (
	mockPool: ReturnType<MockAgent["get"]>,
	password: string,
	sid = "new-sid",
) => {
	mockPool
		.intercept({ path: "/api/auth", method: "POST", body: JSON.stringify({ password }) })
		.reply(200, { session: { valid: true, sid, validity: 300 } });
};

// Helper to mock a request rejected because the session is missing or expired
const mockUnauthorized = (mockPool: ReturnType<MockAgent["get"]>) =>
	mockPool
		.intercept({ path: "/api/dns/blocking", method: "GET" })
		.reply(401, { error: { key: "unauthorized", message: "Unauthorized", hint: null } });

// Helper to mock blocking endpoint
const mockBlockingResponse = (
	mockPool: ReturnType<MockAgent["get"]>,
	method: "GET" | "POST",
	response: object,
) => {
	mockPool.intercept({ path: "/api/dns/blocking", method }).reply(200, response);
};

describe("PiholeClient", () => {
	let mockAgent: MockAgent;
	const baseUrl = "http://localhost";
	const auth = "test-auth-token";

	beforeEach(() => {
		mockAgent = new MockAgent();
		mockAgent.disableNetConnect();
		setGlobalDispatcher(mockAgent);
		jest.resetAllMocks();
	});

	it("should authenticate and get blocking status", async () => {
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		mockAuthLoginFlow(mockPool, auth, "test-sid");
		mockBlockingResponse(mockPool, "GET", { blocking: "enabled", timer: null });

		const response = await client.getBlocking();

		expect(response.body.blocking).toBe("enabled");
		expect(mockLogger.info).toHaveBeenCalledWith(
			expect.stringMatching(/^GET \/dns\/blocking: 200 \(\d+ ms\)$/),
		);
	});

	it("should never log the password, the session id or the CSRF token", async () => {
		const client = new PiholeClient(
			{
				baseUrl,
				auth: "secret-password",
				rejectUnauthorized: true,
				logLevel: LogLevel.INFO,
				sessionPath: "/tmp/session.json",
			},
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		const headers = { "Set-Cookie": "sid=secret-sid" };
		(fs.readFile as jest.Mock).mockRejectedValue(createEnoentError());
		mockPool
			.intercept({ path: "/api/auth", method: "POST" })
			.reply(
				200,
				{ session: { valid: true, sid: "secret-sid", csrf: "secret-csrf" } },
				{ headers },
			);
		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(
				400,
				{ error: { key: "bad_request", message: "Bad request", hint: "secret-hint" } },
				{ headers },
			);

		const error = await client.getBlocking().catch((e) => e);

		expect(error.message).toBe("Api Error: Bad request (bad_request)");
		expect(mockLogger.info).toHaveBeenCalled();

		const logged = inspect([(mockLogger.info as jest.Mock).mock.calls, error], { depth: null });
		expect(logged).not.toContain("secret");
	});

	it("should persist session to disk if configured", async () => {
		const sessionPath = "/tmp/pihole-session.json";
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO, sessionPath },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		(fs.readFile as jest.Mock).mockRejectedValue(createEnoentError());
		mockAuthLoginFlow(mockPool, auth, "new-sid");
		mockBlockingResponse(mockPool, "GET", { blocking: "disabled" });

		await client.getBlocking();

		expect(fs.writeFile).toHaveBeenCalledWith(sessionPath, expect.stringContaining("new-sid"), {
			encoding: "utf-8",
			mode: 0o600,
		});
		expect(fs.chmod).toHaveBeenCalledWith(sessionPath, 0o600);
	});

	it("should load session from disk if available", async () => {
		const sessionPath = "/tmp/pihole-session.json";
		const savedSession = { valid: true, sid: "saved-sid", validity: 300 };

		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO, sessionPath },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		(fs.readFile as jest.Mock).mockResolvedValue(JSON.stringify(savedSession));
		mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });

		await client.getBlocking();

		expect(fs.readFile).toHaveBeenCalledWith(sessionPath, "utf-8");
		expect(mockLogger.info).toHaveBeenCalledWith(
			expect.stringContaining("Session loaded from disk"),
		);
	});

	it("should handle API errors correctly", async () => {
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.ERROR },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		mockValidAuthSession(mockPool);
		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(200, { error: "Some API Error" });

		await expect(client.getBlocking()).rejects.toThrow("Api Error");
	});

	it("should handle invalid JSON response (null)", async () => {
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.ERROR },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		mockValidAuthSession(mockPool);
		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(200, null as unknown as object);

		await expect(client.getBlocking()).rejects.toThrow("Invalid response");
	});

	it("should throw if auth is required but not provided", async () => {
		const client = new PiholeClient(
			{
				baseUrl,
				rejectUnauthorized: true,
				logLevel: LogLevel.INFO,
				// No auth provided
			},
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);

		mockUnauthorized(mockPool);

		await expect(client.getBlocking()).rejects.toThrow("Auth is required");
	});

	it("should throw if auth fails", async () => {
		const client = new PiholeClient(
			{
				baseUrl,
				auth: "wrong-password",
				rejectUnauthorized: true,
				logLevel: LogLevel.INFO,
			},
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);

		// Mock Auth Login failing
		mockPool
			.intercept({ path: "/api/auth", method: "POST" })
			.reply(200, { session: { valid: false } });

		await expect(client.getBlocking()).rejects.toThrow("Auth not valid");
	});

	it("should handle file system errors during session load", async () => {
		const sessionPath = "/tmp/pihole-session.json";
		const client = new PiholeClient(
			{
				baseUrl,
				auth,
				rejectUnauthorized: true,
				logLevel: LogLevel.ERROR,
				sessionPath,
			},
			mockLogger,
		);

		// Mock fs.readFile to fail with permission error
		(fs.readFile as jest.Mock).mockRejectedValue(new Error("EACCES"));

		const mockPool = mockAgent.get(baseUrl);
		// Should proceed to normal auth flow
		mockPool
			.intercept({ path: "/api/auth", method: "POST" })
			.reply(200, { session: { valid: true, sid: "sid" } });

		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(200, { blocking: "enabled" });

		await client.getBlocking();

		expect(mockLogger.error).toHaveBeenCalledWith(
			expect.stringContaining("Failed to load session"),
			expect.any(Error),
		);
	});

	it("should handle file system errors during session save", async () => {
		const sessionPath = "/tmp/pihole-session.json";
		const client = new PiholeClient(
			{
				baseUrl,
				auth,
				rejectUnauthorized: true,
				logLevel: LogLevel.ERROR,
				sessionPath,
			},
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);

		// Mock fs.readFile to fail (no session)
		const enoentError = new Error("ENOENT");
		Object.assign(enoentError, { code: "ENOENT" });
		(fs.readFile as jest.Mock).mockRejectedValue(enoentError);

		// Mock Auth Login
		mockPool
			.intercept({ path: "/api/auth", method: "POST" })
			.reply(200, { session: { valid: true, sid: "new-sid" } });

		// Mock Get Blocking
		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(200, { blocking: "enabled" });

		// Mock fs.writeFile to fail
		(fs.writeFile as jest.Mock).mockRejectedValue(new Error("EACCES"));

		await client.getBlocking();

		expect(mockLogger.error).toHaveBeenCalledWith(
			expect.stringContaining("Failed to save session"),
			expect.any(Error),
		);
	});

	it("should set blocking status", async () => {
		const client = new PiholeClient(
			{
				baseUrl,
				auth,
				rejectUnauthorized: true,
				logLevel: LogLevel.INFO,
			},
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);

		// Mock Auth Login
		mockPool
			.intercept({ path: "/api/auth", method: "POST" })
			.reply(200, { session: { valid: true, sid: "sid" } });

		// Mock Set Blocking
		mockPool
			.intercept({
				path: "/api/dns/blocking",
				method: "POST",
				body: JSON.stringify({ blocking: false, timer: 120 }),
			})
			.reply(200, { blocking: "disabled", timer: 120 });

		const response = await client.setBlocking(false, 120);

		expect(response.body.blocking).toBe("disabled");
		expect(response.body.timer).toBe(120);
	});

	it("should handle baseUrl with trailing slash", async () => {
		const client = new PiholeClient(
			{
				baseUrl: "http://localhost/",
				auth,
				rejectUnauthorized: true,
				logLevel: LogLevel.INFO,
			},
			mockLogger,
		);

		const mockPool = mockAgent.get("http://localhost");

		mockPool
			.intercept({ path: "/api/auth", method: "POST" })
			.reply(200, { session: { valid: true, sid: "sid" } });

		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(200, { blocking: "enabled" });

		await client.getBlocking();
	});

	it("should configure dispatcher for https with rejectUnauthorized false", () => {
		const client = new PiholeClient(
			{
				baseUrl: "https://localhost",
				auth,
				rejectUnauthorized: false,
				logLevel: LogLevel.INFO,
			},
			mockLogger,
		);
		expect((client as unknown as { dispatcher: unknown }).dispatcher).toBeDefined();
	});

	it("should generate correct file path", () => {
		const path = "/tmp";
		const serial = "12345";
		const result = PiholeClient.getFilePath(path, serial);
		expect(result).toContain("pihole-session-12345.json");
	});

	it("should handle path with trailing slash", () => {
		const client = new PiholeClient(
			{
				baseUrl: "http://localhost",
				path: "/api/",
				auth,
				rejectUnauthorized: true,
				logLevel: LogLevel.INFO,
			},
			mockLogger,
		);
		expect((client as unknown as { baseUrl: string }).baseUrl).not.toMatch(/\/$/);
	});

	it("should handle session file without sid", async () => {
		const sessionPath = "/tmp/pihole-session-invalid.json";
		const client = new PiholeClient(
			{
				baseUrl: "http://localhost",
				auth: "test-auth-token",
				rejectUnauthorized: true,
				logLevel: LogLevel.INFO,
				sessionPath,
			},
			mockLogger,
		);

		const mockPool = mockAgent.get("http://localhost");

		// Mock fs.readFile to return session without sid
		(fs.readFile as jest.Mock).mockResolvedValue(JSON.stringify({ valid: true }));

		// Mock Auth Login
		mockPool
			.intercept({ path: "/api/auth", method: "POST" })
			.reply(200, { session: { valid: true, sid: "new-sid" } });

		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(200, { blocking: "enabled" });

		await client.getBlocking();
	});

	it("should reuse in-memory session", async () => {
		const client = new PiholeClient(
			{
				baseUrl: "http://localhost",
				auth: "test-auth-token",
				rejectUnauthorized: true,
				logLevel: LogLevel.INFO,
			},
			mockLogger,
		);

		const mockPool = mockAgent.get("http://localhost");

		// First call
		mockPool
			.intercept({ path: "/api/auth", method: "POST" })
			.reply(200, { session: { valid: true, sid: "sid" } });

		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(200, { blocking: "enabled" });

		await client.getBlocking();

		// Second call - should NOT login again
		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(200, { blocking: "disabled" });

		await client.getBlocking();
	});

	it("should not log info if logLevel is DISABLED", async () => {
		const client = new PiholeClient(
			{
				baseUrl: "http://localhost",
				auth: "test-auth-token",
				rejectUnauthorized: true,
				logLevel: LogLevel.DISABLED,
			},
			mockLogger,
		);

		const mockPool = mockAgent.get("http://localhost");

		mockPool
			.intercept({ path: "/api/auth", method: "POST" })
			.reply(200, { session: { valid: true, sid: "sid" } });

		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(200, { blocking: "enabled" });

		await client.getBlocking();

		expect(mockLogger.info).not.toHaveBeenCalled();
	});

	it("should not log error if logLevel is DISABLED", async () => {
		const sessionPath = "/tmp/pihole-session.json";
		const client = new PiholeClient(
			{
				baseUrl: "http://localhost",
				auth: "test-auth-token",
				rejectUnauthorized: true,
				logLevel: LogLevel.DISABLED,
				sessionPath,
			},
			mockLogger,
		);

		const mockPool = mockAgent.get("http://localhost");

		// Mock fs.readFile to fail (no session)
		const enoentError = new Error("ENOENT");
		Object.assign(enoentError, { code: "ENOENT" });
		(fs.readFile as jest.Mock).mockRejectedValue(enoentError);

		// Mock Auth Login
		mockPool
			.intercept({ path: "/api/auth", method: "POST" })
			.reply(200, { session: { valid: true, sid: "new-sid" } });

		// Mock Get Blocking
		mockPool
			.intercept({ path: "/api/dns/blocking", method: "GET" })
			.reply(200, { blocking: "enabled" });

		// Mock fs.writeFile to fail
		(fs.writeFile as jest.Mock).mockRejectedValue(new Error("EACCES"));

		await client.getBlocking();

		expect(mockLogger.error).not.toHaveBeenCalled();
	});

	it("should set blocking without timer", async () => {
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		mockValidAuthSession(mockPool);
		mockPool
			.intercept({
				path: "/api/dns/blocking",
				method: "POST",
				body: JSON.stringify({ blocking: true, timer: undefined }),
			})
			.reply(200, { blocking: "enabled", timer: null });

		const response = await client.setBlocking(true);

		expect(response.body.blocking).toBe("enabled");
		expect(response.body.timer).toBeNull();
	});

	it("should handle custom path configuration", async () => {
		const client = new PiholeClient(
			{
				baseUrl: "http://localhost",
				path: "/admin/api",
				auth,
				rejectUnauthorized: true,
				logLevel: LogLevel.INFO,
			},
			mockLogger,
		);

		const mockPool = mockAgent.get("http://localhost");
		mockPool
			.intercept({ path: "/admin/api/auth", method: "POST" })
			.reply(200, { session: { valid: true, sid: "sid" } });
		mockPool
			.intercept({ path: "/admin/api/dns/blocking", method: "GET" })
			.reply(200, { blocking: "enabled" });

		const response = await client.getBlocking();
		expect(response.body.blocking).toBe("enabled");
	});

	it("should NOT create dispatcher for HTTP even with rejectUnauthorized false", () => {
		const client = new PiholeClient(
			{
				baseUrl: "http://localhost",
				auth,
				rejectUnauthorized: false,
				logLevel: LogLevel.INFO,
			},
			mockLogger,
		);
		expect((client as unknown as { dispatcher: unknown }).dispatcher).toBeUndefined();
	});

	it("should handle session that becomes invalid after initial load", async () => {
		const sessionPath = "/tmp/pihole-session.json";
		const savedSession = { valid: true, sid: "old-sid", validity: 300 };

		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO, sessionPath },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		(fs.readFile as jest.Mock).mockResolvedValue(JSON.stringify(savedSession));

		// Session is now invalid (expired)
		mockUnauthorized(mockPool);
		// Re-authenticate
		mockPool
			.intercept({ path: "/api/auth", method: "POST", body: JSON.stringify({ password: auth }) })
			.reply(200, { session: { valid: true, sid: "new-sid", validity: 300 } });
		mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });

		await client.getBlocking();

		// Should save new session
		expect(fs.writeFile).toHaveBeenCalledWith(sessionPath, expect.stringContaining("new-sid"), {
			encoding: "utf-8",
			mode: 0o600,
		});
		expect(fs.chmod).toHaveBeenCalledWith(sessionPath, 0o600);
	});

	it("should handle session file with null value", async () => {
		const sessionPath = "/tmp/pihole-session-null.json";
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO, sessionPath },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		(fs.readFile as jest.Mock).mockResolvedValue("null");

		mockAuthLoginFlow(mockPool, auth, "new-sid");
		mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });

		await client.getBlocking();
	});

	it("should skip session persistence when no sessionPath configured", async () => {
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		mockAuthLoginFlow(mockPool, auth, "new-sid");
		mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });

		await client.getBlocking();

		expect(fs.readFile).not.toHaveBeenCalled();
		expect(fs.writeFile).not.toHaveBeenCalled();
	});

	it("should handle blocking response with 'failed' status", async () => {
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		mockValidAuthSession(mockPool);
		mockBlockingResponse(mockPool, "GET", { blocking: "failed" });

		const response = await client.getBlocking();
		expect(response.body.blocking).toBe("failed");
	});

	it("should handle blocking response with 'unknown' status", async () => {
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		mockValidAuthSession(mockPool);
		mockBlockingResponse(mockPool, "GET", { blocking: "unknown" });

		const response = await client.getBlocking();
		expect(response.body.blocking).toBe("unknown");
	});

	it("should handle blocking response with active timer", async () => {
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		mockValidAuthSession(mockPool);
		mockBlockingResponse(mockPool, "GET", { blocking: "disabled", timer: 60.5 });

		const response = await client.getBlocking();
		expect(response.body.blocking).toBe("disabled");
		expect(response.body.timer).toBe(60.5);
	});

	it("should include took property in response", async () => {
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		mockValidAuthSession(mockPool);
		mockBlockingResponse(mockPool, "GET", { blocking: "enabled", timer: null, took: 0.003 });

		const response = await client.getBlocking();
		expect(response.body.took).toBe(0.003);
	});

	it("should log at ERROR level but not INFO when logLevel is ERROR", async () => {
		const sessionPath = "/tmp/pihole-session.json";
		const client = new PiholeClient(
			{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.ERROR, sessionPath },
			mockLogger,
		);

		const mockPool = mockAgent.get(baseUrl);
		(fs.readFile as jest.Mock).mockRejectedValue(new Error("Permission denied"));
		mockValidAuthSession(mockPool);
		mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });

		await client.getBlocking();

		expect(mockLogger.error).toHaveBeenCalled();
		expect(mockLogger.info).not.toHaveBeenCalled();
	});

	describe("session handling", () => {
		const createClient = (options = {}) =>
			new PiholeClient(
				{ baseUrl, auth, rejectUnauthorized: true, logLevel: LogLevel.INFO, ...options },
				mockLogger,
			);

		const countLogs = (prefix: string) =>
			(mockLogger.info as jest.Mock).mock.calls.filter(([message]) => message.startsWith(prefix))
				.length;

		const mockLoginError = (mockPool: ReturnType<MockAgent["get"]>, key: string) =>
			mockPool
				.intercept({ path: "/api/auth", method: "POST" })
				.reply(429, { error: { key, message: "Error", hint: null } });

		it("should login once for simultaneous requests", async () => {
			const client = createClient();
			const mockPool = mockAgent.get(baseUrl);
			mockValidAuthSession(mockPool);
			mockPool
				.intercept({
					path: "/api/dns/blocking",
					method: "GET",
					headers: { "X-FTL-SID": "test-sid" },
				})
				.reply(200, { blocking: "enabled" })
				.times(3);

			await Promise.all([client.getBlocking(), client.getBlocking(), client.getBlocking()]);

			expect(countLogs("POST /auth")).toBe(1);
			mockAgent.assertNoPendingInterceptors();
		});

		it("should login once when simultaneous requests find the session expired", async () => {
			const client = createClient();
			const mockPool = mockAgent.get(baseUrl);
			mockValidAuthSession(mockPool, "old-sid");
			mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });
			await client.getBlocking();

			mockUnauthorized(mockPool).times(2);
			mockValidAuthSession(mockPool, "new-sid");
			mockPool
				.intercept({
					path: "/api/dns/blocking",
					method: "GET",
					headers: { "X-FTL-SID": "new-sid" },
				})
				.reply(200, { blocking: "enabled" })
				.times(2);

			await Promise.all([client.getBlocking(), client.getBlocking()]);

			expect(countLogs("POST /auth")).toBe(2);
			mockAgent.assertNoPendingInterceptors();
		});

		it("should not retry forever when the new session is rejected too", async () => {
			const client = createClient();
			const mockPool = mockAgent.get(baseUrl);
			mockValidAuthSession(mockPool);
			mockValidAuthSession(mockPool);
			mockUnauthorized(mockPool).times(2);

			await expect(client.getBlocking()).rejects.toThrow("Unauthorized (unauthorized)");
			mockAgent.assertNoPendingInterceptors();
		});

		it("should work without a password when Pi-hole does not require it", async () => {
			const client = createClient({ auth: undefined });
			mockBlockingResponse(mockAgent.get(baseUrl), "GET", { blocking: "enabled" });

			await client.getBlocking();

			expect(countLogs("POST /auth")).toBe(0);
		});

		it("should retry a rate limited login", async () => {
			const client = createClient();
			const mockPool = mockAgent.get(baseUrl);
			mockLoginError(mockPool, "rate_limiting");
			mockValidAuthSession(mockPool);
			mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });

			await client.getBlocking();

			expect(countLogs("POST /auth: 429")).toBe(1);
			expect(countLogs("POST /auth: 200")).toBe(1);
		});

		it("should not retry when there are no API seats left, and login again later", async () => {
			const client = createClient();
			const mockPool = mockAgent.get(baseUrl);
			mockLoginError(mockPool, "api_seats_exceeded");

			await expect(client.getBlocking()).rejects.toThrow("api_seats_exceeded");
			expect(countLogs("POST /auth")).toBe(1);

			mockValidAuthSession(mockPool);
			mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });
			await client.getBlocking();
		});

		it("should delete the session on close", async () => {
			const client = createClient();
			const mockPool = mockAgent.get(baseUrl);
			mockValidAuthSession(mockPool);
			mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });
			await client.getBlocking();

			mockPool
				.intercept({ path: "/api/auth", method: "DELETE", headers: { "X-FTL-SID": "test-sid" } })
				.reply(204);
			await client.close();

			mockAgent.assertNoPendingInterceptors();
			expect(mockLogger.error).not.toHaveBeenCalled();
		});

		it("should keep a persisted session on close", async () => {
			const client = createClient({ sessionPath: "/tmp/pihole-session.json" });
			const mockPool = mockAgent.get(baseUrl);
			(fs.readFile as jest.Mock).mockRejectedValue(createEnoentError());
			mockValidAuthSession(mockPool);
			mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });
			await client.getBlocking();

			await client.close();

			expect(countLogs("DELETE /auth")).toBe(0);
			expect(mockLogger.error).not.toHaveBeenCalled();
		});

		it("should delete the session on close when it could not be saved", async () => {
			const client = createClient({ sessionPath: "/tmp/pihole-session.json" });
			const mockPool = mockAgent.get(baseUrl);
			(fs.readFile as jest.Mock).mockRejectedValue(createEnoentError());
			(fs.writeFile as jest.Mock).mockRejectedValue(new Error("EACCES"));
			mockValidAuthSession(mockPool);
			mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });
			await client.getBlocking();

			mockPool
				.intercept({ path: "/api/auth", method: "DELETE", headers: { "X-FTL-SID": "test-sid" } })
				.reply(204);
			await client.close();

			mockAgent.assertNoPendingInterceptors();
		});

		it("should delete on close the session of a login in progress, and not login again", async () => {
			const client = createClient();
			const mockPool = mockAgent.get(baseUrl);
			mockPool
				.intercept({ path: "/api/auth", method: "POST" })
				.reply(200, { session: { valid: true, sid: "test-sid" } })
				.delay(50);
			mockPool
				.intercept({ path: "/api/auth", method: "DELETE", headers: { "X-FTL-SID": "test-sid" } })
				.reply(204);
			// The request waiting for the login is made after the logout, so it is rejected
			mockUnauthorized(mockPool);
			// Logging in again here would leave a session on Pi-hole
			mockValidAuthSession(mockPool, "leaked-sid");
			mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });

			const request = client.getBlocking();
			await client.close();

			await expect(request).rejects.toThrow();
			expect(countLogs("DELETE /auth: 204")).toBe(1);
			expect(countLogs("POST /auth")).toBe(1);
		});

		it("should wait for a login in progress when a delayed request is rejected", async () => {
			const client = createClient();
			const mockPool = mockAgent.get(baseUrl);
			const mockBlocking = (sid: string, status: number) =>
				mockPool
					.intercept({ path: "/api/dns/blocking", method: "GET", headers: { "X-FTL-SID": sid } })
					.reply(
						status,
						status === 200 ? { blocking: "enabled" } : { error: { key: "unauthorized" } },
					);

			// The first session is created
			mockValidAuthSession(mockPool, "sid-1");
			mockBlocking("sid-1", 200);
			await client.getBlocking();

			// A is rejected late, B is rejected now and replaces the session
			mockBlocking("sid-1", 401).delay(100);
			mockBlocking("sid-1", 401);
			mockValidAuthSession(mockPool, "sid-2");
			mockBlocking("sid-2", 200);
			const requestA = client.getBlocking();
			await client.getBlocking();

			// C finds the new session expired too, and logs in slowly
			mockBlocking("sid-2", 401);
			mockPool
				.intercept({ path: "/api/auth", method: "POST" })
				.reply(200, { session: { valid: true, sid: "sid-3" } })
				.delay(200);
			mockBlocking("sid-3", 200).times(2);
			const requestC = client.getBlocking();

			// A must wait for the login of C instead of retrying with the expired session
			await expect(Promise.all([requestA, requestC])).resolves.toHaveLength(2);
			mockAgent.assertNoPendingInterceptors();
		});

		it("should not throw when closing fails", async () => {
			const client = createClient();
			const mockPool = mockAgent.get(baseUrl);
			mockValidAuthSession(mockPool);
			mockBlockingResponse(mockPool, "GET", { blocking: "enabled" });
			await client.getBlocking();

			mockPool
				.intercept({ path: "/api/auth", method: "DELETE" })
				.replyWithError(new Error("Connection refused"));

			await expect(client.close()).resolves.toBeUndefined();
			expect(mockLogger.error).toHaveBeenCalled();
		});
	});
});
