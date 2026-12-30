import { BuffersPackets, getPacketsFromBuffer, getProperIP } from './utils.js';
import terrariaServerPacketHandler, { PacketSource } from './terrariaserverpackethandler.js';
import PacketTypes from './packettypes.js';
import Client from './client.js';
import * as Net from 'net';
import Point from './point.js';
import RawPacket from './packets/rawpacket.js';
import Entities from './entities.js';
import ClientState from './clientstate.js';
import ErrorHelper from './errorhelper.js';
import {
  DisconnectReason,
  DisconnectReasonCodes,
  formatDisconnectReason,
  makeDisconnectReason,
  serverSocketErrorReason,
} from './disconnectreason.js';
import { MAX_PRE_READY_QUEUE_BYTES, MAX_PRE_READY_QUEUE_PACKETS } from './prereadyqueuelimits.js';

interface PacketQueueItem {
  rawPacket: RawPacket,
}

const PRE_READY_QUEUE_LIMIT_REASON = "Backend sent too many packets before client completed connection";

/* Used to track information specific to the current server that a client is on
 * as well as pass received data from the TerrariaServer to the handlers */
class TerrariaServer {
  public client: Client;
  public socket: Net.Socket;

  // Connection Details
  public ip!: string;
  public port!: number;
  public isVanilla!: boolean;

  // Unique name
  public name!: string;
  public spawn!: Point;
  public afterClosed!: ((client: Client) => void) | null;
  public entityTracking!: Entities;
  public isSSC!: boolean;
  public packetQueue!: PacketQueueItem[];
  private pendingPacketHook = false;
  private bufferPacket!: Buffer;
  private packetQueueBytes!: number;
  private disconnectReason: DisconnectReason | null = null;

  constructor(socket: Net.Socket, client: Client) {
    this.socket = socket;
    this.client = client;
    this.reset();
  }

  public reset(): void {
    this.ip = "127.0.0.1";
    this.port = 7777;
    this.isVanilla = false;
    this.name = "";
    this.spawn = {
      x: 0,
      y: 0
    };
    this.bufferPacket = Buffer.allocUnsafe(0);
    this.pendingPacketHook = false;
    this.afterClosed = null;
    this.entityTracking = {
      items: [],
      NPCs: [],
      players: [],
      pylons: []
    };
    this.isSSC = false;
    this.packetQueue = [];
    this.packetQueueBytes = 0;
    this.disconnectReason = null;
  }

  public getPacketHandler(): terrariaServerPacketHandler {
    return this.client.globalHandlers.terrariaServerPacketHandler;
  }

  /**
   * Sends data if the socket is open, does not invoke any
   * handlers only a send event
   *
   * @param buf
   */
  public sendDirect(buf: Buffer): void {
    if (this.socket.writable) {
      this.socket.write(buf);
      Object.values(this.client.globalHandlers.extensions).forEach((extension) => {
        if (extension.sendPacketToServerEvent) {
          try {
            extension.sendPacketToServerEvent(this, buf);
          } catch (error) {
            if (this.client.options.log.extensionError) {
              const name = extension.name ?? "unknown";
              const logMessage = `[${process.pid}] Extension ${name} Server Send Packet Event Error: ${ErrorHelper.toMessage(error)}`;
              this.client.logging.info(logMessage);
            }
          }
        }
      });
    }
  }

  /* Handles all data coming from the TerrariaServer */
  public handleData(encodedData: Buffer): void {
    try {
      // This is the incomplete packet carried over from last time
      let bufferPacket = this.bufferPacket;

      // The combined packet info using buffer
      let entireData = Buffer.concat([bufferPacket, encodedData]);

      // Get an array of packets from the entireData
      let entireDataInfo: BuffersPackets = getPacketsFromBuffer(entireData);

      if (entireDataInfo.type === "InvalidPacketLength") {
        this.client.logging.error(`Terraria Server Packet Length Error: Received Packet Length ${entireDataInfo.length}`);
        this.client.sendChatMessage("Disconnected from dimension due to a packet length error. Please try again.");
        this.setDisconnectReason(makeDisconnectReason(
          DisconnectReasonCodes.ServerInvalidPacketLength,
          `backend sent invalid packet length ${entireDataInfo.length}`
        ));
        this.client.disconnectFromServer();
        return
      }

      // Update buffer packet to the new incomplete packet (if any)
      this.bufferPacket = entireDataInfo.bufferPacket;

      // Forward each packet before handling the next one. A later packet's
      // handler may send a synthetic response directly to the client.
      let consumed = 0;
      for (const packet of entireDataInfo.packets) {
        consumed += packet.data.length;
        try {
          const decision = this.client.admission?.handleServerPacket?.(this, packet);
          if (decision && typeof decision !== 'boolean') {
            // Later packets (including a partial frame) may already be in this TCP read.
            const socket = this.socket;
            this.pendingPacketHook = true;
            socket.pause();
            const remaining = entireData.subarray(consumed);
            this.bufferPacket = Buffer.alloc(0);
            void decision.then(handled => {
              if (socket.destroyed || this.socket !== socket || this.client.disconnecting) return;
              this.pendingPacketHook = false;
              if (!handled && !this.forwardPacket(packet)) return;
              if (remaining.length) this.handleData(remaining);
              // A later asynchronous hook in the same read owns the pause now.
              if (!this.pendingPacketHook) socket.resume();
            }).catch(() => {
              if (this.socket === socket && !socket.destroyed) this.client.disconnect('Join service unavailable.');
            });
            return;
          }
          if (!decision && !this.forwardPacket(packet)) return;
        } catch (e) {
          this.client.logging.error(`Backend admission handler failed: ${ErrorHelper.toMessage(e)}`);
          this.client.disconnect('Join service unavailable.');
          return;
        }
      }
    } catch (e) {
      if (this.client.options.log.tServerError) {
        this.client.logging.error(`TS Handle Data Error: ${ErrorHelper.toMessage(e)}`);
      }
    }
  }

