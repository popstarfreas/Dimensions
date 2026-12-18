import { Socket } from "node:net";
import Dimensions from "./dimensions/index.js";
import { ConfigSettings } from './dimensions/configloader.js';
import * as winston from "winston";

let fileFormat = winston.format.json()
if (ConfigSettings.options.log.format?.file === "PlainText") {
   fileFormat = winston.format.combine(
      winston.format.colorize(),
      winston.format.printf(info => {
         return `${info.message}`;
      })
   )
}

let consoleFormat = fileFormat = winston.format.combine(
   winston.format.colorize(),
   winston.format.printf(info => {
      return `${info.message}`;
   })
)

if (ConfigSettings.options.log.format?.console === "JSON") {
   consoleFormat = winston.format.json()
}

let logging = winston.createLogger({
   level: 'info',
   transports: []
})

if (ConfigSettings.options.log.outputToFile) {
   logging.add(new winston.transports.File({ filename: 'dimensions.log', level: 'info', format: fileFormat }))
   logging.add(new winston.transports.File({ filename: 'error.log', level: 'error', format: fileFormat }))
}

if (ConfigSettings.options.log.outputToConsole) {
   logging.add(new winston.transports.Console({
      format: consoleFormat
   }));
}

process.on('unhandledRejection', (reason: any, _promise: any) => {
   logging.error('unhandledRejection Reason: ' + reason.stack);
});

process.on('uncaughtException', function (e: any) {
   logging.error("Uncaught", e, e.stack);
});

const worker = process.argv[2] === '--socket-worker';
const port = worker ? Number(process.argv[3]) : undefined;
if (worker && (!process.send || !process.connected || !Number.isInteger(port) || !port || port < 1 || port > 65535)) {
   throw new Error('--socket-worker requires a parent IPC channel and a valid port.');
}

const dimensions = await Dimensions.create(logging, port);
if (worker) {
   const notify = (message: object) => {
      if (process.connected) process.send!(message, () => {});
   };
   const drain = () => {
      void dimensions.drain().then(() => {
         if (process.connected) process.disconnect();
      });
   };
   process.once('disconnect', drain);
   process.on('message', (message, handle) => {
      if (message === 'drain') {
         drain();
      } else if (message === 'socket' && handle instanceof Socket) {
         handle.pause();
         handle.on('error', () => handle.destroy());
         handle.once('close', () => notify({ type: 'closed' }));
         dimensions.acceptSocket(handle);
         notify({ type: 'accepted' });
      } else if (handle instanceof Socket) {
         handle.destroy();
      }
   });
   notify({
      type: 'ready', protocol: 1, port,
      admission: ConfigSettings.options.admissionExtension,
      extensions: dimensions.extensionNames
   });
}

process.on('SIGTERM', () => {
   if (ConfigSettings.options.drainOnSigterm) {
      void dimensions.drain();
   } else {
      dimensions.close();
   }
})
process.once('SIGINT', () => {
   dimensions.close();
})
