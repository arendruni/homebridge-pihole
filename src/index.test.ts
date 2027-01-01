import { API, Logging } from "homebridge";
import { Dispatcher } from "undici";
import plugin from "./index";
import { BlockingResponse, PiholeClient } from "./piholeClient";
import { LogLevel } from "./types";

jest.mock("./piholeClient");

const MockedPiholeClient = jest.mocked(PiholeClient);

// Homebridge 2 ships HAP as an ES module, which Jest can't load: these fakes record
// what the accessory sets, and the handlers it registers on the switch.
class FakeCharacteristic {
	getHandler?: () => Promise<unknown>;
	setHandler?: (value: unknown) => Promise<void>;

	onGet(handler: () => Promise<unknown>) {
		this.getHandler = handler;
		return this;
	}

	onSet(handler: (value: unknown) => Promise<void>) {
		this.setHandler = handler;
		return this;
	}

	// Called like HomeKit does when it reads the switch
	read() {
		if (!this.getHandler) {
			throw new Error("No onGet handler");
		}
		return this.getHandler();
	}

	// Called like HomeKit does when the switch is turned on or off
	write(value: boolean) {
		if (!this.setHandler) {
			throw new Error("No onSet handler");
		}
		return this.setHandler(value);
	}
}

class FakeService {
	readonly values = new Map<string, unknown>();
	readonly on = new FakeCharacteristic();

	constructor(readonly name?: string) {}

	setCharacteristic(type: string, value: unknown) {
		this.values.set(type, value);
		return this;
	}

	getCharacteristic() {
		return this.on;
	}
}

const hap = {
	Service: { AccessoryInformation: FakeService, Switch: FakeService },
	Characteristic: {
		Manufacturer: "Manufacturer",
		Model: "Model",
		SerialNumber: "SerialNumber",
		On: "On",
	},
	uuid: { generate: (data: string) => `uuid-of-${data}` },
};

const log = { info: jest.fn(), error: jest.fn() };

const blockingResponse = (body: BlockingResponse) => ({
	body,
	response: {} as Dispatcher.ResponseData,
});

const createSwitch = (config: Record<string, unknown> = {}) => {
	const api = {
		hap,
		user: { storagePath: () => "/homebridge" },
		on: jest.fn(),
		registerAccessory: jest.fn(),
	};

	plugin(api as unknown as API);
	const PiholeSwitch = api.registerAccessory.mock.calls[0][2];
	const accessory = new PiholeSwitch(
		log as unknown as Logging,
		{ accessory: "Pihole", name: "Pi-hole", ...config },
		api,
	);

	const client = MockedPiholeClient.mock.instances[0];
	const [information, switchService] = accessory.getServices() as FakeService[];

	return { api, client, information, switchService };
};

