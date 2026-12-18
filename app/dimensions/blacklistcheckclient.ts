import ClientArgs from './clientargs.js';
import RawPacket from './packets/rawpacket.js';
import { getPacketsFromBuffer, BuffersPackets } from './utils.js';
import { getProperIP } from './utils.js';
import Blacklist, { BLACKLIST_REQUEST_TIMEOUT_MS } from './blacklist.js';
import NetworkText from '@popstarfreas/packetfactory/networktext';
import { Parser, PlayerSlotSetPacket, StatusPacket } from 'terraria-packet';
import { BlacklistCheckContext, BlacklistCheckState, RawSocketWriteContext, RawSocketWriteReason } from './extension/index.js';
import ErrorHelper from './errorhelper.js';

enum ClientState {
    WaitingForConnectRequest,
    AssignedClientId,
    SentPlayerInfo,
    SentUuid,
}

const CHARACTER_UPLOAD_TIMEOUT_MS = 10_000;
const MAX_PRE_AUTH_PACKETS = 512;
const MAX_PRE_AUTH_PACKET_BYTES = 64 * 1024;
const MAX_PRE_AUTH_BUFFER_BYTES = 4096;
const EXPECTED_POST_UUID_PACKET_TAGS = new Set([
    "PlayerHealth",
    "PlayerMana",
    "PlayerBuffsSet",
    "LoadoutSwitch",
    "PlayerInventorySlot",
    "HostToken",
    "WorldDataRequest",
    "PlayerPlatformInfo",
]);

interface BlacklistCheckClientArgs {
    blacklist?: Blacklist,
    collectFullIdentity?: boolean,
    clientArgs: ClientArgs,
}

interface BlacklistCheckCallbackArgs {
    clientAcceptedCb: (bufferPacket: Buffer, packetsReceived: RawPacket[]) => void,
    clientBlacklistedCb: () => void
    errorCheckingBlacklistCb: (bufferPacket: Buffer, packetsReceived: RawPacket[], e: Error) => void
    packetErrorCheckingBlacklistCb: (e: Error) => void
    socketErrorCb: (e: Error) => void
    timeoutCb: () => void
    disconnectCb: () => void
}

class BlacklistCheckClient {
    private state: ClientState = ClientState.WaitingForConnectRequest;
    private name: string | undefined;
    private uuid: string | undefined;
    private deadline?: NodeJS.Timeout;

    character() {
        return {name: this.name ?? '', uuid: this.uuid ?? ''};
    }

    private bufferPacket: Buffer = Buffer.alloc(0);
    private packetsReceived: RawPacket[] = [];
    private packetsReceivedBytes: number = 0;
    private clientAcceptedCb!: (bufferPacket: Buffer, packetsReceived: RawPacket[]) => void;
    private clientBlacklistedCb!: () => void;
    private errorCheckingBlacklistCb!: (bufferPacket: Buffer, packetsReceived: RawPacket[], e: Error) => void;
    private packetErrorCheckingBlacklistCb!: (e: Error) => void;
    private socketErrorCb!: (e: Error) => void;
    private timeoutCb!: () => void;
    private disposed: boolean = false;
    private detach?: () => void;

    constructor(private settings: BlacklistCheckClientArgs) {
    }

    setupCallbacks(args: BlacklistCheckCallbackArgs) {
        this.clientAcceptedCb = args.clientAcceptedCb;
        this.clientBlacklistedCb = args.clientBlacklistedCb;
        this.errorCheckingBlacklistCb = args.errorCheckingBlacklistCb;
        this.packetErrorCheckingBlacklistCb = args.packetErrorCheckingBlacklistCb;
        this.socketErrorCb = args.socketErrorCb;
        this.timeoutCb = args.timeoutCb;

        if (this.settings.collectFullIdentity) {
            this.deadline = setTimeout(() => this.handleTimeout(), CHARACTER_UPLOAD_TIMEOUT_MS);
        }
        const { socket, options } = this.settings.clientArgs;
        const data = this.handleData.bind(this);
        const error = this.handleError.bind(this);
        const timeout = this.handleTimeout.bind(this);
        const close = () => {
            if (this.disposed) return;
            args.disconnectCb();
            this.dispose();
        };
        // The owner of a transferred TCP socket tracks it across admission.
        this.detach = () => {
            socket.off('data', data).off('error', error).off('timeout', timeout).off('close', close);
        };
        socket.on('data', data).on('error', error).on('timeout', timeout).on('close', close);
        socket.setTimeout(options.socketTimeout);
    }

