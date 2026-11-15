<div align="center">

**English** | [简体中文](README.zh-CN.md)

# Chrome Bridge

**An MCP server that lets AI agents drive the Chrome you already use: your profile, logins, cookies and extensions.**

[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D4)](#install)
[![Chrome](https://img.shields.io/badge/Chrome-116%2B-4285F4?logo=googlechrome&logoColor=white)](#install)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-5FA04E?logo=nodedotjs&logoColor=white)](#install)
[![MCP](https://img.shields.io/badge/MCP-stdio%20server-5B5BD6)](https://modelcontextprotocol.io)
[![License](https://img.shields.io/badge/License-MIT-lightgrey)](LICENSE)

</div>

There's no `--remote-debugging-port` and no separate automation browser. It works with any MCP client, including Claude Code, Codex, and others.

```mermaid
flowchart LR
    A["Agent"] -->|"MCP (stdio)"| C["Connector<br/>127.0.0.1:9333–9352"]
    C <==>|"encrypted WebSocket"| E["Extension"]
    E -->|"chrome.debugger"| T["Your tabs"]

    classDef own fill:#1F3A60,stroke:#1F3A60,color:#fff;
    class C,E own;
```

- **Extension** (`extension/`): an MV3 extension that exposes the Chrome DevTools Protocol through `chrome.debugger` and gives access to every `chrome.*` API.
- **Connector** (`connector/`): a stdio MCP server that your agent launches. It talks to the extension over an authenticated, encrypted local WebSocket.

---

## Features

- **Your real browser session.** Pages open already logged in, with your extensions active.
- **Pair once per agent.** The first time an agent connects, you type an 8-character code into the extension popup. After that, every future session of that agent connects silently. Other software on your machine can't simply connect and take over your browser (see [Security](#security)).
- **Full network and console capture**, including cross-origin iframes (OOPIF) and workers. `chrome_navigate` attaches before it navigates, so capture starts at the first byte.
- **Generic escape hatches**: arbitrary CDP methods (`chrome_cdp`), arbitrary `chrome.*` APIs (`chrome_api`), and arbitrary `chrome.*` events (`chrome_events`).
- **Many sessions at once.** Each agent session gets its own port and the extension connects to all of them. Debugger attachments and event subscriptions are reference-counted per session, so one session detaching or exiting never breaks another. New sessions are discovered in under a second.
- **Results straight to a file.** Downloads, large results and secrets can skip the conversation (see [Saving to a file](#saving-to-a-file)).

<div align="center">

<img src="docs/popup.png" width="300" alt="The popup: an agent waiting to pair, connected sessions and paired agents">

</div>

The popup follows your browser's language, and you can pick another one in its top right corner: English, Simplified and Traditional Chinese, Japanese, Korean, Spanish, Brazilian Portuguese, French or German. Everything agents see is in English.

---

## Install

Requirements: Chrome 116+, Node.js 18+, and an MCP client.

```bash
git clone https://github.com/T0MYYY/chrome-bridge.git
cd chrome-bridge/connector && npm install
```

1. **Load the extension.** Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the `extension/` folder.
2. **Register the MCP server** with your agent:

   **Claude Code**

   ```bash
   claude mcp add -s user chrome-bridge -- node /absolute/path/to/chrome-bridge/connector/index.js
   ```

   **Codex** (`~/.codex/config.toml`)

   ```toml
   [mcp_servers.chrome-bridge]
   command = "node"
   args = ["/absolute/path/to/chrome-bridge/connector/index.js"]
   ```

   **Any other MCP client** (the usual JSON shape)

   ```json
   { "mcpServers": { "chrome-bridge": { "command": "node", "args": ["/absolute/path/to/chrome-bridge/connector/index.js"] } } }
   ```

3. **Pair.** Ask the agent to do anything in Chrome. Its first tool call returns a code like `K7Q2-M9XD`. Click the Chrome Bridge icon in the toolbar (a notification also pops up) and type the code. The popup pairs automatically once all 8 characters are in, and you're done for that agent.

To update later, `git pull`, reload the extension in `chrome://extensions`, and run your client's MCP reconnect (e.g. `/mcp` in Claude Code) in running sessions.

---

## Tools

| Tool | What it does |
|---|---|
| `chrome_tabs` | List tabs. `attached` = attached by this session; `otherSessions` > 0 = another session is using it |
| `chrome_new_tab` / `chrome_close_tab` | Open and close tabs (`active:false` opens in the background) |
| `chrome_navigate` | Attach, then navigate, then wait for a `readyState` |
| `chrome_eval` | Run JS in the page (top-level `await` supported) |
| `chrome_screenshot` | PNG of the viewport or the full page |
| `chrome_network` / `chrome_console` | Captured requests and console/log/exception entries, including iframes and workers |
| `chrome_detach` | Release this session's debugger attachment |
| `chrome_cdp` / `chrome_targets` | Any CDP method on a tab, a target or a child session |
| `chrome_api` | Any `chrome.*` API, e.g. `windows.create`, `cookies.getAll` |
| `chrome_events` | Subscribe to, read and unsubscribe from any `chrome.*` event |
| `chrome_status` | Agent identity, pairing state (with the code while pairing), port, and all connected sessions |
| `chrome_wait_event` | Block until a matching `chrome.*` event arrives (e.g. a tab finishes loading after the user solves a CAPTCHA), with optional `tabId` / substring filters and a timeout. Replaces polling |
| `chrome_wait` | Sleep without a shell |

### Saving to a file

`chrome_eval`, `chrome_screenshot`, `chrome_network`, `chrome_console`, `chrome_cdp` and `chrome_api` take an optional `saveTo` (an absolute path). The result goes straight into that file and the agent only sees its size:

```json
{ "saved": "/home/me/report.pdf", "bytes": 48213 }
```

- Large files stay out of the agent's context, and secrets out of the conversation.
- Binary data is written as is: `chrome_eval` with `fetch('/report.pdf')` downloads the file with your login.
- The file is readable only by you, and an existing file is never overwritten.

---

## Pairing and agent identity

You pair an agent, not a session. The connector walks up its parent processes, skipping shells and `npx`-style launchers, to find the agent that started it:

| | How the agent is recognized | Where its key is kept |
|---|---|---|
| **macOS** | Code signature of the running process: *team ID + identifier*, e.g. `Q6L2SF6YDW:com.anthropic.claude-code` | Keychain |
| **Windows** | Authenticode signature of the executable: *publisher + program name* | `.config/chrome-bridge/agents/` in your home folder |
| **Linux** | Path of the executable, ignoring version numbers | `~/.config/chrome-bridge/agents/`, mode `0600` |

Upgrading an agent doesn't mean pairing again. Unsigned agents (e.g. Node or Python CLIs) are recognized by the path of their script or executable on every system. An agent that can't be identified at all gets an identity that's valid only for that session.

- **Credentials.** Each agent gets a P-256 signing key, readable only by your account. On macOS it's written through `security -i` on stdin, so it never appears in a process list. The extension has its own non-extractable key in IndexedDB.
- **Handshake** (SIGMA-style, standard WebCrypto only): both sides sign a transcript of both static keys and fresh ECDH keys, then derive per-direction AES-GCM keys. Every frame is encrypted and sequence-numbered.
- **Pairing proof.** The code has 40 bits of entropy and goes through PBKDF2 (300k iterations), salted with the agent key and bound to the channel transcript. Each side must prove it knows the code. Three wrong guesses invalidate the code.
- **Managing agents.** The popup lists paired agents (with signature strength and last use) and lets you **revoke** one. Revoking disconnects its sessions; that agent then rotates its key and has to pair again.

---

## Security

What this protects against:

- **A local program posing as a connector** (listening on a port in range). It has no paired key, so all it can do is raise a pairing request you'll never have a code for. Ignore it.
- **A program launching the connector itself** to borrow an agent's pairing. Its parent process's signature (on Linux, its path) doesn't match, so it's treated as a new, unpaired agent.
- **A program posing as the extension** to feed fake results to the agent. It fails the handshake: it has no trusted key and can't pass pairing without the code.
- **Relaying, injecting, tampering or replaying traffic.** The channel is end-to-end encrypted and sequence-numbered.
- **Web pages.** WebSocket upgrades are accepted only from `chrome-extension://` origins, and the discovery endpoint sends no CORS headers.

What it can't protect against: malware **running as your user that specifically targets this tool**. Examples: reading the agent's key (from its file, or from the Keychain, where `security` can read it once you know the item's name), injecting into the agent or Chrome process, or clicking the popup through Accessibility permissions. Desktop OSes don't strongly isolate programs run by the same user, and Chrome's own cookie store has the same limit. The goal is that other software **can't simply access** your browser; access requires a targeted attack.

The extension requests broad permissions (`debugger`, `<all_urls>`, and more) so that `chrome_api` can reach any API. A paired agent effectively has full control of your browser, so only pair agents you trust.

> **Watch out for prompt injection.** Pages your agent reads can contain text written to give it instructions, and it acts with your logins. Chrome Bridge passes page content on as is: to stay general-purpose and fast, it has no guardrails or classifiers built in. Feel free to fork it and add the ones that fit your tasks.

---

## How multi-session works

- Each connector binds the first free port in `127.0.0.1:9333–9352`. If all 20 are busy, it retries every 2 s.
- The extension probes that range every second with plain HTTP (`GET /chrome-bridge`), then opens a WebSocket to every connector it finds. It uses HTTP for discovery because Chrome throttles repeated *failed WebSocket* connections: probing 20 ports with WebSockets delayed new connections by 7–26 s in testing.
- Replies and CDP events are routed per connection. A tab's debugger stays attached until the **last** session using it detaches or disconnects.
- When an agent session ends, its connector exits (stdin closed or parent gone), and the extension releases everything that session held.
- The service worker stays resident through a 20 s heartbeat, about ten-odd MB of memory, so discovery stays fast even after Chrome has been idle.
- Sessions share CDP state on a tab they both use. `chrome_tabs` flags tabs other sessions are using.

---

## Troubleshooting

- **"Not paired"**: the tool result contains the code. Click the Chrome Bridge toolbar icon and type it. `chrome_status` shows the code too.
- **"Extension not connected"**: `chrome_status` shows this session's port. Open the extension popup (opening it also triggers a rescan). Make sure the extension is enabled and is version 3.x.
- **A tab keeps the yellow "debugging" bar**: another session may still be using it (`chrome_tabs` → `otherSessions`), or call `chrome_detach`. Clicking **Cancel** on the bar detaches every session from that tab; the next command re-attaches.
- Logs: the connector logs to stderr. Extension logs are in `chrome://extensions` → Chrome Bridge → *service worker*.

---

## Development

```bash
node test/protocol.test.mjs      # handshake, pairing, attack cases (in-memory)
node test/integration.test.mjs   # real connector processes + simulated extension
node test/agent.test.mjs         # agent identification: skips shell / npm launchers
node test/i18n.test.mjs          # interface languages are complete
```

`CHROME_BRIDGE_PORT` changes the connector's base port (default `9333`). If you change it, also change `BASE_PORT` in `extension/background.js`. `PORT_SPAN` (20) must match on both sides.

To add an interface language, add its name and texts to `extension/i18n.js`.

## License

[MIT](LICENSE)
