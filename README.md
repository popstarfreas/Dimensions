# README #

Dimensions is a routing service that can also load balance connections. For use with Terraria Servers (Vanilla / TShock).

It is intended to sit in the middle as a proxy. The typical non-proxy setup is:
 * Client -> Terraria Server

Dimensions sits in the middle like so:
 * Client -> Dimensions -> Terraria Server(s)

With the use case that it can connect to different Terraria Servers without disconnecting the client. This allows multi-world servers to work with just one ip/port to join, as you can swap between them mid session.

## Version Compatibility
Dimensions aims to only support the latest Terraria version. Currently this is Terraria v1.4.6 (329)

We usually provide support for new game versions within 7 days. For patch releases, this is usually same day.

## Installation
### Step 1: Install NodeJS
Follow the link and download either version. Later releases may offer better performance. https://nodejs.org/en/

### Step 2: Install Git
Follow the link and download and install git: https://git-scm.com/downloads

This is needed to install one of the dependencies.

### Step 3: Install the Plugin
Download the plugin and put it in each Terraria Server for use with Dimensions
 * [Download](https://github.com/popstarfreas/Dimensions-TerrariaServer/releases)
 * [Source](https://github.com/popstarfreas/Dimensions-TerrariaServer)

The plugin is necessary to fix IP addresses of players connecting through Dimensions.

### Step 4: Setting Up and Running
 * Download the latest release and extract it to its own folder
 * Open a cmd prompt/terminal at the folder and execute the command `pnpm install --production` (it may take a bit to finish)
 * Copy `configuration/config.yaml.example` to `configuration/config.yaml` and edit it to your specifications
 * OR follow the quickstart guide in the [Config Wiki](https://github.com/popstarfreas/Dimensions/wiki/Config)
 * To start Dimensions execute `npm run start`

**Note:** Legacy `config.js` in the root directory is still supported for backwards compatibility, but YAML configuration is recommended for new installations.

### Step 5 (Optional): Install Redis
**If you do not need to have live reloading of modules / the configuration file then you do not need to do this step.**

Redis is used to communicate with the dimensions process via the `dimensions_cli.js` file. It will allow you to reload the config and/or reload things like extensions or modules without the need to manually restart dimensions, reducing downtime.

Download and install Redis for your OS
 * Windows: https://github.com/MSOpenTech/redis/releases
 * Linux: https://redis.io/topics/quickstart
 

 * Set enabled to true in the config for the redis option
 * To reload changes to the cmd handlers, packet handlers, config or extensions, without restarting Dimensions
    * Run `node dimensions_cli.js`
        * Reload Config: `reload`
        * Reload Command Handlers: `reloadcmds`
        * Reload Packet Handlers: `reloadhandlers`
        * Reload Extensions: `reloadplugins`
    * The responses for each command currently are only output by each Dimensions instance rather than in the CLI

## Development

* Clone this repo
* `cd` into the new directory
* run ```pnpm install```
* There are a few scripts in the package.json
    * to build (and test) ```npm run build``` this will transpile the ts files to js, run the tests and put all output js files into a build directory
    * to build then run ```npm run bstart``` this will build and then run the index.js in the build directory
    * to start without building run `npm run start`

Dimensions uses the latest Typescript with strict checks enabled to help catch bugs. It is recommended that you modify the Typescript code instead of the transpiled javascript code. This will not only provide you with more safety regarding changes, but the original source is likely to be more understandable and you can merge changes from this repo using git.

### Project Structure

The project uses ES modules (ESM) and has the following structure:

```
app/
├── dimensions/          # Core library source code
│   ├── extension/       # Extension base classes
│   ├── datatypes/       # Data type definitions
│   └── packets/         # Packet handling
├── spec/                # Test files
└── index.ts             # Entry point
configuration/
├── config.yaml.example  # Full configuration example
└── config.yaml.quickstart # Minimal quickstart template
```

### Extensions
To build an extension:
 * ``npm init`` in a new folder to initialise it
 * ``npm i dimensions@npm:@popstarfreas/dimensions``, this installs dimensions as a dependency
 * Have a look at [an existing extension](https://github.com/popstarfreas/Kickback/blob/master/index.ts) or [the abstract extension class](https://github.com/popstarfreas/Dimensions/blob/dev/app/dimensions/extension/index.ts) to see a template for where to start
 * Extensions must use ESM syntax (`import`/`export`) rather than CommonJS (`require`/`module.exports`)

A list of extensions for dimensions is available at the wiki here: https://github.com/popstarfreas/Dimensions/wiki/Extensions

#### Admission extensions

Set `options.admissionExtension` to the installed extension's `name` to run its `admitClient(context)` hook before opening a backend connection. Dimensions collects the entry route, character name and optional UUID and applies the configured blacklist policy first. A missing provider, thrown error or returned denial string prevents admission. Leave the option unset for ordinary proxy operation.

With admission enabled, the character upload and blacklist lookup each have a separate 10-second deadline. Lookup timeouts follow the configured blacklist error policy. The extension then has up to 130 seconds to decide. Dimensions closes the connection on timeout and ignores any late decision. Extensions should stop pending work when the client socket closes.

Return an `AdmissionSession` to accept the player. Its optional fields can lock the connection identity, allow same-key session replacement, restrict transfers to completed joins and intercept backend packets. The session stays attached to the client across transfers and extension reloads. A promised packet decision pauses that backend socket until the decision settles. See the public types in [the extension API](app/dimensions/extension/index.ts).


## Additional Features

Dimensions has several optional features you may want to use. See `configuration/config.yaml.example` for the full option shapes and `configuration/config.yaml.quickstart` for a smaller starting point.

### Server Visibility and Command-Only Dimensions
Routing servers can be marked `hidden` so they do not show in the `/dimensions` list while still being reachable by command. A server group can also omit `listenPort`, which makes its routing servers available only through command-based switching instead of direct joins.

When multiple routing servers are configured under the same `listenPort`, Dimensions routes new clients to the server with the lowest tracked player count.

### Fake Version
For patch updates to Terraria that break the Terraria Server version check but are otherwise compatible, you can configure Dimensions to overwrite the version the client sends to the server. See `fakeVersion`.

### REST API
For servers that use TShock's REST API for things like terraria-servers.com to expose player counts, Dimensions provides a `restApi` option. It serves a `/v2/status`-like response with tracked Dimensions player counts and supports configurable server metadata through `restApi.response`.

`/who` and `/v2/status` count a session once the game server confirms entry with packet 129. Reserving a name during login does not count as joining. A player switching dimensions stays in the total while the destination confirms entry, for up to `socketTimeout` milliseconds (15 seconds if disabled). A late confirmation restores the entry. Entering `/void`, losing the backend without a transfer, or disconnecting removes the player from the total. Server selection still uses connection counts so that pending logins contribute to load balancing.

### TCP RTT Tracking
Dimensions can measure proxy-to-client TCP RTT with `tcpRtt`. When enabled, RTT samples can be exposed to servers, included in the REST API, and used by Dimensions' `/ping` command. This requires a supported native addon build for the platform running Dimensions.

### Blacklist API
The `blacklist` option lets Dimensions check connecting clients against an external HTTPS service before allowing them through. The check includes available client information such as name, IP address, and UUID, and `errorPolicy` controls whether clients are allowed or denied when the blacklist service fails.

For servers that require it, you can use this to check for things such as VPN/Proxy users. The service is not provided, you must provide one yourself.

### Connection Limits
`connectionLimit` limits how many active connections a single IP address can have at once. `connectionRateLimit` limits how many new connections an IP address can create within a configured time window. Both options are useful for reducing reconnect spam and simple connection floods.

### Invisibility Blocking
`blockInvis` can remove the Terraria invisibility buff before it reaches a backend server. It can be enabled globally or scoped to specific routing server names.

### Hot Reloading
Redis-based reload commands are described in the installation section above. In addition, `hotReload` can watch the configuration file or configuration directory and automatically reload server routing changes when the config changes.

### Graceful shutdown
Set `options.drainOnSigterm: true` to stop accepting new game connections on SIGTERM. Players already connected can finish joining and switch dimensions until they disconnect. Dimensions suspends route reloads, waits for every game listener to drain, then unloads extensions and closes its supporting services. Repeated SIGTERM signals keep waiting. An empty proxy shuts down immediately.

The default is `false`. SIGINT and the library's `close()` still disconnect players immediately. Embedders can await `drain()`. Set the termination grace period in your process manager to cover the longest session you want to preserve. A forced kill ends remaining connections.

### Running behind a persistent Node listener
A parent process can use `child_process.fork` with `index.js --socket-worker 7777` in the release's `build` directory. The port must match the sole game listener in the config. Disable the optional REST listener. No game port is bound by the child. The supervisor should check the worker's `ready` message (protocol 1, port, admission provider and extension names) before sending any sockets.

Accept TCP sockets with `pauseOnConnect: true` and pass each to the selected child with `child.send('socket', socket)`. The child emits one `accepted` and one `closed` message for each socket. Wait for outstanding handoffs to be acknowledged, then send `drain` to the retiring worker. It finishes active and pending sessions and disconnects IPC. Loss of the parent IPC connection also starts a drain. Ordinary standalone launches keep their current signal and listener behavior.

### Name Change Handling
`nameChanges` controls how Dimensions handles backend servers that try to change a client's name. The default `legacy` mode preserves old behavior, while `rewrite` keeps the Dimensions-side name stable and rewrites mismatched player info packets unless the current dimension is listed in `exclusions`.

### Language and Message Overrides
`language` selects the built-in message language for chat and disconnect messages. `languageOverrides` can replace individual messages such as blacklist failures, connection rate-limit warnings, dimension switching text, and TCP RTT responses.

### Switch Debuffs
`debuffOnSwitch` controls whether Dimensions applies debuffs after a player switches dimensions. It is enabled by default and can be disabled or customized with specific buff IDs and duration. These debuffs are used to counter client behaviour that enables exploits such as usetime cheating with a vanilla client.

### Backend Kick Handling
`disconnectOnKick` controls what happens when a backend Terraria server kicks a player. Dimensions can keep the client connected to the proxy, always disconnect the client, or disconnect only when the kick reason matches a configured prefix.

# Supporters
Thanks to all who have financially supported development:

 * OFF (Teeria; http://teeria.eu/)
 * Devi (TerraPix)
 * Anzhelika (Novux; http://novux.ru)
 * Ricko (Red Bunny; https://steamcommunity.com/groups/redbunnybr)