    handleData(data: Buffer) {
        if (this.disposed) {
            return;
        }

        let bufferPacket = this.bufferPacket;
        let entireData = Buffer.concat([bufferPacket, data]);

        let entireDataInfo: BuffersPackets;
        try {
            // Get the individual packets from the data
            entireDataInfo = getPacketsFromBuffer(entireData);
        } catch (error) {
            this.rejectPacket(error instanceof Error ? error : new Error(ErrorHelper.toMessage(error)))
            return
        }

        if (entireDataInfo.type === "InvalidPacketLength") {
            this.rejectPacket(new Error(`Invalid packet length ${entireDataInfo.length}`))
            return
        }

        if (entireDataInfo.bufferPacket.length > MAX_PRE_AUTH_BUFFER_BYTES) {
            this.rejectPacket(new Error("Pre-auth packet buffer exceeded maximum size"))
            return
        }

        // Update Buffer Packet using the new incomplete packet (if any)
        this.bufferPacket = entireDataInfo.bufferPacket;

        const packets: RawPacket[] = entireDataInfo.packets;
        for (const packet of packets) {
            this.handlePacket(packet);
        }
    }

    handlePacket(rawPacket: RawPacket) {
        if (this.disposed) {
            return
        }

        // Run pre-handlers
        if (this.runPreHandlers(rawPacket)) {
            return;
        }

        const packetResult = Parser.parseLazy(rawPacket.data, false)
        if (packetResult.TAG === "Error") {
            this.rejectPacket(new Error(`Error parsing packet: ${packetResult._0}`))
            return
        }
        const packet = packetResult._0;

        switch (packet.TAG) {
            case "ConnectRequest":
                if (this.state !== ClientState.WaitingForConnectRequest) {
                    this.rejectPacket(new Error("Connect request packet received after assigning client ID"))
                    return
                }
                const connectRequestResult = packet._0.VAL();
                if (connectRequestResult.TAG === "Error") {
                    this.rejectPacket(new Error("Connect request packet could not be parsed. Error: " + connectRequestResult._0.context))
                    return
                }
                if (!this.queuePreAuthPacket(rawPacket)) {
                    return
                }

                this.state = ClientState.AssignedClientId;
                this.sendBlacklistCheckSetupPackets();
                break;
            case "PlayerInfo":
                if (this.state !== ClientState.AssignedClientId) {
                    this.rejectPacket(new Error("Client info packet received before connect request"))
                    return
                }
                const playerInfoResult = packet._0.VAL();
                if (playerInfoResult.TAG === "Error") {
                    this.rejectPacket(new Error("Client info packet could not be parsed. Error: " + playerInfoResult._0.context))
                    return
                }
                if (!this.queuePreAuthPacket(rawPacket)) {
                    return
                }
                const playerInfo = playerInfoResult._0;

                if (this.settings.collectFullIdentity && (playerInfo.name.length < 2 || playerInfo.name.length > 20)) {
                    this.rejectPacket(new Error("Invalid character name"));
                    return;
                }
                this.name = playerInfo.name;
                this.state = ClientState.SentPlayerInfo;
                break;
            case "ClientUuid":
                if (this.uuid !== undefined || (this.state !== ClientState.SentPlayerInfo &&
                    !(this.settings.collectFullIdentity && this.state === ClientState.AssignedClientId))) {
                    this.rejectPacket(new Error("Unexpected client UUID packet"));
                    return;
                }
                const clientUuidResult = packet._0.VAL();
                if (clientUuidResult.TAG === "Error" || !this.queuePreAuthPacket(rawPacket)) {
                    if (clientUuidResult.TAG === "Error") this.rejectPacket(new Error("Invalid client UUID"));
                    return;
                }
                this.uuid = clientUuidResult._0.uuid;
                if (!this.settings.collectFullIdentity) this.beginCheck();
                break;
            default:
                if (this.settings.collectFullIdentity && this.state === ClientState.SentPlayerInfo && EXPECTED_POST_UUID_PACKET_TAGS.has(packet.TAG)) {
                    if (!this.queuePreAuthPacket(rawPacket)) return;
                    if (packet.TAG === "WorldDataRequest") this.beginCheck();
                    break;
                }
                if (this.state === ClientState.SentUuid && EXPECTED_POST_UUID_PACKET_TAGS.has(packet.TAG)) {
                    if (!this.queuePreAuthPacket(rawPacket)) {
                        return
                    }
                    break;
                }
                this.rejectPacket(new Error(`Unexpected packet before blacklist check completed: ${packet.TAG}`))
                return
        }

        // Run post-handlers
        this.runPostHandlers(rawPacket);
    }

