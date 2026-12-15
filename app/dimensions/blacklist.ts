import * as https from 'node:https';
import * as util from 'node:util';
import * as url from 'node:url';
import { EnabledBlackList as BlacklistConfiguration } from './configloader.js';

export interface BlackListCache {
    isHostIP: boolean;
    expires: number;
}

interface BlacklistOkResponse {
    isBlacklisted: boolean;
}

type BlacklistResponse = ["Ok", BlacklistOkResponse] | ["Forbidden"];
export const BLACKLIST_REQUEST_TIMEOUT_MS = 10_000;

/**
 * This is the built-in dimensions blacklist integration. It is built for Dark Gaming's API but you can
 * modify it to work with your own blacklist API.
 *
 * The goal of the blacklist is to use an API to check whether a given IP should be blocked according to some
 * criteria. This criteria could be if an IP is a VPN, Server or Proxy.
 */
class Blacklist {
    constructor(private configuration: BlacklistConfiguration, private getRequest: typeof https.get = https.get) {
    }
    /**
     * Checks whether or not an IP address is a host IP (and is therefore blocked)
     * 
     * @param ip The ip to check whether or not it is a host ip
     * @return Whether or not the ip is a host ip
     */
    public checkInformation(name: string, ip: string, uuid: string): Promise<boolean> {
        return new Promise<boolean>((resolve: (isHostIp: boolean) => void, reject) => {
            const requestUrl = url.parse(url.format({
                protocol: 'https',
                hostname: this.configuration.hostname,
                pathname: this.configuration.path,
                query: {
                    name: name,
                    ip: ip,
                    uuid: uuid
                }
            }));
            if (requestUrl.hostname === null || requestUrl.path === null) {
                reject(new Error("Invalid blacklist request URL"));
                return;
            }

            const req = this.getRequest({
                protocol: requestUrl.protocol,
                hostname: requestUrl.hostname,
                port: this.configuration.port,
                path: requestUrl.path,
                timeout: BLACKLIST_REQUEST_TIMEOUT_MS,
                headers: {
                    token: this.configuration.apiKey
                }
            }, (res) => {
                let data = "";
                res.on("data", (chunk) => {
                    data += chunk;
                });

                res.on("end", () => {
                    this.parseResponse(data, resolve, reject);
                });
            });

            req.on('timeout', () => {
                req.destroy(new Error(`Blacklist request timed out after ${BLACKLIST_REQUEST_TIMEOUT_MS}ms`));
            });
            req.on('error', (e) => {
                reject(e);
            });
        });
    }

    /**
     * Parses a response from the HTTPS-based blacklist
     * 
     * @param ip The ip that was checked
     * @param data The data that was returned in the response
     * @param resolve The resolution function containing if the ip is not a host ip
     * @param reject The rejection function if an error occured
     */
    private parseResponse(data: string, resolve: (value: boolean) => void, reject: (error: unknown) => void): void {
        let resDetails: BlacklistResponse;
        try {
            resDetails = JSON.parse(data);
        } catch (e) {
            reject(e);
            return;
        }

        switch (resDetails[0]) {
            case "Ok":
                resolve(resDetails[1].isBlacklisted);
                break;
            case "Forbidden":
                reject(new Error("Invalid token"));
                break;
            default:
                reject(new Error("Invalid API call. Response: " + util.inspect(resDetails, false, 2, true)));
        }
    }
}

export default Blacklist;