describe("PiholeSwitch", () => {
	beforeEach(() => {
		jest.resetAllMocks();
	});

	it("should register the accessory", () => {
		const { api } = createSwitch();

		expect(api.registerAccessory).toHaveBeenCalledWith(
			"homebridge-pihole",
			"Pihole",
			expect.any(Function),
		);
	});

	describe("configuration", () => {
		it("should use the defaults", () => {
			const { information, switchService } = createSwitch();

			expect(MockedPiholeClient).toHaveBeenCalledWith(
				{
					auth: undefined,
					baseUrl: "http://localhost",
					path: "/api",
					rejectUnauthorized: true,
					logLevel: LogLevel.ERROR,
					sessionPath: undefined,
				},
				log,
			);
			expect(information.values).toEqual(
				new Map([
					["Manufacturer", "Raspberry Pi"],
					["Model", "Pi-hole"],
					["SerialNumber", "123-456-789"],
				]),
			);
			expect(switchService.name).toBe("Pi-hole");
		});

		it("should use the configured values", () => {
			const { information, switchService } = createSwitch({
				"name": "Living room",
				"auth": "password",
				"baseUrl": "https://pi.hole",
				"path": "/custom/api",
				"rejectUnauthorized": false,
				"logLevel": LogLevel.INFO,
				"manufacturer": "Maker",
				"model": "Model",
				"serial-number": "S1",
			});

			expect(MockedPiholeClient).toHaveBeenCalledWith(
				{
					auth: "password",
					baseUrl: "https://pi.hole",
					path: "/custom/api",
					rejectUnauthorized: false,
					logLevel: LogLevel.INFO,
					sessionPath: undefined,
				},
				log,
			);
			expect(information.values).toEqual(
				new Map([
					["Manufacturer", "Maker"],
					["Model", "Model"],
					["SerialNumber", "S1"],
				]),
			);
			expect(switchService.name).toBe("Living room");
		});

		it("should save the session in the Homebridge storage when persistSession is set", () => {
			MockedPiholeClient.getFilePath.mockReturnValue("/homebridge/session.json");

			createSwitch({ "persistSession": true, "serial-number": "S1" });

			// The file name depends on the name and serial number, so each accessory has its own
			expect(MockedPiholeClient.getFilePath).toHaveBeenCalledWith(
				"/homebridge",
				"uuid-of-Pi-holeS1",
			);
			expect(MockedPiholeClient).toHaveBeenCalledWith(
				expect.objectContaining({ sessionPath: "/homebridge/session.json" }),
				log,
			);
		});

		it("should close the client when Homebridge shuts down", () => {
			const { api, client } = createSwitch();

			expect(api.on).toHaveBeenCalledWith("shutdown", expect.any(Function));
			expect(client.close).not.toHaveBeenCalled();

			const shutdown = api.on.mock.calls[0][1];
			shutdown();

			expect(client.close).toHaveBeenCalled();
		});
	});

	describe("reading the switch", () => {
		it.each([
			{ blocking: "enabled", reversed: false, expected: true },
			{ blocking: "disabled", reversed: false, expected: false },
			{ blocking: "enabled", reversed: true, expected: false },
			{ blocking: "disabled", reversed: true, expected: true },
		] as const)(
			"should be $expected when blocking is $blocking and reversed is $reversed",
			async ({ blocking, reversed, expected }) => {
				const { client, switchService } = createSwitch({ reversed });
				jest.mocked(client.getBlocking).mockResolvedValue(blockingResponse({ blocking }));

				await expect(switchService.on.read()).resolves.toBe(expected);
			},
		);

		it.each(["failed", "unknown"] as const)(
			"should throw when blocking is %s",
			async (blocking) => {
				const { client, switchService } = createSwitch();
				jest.mocked(client.getBlocking).mockResolvedValue(blockingResponse({ blocking }));

				await expect(switchService.on.read()).rejects.toThrow("Invalid status");
			},
		);

		it("should log and throw the errors of the client", async () => {
			const { client, switchService } = createSwitch();
			const error = new Error("Connection refused");
			jest.mocked(client.getBlocking).mockRejectedValue(error);

			await expect(switchService.on.read()).rejects.toBe(error);
			expect(log.error).toHaveBeenCalledWith("Error", error);
		});

		it("should not log the errors when logging is disabled", async () => {
			const { client, switchService } = createSwitch({ logLevel: LogLevel.DISABLED });
			jest.mocked(client.getBlocking).mockRejectedValue(new Error("Connection refused"));

			await expect(switchService.on.read()).rejects.toThrow();
			expect(log.error).not.toHaveBeenCalled();
		});

		it.each([
			{ timer: undefined, message: "Pi-hole blocking is disabled" },
			{ timer: null, message: "Pi-hole blocking is disabled" },
			{ timer: 0, message: "Pi-hole blocking is disabled" },
			{ timer: 4.2, message: "Pi-hole blocking is disabled for 5 s" },
		])("should log the status with timer $timer", async ({ timer, message }) => {
			const { client, switchService } = createSwitch({ logLevel: LogLevel.INFO });
			jest
				.mocked(client.getBlocking)
				.mockResolvedValue(blockingResponse({ blocking: "disabled", timer }));

			await switchService.on.read();

			expect(log.info).toHaveBeenCalledWith(message);
		});

		it("should not log the status by default", async () => {
			const { client, switchService } = createSwitch();
			jest.mocked(client.getBlocking).mockResolvedValue(blockingResponse({ blocking: "enabled" }));

			await switchService.on.read();

			expect(log.info).not.toHaveBeenCalled();
		});
	});

	describe("setting the switch", () => {
		it.each([
			{ value: true, reversed: false, time: 60, blocking: true, timer: undefined },
			{ value: false, reversed: false, time: 60, blocking: false, timer: 60 },
			{ value: false, reversed: false, time: undefined, blocking: false, timer: undefined },
			{ value: true, reversed: true, time: 60, blocking: false, timer: 60 },
			{ value: false, reversed: true, time: 60, blocking: true, timer: undefined },
		])(
			"should set blocking to $blocking for $timer s when the switch is set to $value, reversed $reversed",
			async ({ value, reversed, time, blocking, timer }) => {
				const { client, switchService } = createSwitch({ reversed, time });
				jest
					.mocked(client.setBlocking)
					.mockResolvedValue(blockingResponse({ blocking: blocking ? "enabled" : "disabled" }));

				await switchService.on.write(value);

				expect(client.setBlocking).toHaveBeenCalledWith(blocking, timer);
			},
		);

		it("should throw when Pi-hole does not return a valid status", async () => {
			const { client, switchService } = createSwitch();
			jest.mocked(client.setBlocking).mockResolvedValue(blockingResponse({ blocking: "failed" }));

			await expect(switchService.on.write(true)).rejects.toThrow("Invalid status");
		});

		it("should log and throw the errors of the client", async () => {
			const { client, switchService } = createSwitch();
			const error = new Error("Connection refused");
			jest.mocked(client.setBlocking).mockRejectedValue(error);

			await expect(switchService.on.write(true)).rejects.toBe(error);
			expect(log.error).toHaveBeenCalledWith("Error", error);
		});

		it("should not log the errors when logging is disabled", async () => {
			const { client, switchService } = createSwitch({ logLevel: LogLevel.DISABLED });
			jest.mocked(client.setBlocking).mockRejectedValue(new Error("Connection refused"));

			await expect(switchService.on.write(true)).rejects.toThrow();
			expect(log.error).not.toHaveBeenCalled();
		});
	});
});
