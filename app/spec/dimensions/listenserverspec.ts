import { EventEmitter, once } from 'events';
import * as Net from 'net';
import * as winston from 'winston';
import ListenServer from '../../dimensions/listenserver.js';
import ListenServerArgs, { ConnectionRateLimitEntry } from '../../dimensions/listenserverargs.js';
import RoutingServer from '../../dimensions/routingserver.js';
import ClientCommandHandler from '../../dimensions/clientcommandhandler.js';
import ClientPacketHandler from '../../dimensions/clientpackethandler.js';
import TerrariaServerPacketHandler from '../../dimensions/terrariaserverpackethandler.js';
import { ConfigOptions } from '../../dimensions/configloader.js';
import * as Language from '../../dimensions/language.js';
import { ConnectRequestPacket, Parser } from 'terraria-packet';
import { DisconnectReasonCodes, makeDisconnectReason } from '../../dimensions/disconnectreason.js';
import { RawSocketWriteReason } from '../../dimensions/extension/index.js';
import PacketTypes from '../../dimensions/packettypes.js';
import { getPacketsFromBuffer } from '../../dimensions/utils.js';

describe("ListenServer", () => {
    let listenServer!: ListenServer;
    let connectionsTracker!: Map<string, number>;
    let connectRateTracker!: Map<string, ConnectionRateLimitEntry>;

    function makeEventSocket(ip = "127.0.0.1"): Net.Socket & {
        destroy: jasmine.Spy;
        end: jasmine.Spy;
        setNoDelay: jasmine.Spy;
        setTimeout: jasmine.Spy;
        write: jasmine.Spy;
    } {
        const socket = new EventEmitter() as Net.Socket & {
            destroy: jasmine.Spy;
            end: jasmine.Spy;
            setNoDelay: jasmine.Spy;
            setTimeout: jasmine.Spy;
            write: jasmine.Spy;
        };
        Object.defineProperty(socket, "remoteAddress", {
            value: ip,
            configurable: true
        });
        Object.defineProperty(socket, "destroyed", {
            value: false,
            writable: true,
            configurable: true
        });
        Object.defineProperty(socket, "writable", {
            value: true,
            writable: true,
            configurable: true
        });
        socket.destroy = jasmine.createSpy("destroy").and.callFake(() => {
            (socket as Net.Socket & { destroyed: boolean }).destroyed = true;
            socket.emit("close");
            return socket;
        });
        socket.end = jasmine.createSpy("end");
        socket.setNoDelay = jasmine.createSpy("setNoDelay");
        socket.setTimeout = jasmine.createSpy("setTimeout");
        socket.write = jasmine.createSpy("write");

        return socket;
    }

    function enableBlacklist(checkInformation = jasmine.createSpy("checkInformation").and.returnValue(new Promise<boolean>(() => { }))): void {
        (listenServer as any).options.blacklist = {
            enabled: true,
            hostname: "blacklist.example.test",
            path: "/blacklisted",
            port: 443,
            apiKey: "secret-token",
            errorPolicy: "DenyJoining"
        };
        (listenServer as any).blacklist = { checkInformation };
    }

    beforeEach(() => {
        connectionsTracker = new Map();
        connectRateTracker = new Map();

        const routingServer: RoutingServer = {
            name: "servera",
            serverIP: "127.0.0.1",
            serverPort: 7777,
            hidden: false,
            isVanilla: false,
        };

        const options: ConfigOptions = {
            socketTimeout: 0,
            socketNoDelay: true,
            fakeVersion: {
                enabled: false,
                terrariaVersion: 0
            },
            blacklist: {
                enabled: false,
            },
            blockInvis: false,
            log: {
                clientBlocked: false,
                clientConnect: false,
                clientDisconnect: false,
                clientError: false,
                clientTimeouts: false,
                checkingClientConnect: false,
                checkingClientDisconnect: false,
                checkingClientError: false,
                checkingClientTimeouts: false,
                extensionLoad: false,
                outputToFile: false,
                outputToConsole: false,
                tServerConnect: false,
                tServerDisconnect: false,
                tServerError: false,
                extensionError: false,
            },
            restApi: {
                enabled: false,
                port: 0
            },
            connectionLimit: {
                enabled: true,
                connectionLimitPerIP: 2,
                kickReason: ""
            },
            connectionRateLimit: {
                enabled: true,
                connectionRateLimitPerIP: 1,
                connectionRateLimitWindowSeconds: 10
            },
            redis: {
                enabled: false,
                host: "localhost",
                port: 6379
            },
            tcpRtt: {
                enabled: false,
                sampleIntervalMs: 2000,
                exportToServers: true,
                restApiEndpoint: true,
                pingCommandPassThrough: false
            },
            language: Language.english,
            debuffOnSwitch: { enabled: false },
            disconnectOnKick: { type: "never" },
            hotReload: false
        };

        const args: ListenServerArgs = {
            info: {
                listenPort: 0,
                routingServers: [routingServer]
            },
            serversDetails: {
                servera: {
                    clientCount: 0,
                    disabled: false,
                    disabledTimeout: null,
                    failedConnAttempts: 0
                }
            },
            globalHandlers: {
                command: new ClientCommandHandler(),
                clientPacketHandler: new ClientPacketHandler(),
                terrariaServerPacketHandler: new TerrariaServerPacketHandler(),
                extensions: {}
            },
            servers: {
                servera: routingServer
            },
            options,
            globalTracking: {
                names: {},
                onlinePlayers: new Map(),
                tcpRtt: {
                    clients: {}
                }
            },
            logging: winston.createLogger({ silent: true }),
            connectionsTracker,
            connectRateTracker
        };

        listenServer = new ListenServer(args);
    });

    afterEach(() => {
        listenServer.shutdown();
    });

    function loopback(server: Net.Server) {
        return { host: "127.0.0.1", port: (server.address() as Net.AddressInfo).port };
    }

    it("drains an empty listener immediately", async () => {
        await listenServer.drain();
        expect((listenServer as any).server.listening).toBeFalse();
    });

    it("waits for sockets still in admission, even with no logged-in players", async () => {
        const server: Net.Server = (listenServer as any).server;
        (listenServer as any).options.admissionExtension = "test";
        (listenServer as any).globalHandlers.extensions.test = { admitClient: async () => ({}) };
        const accepted = once(server, "connection");
        const player = Net.connect(loopback(server));
        try {
            await accepted;
            expect(listenServer.clients.length).toBe(0);
            expect(listenServer.checkingClients.length).toBe(1);
            const done = listenServer.drain();
            expect(server.listening).toBeFalse();
            await expectAsync(done).toBePending();
            player.end();
            await done;
        } finally {
            player.destroy();
        }
    });

    it("removes a closed player even when an extension handles socket cleanup", () => {
        const socket = makeEventSocket();
        const client = { markOffline: jasmine.createSpy("markOffline") };
        (listenServer as any).globalHandlers.extensions.test = { socketClosePreHandler: () => true };
        (listenServer as any).hookSocketClose(socket, client);
        socket.destroy();
        expect(client.markOffline).toHaveBeenCalledTimes(1);
    });

    it("rejects new TCP connections while an existing player switches servers and runs disconnect hooks", async () => {
        const server: Net.Server = (listenServer as any).server;
        const address = loopback(server);
        const backend = Net.createServer();
        backend.listen(0, address.host);
        await once(backend, "listening");
        const route = listenServer.servers.servera;
        route.serverPort = loopback(backend).port;
        const onDisconnect = jasmine.createSpy("clientDisconnectEvent");
        (listenServer as any).globalHandlers.extensions.test = { clientDisconnectEvent: onDisconnect };
        const player = Net.connect(address);
        player.resume();
        const sockets: Net.Socket[] = [player];
        try {
            const [first] = await once(backend, "connection");
            sockets.push(first);
            const hello = ConnectRequestPacket.toBuffer({ version: "Terraria326" });
            if (hello.TAG !== "Ok") throw new Error("Could not encode greeting");
            const received = once(first, "data");
            player.write(hello._0);
            await received;
            const client = listenServer.clients[0];
            const done = listenServer.drain();
            const attempt = Net.connect(address);
            sockets.push(attempt);
            await expectAsync(once(attempt, "connect")).toBeRejectedWith(jasmine.objectContaining({ code: "ECONNREFUSED" }));

            const transfer = once(backend, "connection");
            client.changeServer({ ...route, name: "serverb" });
            const [second] = await transfer;
            sockets.push(second);
            const [data] = await once(second, "data");
            expect(data).toEqual(hello._0);
            expect(onDisconnect).not.toHaveBeenCalled();
            await expectAsync(done).toBePending();
            player.end();
            await done;
            expect(onDisconnect).toHaveBeenCalledOnceWith(client);
            expect(listenServer.clients.length).toBe(0);
        } finally {
            for (const socket of sockets) socket.destroy();
            backend.close();
        }
    });

    it("should rollback the connection tracker when rate limit rejects a socket", async () => {
        const ip = "127.0.0.1";
        connectRateTracker.set(ip, {
            count: 1,
            expiresAtMs: Date.now() + 10000,
        });

        const removeAllListeners = jasmine.createSpy("removeAllListeners");
        const once = jasmine.createSpy("once");
        const end = jasmine.createSpy("end");
        const destroy = jasmine.createSpy("destroy");
        const socket = {
            remoteAddress: ip,
            removeAllListeners,
            once,
            end,
            destroy,
            destroyed: false,
            writable: true
        } as unknown as Net.Socket;

        await (listenServer as any).handleSocket(socket);

        expect(connectionsTracker.has(ip)).toBe(false);
        expect(removeAllListeners).toHaveBeenCalled();
        expect(end).toHaveBeenCalled();
        expect(destroy).not.toHaveBeenCalled();

        const disconnectPacket = end.calls.mostRecent().args[0];
        const parsed = Parser.parse(disconnectPacket, true);
        expect(parsed.TAG).toBe("Ok");
        if (parsed.TAG === "Ok") {
            expect(parsed._0.TAG).toBe("Disconnect");
        }
    });

    it("should reject a second rate-limited connection within the configured window", () => {
        const ip = "127.0.0.1";
        const before = Date.now();
        const socket = {
            remoteAddress: ip,
            once: jasmine.createSpy("once"),
            end: jasmine.createSpy("end"),
            destroy: jasmine.createSpy("destroy"),
            destroyed: false,
            writable: true
        } as unknown as Net.Socket;

        expect((listenServer as any).enforceConnectionRateLimit(socket)).toBe(false);
        const entry = connectRateTracker.get(ip);
        expect(entry).toBeDefined();
        expect(entry!.count).toBe(1);
        expect(entry!.expiresAtMs).toBeGreaterThanOrEqual(before + 10000);
        expect(entry!.expiresAtMs).toBeLessThanOrEqual(Date.now() + 10000);

        expect((listenServer as any).enforceConnectionRateLimit(socket)).toBe(true);
        expect(socket.end).toHaveBeenCalled();
        expect(connectRateTracker.get(ip)!.count).toBe(1);
    });

    it("should allow a rate-limited IP after the configured window expires", () => {
        const ip = "127.0.0.1";
        connectRateTracker.set(ip, {
            count: 1,
            expiresAtMs: Date.now() - 1,
        });
        const socket = {
            remoteAddress: ip,
            once: jasmine.createSpy("once"),
            end: jasmine.createSpy("end"),
            destroy: jasmine.createSpy("destroy"),
            destroyed: false,
            writable: true
        } as unknown as Net.Socket;

        expect((listenServer as any).enforceConnectionRateLimit(socket)).toBe(false);
        const entry = connectRateTracker.get(ip);
        expect(entry).toBeDefined();
        expect(entry!.count).toBe(1);
        expect(entry!.expiresAtMs).toBeGreaterThan(Date.now());
        expect(socket.end).not.toHaveBeenCalled();
    });

    it("should send a disconnect packet when no routing server is available", async () => {
        const ip = "127.0.0.1";
        const once = jasmine.createSpy("once");
        const end = jasmine.createSpy("end");
        const destroy = jasmine.createSpy("destroy");
        const socket = {
            remoteAddress: ip,
            once,
            end,
            destroy,
            destroyed: false,
            writable: true
        } as unknown as Net.Socket;

        spyOn(listenServer as any, "chooseServer").and.returnValue(null);

        await (listenServer as any).handleSocket(socket);

        expect(connectionsTracker.has(ip)).toBe(false);
        expect(end).toHaveBeenCalled();
        expect(destroy).not.toHaveBeenCalled();

        const disconnectPacket = end.calls.mostRecent().args[0];
        const parsed = Parser.parse(disconnectPacket, true);
        expect(parsed.TAG).toBe("Ok");
        if (parsed.TAG === "Ok") {
            expect(parsed._0.TAG).toBe("Disconnect");
        }
    });

    it("should run raw socket write post hooks after ending a rejected socket", async () => {
        const events: string[] = [];
        (listenServer as any).globalHandlers.extensions = {
            recorder: {
                name: "recorder",
                version: "test",
                author: "test",
                reloadable: false,
                rawSocketWritePreHandler: () => {
                    events.push("pre");
                    return false;
                },
                rawSocketWritePostHandler: () => {
                    events.push("post");
                }
            }
        };

        const ip = "127.0.0.1";
        const socket = {
            remoteAddress: ip,
            once: jasmine.createSpy("once"),
            end: jasmine.createSpy("end").and.callFake(() => {
                events.push("end");
            }),
            destroy: jasmine.createSpy("destroy"),
            destroyed: false,
            writable: true
        } as unknown as Net.Socket;

        spyOn(listenServer as any, "chooseServer").and.returnValue(null);

        await (listenServer as any).handleSocket(socket);

        expect(events).toEqual(["pre", "end", "post"]);
    });

    it("should destroy a rejected socket when a raw socket write pre hook blocks the disconnect packet", async () => {
        (listenServer as any).globalHandlers.extensions = {
            blocker: {
                name: "blocker",
                version: "test",
                author: "test",
                reloadable: false,
                rawSocketWritePreHandler: () => true
            }
        };

        const ip = "127.0.0.1";
        const end = jasmine.createSpy("end");
        const destroy = jasmine.createSpy("destroy");
        const socket = {
            remoteAddress: ip,
            end,
            destroy,
            destroyed: false,
            writable: true
        } as unknown as Net.Socket;

        spyOn(listenServer as any, "chooseServer").and.returnValue(null);

        await (listenServer as any).handleSocket(socket);

        expect(end).not.toHaveBeenCalled();
        expect(destroy).toHaveBeenCalled();
    });

    it("should force close a rejected socket if it does not close after the disconnect packet is written", () => {
        jasmine.clock().install();
        try {
            const end = jasmine.createSpy("end").and.callFake((_packet: Buffer, callback?: () => void) => {
                if (callback) {
                    callback();
                }
            });
            const destroy = jasmine.createSpy("destroy");
            const socket = {
                remoteAddress: "127.0.0.1",
                once: jasmine.createSpy("once"),
                end,
                destroy,
                destroyed: false,
                writable: true
            } as unknown as Net.Socket;

            (listenServer as any).disconnectClient(socket, "Rejected");

            expect(end).toHaveBeenCalled();
            jasmine.clock().tick(2999);
            expect(destroy).not.toHaveBeenCalled();
            jasmine.clock().tick(1);
            expect(destroy).toHaveBeenCalled();
        } finally {
            jasmine.clock().uninstall();
        }
    });

    it("should clear the client status text before blacklist pre-client disconnects", () => {
        const end = jasmine.createSpy("end");
        const socket = {
            remoteAddress: "127.0.0.1",
            once: jasmine.createSpy("once"),
            end,
            destroy: jasmine.createSpy("destroy"),
            destroyed: false,
            writable: true
        } as unknown as Net.Socket;

        (listenServer as any).disconnectClient(socket, "Rejected", RawSocketWriteReason.BlacklistCheck);

        expect(end).toHaveBeenCalled();

        const writtenPacket = end.calls.mostRecent().args[0] as Buffer;
        const parsedPackets = getPacketsFromBuffer(writtenPacket);
        expect(parsedPackets.type).toBe("ValidPackets");
        if (parsedPackets.type !== "ValidPackets") {
            return;
        }

        expect(parsedPackets.packets.map(packet => packet.packetType)).toEqual([
            PacketTypes.Status,
            PacketTypes.Disconnect
        ]);

        const parsedDisconnect = Parser.parse(parsedPackets.packets[1].data, true);
        expect(parsedDisconnect.TAG).toBe("Ok");
        if (parsedDisconnect.TAG === "Ok") {
            expect(parsedDisconnect._0.TAG).toBe("Disconnect");
        }
    });

    it("should remove pending blacklist clients and release connection tracking on pre-auth timeout", async () => {
        const ip = "127.0.0.1";
        (listenServer as any).options.socketTimeout = 15000;
        enableBlacklist();
        const socket = makeEventSocket(ip);

        await (listenServer as any).handleSocket(socket);

        expect((listenServer as any).checkingClients.length).toBe(1);
        expect(connectionsTracker.get(ip)).toBe(1);
        expect(socket.setTimeout).toHaveBeenCalledWith(15000);

        socket.emit("timeout");

        expect((listenServer as any).checkingClients.length).toBe(0);
        expect(connectionsTracker.has(ip)).toBe(false);
        expect(socket.end).toHaveBeenCalled();

        socket.emit("close");
        expect(connectionsTracker.has(ip)).toBe(false);
    });

    it("should remove pending blacklist clients and release connection tracking on pre-auth socket error", async () => {
        const ip = "127.0.0.1";
        enableBlacklist();
        const socket = makeEventSocket(ip);

        await (listenServer as any).handleSocket(socket);

        expect((listenServer as any).checkingClients.length).toBe(1);
        expect(connectionsTracker.get(ip)).toBe(1);

        socket.emit("error", new Error("pre-auth socket failed"));

        expect((listenServer as any).checkingClients.length).toBe(0);
        expect(connectionsTracker.has(ip)).toBe(false);
        expect(socket.destroy).toHaveBeenCalled();
    });

    it("denies a join when the configured admission extension is unavailable", async () => {
        (listenServer as any).options.admissionExtension = "admission-test";
        const setupNewClient = spyOn(listenServer as any, "setupNewClient");
        const socket = makeEventSocket();
        await (listenServer as any).handleSocket(socket);
        expect(setupNewClient).not.toHaveBeenCalled();
        expect(socket.end).toHaveBeenCalled();
        expect(connectionsTracker.size).toBe(0);
        socket.destroy();
    });

    it("keeps a provider failure from admitting a client under blacklist AllowJoining", async () => {
        enableBlacklist();
        const listener = listenServer as any;
        listener.options.blacklist.errorPolicy = "AllowJoining";
        listener.options.admissionExtension = "admission-test";
        const admitClient = jasmine.createSpy("admitClient").and.rejectWith(new Error("unavailable"));
        listener.globalHandlers.extensions["admission-test"] = { admitClient };
        const socket = makeEventSocket();
        const setupNewClient = spyOn(listener, "setupNewClient");
        await listener.handleSocket(socket);
        const checker = listener.checkingClients[0];
        checker.dispose();
        checker.errorCheckingBlacklistCb(Buffer.alloc(0), [], new Error("lookup failed"));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(admitClient).toHaveBeenCalled();
        expect(socket.end).toHaveBeenCalled();
        expect(setupNewClient).not.toHaveBeenCalled();
        socket.destroy();
        expect(connectionsTracker.size).toBe(0);
    });

    for (const policy of ["AllowJoining", "DenyJoining"]) {
        it(`applies ${policy} when the blacklist lookup times out before admission`, async () => {
            jasmine.clock().install();
            try {
                let finishLookup!: (blocked: boolean) => void;
                enableBlacklist(jasmine.createSpy().and.returnValue(new Promise<boolean>(r => { finishLookup = r; })));
                const listener = listenServer as any;
                listener.options.blacklist.errorPolicy = policy;
                listener.options.admissionExtension = "test";
                const admitClient = jasmine.createSpy("admitClient").and.resolveTo({});
                listener.globalHandlers.extensions.test = { admitClient };
                const disconnect = jasmine.createSpy("disconnect");
                const setup = spyOn(listener, "setupNewClient").and.returnValue({ disconnect } as never);
                const socket = makeEventSocket();
                await listener.handleSocket(socket);
                const checker = listener.checkingClients[0];
                checker.name = "Alice";
                checker.packetsReceived = [{ packetType: 1, data: Buffer.alloc(3) }];
                checker.beginCheck();
                jasmine.clock().tick(10_000);
                await new Promise<void>(resolve => setImmediate(resolve));
                // A late response must not repeat or reverse the policy decision.
                finishLookup(false);
                await new Promise<void>(resolve => setImmediate(resolve));
                const allow = policy === "AllowJoining";
                expect(admitClient).toHaveBeenCalledTimes(allow ? 1 : 0);
                expect(setup).toHaveBeenCalledTimes(allow ? 1 : 0);
                expect(socket.end).toHaveBeenCalledTimes(allow ? 0 : 1);
                expect(listenServer.checkingClients.length).toBe(0);
                jasmine.clock().tick(130_000);
                expect(disconnect).not.toHaveBeenCalled();
                socket.destroy();
            } finally {
                jasmine.clock().uninstall();
            }
        });
    }

    it("releases a stalled admission and ignores a late approval", async () => {
        jasmine.clock().install();
        try {
            const listener = listenServer as any;
            listener.options.admissionExtension = "test";
            let approve!: () => void;
            listener.globalHandlers.extensions.test = {
                admitClient: () => new Promise(resolve => { approve = () => resolve({}); })
            };
            const setup = spyOn(listener, "setupNewClient");
            const socket = makeEventSocket();
            await listener.handleSocket(socket);
            const checker = listener.checkingClients[0];
            checker.dispose();
            const result = checker.clientAcceptedCb(Buffer.alloc(0), [{ packetType: 1, data: Buffer.alloc(3) }]);
            jasmine.clock().tick(120_000);
            expect(socket.end).not.toHaveBeenCalled();
            jasmine.clock().tick(10_000);
            await result;
            expect(socket.end).toHaveBeenCalledTimes(1);
            expect(listenServer.checkingClients.length).toBe(0);
            expect(connectionsTracker.size).toBe(0);
            approve();
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(setup).not.toHaveBeenCalled();
            socket.destroy();
        } finally {
            jasmine.clock().uninstall();
        }
    });

    it("stops waiting for a stalled admission if the player disconnects", async () => {
        const listener = listenServer as any;
        listener.options.admissionExtension = "test";
        listener.globalHandlers.extensions.test = { admitClient: () => new Promise(() => {}) };
        const setup = spyOn(listener, "setupNewClient");
        const socket = makeEventSocket();
        await listener.handleSocket(socket);
        const checker = listener.checkingClients[0];
        checker.dispose();
        const result = checker.clientAcceptedCb(Buffer.alloc(0), []);
        socket.destroy();
        await result;
        expect(listenServer.checkingClients.length).toBe(0);
        expect(connectionsTracker.size).toBe(0);
        expect(setup).not.toHaveBeenCalled();
        expect(socket.end).not.toHaveBeenCalled();
    });

    it("waits for extension admission and gives only the greeting to the backend", async () => {
        (listenServer as any).options.admissionExtension = "admission-test";
        const session = { lockedIdentity: { name: "Alice", uuid: "" } };
        let resolve!: (value: typeof session) => void;
        const admitClient = jasmine.createSpy("admitClient").and.returnValue(new Promise(r => { resolve = r; }));
        (listenServer as any).globalHandlers.extensions["admission-test"] = { admitClient };
        const setupNewClient = spyOn(listenServer as any, "setupNewClient").and.returnValue({} as never);
        const socket = makeEventSocket();
        await (listenServer as any).handleSocket(socket);
        const checker = (listenServer as any).checkingClients[0];
        checker.dispose();
        spyOn(checker, "character").and.returnValue(session.lockedIdentity);
        const greeting = { packetType: 1, data: Buffer.alloc(3) };
        const acceptance = checker.clientAcceptedCb(Buffer.from([1]), [greeting, { packetType: 4 }]);
        expect(admitClient).toHaveBeenCalledOnceWith(jasmine.objectContaining({ name: "Alice", entryRoute: "servera", socket }));
        expect(setupNewClient).not.toHaveBeenCalled();
        resolve(session);
        await acceptance;
        expect(setupNewClient).toHaveBeenCalledOnceWith(jasmine.objectContaining({ admission: session }), undefined, [greeting]);
        expect((listenServer as any).checkingClients.length).toBe(0);
        socket.destroy();
    });

    it("should keep connection tracking when blacklist pre-auth is accepted into a full client", async () => {
        const ip = "127.0.0.1";
        enableBlacklist();
        const socket = makeEventSocket(ip);
        const setupNewClient = spyOn(listenServer as any, "setupNewClient").and.returnValue({} as never);

        await (listenServer as any).handleSocket(socket);

        expect((listenServer as any).checkingClients.length).toBe(1);
        expect(connectionsTracker.get(ip)).toBe(1);

        (listenServer as any).checkingClients[0].clientAcceptedCb(Buffer.alloc(0), []);

        expect((listenServer as any).checkingClients.length).toBe(0);
        expect(connectionsTracker.get(ip)).toBe(1);
        expect(setupNewClient).toHaveBeenCalled();
    });

    it("should log a Dimensions disconnect reason without throwing when server details are missing", () => {
        (listenServer as any).options.log.clientDisconnect = true;
        const info = spyOn((listenServer as any).logging, "info");
        const closeHandlers: Array<() => void> = [];
        const socket = {
            remoteAddress: "127.0.0.1",
            once: (event: string, callback: () => void) => {
                if (event === "close") {
                    closeHandlers.push(callback);
                }
                return socket;
            },
            removeAllListeners: jasmine.createSpy("removeAllListeners"),
        } as unknown as Net.Socket;
        const client = {
            ID: "client-id",
            ip: "127.0.0.1",
            server: { name: "missing" },
            countIncremented: true,
            handleClose: jasmine.createSpy("handleClose"),
            getDimensionsDisconnectReason: () => makeDisconnectReason(
                DisconnectReasonCodes.ClientSocketClosed,
                "client socket closed"
            ),
        };

        (listenServer as any).hookSocketClose(socket, client);
        closeHandlers[0]!();

        expect(client.handleClose).toHaveBeenCalled();
        expect(info).toHaveBeenCalled();
        const args = info.calls.mostRecent().args;
        expect(args[0]).toContain("disconnected from Dimensions");
        expect(args[0]).toContain(DisconnectReasonCodes.ClientSocketClosed);
        expect(args[0]).toContain("missing: unknown");
        expect((args as any)[1].reasonCode).toBe(DisconnectReasonCodes.ClientSocketClosed);
    });
});