    private beginCheck(): void {
        const ip = getProperIP(this.settings.clientArgs.socket.remoteAddress);
        if (!this.name || !ip) {
            this.rejectPacket(new Error("Missing connection identity"));
            return;
        }
        this.state = ClientState.SentUuid;
        if (this.settings.collectFullIdentity) {
            // No more input is required. The lookup now owns the deadline and its error policy.
            clearTimeout(this.deadline);
            this.settings.clientArgs.socket.setTimeout(0);
            this.deadline = setTimeout(() => {
                this.failLookup(new Error("Blacklist lookup timed out"));
            }, BLACKLIST_REQUEST_TIMEOUT_MS);
        }
        const lookup = this.settings.blacklist?.checkInformation(this.name, ip, this.uuid ?? '') ??
            (this.settings.clientArgs.options.blacklist?.enabled
                ? Promise.reject(new Error("Blacklist unavailable"))
                : Promise.resolve(false));
        lookup.then(blocked => {
            if (this.disposed) return;
            this.dispose();
            if (blocked) this.clientBlacklistedCb();
            else this.clientAcceptedCb(this.bufferPacket, this.packetsReceived);
        }).catch(error => this.failLookup(error));
    }

    private failLookup(error: Error): void {
        if (this.disposed) return;
        this.dispose();
        this.errorCheckingBlacklistCb(this.bufferPacket, this.packetsReceived, error);
    }

    private queuePreAuthPacket(rawPacket: RawPacket): boolean {
        if (this.packetsReceived.length >= MAX_PRE_AUTH_PACKETS) {
            this.rejectPacket(new Error("Pre-auth packet count exceeded maximum"))
            return false;
        }

        const nextBytes = this.packetsReceivedBytes + rawPacket.data.length;
        if (nextBytes > MAX_PRE_AUTH_PACKET_BYTES) {
            this.rejectPacket(new Error("Pre-auth packet bytes exceeded maximum"))
            return false;
        }

        this.packetsReceived.push(rawPacket);
        this.packetsReceivedBytes = nextBytes;
        return true;
    }

    private rejectPacket(e: Error): void {
        if (this.disposed) {
            return;
        }

        this.dispose()
        this.packetErrorCheckingBlacklistCb(e)
    }

    private sendBlacklistCheckSetupPackets(): void {
        this.sendCheckingStatus();
        this.sendPlayerSlotSet();
    }

    private sendCheckingStatus(): void {
        const statusPacket = StatusPacket.toBuffer({
            max: 0,
            text: new NetworkText(0, "Checking access..."),
            flags: {
                hideStatusTextPercent: true,
                statusTextHasShadows: true,
                runCheckBytes: false
            }
        });

        switch (statusPacket.TAG) {
            case "Ok":
                this.writeToSocket(statusPacket._0, RawSocketWriteReason.BlacklistCheck);
                break;
            case "Error":
                this.settings.clientArgs.logging.error(`Error creating status packet: ${statusPacket._0}`);
                break;
        }
    }

    private sendPlayerSlotSet(): void {
        const playerSlotSetPacket = PlayerSlotSetPacket.toBuffer({
            playerSlotId: 0,
            serverWantsToRunCheckBytesInClientLoopThread: false,
        });

        switch (playerSlotSetPacket.TAG) {
            case "Ok":
                this.writeToSocket(playerSlotSetPacket._0, RawSocketWriteReason.BlacklistCheckClientSetup);
                break;
            case "Error":
                this.settings.clientArgs.logging.error(`Error creating player slot set packet: ${playerSlotSetPacket._0}`);
                break;
        }
    }

    handleError(err: Error) {
        if (this.disposed) {
            return;
        }

        this.dispose()
        this.socketErrorCb(err);
    }
    handleTimeout() {
        if (this.disposed) {
            return;
        }

        this.dispose()
        this.timeoutCb();
    }