  private forwardPacket(packet: RawPacket): boolean {
    try {
      const buf = this.getPacketHandler().handlePacket(this, packet, PacketSource.TerrariaServer);
      if (buf !== null) {
        if (!this.client.socket.destroyed && this.client.socket.writable) {
          this.client.sendDirect(buf);
        } else {
          this.setDisconnectReason(makeDisconnectReason(
            DisconnectReasonCodes.ClientDisconnectedFromDimensions,
            "client socket was already closed"
          ));
          this.socket.destroy();
          return false;
        }
      }
    } catch (e) {
      if (this.client.options.log.tServerError) {
        this.client.logging.error(`TS handle packet error. PacketType: ${PacketTypes[packet.packetType]} (${packet.packetType}): ${ErrorHelper.toMessage(e)}. Data: ${packet.data.toString("hex")}`);
      }
    }
    return true;
  }

  /* Sends any queued packets from the connection phase to the client */
  public sendWaitingPackets(): void {
    if (!this.socket.destroyed && this.packetQueue.length > 0) {
      for (const packet of this.packetQueue) {
        const packetData = this.getPacketHandler().handlePacket(this, packet.rawPacket, PacketSource.Dimensions);
        if (packetData !== null) {
          this.client.sendDirect(packetData);
        }
      }

      this.packetQueue = [];
      this.packetQueueBytes = 0;
    }
  }

  public queuePacketBeforeClientReady(rawPacket: RawPacket): boolean {
    if (this.socket.destroyed || this.client.disconnecting) {
      return false;
    }

    const nextBytes = this.packetQueueBytes + rawPacket.data.length;
    if (this.packetQueue.length >= MAX_PRE_READY_QUEUE_PACKETS || nextBytes > MAX_PRE_READY_QUEUE_BYTES) {
      this.rejectPreReadyPacketQueue();
      return false;
    }

    this.packetQueue.push({
      rawPacket: {
        data: rawPacket.data,
        packetType: rawPacket.packetType
      }
    });
    this.packetQueueBytes = nextBytes;
    return true;
  }

  private rejectPreReadyPacketQueue(): void {
    this.packetQueue = [];
    this.packetQueueBytes = 0;
    this.setDisconnectReason(makeDisconnectReason(
      DisconnectReasonCodes.ServerSocketError,
      PRE_READY_QUEUE_LIMIT_REASON
    ));
    this.client.disconnectFromServer();
  }

  /* Calls all server disconnect pre-handlers from extensions
   * and returns whether the disconnect was handled by them.*/
  private handledByPreCloseHandlers(): boolean {
    let handlers = this.client.globalHandlers.extensions;
    let handled = false;
    for (let key in handlers) {
      let handler = handlers[key];
      if (typeof handler.serverDisconnectPreHandler !== 'undefined') {
        try {
          handled = handler.serverDisconnectPreHandler(this);
          if (handled) {
            break;
          }
        } catch (error) {
          if (this.client.options.log.extensionError) {
            const name = handler.name ?? key;
            const logMessage = `[${process.pid}] Extension ${name} Server Disconnect Pre Handler Error: ${ErrorHelper.toMessage(error)}`;
            this.client.logging.info(logMessage);
          }
        }
      }
    }

    return handled;
  }

  /* Calls all server disconnect handlers from extensions
   * and returns whether the disconnect was handled by them.*/
  private handledByCloseHandlers(): boolean {
    let handlers = this.client.globalHandlers.extensions;
    let handled = false;
    for (let key in handlers) {
      let handler = handlers[key];
      if (typeof handler.serverDisconnectHandler !== 'undefined') {
        try {
          handled = handler.serverDisconnectHandler(this);
          if (handled) {
            break;
          }
        } catch (error) {
          if (this.client.options.log.extensionError) {
            const name = handler.name ?? key;
            const logMessage = `[${process.pid}] Extension ${name} Server Disconnect Handler Error: ${ErrorHelper.toMessage(error)}`;
            this.client.logging.info(logMessage);
          }
        }
      }
    }

    return handled;
  }

