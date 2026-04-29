---
name: "nemoclaw-user-deploy-remote"
description: "Explains how to run NemoClaw on a remote GPU instance, including the deprecated Brev compatibility path and the preferred installer plus onboard flow. Use when deploying NemoClaw to a remote VM, onboarding a Brev instance, or migrating away from the legacy `nemoclaw deploy` wrapper. Trigger keywords - deploy nemoclaw remote gpu, nemoclaw brev cloud deployment, nemoclaw sandbox hardening, container security, docker capabilities, process limits, NemoClaw mcp bridge, mcp server sandbox, mcporter OpenClaw, model context protocol, nemoclaw telegram, telegram bot openclaw agent, openshell channel messaging."
---

<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Deploy NemoClaw to a Remote GPU Instance with Brev

## Gotchas

- The `nemoclaw deploy` command is deprecated.
- On Brev, set `CHAT_UI_URL` in the launchable environment configuration so it is available when the installer builds the sandbox image.

## Prerequisites

- The [Brev CLI](https://brev.nvidia.com) installed and authenticated.
- A provider credential for the inference backend you want to use during onboarding.
- NemoClaw installed locally if you plan to use the deprecated `nemoclaw deploy` wrapper. Otherwise, install NemoClaw directly on the remote host after provisioning it.
- A running NemoClaw sandbox created with the base policy (`--policy` flag).
- An MCP server command, for example `npx @modelcontextprotocol/server-github`.
- The required API key exported as an environment variable on the host.
- A machine where you can run `nemoclaw onboard` (local or remote host that runs the gateway and sandbox).
- A Telegram bot token from [BotFather](https://t.me/BotFather).

Run NemoClaw on a remote GPU instance through [Brev](https://brev.nvidia.com).
The preferred path is to provision the VM, run the standard NemoClaw installer on that host, and then run `nemoclaw onboard`.

## Step 1: Quick Start

If your Brev instance is already up and has already been onboarded with a sandbox, start with the standard sandbox chat flow:

```console
$ nemoclaw my-assistant connect
$ openclaw tui
```

This gets you into the sandbox shell first and opens the OpenClaw chat UI right away.
If the VM is fresh, run the standard installer on that host and then run `nemoclaw onboard` before trying `nemoclaw my-assistant connect`.

If you are connecting from your local machine and still need to provision the remote VM, you can still use `nemoclaw deploy <instance-name>` as the legacy compatibility path described below.

## Step 2: Deploy the Instance

> **Warning:** The `nemoclaw deploy` command is deprecated.
> Prefer provisioning the remote host separately, then running the standard NemoClaw installer and `nemoclaw onboard` on that host.

Create a Brev instance and run the legacy compatibility flow:

```console
$ nemoclaw deploy <instance-name>
```

Replace `<instance-name>` with a name for your remote instance, for example `my-gpu-box`.

The legacy compatibility flow performs the following steps on the VM:

1. Installs Docker and the NVIDIA Container Toolkit if a GPU is present.
2. Installs the OpenShell CLI.
3. Runs `nemoclaw onboard` (the setup wizard) to create the gateway, register providers, and launch the sandbox.
4. Starts optional host auxiliary services (for example the cloudflared tunnel) when `cloudflared` is available. Channel messaging is configured during onboarding and runs through OpenShell-managed processes, not through `nemoclaw tunnel start`.

By default, the compatibility wrapper asks Brev to provision on `gcp`. Override this with `NEMOCLAW_BREV_PROVIDER` if you need a different Brev cloud provider.

## Step 3: Connect to the Remote Sandbox

After deployment finishes, the deploy command opens an interactive shell inside the remote sandbox.
To reconnect after closing the session, run the command again:

```console
$ nemoclaw deploy <instance-name>
```

## Step 4: Monitor the Remote Sandbox

SSH to the instance and run the OpenShell TUI to monitor activity and approve network requests:

```console
$ ssh <instance-name> 'cd ~/nemoclaw && set -a && . .env && set +a && openshell term'
```

## Step 5: Verify Inference

Run a test agent prompt inside the remote sandbox:

```console
$ openclaw agent --agent main --local -m "Hello from the remote sandbox" --session-id test
```

## Step 6: Remote Dashboard Access

The NemoClaw dashboard validates the browser origin against an allowlist baked
into the sandbox image at build time.  By default the allowlist only contains
`http://127.0.0.1:18789`.  When accessing the dashboard from a remote browser
(for example through a Brev public URL or an SSH port-forward), set
`CHAT_UI_URL` to the origin the browser will use **before** running setup:

```console
$ export CHAT_UI_URL="https://openclaw0-<id>.brevlab.com"
$ nemoclaw deploy <instance-name>
```

For SSH port-forwarding, the origin is typically `http://127.0.0.1:18789` (the
default), so no extra configuration is needed.

> **Warning:** On Brev, set `CHAT_UI_URL` in the launchable environment configuration so it is
> available when the installer builds the sandbox image. If `CHAT_UI_URL` is not
> set on a headless host, the compatibility wrapper prints a warning.
>
> `NEMOCLAW_DISABLE_DEVICE_AUTH` is also evaluated at image build time.
> When `CHAT_UI_URL` points at a non-loopback origin, NemoClaw disables OpenClaw device pairing in the generated sandbox configuration because browser-only remote users cannot complete terminal-based pairing.
> Any device that can reach the configured dashboard origin can connect without pairing, so avoid exposing that origin on internet-reachable or shared-network deployments.

## Step 7: Proxy Configuration

NemoClaw routes sandbox traffic through a gateway proxy that defaults to `10.200.0.1:3128`.
If your network requires a different proxy, set `NEMOCLAW_PROXY_HOST` and `NEMOCLAW_PROXY_PORT` before onboarding:

```console
$ export NEMOCLAW_PROXY_HOST=proxy.example.com
$ export NEMOCLAW_PROXY_PORT=8080
$ nemoclaw onboard
```

These values are baked into the sandbox image at build time.
Only alphanumeric characters, dots, hyphens, and colons are accepted for the host.
The port must be numeric (0-65535).
Changing the proxy after onboarding requires re-running `nemoclaw onboard`.

## Step 8: GPU Configuration

The deploy script uses the `NEMOCLAW_GPU` environment variable to select the GPU type.
The default value is `a2-highgpu-1g:nvidia-tesla-a100:1`.
Set this variable before running `nemoclaw deploy` to use a different GPU configuration:

```console
$ export NEMOCLAW_GPU="a2-highgpu-1g:nvidia-tesla-a100:2"
$ nemoclaw deploy <instance-name>
```

---

Bridge stdio-based MCP servers from the host into a NemoClaw sandbox so the OpenClaw agent can call external tools without exposing API keys inside the sandbox.

## Step 9: How It Works

A stdio-to-HTTP proxy runs on the host, spawning the MCP server subprocess with the user's API keys from the host environment.
The proxy binds to `127.0.0.1` only and is not reachable from the network.
The sandbox reaches the proxy via `host.docker.internal` through OpenShell's egress proxy.
An egress rule is approved per MCP server so the sandbox can only reach the specific ports you allow.
mcporter inside the sandbox connects to the proxy as a standard HTTP MCP server.

```text
Host                                Sandbox
+------------------------+         +-----------------------+
|  stdio MCP server      |         |  mcporter             |
|    |                   |  egress |    |                  |
|  stdio-to-HTTP proxy   |  rule   |  host.docker.internal |
|    127.0.0.1:3101      |<--------|    :3101              |
|                        |         |                       |
|  API keys stay here    |         |  OpenClaw agent       |
+------------------------+         |    (no API keys)      |
                                   +-----------------------+
```

This follows the same pattern as the Telegram bridge: the proxy runs on the host with credentials, and the sandbox reaches it through a scoped egress policy.

## Step 10: Add an MCP Server

Pass the API key to the bridge with `-e KEY=VALUE`.
The value stays on the host — the bridge stores it in the local registry (mode-600 file) and passes it only to the MCP server process.
The key never enters the sandbox.

```console
$ nemoclaw <name> mcp add --name github \
    --command "npx @modelcontextprotocol/server-github" \
    -e GITHUB_TOKEN=<your-token>
```

The `-e KEY=VALUE` shape matches `claude mcp add` so configurations copy across.
Repeat `-e` to pass multiple environment variables.

This command:

1. Starts the stdio-to-HTTP proxy on the host, bound to `127.0.0.1`.
2. Triggers a connection from the sandbox to generate a pending egress rule for `host.docker.internal:<port>`.
3. Approves the egress rule via `openshell rule approve`.
4. Registers the server in the sandbox mcporter configuration pointing to `http://host.docker.internal:<port>`.

mcporter is pre-baked into the sandbox image, so `mcp add` does not need network access to install it.

## Step 11: List Bridges

List all MCP bridges for a sandbox with their running status.

```console
$ nemoclaw <name> mcp list
```

```text
MCP Bridges for sandbox "my-assistant":

  * github      :3101  npx @modelcontextprotocol/server-github      env: GITHUB_TOKEN
  * slack       :3102  npx @anthropic/mcp-server-slack               env: SLACK_TOKEN
```

A green dot indicates a running proxy.
A red dot indicates the proxy has stopped and needs to be restarted.

## Step 12: Remove a Bridge

Stop the proxy and remove the server from the sandbox mcporter configuration.

```console
$ nemoclaw <name> mcp remove github
```

## Step 13: Restart After Reboot

Proxy processes do not survive a host reboot.
Restart all proxy processes from the saved configuration.
The sandbox-side mcporter configuration persists and does not need to be rewritten.

```console
$ nemoclaw <name> mcp restart
```

To restart a single bridge, pass the server name.

```console
$ nemoclaw <name> mcp restart github
```

## Step 14: Egress Rule Approval

Each MCP bridge requires an egress rule allowing the sandbox to reach `host.docker.internal` on the proxy port.
The `mcp add` command approves this rule automatically via `openshell rule approve`.

If automatic approval fails, approve manually:

```console
$ openshell rule get <name>
$ openshell rule approve --chunk-id <chunk-id> <name>
```

You can also approve rules through the OpenShell TUI:

```console
$ openshell term
```

## Step 15: CLI Reference

| Command | Description |
|---------|-------------|
| `nemoclaw <name> mcp add --name <id> --command <cmd> [-e KEY=VALUE ...] [--port PORT]` | Bridge a host MCP server into the sandbox |
| `nemoclaw <name> mcp list` | List bridges with running status |
| `nemoclaw <name> mcp remove <id>` | Stop and remove a bridge |
| `nemoclaw <name> mcp restart [<id>]` | Restart all or one bridge after reboot |

### Flags

`--name <id>`
: Required. Alphanumeric identifier for the MCP server.

`--command <cmd>`
: Required. The command to spawn the MCP server (e.g., `"npx @modelcontextprotocol/server-github"`).

`-e KEY=VALUE`
: Repeatable. An environment variable to pass to the MCP server process.
  The value is stored inline in the local registry (mode-600 file) and never enters the sandbox.

`--port PORT`
: Optional. Host port for the proxy (default: auto-assigned from range 3100-3199).

## Step 16: Manual Setup

The CLI commands above automate these steps.
Use the manual process if you need to customize the proxy or debug the connection.

### Start the Proxy

```console
$ node scripts/mcp-proxy.js \
    --exe npx \
    --arg @modelcontextprotocol/server-github \
    --env GITHUB_TOKEN \
    --port 3101 &
```

### Approve the Egress Rule

Trigger a connection attempt from the sandbox and approve the resulting rule:

```console
$ nemoclaw <name> connect
sandbox@<name>:~$ curl -s http://host.docker.internal:3101
sandbox@<name>:~$ exit
$ openshell rule get <name>
$ openshell rule approve --chunk-id <id> <name>
```

### Register in the Sandbox

```console
$ nemoclaw <name> connect
sandbox@<name>:~$ mcporter config add github --url http://host.docker.internal:3101 --scope home
sandbox@<name>:~$ mcporter list github
```

If the tool list is returned, the bridge is working.

## Step 17: Security

| Layer | Protection |
|-------|-----------|
| API keys | Stored in `~/.nemoclaw/sandboxes.json` (mode 600). Passed to the MCP server process on the host. Never written to the sandbox filesystem. |
| Proxy binding | Listens on `127.0.0.1` only. Not reachable from the local network. |
| Egress policy | Each MCP server gets a scoped rule for `host.docker.internal:<port>`. No blanket egress. |
| Egress approval | Rules require explicit approval via `openshell rule approve` or the TUI. |
| Proxy auth | Each bridge is provisioned with a random 256-bit bearer token. The proxy rejects any request without the matching `Authorization: Bearer …` header. The token lives only in the host registry and the sandbox-side mcporter config — it is never logged or printed. |
| Sandbox isolation | Filesystem, network, and process policies still enforced by OpenShell. |

---

Telegram, Discord, and Slack reach your agent through OpenShell-managed processes and gateway constructs.
NemoClaw configures those channels during `nemoclaw onboard`. Tokens are registered with OpenShell providers, channel configuration is baked into the sandbox image, and runtime delivery stays under OpenShell control.

`nemoclaw tunnel start` does not start Telegram (or other chat bridges). It only starts optional host services such as the cloudflared tunnel when that binary is present. (`nemoclaw start` is kept as a deprecated alias.)
For details, refer to Commands (use the `nemoclaw-user-reference` skill).

## Step 18: Create a Telegram Bot

Open Telegram and send `/newbot` to [@BotFather](https://t.me/BotFather).
Follow the prompts to create a bot and copy the bot token.

## Step 19: Provide the Bot Token and Optional Allowlist

Onboarding reads Telegram credentials from either host environment variables or the NemoClaw credential store (`getCredential` / `saveCredential` in the onboard flow). You do not have to export variables if you enter the token when the wizard asks.

### Option A: Environment variables (CI, scripts, or before you start the wizard)

```console
$ export TELEGRAM_BOT_TOKEN=<your-bot-token>
```

Optional comma-separated allowlist (maps to the wizard field “Telegram User ID (for DM access)”):

```console
$ export TELEGRAM_ALLOWED_IDS="123456789,987654321"
```

### Option B: Interactive `nemoclaw onboard`

When the wizard reaches **Messaging channels**, it lists Telegram, Discord, and Slack.
Press **1** to toggle Telegram on or off, then **Enter** when done.
If the token is not already in the environment or credential store, the wizard prompts for it and saves it to the store.
If `TELEGRAM_ALLOWED_IDS` is not set, the wizard can prompt for allowed sender IDs for Telegram DMs (you can leave this blank and rely on OpenClaw pairing instead).
NemoClaw applies that allowlist to Telegram DMs only.
Group chats stay open by default so rebuilt sandboxes do not silently drop Telegram group messages because of an empty group allowlist.

## Step 20: Run `nemoclaw onboard`

Complete the rest of the wizard so the blueprint can create OpenShell providers (for example `<sandbox>-telegram-bridge`), bake channel configuration into the image (`NEMOCLAW_MESSAGING_CHANNELS_B64`), and start the sandbox.

Channel entries in `/sandbox/.openclaw/openclaw.json` are fixed at image build time. Landlock keeps that path read-only at runtime, so you cannot patch messaging config inside a running sandbox.

If you add or change `TELEGRAM_BOT_TOKEN` (or toggle channels) after a sandbox already exists, you typically need to run `nemoclaw onboard` again so the image and provider attachments are rebuilt with the new settings.

NemoClaw stores a SHA-256 hash of each messaging token in the sandbox registry at creation time.
When you re-run `nemoclaw onboard --non-interactive` with a new token, NemoClaw detects the change, backs up workspace state, deletes the sandbox, recreates it with the new credential, and restores the backup.
This makes credential rotation safe to script.

Telegram, Discord, and Slack each allow only one active consumer per bot token.
If you enable a messaging channel and another sandbox already uses the same token, onboard prompts you to confirm before continuing in interactive mode and exits non-zero in non-interactive mode.
`nemoclaw status` also reports cross-sandbox overlaps so you can resolve duplicates before messages start dropping.

For a full first-time flow, refer to Quickstart (use the `nemoclaw-user-get-started` skill).

## Step 21: Confirm Delivery

After the sandbox is running, send a message to your bot in Telegram.
If something fails, use `openshell term` on the host, check gateway logs, and verify network policy allows the Telegram API (see Customize the Network Policy (use the `nemoclaw-user-manage-policy` skill) and the `telegram` preset).

## Step 22: `nemoclaw tunnel start` (cloudflared Only)

`nemoclaw tunnel start` starts cloudflared when it is installed, which can expose the dashboard with a public URL.
It does not affect Telegram connectivity. The older `nemoclaw start` still works as a deprecated alias.

```console
$ nemoclaw tunnel start
```

To pause the Telegram bridge without removing its credentials or destroying the sandbox, use `nemoclaw <name> channels stop telegram`. Re-enable it later with `nemoclaw <name> channels start telegram`.

## References

- **Load [references/sandbox-hardening.md](references/sandbox-hardening.md)** when reviewing sandbox image security controls, auditing capability drops, or looking up the runtime resource limits. Includes the sandbox container image hardening reference, covering Docker capabilities and process limits.

## Related Skills

- `nemoclaw-user-monitor-sandbox` — Monitor Sandbox Activity (use the `nemoclaw-user-monitor-sandbox` skill) for sandbox monitoring tools
- `nemoclaw-user-reference` — Commands (use the `nemoclaw-user-reference` skill) for the full `deploy` command reference