    close() {
        this.settings.clientArgs.socket.destroy();
    }

    dispose() {
        clearTimeout(this.deadline);
        this.detach?.();
        this.detach = undefined;
        this.disposed = true;
    }

    private getHookContext(): BlacklistCheckContext {
        let stateString: BlacklistCheckState;
        switch (this.state) {
            case ClientState.SentPlayerInfo:
                stateString = BlacklistCheckState.SentPlayerInfo;
                break;
            case ClientState.SentUuid:
                stateString = BlacklistCheckState.SentUuid;
                break;
            default:
                stateString = BlacklistCheckState.AssignedClientId;
        }
        return {
            socket: this.settings.clientArgs.socket,
            clientArgs: this.settings.clientArgs,
            state: stateString
        };
    }

    private runPreHandlers(packet: RawPacket): boolean {
        const extensions = this.settings.clientArgs.globalHandlers.extensions;
        const context = this.getHookContext();

        for (const key in extensions) {
            const extension = extensions[key];
            if (extension.blacklistCheckPacketPreHandler) {
                try {
                    const handled = extension.blacklistCheckPacketPreHandler(context, packet);
                    if (handled) {
                        return true;
                    }
                } catch (error) {
                    if (this.settings.clientArgs.options.log.extensionError) {
                        const name = extension.name ?? key;
                        const logMessage = `[${process.pid}] Extension ${name} BlacklistCheck Pre Handler Error: ${ErrorHelper.toMessage(error)}`;
                        this.settings.clientArgs.logging.info(logMessage);
                    }
                }
            }
        }

        return false;
    }

    private runPostHandlers(packet: RawPacket): boolean {
        const extensions = this.settings.clientArgs.globalHandlers.extensions;
        const context = this.getHookContext();

        for (const key in extensions) {
            const extension = extensions[key];
            if (extension.blacklistCheckPacketPostHandler) {
                try {
                    const handled = extension.blacklistCheckPacketPostHandler(context, packet);
                    if (handled) {
                        return true;
                    }
                } catch (error) {
                    if (this.settings.clientArgs.options.log.extensionError) {
                        const name = extension.name ?? key;
                        const logMessage = `[${process.pid}] Extension ${name} BlacklistCheck Post Handler Error: ${ErrorHelper.toMessage(error)}`;
                        this.settings.clientArgs.logging.info(logMessage);
                    }
                }
            }
        }

        return false;
    }

    private writeToSocket(packet: Buffer, reason: RawSocketWriteContext['reason']): void {
        const extensions = this.settings.clientArgs.globalHandlers.extensions;
        const context: RawSocketWriteContext = {
            socket: this.settings.clientArgs.socket,
            remoteAddress: this.settings.clientArgs.socket.remoteAddress,
            reason: reason,
            clientArgs: this.settings.clientArgs
        };
        const packetWrapper = { packet: packet };

        // Run pre-handlers
        for (const key in extensions) {
            const extension = extensions[key];
            if (extension.rawSocketWritePreHandler) {
                try {
                    const blocked = extension.rawSocketWritePreHandler(context, packetWrapper);
                    if (blocked) {
                        return;
                    }
                } catch (error) {
                    if (this.settings.clientArgs.options.log.extensionError) {
                        const name = extension.name ?? key;
                        const logMessage = `[${process.pid}] Extension ${name} RawSocketWrite Pre Handler Error: ${ErrorHelper.toMessage(error)}`;
                        this.settings.clientArgs.logging.info(logMessage);
                    }
                }
            }
        }

        // Perform the write
        this.settings.clientArgs.socket.write(packetWrapper.packet);

        // Run post-handlers
        for (const key in extensions) {
            const extension = extensions[key];
            if (extension.rawSocketWritePostHandler) {
                try {
                    extension.rawSocketWritePostHandler(context, packetWrapper);
                } catch (error) {
                    if (this.settings.clientArgs.options.log.extensionError) {
                        const name = extension.name ?? key;
                        const logMessage = `[${process.pid}] Extension ${name} RawSocketWrite Post Handler Error: ${ErrorHelper.toMessage(error)}`;
                        this.settings.clientArgs.logging.info(logMessage);
                    }
                }
            }
        }
    }
}

export default BlacklistCheckClient;