  /* Decrements server counts when the socket connection to the TerrariaServer
   * is closed, sends a message to the client and runs any handlers of this 
   * event through extensions currently loaded */
  public handleClose(): void {
    this.client.connected = false;
    if (!this.afterClosed || this.client.disconnecting) this.client.markOffline();

    try {
      if (this.client.countIncremented && this.client.serversDetails[this.name]) {
        this.client.serversDetails[this.name].clientCount--;
        this.client.countIncremented = false;
      }
    } catch (e) {
      if (this.client.options.log.tServerError) {
        this.client.logging.error(`handleClose ERROR: ${ErrorHelper.toMessage(e)}`);
      }
    }

    this.logDisconnect();

    if (this.handledByPreCloseHandlers()) {
      return;
    }

    if (this.client.disconnecting) {
      this.client.state = ClientState.Disconnected;
      return;
    }

    if (this.afterClosed !== null) {
      this.afterClosed(this.client);
    } else {
      if (this.handledByCloseHandlers()) {
        return;
      }

      let dimensionsList: string = "";
      let dimensionNames: string[] = Object.keys(this.client.servers);
      for (var i = 0; i < dimensionNames.length; i++) {
        let name: string = dimensionNames[i];
        let hidden: boolean = this.client.servers[name].hidden;
        if (!hidden) {
          dimensionsList += (i > 0 ? ", " : " ") + "/" + dimensionNames[i];
        }
      }

      if (!this.client.wasKicked) {
        this.client.sendChatMessage(this.client.options.language.phrases.dimensionDropped, "00BFFF");
        this.client.sendChatMessage(this.client.options.language.phrases.specifyADimensionToTravel + dimensionsList, "00BFFF");
      } else {
        this.client.sendChatMessage(this.client.options.language.phrases.specifyADimensionToTravel + dimensionsList, "00BFFF");
        this.client.wasKicked = false;
      }

      this.client.state = ClientState.Disconnected;
    }
  }

  /* Checks the type of error, if it is because a server is down, the failed connection attempts
   * property is incremented until it reaches 3 at which point it is marked as closed and will not
   * be used by clients. 
   * 
   * TODO: Handle non-refused errors when the host itself is offline */
  public handleError(error: Error): void {
    this.setDisconnectReason(serverSocketErrorReason(error));
    let type: string = (error as Error & { code?: unknown }).code as string;
    if (typeof type !== "string") {
      let matches: RegExpMatchArray | null = / E([A-z]*?) /.exec(error.message);
      type = matches !== null && matches.length > 1 ? matches[1] : "";
    }
    let serverDetails = this.client.serversDetails[this.name];

    if (serverDetails && (type === "ECONNREFUSED" || type === "ETIMEDOUT" || type === "CONNREFUSED" || type === "TIMEDOUT")) {
      if (!serverDetails.disabled && ++serverDetails.failedConnAttempts >= 3) {
        serverDetails.disabled = true;
        serverDetails.disabledTimeout = setTimeout(() => {
          serverDetails.failedConnAttempts = 0;
          serverDetails.disabled = false;
        }, 20000);
      }
    }

    if (this.client.options.log.tServerError) {
      this.client.logging.error(`TerrariaServer Socket Error: ${ErrorHelper.toMessage(error)}`);
    }
  }

  public setDisconnectReason(reason: DisconnectReason, overwrite = false): void {
    if (overwrite || this.disconnectReason === null) {
      this.disconnectReason = reason;
    }
  }

  private getDisconnectReason(): DisconnectReason {
    return this.disconnectReason ?? makeDisconnectReason(
      DisconnectReasonCodes.ServerSocketClosed,
      "backend socket closed"
    );
  }

  private getClientCountForLog(): number | "unknown" {
    const details = this.client.serversDetails[this.name];
    if (!details) {
      return "unknown";
    }

    return Math.max(0, details.clientCount);
  }

  public logDisconnect(reason: DisconnectReason = this.getDisconnectReason()): void {
    if (!this.client.options.log.tServerDisconnect) {
      return;
    }

    const ip = getProperIP(this.client.ip || this.client.socket.remoteAddress) ?? "unknown";
    const serverName = this.name || "unknown";
    const clientCount = this.getClientCountForLog();
    const logMessage = `[${process.pid}] Client: ${ip} disconnected from dimension (${formatDisconnectReason(reason)}) ${serverName}: ${clientCount}]`;
    this.client.logging.info(logMessage, {
      disconnectScope: "dimension",
      reasonCode: reason.code,
      reasonDetail: reason.detail,
      clientIp: ip,
      serverName,
      clientCount,
    });
  }
}

export default TerrariaServer;
